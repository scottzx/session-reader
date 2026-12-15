import { toolResults } from './calls.js';
import path from 'node:path';
import { isInside } from './util/paths.js';
import { oneLine } from './util/text.js';
import { analyzableCommand, fileWrites, rawCommand, resolveWritePath } from './writes.js';
import { summarizeTurns, turnNoAt, turnStarts } from './turns.js';
const SSH_HOST = /\b[\w.-]+@((?:\d{1,3}(?:\.\d{1,3}){3})|(?:[\w-]+(?:\.[\w-]+)+))/;
const BACKGROUND = /\b(?:nohup|setsid|start_new_session\s*=\s*True|subprocess\.Popen|Popen\(|queue-[\w-]+\.py)\b/;
const LOG_PATH = /([\w./-]+\.log)\b/;
const PID_ECHO = /\b(?:pid|PID)[\s=:]+(\d{2,7})\b/;
const LOG_FILE = /(?:\.log|\.download\.log)$|progress\.jsonl?$/i;
const TEMP_DIR = /^\/(?:private\/)?(?:tmp|var\/folders)\//;
/** Maps each event index to the turn it belongs to. */
function turnOf(session) {
    const starts = turnStarts(session);
    return (index) => (index < 0 ? 0 : turnNoAt(starts, index));
}
/**
 * Every shell command with whatever is known about how it went. Codex records
 * this itself; for the others we pair each call with the result that follows.
 */
export function commandLedger(session) {
    const toTurn = turnOf(session);
    if (session.stats.commands.length) {
        // Only a unique matching command provides an unambiguous event anchor.
        return session.stats.commands.map((record) => {
            const candidates = session.turns.filter((event) => rawCommand(event)?.trim() === record.command.trim());
            const eventIndex = candidates.length === 1 ? candidates[0].index : -1;
            return { ...record, eventIndex, turn: eventIndex >= 0 ? toTurn(eventIndex) : 0 };
        });
    }
    const records = [];
    for (const event of session.turns) {
        const command = rawCommand(event);
        if (!command)
            continue;
        const results = toolResults(session.turns, event);
        const result = [...results].reverse().find((item) => item.isError || (item.exitCode ?? 0) !== 0) ?? results.at(-1);
        const host = SSH_HOST.exec(command)?.[1];
        records.push({
            eventIndex: event.index,
            turn: toTurn(event.index),
            command: oneLine(command, 300),
            provenance: 'derived',
            extractor: event.callId ? 'pair:call_id' : 'call:unconfirmed',
            ...(host ? { host } : {}),
            ...(event.timestamp ? { timestamp: event.timestamp } : {}),
            // An explicit status wins; otherwise "provider did not flag an error"
            // is itself the provider's verdict, not a guess of ours.
            ...(result?.exitCode !== undefined
                ? { exitCode: result.exitCode }
                : result && result.isError === false
                    ? { exitCode: 0 }
                    : {}),
            ...(result?.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
            ...(result?.isError && result.toolResult ? { stderr: oneLine(result.toolResult, 300) } : {}),
        });
    }
    return records;
}
/**
 * Failed commands, plus whether a similar command later succeeded.
 * A command counts as failed only on a non-zero exit, or on an unknown exit
 * that the provider itself flagged — never merely because stderr had content.
 */
export function errorLedger(session) {
    const commands = commandLedger(session);
    const failed = commands.filter((record) => (record.exitCode !== undefined && record.exitCode !== 0) || (record.exitCode === undefined && record.stderr));
    const prefix = (command) => command.split(/\s+/).slice(0, 3).join(' ');
    return failed.map((record) => ({
        ...record,
        laterSucceeded: commands.some((other) => other.eventIndex > record.eventIndex &&
            other.exitCode === 0 &&
            prefix(other.command) === prefix(record.command)),
    }));
}
/** Background jobs, merged from provider receipts, shell launches and pids. */
export function jobLedger(session) {
    const jobs = new Map();
    for (const task of session.stats.backgroundTasks) {
        jobs.set(task.id, {
            id: task.id,
            ...(task.title ? { command: task.title } : {}),
            ...(task.log ? { log: task.log } : {}),
            provenance: 'observed',
            extractor: 'receipt:messages',
            status: task.finished ? 'completed' : 'unknown',
            evidence: task.finished ? ['provider 有完成回执'] : ['provider 记录了任务，但没有完成回执'],
        });
    }
    for (const event of session.turns) {
        const command = analyzableCommand(event);
        if (!command || !BACKGROUND.test(command))
            continue;
        const segment = command.split(/[\n;]|&&/).find((part) => BACKGROUND.test(part)) ?? command;
        const log = LOG_PATH.exec(segment)?.[1] ?? LOG_PATH.exec(command)?.[1];
        const id = log ?? `event-${event.index}`;
        if (jobs.has(id))
            continue;
        const host = SSH_HOST.exec(command)?.[1];
        jobs.set(id, {
            id,
            command: oneLine(segment, 200),
            ...(log ? { log } : {}),
            ...(host ? { host } : {}),
            ...(event.timestamp ? { startedAt: event.timestamp } : {}),
            discoveredFrom: event.index,
            provenance: 'derived',
            extractor: 'shell:background-launch',
            // No receipt, no claim: we only saw it start.
            status: 'unknown',
            evidence: [`事件 #${event.index} 启动了后台进程，会话内未见结束证据`],
        });
    }
    // A pid printed back by the shell is the only in-band proof a job existed.
    for (const event of session.turns) {
        if (event.kind !== 'tool_result')
            continue;
        const pid = PID_ECHO.exec(event.toolResult ?? '')?.[1];
        if (!pid)
            continue;
        const nearest = [...jobs.values()].find((job) => job.discoveredFrom !== undefined && Math.abs(job.discoveredFrom - event.index) <= 2 && !job.pid);
        if (nearest) {
            nearest.pid = pid;
            nearest.evidence.push(`结果里回显了 pid ${pid}`);
        }
    }
    return [...jobs.values()];
}
export function jobCounts(jobs) {
    const counts = { completed: 0, failed: 0, running: 0, unknown: 0 };
    for (const job of jobs)
        counts[job.status]++;
    return counts;
}
function groupOf(fullPath, host, workspace) {
    if (LOG_FILE.test(fullPath) || TEMP_DIR.test(fullPath))
        return 'log';
    if (host)
        return 'runtime';
    return workspace && isInside(workspace, fullPath) ? 'project' : 'runtime';
}
/** Every file the session wrote, bucketed by what kind of file it is. */
export function fileLedger(session) {
    const toTurn = turnOf(session);
    const workspace = session.ref.workspace;
    const records = new Map();
    for (const event of session.turns) {
        for (const write of fileWrites(event)) {
            const filePath = write.host ? write.path : resolveWritePath(write, workspace);
            const key = `${write.host ?? ''}|${filePath}`;
            if (records.has(key))
                continue;
            records.set(key, {
                path: filePath,
                ...(write.host ? { host: write.host } : {}),
                operation: write.extractor.split(':').pop() ?? write.extractor,
                turn: toTurn(event.index),
                eventIndex: event.index,
                ...(event.timestamp ? { timestamp: event.timestamp } : {}),
                provenance: write.provenance,
                extractor: write.extractor,
                group: groupOf(filePath, write.host, workspace),
            });
        }
    }
    for (const change of session.stats.fileChanges) {
        const key = `|${change.path}`;
        if (records.has(key))
            continue;
        records.set(key, {
            path: change.path,
            operation: change.change,
            turn: 0,
            eventIndex: -1,
            provenance: 'observed',
            extractor: 'item:FileChange',
            group: groupOf(change.path, undefined, workspace),
        });
    }
    return [...records.values()];
}
/** Display helper shared by the CLI: workspace-relative when possible. */
export function displayPath(record, workspace) {
    if (record.host)
        return `${record.host}:${record.path}`;
    return workspace && isInside(workspace, record.path) ? path.relative(workspace, record.path) : record.path;
}
const CLOSED_TODO = new Set(['done', 'completed', 'cancelled', 'canceled', 'skipped']);
function normalizeTodoStatus(raw) {
    const value = typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : 'pending';
    return value === 'completed' ? 'done' : value;
}
function todoItemsFrom(raw) {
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
        items.push({ title, status: normalizeTodoStatus(record.status) });
    }
    return items;
}
function extractToolTodoSnapshot(event) {
    if (event.kind !== 'tool_call' || !event.toolArgs)
        return undefined;
    const name = (event.toolName ?? '').toLowerCase();
    if (name === 'update_steps') {
        const items = todoItemsFrom(event.toolArgs.steps);
        return items.length ? items : undefined;
    }
    if (name === 'todowrite' || name === 'todo_write') {
        const items = todoItemsFrom(event.toolArgs.todos);
        return items.length ? items : undefined;
    }
    if (name === 'update_plan') {
        const items = todoItemsFrom(event.toolArgs.plan);
        return items.length ? items : undefined;
    }
    return undefined;
}
const SEQ_NATIVE_ID = /^seq:(\d+)$/;
/**
 * Enriches provider-native timeline data (DSH `plugin:timeline/tree` and `plugin:timeline/report`)
 * with non-redundant `effectiveReports` (top-level rollups + uncovered tail reports) and
 * last-mile gap counts for events/turns occurring after the latest report's `contextSeq`.
 */
export function sessionTimeline(session, summaries) {
    const raw = session.stats.timeline;
    if (!raw || (!raw.trees.length && !raw.reports.length))
        return undefined;
    const coveredIds = new Set();
    for (const report of raw.reports) {
        for (const childId of report.children)
            coveredIds.add(childId);
    }
    const effectiveReports = raw.reports
        .filter((report) => !coveredIds.has(report.id))
        .sort((a, b) => {
        const ta = a.end ?? a.start ?? '';
        const tb = b.end ?? b.start ?? '';
        if (ta !== tb)
            return ta.localeCompare(tb);
        return (a.contextSeq ?? a.seq ?? 0) - (b.contextSeq ?? b.seq ?? 0);
    });
    let latestReportSeq;
    for (const report of effectiveReports) {
        const seq = report.contextSeq ?? report.seq;
        if (seq !== undefined && (latestReportSeq === undefined || seq > latestReportSeq)) {
            latestReportSeq = seq;
        }
    }
    let tailEventsAfterReport;
    let tailTurnsAfterReport;
    if (latestReportSeq !== undefined && session.turns.length) {
        let firstTailIdx = -1;
        for (let i = 0; i < session.turns.length; i++) {
            const nativeId = session.turns[i]?.source?.nativeId;
            const match = nativeId ? SEQ_NATIVE_ID.exec(nativeId) : undefined;
            if (match && Number(match[1]) > latestReportSeq) {
                firstTailIdx = i;
                break;
            }
        }
        if (firstTailIdx >= 0) {
            tailEventsAfterReport = session.turns.length - firstTailIdx;
            const turnList = summaries ?? summarizeTurns(session);
            const tailTurns = turnList.filter((turn) => turn.events[1] >= firstTailIdx).length;
            if (tailTurns > 0)
                tailTurnsAfterReport = tailTurns;
        }
    }
    return {
        ...raw,
        ...(effectiveReports.length ? { effectiveReports } : {}),
        ...(latestReportSeq !== undefined ? { latestReportSeq } : {}),
        ...(tailEventsAfterReport !== undefined ? { tailEventsAfterReport } : {}),
        ...(tailTurnsAfterReport !== undefined ? { tailTurnsAfterReport } : {}),
    };
}
/**
 * Deterministic session-wide todo/step milestone trajectory across providers
 * (DSH Timeline `plugin:timeline/tree` when present; otherwise DSH ACP `update_steps`,
 * native DSH `todo/write`, Claude `TodoWrite`, Codex `update_plan`).
 * Deduplicates mirrored `todo/write` + `update_steps` snapshots within the same turn.
 */
export function todoTrajectory(session) {
    const toTurn = turnOf(session);
    // DSH official Timeline replaces legacy todo: when timeline trees exist, project them directly.
    const timeline = session.stats.timeline;
    const timelineTrees = timeline?.trees.filter((tree) => tree.tasks.length > 0) ?? [];
    if (timeline && timelineTrees.length) {
        const latestTreeId = timeline.latestTreeId ?? timelineTrees.at(-1).id;
        const items = [];
        for (const tree of timelineTrees) {
            const inLatest = tree.id === latestTreeId;
            for (const task of tree.tasks) {
                const firstEventIndex = task.firstEventIndex ?? tree.eventIndex;
                const lastEventIndex = task.lastEventIndex ?? tree.eventIndex;
                const firstTurn = firstEventIndex !== undefined ? toTurn(firstEventIndex) || undefined : undefined;
                const lastTurn = lastEventIndex !== undefined ? toTurn(lastEventIndex) || undefined : undefined;
                items.push({
                    title: task.title,
                    status: task.status,
                    ...(firstTurn !== undefined ? { firstTurn } : {}),
                    ...(firstEventIndex !== undefined ? { firstEventIndex } : {}),
                    ...(task.firstSeenAt ?? task.createdAt ? { firstSeenAt: task.firstSeenAt ?? task.createdAt } : {}),
                    ...(lastTurn !== undefined ? { lastTurn } : {}),
                    ...(lastEventIndex !== undefined ? { lastEventIndex } : {}),
                    ...(task.lastUpdatedAt ?? task.updatedAt ? { lastUpdatedAt: task.lastUpdatedAt ?? task.updatedAt } : {}),
                    transitions: task.transitions?.length ? [...task.transitions] : [task.status],
                    inLatest,
                    ...(task.note ? { note: task.note } : {}),
                    treeId: tree.id,
                    treeTitle: tree.title,
                });
            }
        }
        const counts = { done: 0, in_progress: 0, pending: 0, skipped: 0, failed: 0, other: 0 };
        for (const item of items) {
            if (item.status === 'done')
                counts.done += 1;
            else if (item.status === 'in_progress')
                counts.in_progress += 1;
            else if (item.status === 'pending')
                counts.pending += 1;
            else if (item.status === 'skipped')
                counts.skipped += 1;
            else if (item.status === 'failed')
                counts.failed += 1;
            else
                counts.other += 1;
        }
        const events = timeline.treeEvents ?? {
            snapshots: timelineTrees.length,
            created: items.length,
            updated: 0,
            closed: items.filter((item) => CLOSED_TODO.has(item.status)).length,
        };
        return {
            source: 'timeline/tree',
            total: items.length,
            counts,
            events,
            items,
        };
    }
    const toolSnaps = [];
    const toolTurns = new Set();
    for (const event of session.turns) {
        const items = extractToolTodoSnapshot(event);
        if (!items)
            continue;
        const turn = toTurn(event.index) || undefined;
        if (turn !== undefined)
            toolTurns.add(turn);
        toolSnaps.push({
            items,
            ...(turn !== undefined ? { turn } : {}),
            eventIndex: event.index,
            ...(event.timestamp ? { timestamp: event.timestamp } : {}),
        });
    }
    const nativeSnaps = [];
    const providerSnaps = session.stats.stepSnapshots?.length
        ? session.stats.stepSnapshots
        : (session.stats.steps?.items.length ? [session.stats.steps] : []);
    for (const snap of providerSnaps) {
        const items = todoItemsFrom(snap.items);
        if (!items.length)
            continue;
        const turn = snap.turn ?? (snap.eventIndex !== undefined ? toTurn(snap.eventIndex) || undefined : undefined);
        // Avoid replaying DSH's mirrored `todo/write` when the same turn already has `update_steps`.
        if (turn !== undefined && toolTurns.has(turn))
            continue;
        nativeSnaps.push({
            items,
            ...(turn !== undefined ? { turn } : {}),
            ...(snap.eventIndex !== undefined ? { eventIndex: snap.eventIndex } : {}),
            ...(snap.timestamp ? { timestamp: snap.timestamp } : {}),
        });
    }
    const combined = [...toolSnaps, ...nativeSnaps].sort((a, b) => {
        const ai = a.eventIndex ?? Number.MAX_SAFE_INTEGER;
        const bi = b.eventIndex ?? Number.MAX_SAFE_INTEGER;
        if (ai !== bi)
            return ai - bi;
        return Date.parse(a.timestamp ?? '') - Date.parse(b.timestamp ?? '');
    });
    if (!combined.length)
        return undefined;
    const byTitle = new Map();
    let prevState = new Map();
    let prevKey;
    let snapshots = 0;
    let created = 0;
    let updated = 0;
    let closed = 0;
    let latestTitles = new Set();
    for (const snap of combined) {
        const key = JSON.stringify(snap.items);
        if (key === prevKey)
            continue;
        prevKey = key;
        snapshots += 1;
        const nextState = new Map();
        const currentTitles = new Set();
        for (const item of snap.items) {
            currentTitles.add(item.title);
            nextState.set(item.title, item.status);
            const existing = byTitle.get(item.title);
            if (!existing) {
                byTitle.set(item.title, {
                    title: item.title,
                    status: item.status,
                    ...(snap.turn !== undefined ? { firstTurn: snap.turn, lastTurn: snap.turn } : {}),
                    ...(snap.eventIndex !== undefined ? { firstEventIndex: snap.eventIndex, lastEventIndex: snap.eventIndex } : {}),
                    ...(snap.timestamp ? { firstSeenAt: snap.timestamp, lastUpdatedAt: snap.timestamp } : {}),
                    transitions: [item.status],
                    inLatest: false,
                });
            }
            else if (existing.status !== item.status) {
                existing.status = item.status;
                if (existing.transitions.at(-1) !== item.status)
                    existing.transitions.push(item.status);
                if (snap.turn !== undefined)
                    existing.lastTurn = snap.turn;
                if (snap.eventIndex !== undefined)
                    existing.lastEventIndex = snap.eventIndex;
                if (snap.timestamp)
                    existing.lastUpdatedAt = snap.timestamp;
            }
        }
        for (const [title, status] of nextState) {
            if (!prevState.has(title)) {
                created += 1;
                if (CLOSED_TODO.has(status))
                    closed += 1;
            }
            else {
                const oldStatus = prevState.get(title);
                if (oldStatus !== status) {
                    if (!CLOSED_TODO.has(oldStatus) && CLOSED_TODO.has(status))
                        closed += 1;
                    else
                        updated += 1;
                }
            }
        }
        for (const [title, oldStatus] of prevState) {
            if (!nextState.has(title) && !CLOSED_TODO.has(oldStatus))
                closed += 1;
        }
        prevState = nextState;
        latestTitles = currentTitles;
    }
    const items = [...byTitle.values()].map((item) => ({
        ...item,
        inLatest: latestTitles.has(item.title),
    }));
    const counts = { done: 0, in_progress: 0, pending: 0, skipped: 0, failed: 0, other: 0 };
    for (const item of items) {
        if (item.status === 'done')
            counts.done += 1;
        else if (item.status === 'in_progress')
            counts.in_progress += 1;
        else if (item.status === 'pending')
            counts.pending += 1;
        else if (item.status === 'skipped')
            counts.skipped += 1;
        else if (item.status === 'failed')
            counts.failed += 1;
        else
            counts.other += 1;
    }
    return {
        total: items.length,
        counts,
        events: { snapshots, created, updated, closed },
        items,
    };
}
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
function firstString(obj, ...keys) {
    if (!obj)
        return undefined;
    for (const key of keys) {
        const value = obj[key];
        if (typeof value === 'string' && value.trim())
            return value.trim();
    }
    return undefined;
}
function parseJsonObject(text) {
    if (!text)
        return undefined;
    const trimmed = text.trim();
    if (!trimmed.startsWith('{'))
        return undefined;
    try {
        return asRecord(JSON.parse(trimmed));
    }
    catch {
        return undefined;
    }
}
function extractResultField(text, key) {
    const parsed = parseJsonObject(text);
    const direct = firstString(parsed, key);
    if (direct)
        return direct;
    const receipt = asRecord(parsed?.receipt);
    const nested = firstString(receipt, key);
    if (nested)
        return nested;
    if (!text)
        return undefined;
    const regex = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`);
    return regex.exec(text)?.[1];
}
function unwrapDreamMateCall(event) {
    if (event.kind !== 'tool_call' || !event.toolName)
        return undefined;
    const args = asRecord(event.toolArgs) ?? {};
    const lower = event.toolName.toLowerCase();
    if (lower === 'dreammate_invoke' || lower.endsWith('_dreammate_invoke')) {
        const method = firstString(args, 'method', 'capability');
        const params = asRecord(args.params) ?? args;
        return { tool: event.toolName, ...(method ? { method } : {}), params };
    }
    return { tool: event.toolName, params: args };
}
const DELEGATION_METHOD_RE = /(?:^|\.)(?:a2a_task_dispatch|execution_submit)$/i;
const DELEGATION_TOOL_RE = /^(?:(?:mcp_[^_]+_)?(?:a2a_task_dispatch|execution_submit)|invoke_subagent|task|agent)$/i;
const MESSAGE_METHOD_RE = /(?:^|\.)(?:conversation_send|conversation_reply|a2a_session_message_send)$/i;
const MESSAGE_TOOL_RE = /(?:^|_)(?:conversation_send|conversation_reply|a2a_session_message_send)$/i;
/** Observed outbound task delegations and subagent dispatches (facts only; never infers remote outcomes). */
export function delegationLedger(session) {
    const toTurn = turnOf(session);
    const records = [];
    for (const event of session.turns) {
        const call = unwrapDreamMateCall(event);
        if (!call)
            continue;
        const matched = call.method
            ? DELEGATION_METHOD_RE.test(call.method)
            : DELEGATION_TOOL_RE.test(call.tool);
        if (!matched)
            continue;
        const params = call.params;
        const title = firstString(params, 'title', 'Role', 'description', 'toolSummary');
        const purpose = firstString(params, 'purpose', 'subagent_type', 'TypeName');
        const roleId = firstString(params, 'roleId', 'Role');
        const targetId = firstString(params, 'targetId', 'TypeName');
        const results = toolResults(session.turns, event);
        const result = results.at(-1);
        const jobId = extractResultField(result?.toolResult, 'jobId')
            ?? extractResultField(result?.toolResult, 'conversationId');
        const ok = result ? result.isError !== true : undefined;
        records.push({
            tool: call.tool,
            ...(call.method ? { method: call.method } : {}),
            ...(title ? { title: oneLine(title, 160) } : {}),
            ...(purpose ? { purpose: oneLine(purpose, 80) } : {}),
            ...(roleId ? { roleId } : {}),
            ...(targetId ? { targetId } : {}),
            ...(jobId ? { jobId } : {}),
            ...(ok !== undefined ? { ok } : {}),
            turn: toTurn(event.index),
            eventIndex: event.index,
            ...(event.callId ? { callId: event.callId } : {}),
            ...(event.timestamp ? { timestamp: event.timestamp } : {}),
        });
    }
    return records;
}
/** Observed outbound cross-session messages and replies recorded in this session. */
export function messageLedger(session) {
    const toTurn = turnOf(session);
    const records = [];
    for (const event of session.turns) {
        const call = unwrapDreamMateCall(event);
        if (!call)
            continue;
        const matched = call.method
            ? MESSAGE_METHOD_RE.test(call.method)
            : MESSAGE_TOOL_RE.test(call.tool);
        if (!matched)
            continue;
        const params = call.params;
        const results = toolResults(session.turns, event);
        const result = results.at(-1);
        const toSessionId = firstString(params, 'toSessionId')
            ?? extractResultField(result?.toolResult, 'toSessionId');
        const replyToMessageId = firstString(params, 'replyToMessageId');
        const summaryRaw = firstString(params, 'summary') ?? firstString(params, 'text');
        const summary = summaryRaw ? oneLine(summaryRaw, 160) : undefined;
        const expectsReply = typeof params.expectsReply === 'boolean' ? params.expectsReply : undefined;
        const messageId = extractResultField(result?.toolResult, 'messageId');
        const ok = result ? result.isError !== true : undefined;
        records.push({
            tool: call.method ?? call.tool,
            direction: 'sent',
            ...(toSessionId ? { toSessionId } : {}),
            ...(replyToMessageId ? { replyToMessageId } : {}),
            ...(summary ? { summary } : {}),
            ...(expectsReply !== undefined ? { expectsReply } : {}),
            ...(messageId ? { messageId } : {}),
            ...(ok !== undefined ? { ok } : {}),
            turn: toTurn(event.index),
            eventIndex: event.index,
            ...(event.callId ? { callId: event.callId } : {}),
            ...(event.timestamp ? { timestamp: event.timestamp } : {}),
        });
    }
    return records;
}
