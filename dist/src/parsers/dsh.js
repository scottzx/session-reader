import { sourceEvents, existingTitles } from './source.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readJsonl } from '../util/jsonl.js';
import { readZstdJsonl } from '../util/zstd.js';
import { canonicalizePath } from '../util/paths.js';
import { looksLikeInstructions, oneLine, stripPromptEnvelope } from '../util/text.js';
import { toolArgsOf } from './provider.js';
import { dshPaths } from '../dsh/archive.js';
import { emptyProviderStats, } from '../types.js';
/** DeepSeek Harness keeps one directory per session under a slugified cwd. */
const SESSION_DIR = /^session-([0-9a-fA-F-]{36})$/;
const TRANSCRIPT = /^session\.v(\d+)\.jsonl(?:\.zstd)?$/;
const SUPPORTED_VERSIONS = [2, 4];
/** The harness appends the status of a failed shell command to its output. */
const EXIT_CODE = /\[(?:exit code:\s*|Command finished with exit code\s+)(\d+)\]\s*$/i;
/** Antigravity / ACP shell results print a header line with the exit code. */
const ACP_EXIT_CODE = /(?:^|\n)(?:The\s+)?Command exited with code (\d+)\.?(?:\r?$|\n)/i;
const RUN_TOOL_TITLE = /^Run\s+([A-Za-z0-9_.:-]+)$/;
const TERMINAL_ACP_STATUSES = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled']);
const FILE_PATH_KEYS = ['Path', 'path', 'file_path', 'filePath', 'FilePath', 'target_file', 'TargetFile', 'AbsolutePath'];
const SHELL_CMD_KEYS = ['CommandLine', 'command', 'cmd', 'input'];
function extractExitCode(text) {
    const bracketed = EXIT_CODE.exec(text.trimEnd());
    if (bracketed)
        return Number(bracketed[1]);
    const acp = ACP_EXIT_CODE.exec(text);
    return acp ? Number(acp[1]) : undefined;
}
const CLOSED_TIMELINE_STATUS = new Set(['done', 'skipped', 'failed', 'cancelled', 'canceled']);
function cleanStringList(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        if (typeof item === 'string' && item.trim())
            out.push(item.trim());
    }
    return out;
}
function parseDonePair(raw) {
    if (!Array.isArray(raw) || raw.length < 2)
        return undefined;
    const a = raw[0];
    const b = raw[1];
    if (typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)) {
        return [a, b];
    }
    return undefined;
}
function normalizeStepStatus(raw) {
    const value = typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : 'pending';
    return value === 'completed' ? 'done' : value;
}
function extractStepItems(raw) {
    if (!Array.isArray(raw))
        return [];
    const items = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
            continue;
        const record = entry;
        const title = typeof record.title === 'string' && record.title.trim()
            ? record.title.trim()
            : (typeof record.content === 'string' && record.content.trim()
                ? record.content.trim()
                : (typeof record.step === 'string' && record.step.trim() ? record.step.trim() : ''));
        if (!title)
            continue;
        items.push({ title, status: normalizeStepStatus(record.status) });
    }
    return items;
}
function acpToolName(tool) {
    if (tool.name === 'Tool' && typeof tool.title === 'string') {
        const matched = RUN_TOOL_TITLE.exec(tool.title.trim());
        if (matched)
            return matched[1];
    }
    return tool.name || tool.kind || tool.title;
}
function acpToolArgs(tool) {
    const parsed = parseArguments(tool.rawInput);
    const args = parsed ? { ...parsed } : {};
    const locPath = tool.locations?.find((loc) => typeof loc?.path === 'string' && loc.path.trim())?.path?.trim();
    if (locPath && !FILE_PATH_KEYS.some((key) => typeof args[key] === 'string' && args[key].trim())) {
        args.path = locPath;
    }
    const isShell = (tool.name ?? '').toLowerCase() === 'bash' || tool.kind === 'execute';
    if (isShell && typeof tool.title === 'string' && tool.title.trim() && !SHELL_CMD_KEYS.some((key) => args[key] !== undefined)) {
        args.command = tool.title.trim();
    }
    return Object.keys(args).length ? args : undefined;
}
function acpToolResultText(tool) {
    const parts = [];
    for (const item of tool.content ?? []) {
        if (!item || typeof item !== 'object')
            continue;
        if (typeof item.content?.text === 'string' && item.content.text) {
            parts.push(item.content.text);
        }
        else if (typeof item.text === 'string' && item.text) {
            parts.push(item.text);
        }
        else if (item.type === 'diff' && typeof item.path === 'string') {
            parts.push(`diff: ${item.path}`);
        }
    }
    if (parts.length)
        return parts.join('\n');
    if (typeof tool.rawOutput === 'string')
        return tool.rawOutput;
    if (tool.rawOutput !== undefined && tool.rawOutput !== null) {
        try {
            return JSON.stringify(tool.rawOutput);
        }
        catch {
            return String(tool.rawOutput);
        }
    }
    return '';
}
function unsupportedVersion(file, version) {
    const message = `unsupported DSH transcript v${version}: ${file}; supported versions: v2, v4`;
    process.emitWarning(message, { code: 'SESSION_FORMAT_UNSUPPORTED' });
    return new Error(message);
}
/** The harness injects catalogues and instructions as user messages. */
function isRealUser(source) {
    return (source?.kind ?? 'user') === 'user';
}
function textOf(blocks) {
    return (blocks ?? [])
        .map((block) => block?.text ?? '')
        .filter(Boolean)
        .join('\n');
}
function stamp(time) {
    return typeof time === 'number' && time > 0 ? new Date(time).toISOString() : undefined;
}
function parseArguments(value) {
    if (typeof value === 'string') {
        try {
            return toolArgsOf(JSON.parse(value)) ?? { input: value };
        }
        catch {
            return { input: value };
        }
    }
    return toolArgsOf(value);
}
/** Dispatches on the extension so both spellings read the same way. */
async function* readLines(file, headBytes) {
    // A plain transcript is line-oriented, so a head read is a line budget.
    const lines = file.endsWith('.zstd')
        ? readZstdJsonl(file, { ...(headBytes ? { headBytes } : {}) })
        : readJsonl(file, headBytes ? { maxLines: 200 } : {});
    for await (const line of lines) {
        if (line.type === 'session' && typeof line.version === 'number' && !SUPPORTED_VERSIONS.includes(line.version)) {
            throw unsupportedVersion(file, line.version);
        }
        yield line;
    }
}
/** Prefer the current format when a migration leaves an older transcript alongside it. */
export async function dshTranscriptPath(dir) {
    const files = (await fs.readdir(dir).catch(() => []))
        .filter((name) => TRANSCRIPT.test(name))
        .sort((a, b) => Number(TRANSCRIPT.exec(b)[1]) - Number(TRANSCRIPT.exec(a)[1]) || a.localeCompare(b));
    for (const name of files) {
        const file = path.join(dir, name);
        if (!(await fs.stat(file).then((stat) => stat.isFile()).catch(() => false)))
            continue;
        const version = Number(TRANSCRIPT.exec(name)[1]);
        if (!SUPPORTED_VERSIONS.includes(version)) {
            unsupportedVersion(file, version);
            return undefined;
        }
        return file;
    }
    return undefined;
}
export const dshAdapter = {
    provider: 'dsh',
    async listCandidates() {
        const { sessionsDir, archiveDir } = dshPaths();
        const found = [];
        const seen = new Map();
        // Cold sessions are part of the readable corpus, but a live copy always wins.
        for (const [root, coldArchived] of [[sessionsDir, false], [archiveDir, true]]) {
            let projects;
            try {
                projects = await fs.readdir(root);
            }
            catch {
                continue;
            }
            for (const project of projects) {
                const dir = path.join(root, project);
                for (const entry of await fs.readdir(dir).catch(() => [])) {
                    // The directory is `session-<uuid>`; the id is the uuid, so a short id
                    // means the same thing here as it does for every other provider.
                    const id = SESSION_DIR.exec(entry)?.[1];
                    if (!id)
                        continue;
                    const file = await dshTranscriptPath(path.join(dir, entry));
                    if (!file)
                        continue;
                    const stat = await fs.stat(file).catch(() => undefined);
                    if (!stat)
                        continue;
                    const candidate = { id, path: file, mtimeMs: stat.mtimeMs, sizeBytes: stat.size };
                    if (coldArchived)
                        candidate.coldArchived = true;
                    const key = id.toLowerCase();
                    const previous = seen.get(key);
                    if (previous !== undefined) {
                        if (coldArchived)
                            continue;
                        found[previous] = candidate;
                    }
                    else {
                        seen.set(key, found.length);
                        found.push(candidate);
                    }
                }
            }
        }
        return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    },
    async scanRef(candidate) {
        let title;
        let workspace;
        let createdAt;
        // Frames are self-delimiting, so a head read decodes to a head of the
        // session — enough for the opening record and the title that follows it.
        for await (const raw of readLines(candidate.path, 64 * 1024)) {
            const line = raw;
            if (line.type === 'session') {
                createdAt ??= stamp(line.createdAt);
                if (typeof line.cwd === 'string')
                    workspace ??= canonicalizePath(line.cwd);
                continue;
            }
            const data = line.data ?? {};
            // The harness titles a session from its first prompt; that title wins.
            if (line.type === 'session/title' && typeof data.title === 'string')
                title = data.title;
            if (!title && line.type === 'user/message' && isRealUser(data.source)) {
                const text = stripPromptEnvelope(textOf(data.content));
                if (text && !looksLikeInstructions(text))
                    title = oneLine(text, 120);
            }
        }
        return {
            id: candidate.id,
            provider: 'dsh',
            path: candidate.path,
            // Spread rather than assign: the index stores an absent column as absent,
            // so an explicit `undefined` would make a cached ref differ from a parsed
            // one — and a session can genuinely be opened without ever being titled.
            ...(title ? { title } : {}),
            ...(workspace ? { workspace } : {}),
            ...(createdAt ? { createdAt } : {}),
            updatedAt: new Date(candidate.mtimeMs).toISOString(),
            sizeBytes: candidate.sizeBytes,
            ...(candidate.coldArchived ? { coldArchived: true } : {}),
        };
    },
    async parse(candidate) {
        const turns = [];
        const sources = sourceEvents('dsh', candidate.id);
        const stats = emptyProviderStats();
        const tokens = { input: 0, output: 0, total: 0 };
        let cacheRead = 0;
        let title;
        const titles = [];
        let firstPrompt;
        let workspace;
        let createdAt;
        let updatedAt;
        let nativeTurnId;
        let pendingInboxPrompt;
        let activeTurnInboxPrompt;
        let activeTurnHasUser = false;
        let latestSteps;
        const stepSnapshots = [];
        let lastTodoKey;
        const acpCalls = new Map();
        const timelineTrees = new Map();
        const timelineTaskHistory = new Map();
        const prevTreeKeys = new Map();
        const prevTreeStatuses = new Map();
        const treeEvents = { snapshots: 0, created: 0, updated: 0, closed: 0 };
        let latestTreeId;
        const timelineReports = new Map();
        // An explicit `timestamp: undefined` is not the same object as one without
        // the key, and the index stores absent columns as absent — so a session read
        // back from it would stop deep-equalling a fresh parse.
        const push = ({ timestamp, ...turn }) => {
            const idx = turns.length;
            turns.push({
                ...sources.event(turn),
                ...(timestamp ? { timestamp } : {}),
                index: idx,
                id: `${candidate.id}#${idx}`,
            });
            return idx;
        };
        const count = (key) => {
            stats.extras[key] = (stats.extras[key] ?? 0) + 1;
        };
        const recordAcpTool = (tool, ts) => {
            if (!tool || typeof tool !== 'object')
                return;
            const callId = typeof tool.toolCallId === 'string' && tool.toolCallId.trim() ? tool.toolCallId.trim() : undefined;
            const toolName = acpToolName(tool);
            const toolArgs = acpToolArgs(tool);
            let entry = callId ? acpCalls.get(callId) : undefined;
            if (!entry) {
                const callIndex = push({
                    kind: 'tool_call',
                    ...(callId ? { callId } : {}),
                    ...(toolName ? { toolName } : {}),
                    ...(toolArgs ? { toolArgs } : {}),
                    timestamp: ts,
                });
                entry = { callIndex };
                if (callId)
                    acpCalls.set(callId, entry);
            }
            else {
                const existing = turns[entry.callIndex];
                if (toolName && (!existing.toolName || existing.toolName === 'Tool'))
                    existing.toolName = toolName;
                if (toolArgs && (!existing.toolArgs || Object.keys(toolArgs).length > Object.keys(existing.toolArgs).length)) {
                    existing.toolArgs = toolArgs;
                }
            }
            if (toolName === 'update_steps' && toolArgs && Array.isArray(toolArgs.steps)) {
                const items = extractStepItems(toolArgs.steps);
                if (items.length) {
                    latestSteps = {
                        items,
                        source: 'update_steps',
                        eventIndex: entry.callIndex,
                        ...(ts ? { timestamp: ts } : {}),
                    };
                }
            }
            const status = typeof tool.status === 'string' ? tool.status.trim().toLowerCase() : '';
            const resultText = acpToolResultText(tool);
            const isTerminal = TERMINAL_ACP_STATUSES.has(status);
            if (isTerminal || resultText) {
                const exitCode = extractExitCode(resultText);
                const isError = tool.isError === true
                    || status === 'failed'
                    || status === 'error'
                    || (exitCode !== undefined && exitCode !== 0);
                if (entry.resultIndex === undefined) {
                    entry.resultIndex = push({
                        kind: 'tool_result',
                        ...(callId ? { callId } : {}),
                        toolResult: resultText,
                        isError,
                        timestamp: ts,
                        ...(exitCode !== undefined ? { exitCode } : {}),
                    });
                }
                else {
                    const existing = turns[entry.resultIndex];
                    if (resultText || !existing.toolResult)
                        existing.toolResult = resultText;
                    existing.isError = isError;
                    if (exitCode !== undefined)
                        existing.exitCode = exitCode;
                    if (ts)
                        existing.timestamp = ts;
                }
            }
        };
        for await (const raw of readLines(candidate.path)) {
            const line = raw;
            const message = (line.data?.message ?? {});
            const messageId = typeof line.data?.id === 'string' ? line.data.id : message.id;
            if (line.type === 'turn/start')
                nativeTurnId = String(line.data?.turn ?? stats.turnBoundaries.length + 1);
            sources.record(raw, line.seq !== undefined ? `seq:${line.seq}` : messageId, messageId, undefined, line.data?.turn !== undefined ? String(line.data.turn) : nativeTurnId);
            if (line.type === 'session') {
                createdAt ??= stamp(line.createdAt);
                if (typeof line.cwd === 'string')
                    workspace ??= canonicalizePath(line.cwd);
                if (line.delegationDepth)
                    stats.extras.delegationDepth = line.delegationDepth;
                continue;
            }
            const timestamp = stamp(line.time);
            if (timestamp)
                updatedAt = timestamp;
            const data = line.data ?? {};
            switch (line.type) {
                case 'session/title':
                    if (typeof data.title === 'string') {
                        title = data.title;
                        if (!titles.includes(title))
                            titles.push(title);
                    }
                    break;
                case 'model/selection':
                case 'request/context': {
                    const model = data.model;
                    if (model && !stats.models.includes(model))
                        stats.models.push(model);
                    break;
                }
                case 'agent/inbox/spliced': {
                    const inserted = Array.isArray(data.inserted) ? data.inserted : [];
                    const queued = inserted.find((item) => (item?.role ?? 'user') === 'user' && Array.isArray(item.content));
                    if (queued) {
                        const text = stripPromptEnvelope(textOf(queued.content));
                        if (text && !looksLikeInstructions(text))
                            pendingInboxPrompt = text;
                    }
                    break;
                }
                case 'turn/start':
                    stats.turnBoundaries.push({
                        id: String(data.turn ?? stats.turnBoundaries.length + 1),
                        ...(timestamp ? { startedAt: timestamp } : {}),
                        completed: false,
                    });
                    activeTurnHasUser = false;
                    activeTurnInboxPrompt = pendingInboxPrompt;
                    pendingInboxPrompt = undefined;
                    break;
                case 'turn/end': {
                    const id = String(data.turn ?? '');
                    const match = stats.turnBoundaries.find((boundary) => boundary.id === id && !boundary.completed);
                    const reasonObj = data.reason;
                    const reason = reasonObj?.kind ?? 'completed';
                    const detail = typeof reasonObj?.message === 'string' && reasonObj.message.trim()
                        ? reasonObj.message.trim()
                        : (typeof reasonObj?.code === 'string' && reasonObj.code.trim() ? reasonObj.code.trim() : undefined);
                    if (match) {
                        if (timestamp)
                            match.endedAt = timestamp;
                        if (match.startedAt && timestamp) {
                            match.durationMs = Math.max(0, Date.parse(timestamp) - Date.parse(match.startedAt));
                        }
                        // `blocked`, `interrupted` and `aborted` end a turn without finishing it.
                        if (reason === 'completed') {
                            match.completed = true;
                        }
                        else {
                            match.endReason = reason;
                            if (detail)
                                match.endDetail = detail;
                            if (!activeTurnHasUser && activeTurnInboxPrompt) {
                                match.prompt = oneLine(activeTurnInboxPrompt, 120);
                            }
                        }
                    }
                    activeTurnInboxPrompt = undefined;
                    if (reason !== 'completed')
                        count(`turn:${reason}`);
                    break;
                }
                case 'user/message': {
                    const source = data.source;
                    if (!isRealUser(source)) {
                        count(`injected:${source?.kind ?? 'unknown'}`);
                        break;
                    }
                    const text = stripPromptEnvelope(textOf(data.content));
                    if (!text || looksLikeInstructions(text))
                        break;
                    activeTurnHasUser = true;
                    firstPrompt ??= oneLine(text, 120);
                    push({ kind: 'user', text, timestamp });
                    break;
                }
                case 'assistant/message': {
                    const message = (data.message ?? {});
                    const model = message.source?.model;
                    if (model && !stats.models.includes(model))
                        stats.models.push(model);
                    const usage = data.usage;
                    if (usage) {
                        tokens.input += usage.inputTokens ?? 0;
                        tokens.output += usage.outputTokens ?? 0;
                        cacheRead += usage.cacheReadTokens ?? 0;
                    }
                    for (const block of message.content ?? []) {
                        // `tool-call` blocks restate the `tool/call` records that follow;
                        // taking both would double every tool call in the timeline.
                        if (block.acpTool?.tool) {
                            recordAcpTool(block.acpTool.tool, timestamp);
                        }
                        else if (block.type === 'reasoning' && block.text?.trim()) {
                            push({ kind: 'thinking', text: block.text, timestamp });
                        }
                        else if (block.type === 'text' && block.text?.trim()) {
                            push({ kind: 'assistant', text: block.text, timestamp });
                        }
                    }
                    break;
                }
                case 'assistant/attempt': {
                    const stream = Array.isArray(data.stream) ? data.stream : [];
                    for (const item of stream) {
                        const tool = item?.chunk?.block?.acpTool?.tool;
                        if (tool)
                            recordAcpTool(tool, stamp(item.time) ?? timestamp);
                    }
                    break;
                }
                case 'todo/write': {
                    const items = extractStepItems(data.todos);
                    if (items.length) {
                        const snap = {
                            items,
                            source: 'todo/write',
                            ...(turns.length ? { eventIndex: turns.length - 1 } : {}),
                            ...(timestamp ? { timestamp } : {}),
                        };
                        latestSteps = snap;
                        const key = JSON.stringify(items);
                        if (key !== lastTodoKey) {
                            lastTodoKey = key;
                            stepSnapshots.push(snap);
                        }
                    }
                    break;
                }
                case 'tool/call':
                    push({
                        kind: 'tool_call',
                        ...(typeof data.callId === 'string' ? { callId: data.callId } : {}),
                        toolName: data.name,
                        toolArgs: parseArguments(data.arguments),
                        timestamp,
                    });
                    break;
                case 'tool/result': {
                    const message = (data.message ?? {});
                    const result = (message.content ?? []).find((block) => block.type === 'tool-result');
                    // v2 wraps a tool-result block; v4 stores a tool message directly.
                    const text = textOf(result ? result.content : message.content);
                    const exitCode = extractExitCode(text);
                    const callId = result?.toolCallId ?? message.toolCallId;
                    push({
                        kind: 'tool_result',
                        ...(callId ? { callId } : {}),
                        toolResult: text,
                        isError: (result ? result.isError : message.isError) === true,
                        timestamp,
                        ...(exitCode !== undefined ? { exitCode } : {}),
                    });
                    break;
                }
                case 'plugin:timeline/tree': {
                    const rawTree = data.tree && typeof data.tree === 'object' && !Array.isArray(data.tree)
                        ? data.tree
                        : undefined;
                    if (!rawTree)
                        break;
                    const treeId = typeof rawTree.id === 'string' && rawTree.id.trim()
                        ? rawTree.id.trim()
                        : `tree-${timelineTrees.size + 1}`;
                    const treeTitle = typeof rawTree.title === 'string' && rawTree.title.trim()
                        ? rawTree.title.trim()
                        : treeId;
                    const treeDescription = typeof rawTree.description === 'string' && rawTree.description.trim()
                        ? rawTree.description.trim()
                        : undefined;
                    const curEventIndex = turns.length ? turns.length - 1 : undefined;
                    const rawTasks = Array.isArray(rawTree.tasks) ? rawTree.tasks : [];
                    const tasks = [];
                    const nextStatuses = new Map();
                    for (const entry of rawTasks) {
                        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
                            continue;
                        const rec = entry;
                        const rawId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined;
                        const taskTitle = typeof rec.title === 'string' && rec.title.trim()
                            ? rec.title.trim()
                            : (rawId ?? '');
                        if (!taskTitle)
                            continue;
                        const taskId = rawId ?? taskTitle;
                        const status = normalizeStepStatus(rec.status);
                        const parent = typeof rec.parent === 'string' && rec.parent.trim() ? rec.parent.trim() : undefined;
                        const description = typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim() : undefined;
                        const done = parseDonePair(rec.done);
                        const note = typeof rec.note === 'string' && rec.note.trim() ? rec.note.trim() : undefined;
                        const details = typeof rec.details === 'string' && rec.details.trim() ? rec.details.trim() : undefined;
                        const taskCreatedAt = stamp(typeof rec.createdAt === 'number' ? rec.createdAt : undefined);
                        const taskUpdatedAt = stamp(typeof rec.updatedAt === 'number' ? rec.updatedAt : undefined);
                        const histKey = `${treeId}::${taskId}`;
                        const hist = timelineTaskHistory.get(histKey);
                        if (!hist) {
                            const initial = {
                                status,
                                ...(note ? { note } : {}),
                                ...(curEventIndex !== undefined ? { firstEventIndex: curEventIndex, lastEventIndex: curEventIndex } : {}),
                                ...(timestamp ? { firstSeenAt: timestamp, lastUpdatedAt: timestamp } : {}),
                                transitions: [status],
                            };
                            timelineTaskHistory.set(histKey, initial);
                        }
                        else if (hist.status !== status || hist.note !== note) {
                            if (hist.status !== status) {
                                hist.status = status;
                                if (hist.transitions.at(-1) !== status)
                                    hist.transitions.push(status);
                            }
                            if (note !== undefined)
                                hist.note = note;
                            if (curEventIndex !== undefined)
                                hist.lastEventIndex = curEventIndex;
                            if (timestamp)
                                hist.lastUpdatedAt = timestamp;
                        }
                        const resolvedHist = timelineTaskHistory.get(histKey);
                        tasks.push({
                            id: taskId,
                            ...(parent ? { parent } : {}),
                            title: taskTitle,
                            ...(description ? { description } : {}),
                            status,
                            ...(done ? { done } : {}),
                            ...(note ? { note } : {}),
                            ...(details ? { details } : {}),
                            ...(taskCreatedAt ? { createdAt: taskCreatedAt } : {}),
                            ...(taskUpdatedAt ? { updatedAt: taskUpdatedAt } : {}),
                            ...(resolvedHist.firstEventIndex !== undefined ? { firstEventIndex: resolvedHist.firstEventIndex } : {}),
                            ...(resolvedHist.lastEventIndex !== undefined ? { lastEventIndex: resolvedHist.lastEventIndex } : {}),
                            ...(resolvedHist.firstSeenAt ? { firstSeenAt: resolvedHist.firstSeenAt } : {}),
                            ...(resolvedHist.lastUpdatedAt ? { lastUpdatedAt: resolvedHist.lastUpdatedAt } : {}),
                            transitions: [...resolvedHist.transitions],
                        });
                        nextStatuses.set(taskId, status);
                    }
                    if (tasks.length) {
                        const stateKey = JSON.stringify(tasks.map((t) => [t.id, t.title, t.status, t.note ?? '']));
                        if (stateKey !== prevTreeKeys.get(treeId)) {
                            prevTreeKeys.set(treeId, stateKey);
                            treeEvents.snapshots += 1;
                            const prevStatuses = prevTreeStatuses.get(treeId) ?? new Map();
                            for (const [taskId, status] of nextStatuses) {
                                if (!prevStatuses.has(taskId)) {
                                    treeEvents.created += 1;
                                    if (CLOSED_TIMELINE_STATUS.has(status))
                                        treeEvents.closed += 1;
                                }
                                else {
                                    const oldStatus = prevStatuses.get(taskId);
                                    if (oldStatus !== status) {
                                        if (!CLOSED_TIMELINE_STATUS.has(oldStatus) && CLOSED_TIMELINE_STATUS.has(status)) {
                                            treeEvents.closed += 1;
                                        }
                                        else {
                                            treeEvents.updated += 1;
                                        }
                                    }
                                }
                            }
                            for (const [taskId, oldStatus] of prevStatuses) {
                                if (!nextStatuses.has(taskId) && !CLOSED_TIMELINE_STATUS.has(oldStatus)) {
                                    treeEvents.closed += 1;
                                }
                            }
                            prevTreeStatuses.set(treeId, nextStatuses);
                        }
                        latestTreeId = treeId;
                    }
                    else if (!latestTreeId) {
                        latestTreeId = treeId;
                    }
                    const existingTree = timelineTrees.get(treeId);
                    const treeCreatedAt = existingTree?.createdAt
                        ?? stamp(typeof rawTree.createdAt === 'number' ? rawTree.createdAt : undefined)
                        ?? timestamp;
                    timelineTrees.set(treeId, {
                        id: treeId,
                        title: treeTitle,
                        ...(treeDescription ? { description: treeDescription } : {}),
                        tasks,
                        ...(treeCreatedAt ? { createdAt: treeCreatedAt } : {}),
                        ...(timestamp ? { updatedAt: timestamp } : {}),
                        ...(curEventIndex !== undefined ? { eventIndex: curEventIndex } : {}),
                        ...(typeof line.seq === 'number' ? { seq: line.seq } : {}),
                    });
                    break;
                }
                case 'plugin:timeline/report': {
                    const rawReport = data.report && typeof data.report === 'object' && !Array.isArray(data.report)
                        ? data.report
                        : undefined;
                    if (!rawReport)
                        break;
                    const reportSource = typeof rawReport.source === 'string' ? rawReport.source.trim() : '';
                    if (reportSource === 'no-activity')
                        break;
                    const rawSummary = rawReport.summary && typeof rawReport.summary === 'object' && !Array.isArray(rawReport.summary)
                        ? rawReport.summary
                        : undefined;
                    const progress = cleanStringList(rawSummary?.progress);
                    const uncertainties = cleanStringList(rawSummary?.uncertainties);
                    const userActions = cleanStringList(rawSummary?.userActions);
                    if (!progress.length && !uncertainties.length && !userActions.length)
                        break;
                    const reportId = typeof rawReport.id === 'string' && rawReport.id.trim()
                        ? rawReport.id.trim()
                        : `report-${line.seq ?? timelineReports.size + 1}`;
                    const level = typeof rawReport.level === 'number' && Number.isFinite(rawReport.level) ? rawReport.level : 0;
                    const start = stamp(typeof rawReport.start === 'number' ? rawReport.start : undefined);
                    const end = stamp(typeof rawReport.end === 'number' ? rawReport.end : undefined);
                    const children = cleanStringList(rawReport.children);
                    const reportCreatedAt = stamp(typeof rawReport.createdAt === 'number' ? rawReport.createdAt : undefined) ?? timestamp;
                    const curEventIndex = turns.length ? turns.length - 1 : undefined;
                    timelineReports.set(reportId, {
                        id: reportId,
                        level,
                        ...(start ? { start } : {}),
                        ...(end ? { end } : {}),
                        children,
                        source: reportSource || 'model',
                        ...(typeof rawReport.toolCount === 'number' && Number.isFinite(rawReport.toolCount) ? { toolCount: rawReport.toolCount } : {}),
                        ...(typeof rawReport.covered === 'number' && Number.isFinite(rawReport.covered) ? { covered: rawReport.covered } : {}),
                        ...(typeof rawReport.contextSeq === 'number' && Number.isFinite(rawReport.contextSeq) ? { contextSeq: rawReport.contextSeq } : {}),
                        ...(typeof rawReport.workMs === 'number' && Number.isFinite(rawReport.workMs) ? { workMs: rawReport.workMs } : {}),
                        summary: { progress, uncertainties, userActions },
                        ...(reportCreatedAt ? { createdAt: reportCreatedAt } : {}),
                        ...(curEventIndex !== undefined ? { eventIndex: curEventIndex } : {}),
                        ...(typeof line.seq === 'number' ? { seq: line.seq } : {}),
                    });
                    break;
                }
                case 'approval/asked':
                    count('approvals');
                    break;
                case 'subagent/descriptor':
                    count('subagents');
                    break;
                case 'step/start':
                    count('steps');
                    break;
                default:
                    break;
            }
        }
        const trees = [...timelineTrees.values()];
        const reports = [...timelineReports.values()];
        const activeTimelineTree = (latestTreeId ? timelineTrees.get(latestTreeId) : undefined)
            ?? [...trees].reverse().find((tree) => tree.tasks.length > 0);
        const hasTimelineTasks = Boolean(activeTimelineTree && activeTimelineTree.tasks.length > 0);
        const timeline = trees.length || reports.length
            ? {
                source: 'dsh:timeline',
                trees,
                reports,
                ...(latestTreeId ? { latestTreeId } : {}),
                ...(treeEvents.snapshots > 0 ? { treeEvents } : {}),
            }
            : undefined;
        const effectiveSteps = hasTimelineTasks
            ? {
                items: activeTimelineTree.tasks.map((task) => ({
                    title: task.title,
                    status: task.status,
                    ...(task.note ? { note: task.note } : {}),
                })),
                source: 'timeline/tree',
                ...(activeTimelineTree.eventIndex !== undefined ? { eventIndex: activeTimelineTree.eventIndex } : {}),
                ...(activeTimelineTree.updatedAt ? { timestamp: activeTimelineTree.updatedAt } : {}),
            }
            : latestSteps;
        return {
            ref: {
                id: candidate.id,
                provider: 'dsh',
                path: candidate.path,
                ...(title || firstPrompt ? { title: title ?? firstPrompt } : {}),
                titles: existingTitles(...titles.map((text) => [text, 'provider']), [firstPrompt, 'prompt']),
                ...(workspace ? { workspace } : {}),
                ...(createdAt ? { createdAt } : {}),
                updatedAt: updatedAt ?? new Date(candidate.mtimeMs).toISOString(),
                sizeBytes: candidate.sizeBytes,
                ...(candidate.coldArchived ? { coldArchived: true } : {}),
            },
            turns,
            artifacts: [],
            stats: {
                ...stats,
                ...(effectiveSteps ? { steps: effectiveSteps } : {}),
                ...(!hasTimelineTasks && stepSnapshots.length ? { stepSnapshots } : {}),
                ...(timeline ? { timeline } : {}),
                ...(tokens.input || tokens.output
                    ? {
                        tokens: {
                            ...tokens,
                            total: tokens.input + tokens.output,
                            ...(cacheRead ? { cacheRead } : {}),
                        },
                    }
                    : {}),
            },
        };
    },
};
