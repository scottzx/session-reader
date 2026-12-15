/**
 * Zero-content, read-only session telemetry APIs for in-process consumers
 * (such as the 1ACP gateway).
 *
 * Hard invariants:
 * - Never return prompt/assistant text, tool arguments/results, file paths
 *   inside transcripts, todo item text, or credentials.
 * - Never spawn child processes (worktree resolution uses pure `fs`).
 * - Never touch or write SQLite indexes.
 * - Validate `sessionId` strictly, reject symlinks and root escapes, and
 *   enforce bounded file/decompression/frame limits with true in-memory LRU
 *   caches invalidated by `(realPath, mtimeMs, size, maxBytes)`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { dshPaths, normalizeDshId } from './dsh/archive.js';
import { antigravityAdapter } from './parsers/antigravity.js';
import { grokAdapter } from './parsers/grok.js';
import { summarizeTurns } from './turns.js';
import { readJsonl } from './util/jsonl.js';
import { canonicalizePath, expandHome, isInside, sessionHome } from './util/paths.js';
import { FileTooLargeError, readZstdJsonl } from './util/zstd.js';
export const DEFAULT_METADATA_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_TURNS_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_TURNS = 2000;
export const DEFAULT_MAX_FRAMES = 200_000;
const METADATA_LRU_LIMIT = 1024;
const TURNS_LRU_LIMIT = 128;
const DIR_INDEX_TTL_MS = 5_000;
const DIR_INDEX_MAX_ROOTS = 16;
const WORKSPACE_CACHE_LIMIT = 512;
const WORKSPACE_CACHE_TTL_MS = 30_000;
const KNOWN_PROVIDERS = new Set(['dsh', 'claude', 'codex', 'antigravity', 'grok']);
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_REASON_RE = /^[a-z0-9_-]{1,32}$/i;
const DSH_TRANSCRIPT_RE = /^session\.v(\d+)\.jsonl(?:\.zstd)?$/;
const DSH_SUPPORTED_VERSIONS = new Set([2, 4]);
const CLOSED_TODO_STATUSES = new Set(['completed', 'done', 'cancelled', 'canceled']);
/* ---------- Bounded true-LRU cache ---------- */
class LruCache {
    limit;
    map = new Map();
    constructor(limit) {
        this.limit = limit;
    }
    has(key) {
        return this.map.has(key);
    }
    get(key) {
        const value = this.map.get(key);
        if (value === undefined)
            return undefined;
        this.map.delete(key);
        this.map.set(key, value);
        return value;
    }
    set(key, value) {
        if (this.map.has(key))
            this.map.delete(key);
        this.map.set(key, value);
        if (this.map.size > this.limit) {
            const oldest = this.map.keys().next().value;
            if (oldest !== undefined)
                this.map.delete(oldest);
        }
    }
    delete(key) {
        this.map.delete(key);
    }
    clear() {
        this.map.clear();
    }
}
const metadataLru = new LruCache(METADATA_LRU_LIMIT);
const turnsLru = new LruCache(TURNS_LRU_LIMIT);
const dirIndexCache = new LruCache(DIR_INDEX_MAX_ROOTS);
const workspaceCache = new LruCache(WORKSPACE_CACHE_LIMIT);
/** Clear all in-memory telemetry caches (mainly for isolated tests). */
export function resetTelemetryCache() {
    metadataLru.clear();
    turnsLru.clear();
    dirIndexCache.clear();
    workspaceCache.clear();
}
/* ---------- Sanitizers & ID parsing ---------- */
function emptySummary() {
    return {
        totalTurns: 0,
        totalSteps: 0,
        totalToolCalls: 0,
        totalTodoCreated: 0,
        totalTodoUpdated: 0,
        totalTodoClosed: 0,
        totalTokens: 0,
    };
}
function summarizeMetrics(turns) {
    const summary = emptySummary();
    summary.totalTurns = turns.length;
    let durationSum = 0;
    let hasDuration = false;
    for (const turn of turns) {
        summary.totalSteps += turn.steps;
        summary.totalToolCalls += turn.toolCalls;
        summary.totalTodoCreated += turn.todoCreated;
        summary.totalTodoUpdated += turn.todoUpdated;
        summary.totalTodoClosed += turn.todoClosed;
        summary.totalTokens += turn.inputTokens + turn.outputTokens;
        if (turn.durationMs !== undefined) {
            durationSum += turn.durationMs;
            hasDuration = true;
        }
    }
    if (hasDuration)
        summary.totalDurationMs = durationSum;
    return summary;
}
function sanitizeTitle(raw) {
    if (typeof raw !== 'string')
        return undefined;
    const cleaned = raw
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim();
    if (!cleaned)
        return undefined;
    return [...cleaned].slice(0, 160).join('');
}
function sanitizeReason(raw) {
    if (typeof raw !== 'string')
        return undefined;
    const trimmed = raw.trim();
    return SAFE_REASON_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}
function stamp(time) {
    if (typeof time === 'number' && Number.isFinite(time) && time > 0) {
        return new Date(time).toISOString();
    }
    if (typeof time === 'string' && time.trim()) {
        const parsed = Date.parse(time);
        if (!Number.isNaN(parsed))
            return new Date(parsed).toISOString();
    }
    return undefined;
}
function parseSessionQuery(sessionId, explicitProvider) {
    if (typeof sessionId !== 'string')
        return undefined;
    const trimmed = sessionId.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
        return undefined;
    }
    let provider;
    if (explicitProvider !== undefined) {
        const lower = explicitProvider.trim().toLowerCase();
        if (!KNOWN_PROVIDERS.has(lower))
            return undefined;
        provider = lower;
    }
    let id = trimmed;
    const colon = trimmed.indexOf(':');
    if (colon > 0) {
        const prefix = trimmed.slice(0, colon).toLowerCase();
        if (!KNOWN_PROVIDERS.has(prefix))
            return undefined;
        if (provider && provider !== prefix)
            return undefined;
        provider = prefix;
        id = trimmed.slice(colon + 1);
    }
    if (!SAFE_ID_RE.test(id) || id.includes('..'))
        return undefined;
    return {
        rawSessionId: trimmed,
        provider,
        id,
        normalizedId: normalizeDshId(id).toLowerCase(),
    };
}
function normalizePositiveInt(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}
function scopeKeyOf(opts) {
    const dir = opts?.sessionsDirectory ? path.resolve(expandHome(opts.sessionsDirectory)) : '';
    const provider = opts?.provider ? opts.provider.trim().toLowerCase() : '';
    return `${provider}|${dir}`;
}
function metadataCacheKey(query, opts) {
    const maxBytes = normalizePositiveInt(opts?.maxBytes, DEFAULT_METADATA_MAX_BYTES);
    return `${scopeKeyOf(opts)}|${query.provider ?? ''}|${query.normalizedId}|${maxBytes}`;
}
function turnsCacheKey(query, opts) {
    const maxBytes = normalizePositiveInt(opts?.maxBytes, DEFAULT_TURNS_MAX_BYTES);
    const maxTurns = normalizePositiveInt(opts?.maxTurns, DEFAULT_MAX_TURNS);
    return `${scopeKeyOf(opts)}|${query.provider ?? ''}|${query.normalizedId}|${maxBytes}|${maxTurns}`;
}
/* ---------- Pure-FS zero-subprocess worktree resolution ---------- */
async function resolveCanonicalWorkspaceFs(cwd) {
    const canonicalCwd = canonicalizePath(cwd);
    const cached = workspaceCache.get(canonicalCwd);
    if (cached && cached.expiresAt > Date.now()) {
        return {
            workspacePath: cached.workspacePath,
            workspaceLabel: cached.workspaceLabel,
            isWorktree: cached.isWorktree,
        };
    }
    let workspacePath = canonicalCwd;
    let isWorktree = false;
    let current = canonicalCwd;
    for (let depth = 0; depth < 32; depth++) {
        const dotGit = path.join(current, '.git');
        const stat = await fs.lstat(dotGit).catch(() => undefined);
        if (stat) {
            if (stat.isDirectory()) {
                workspacePath = canonicalizePath(current);
                isWorktree = false;
            }
            else if (stat.isFile()) {
                const text = await fs.readFile(dotGit, 'utf8').catch(() => '');
                const match = /^gitdir:\s*(.+)$/m.exec(text);
                if (match) {
                    const gitDir = path.resolve(current, match[1].trim());
                    const commonRaw = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => '');
                    if (commonRaw.trim()) {
                        const commonDir = path.resolve(gitDir, commonRaw.trim());
                        if (path.basename(commonDir) === '.git') {
                            const mainRoot = canonicalizePath(path.dirname(commonDir));
                            workspacePath = mainRoot;
                            isWorktree = mainRoot !== canonicalizePath(current);
                        }
                        else {
                            workspacePath = canonicalizePath(current);
                        }
                    }
                    else {
                        workspacePath = canonicalizePath(current);
                    }
                }
            }
            break;
        }
        const parent = path.dirname(current);
        if (parent === current)
            break;
        current = parent;
    }
    const workspaceLabel = path.basename(workspacePath) || workspacePath;
    workspaceCache.set(canonicalCwd, {
        workspacePath,
        workspaceLabel,
        isWorktree,
        expiresAt: Date.now() + WORKSPACE_CACHE_TTL_MS,
    });
    return { workspacePath, workspaceLabel, isWorktree };
}
/* ---------- Todo snapshot diff (100% pure in-memory) ---------- */
/**
 * Pure in-memory diff of a todo snapshot against the previous baseline.
 *
 * Temporary keys exist only in `prev` during one session parse and are never
 * persisted, returned, or logged. Non-array inputs are ignored without
 * mutating `prev`.
 */
export function diffTodoSnapshot(prev, todos) {
    if (!Array.isArray(todos))
        return undefined;
    const occ = new Map();
    const next = new Map();
    for (let i = 0; i < todos.length; i++) {
        const item = todos[i];
        if (!item || typeof item !== 'object' || Array.isArray(item))
            continue;
        const record = item;
        const rawId = typeof record.id === 'string' ? record.id.trim() : '';
        const rawContent = typeof record.content === 'string'
            ? record.content.trim()
            : (typeof record.step === 'string'
                ? record.step.trim()
                : (typeof record.title === 'string' ? record.title.trim() : ''));
        const base = rawId ? `id:${rawId}` : (rawContent ? `c:${rawContent}` : `idx:${i}`);
        const seen = occ.get(base) ?? 0;
        occ.set(base, seen + 1);
        const key = seen === 0 ? base : `${base}#${seen}`;
        const rawStatus = typeof record.status === 'string' && record.status.trim()
            ? record.status.trim().toLowerCase()
            : 'pending';
        next.set(key, rawStatus);
    }
    let created = 0;
    let updated = 0;
    let closed = 0;
    for (const [key, status] of next) {
        if (!prev.has(key)) {
            created += 1;
            if (CLOSED_TODO_STATUSES.has(status))
                closed += 1;
        }
        else {
            const oldStatus = prev.get(key);
            if (oldStatus !== status) {
                if (!CLOSED_TODO_STATUSES.has(oldStatus) && CLOSED_TODO_STATUSES.has(status)) {
                    closed += 1;
                }
                else {
                    updated += 1;
                }
            }
        }
    }
    for (const [key, oldStatus] of prev) {
        if (!next.has(key) && !CLOSED_TODO_STATUSES.has(oldStatus)) {
            closed += 1;
        }
    }
    prev.clear();
    for (const [key, status] of next)
        prev.set(key, status);
    return { created, updated, closed };
}
async function safeVerifyFile(rootReal, file) {
    const lstat = await fs.lstat(file).catch(() => undefined);
    if (!lstat || !lstat.isFile() || lstat.isSymbolicLink())
        return undefined;
    const realPath = await fs.realpath(file).catch(() => undefined);
    if (!realPath || !isInside(rootReal, realPath))
        return undefined;
    return { realPath, mtimeMs: lstat.mtimeMs, size: lstat.size };
}
async function safeDshTranscriptInDir(rootReal, dir) {
    const lstat = await fs.lstat(dir).catch(() => undefined);
    if (!lstat || !lstat.isDirectory() || lstat.isSymbolicLink())
        return undefined;
    const dirReal = await fs.realpath(dir).catch(() => undefined);
    if (!dirReal || !isInside(rootReal, dirReal))
        return undefined;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const candidates = entries
        .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && DSH_TRANSCRIPT_RE.test(entry.name))
        .sort((a, b) => Number(DSH_TRANSCRIPT_RE.exec(b.name)[1]) - Number(DSH_TRANSCRIPT_RE.exec(a.name)[1]) || a.name.localeCompare(b.name));
    for (const entry of candidates) {
        const version = Number(DSH_TRANSCRIPT_RE.exec(entry.name)[1]);
        if (!DSH_SUPPORTED_VERSIONS.has(version))
            continue;
        const full = path.join(dir, entry.name);
        if (await safeVerifyFile(rootReal, full))
            return full;
    }
    return undefined;
}
async function scanDshRootIndex(root) {
    const rootReal = await fs.realpath(root).catch(() => undefined);
    if (!rootReal)
        return undefined;
    const rootStat = await fs.lstat(root).catch(() => undefined);
    if (!rootStat || !rootStat.isDirectory())
        return undefined;
    const byKey = new Map();
    const registerDir = async (dirName, fullDir) => {
        const file = await safeDshTranscriptInDir(rootReal, fullDir);
        if (!file)
            return;
        const exact = dirName.toLowerCase();
        const bare = normalizeDshId(dirName).toLowerCase();
        if (!byKey.has(exact))
            byKey.set(exact, file);
        if (!byKey.has(bare))
            byKey.set(bare, file);
    };
    const level1 = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of level1) {
        if (entry.isSymbolicLink() || !entry.isDirectory())
            continue;
        const p1 = path.join(root, entry.name);
        // Support both `<root>/<sessionDir>/session.v*.jsonl*` and `<root>/<slug>/<sessionDir>/...`
        const direct = await safeDshTranscriptInDir(rootReal, p1);
        if (direct) {
            const exact = entry.name.toLowerCase();
            const bare = normalizeDshId(entry.name).toLowerCase();
            if (!byKey.has(exact))
                byKey.set(exact, direct);
            if (!byKey.has(bare))
                byKey.set(bare, direct);
            continue;
        }
        const level2 = await fs.readdir(p1, { withFileTypes: true }).catch(() => []);
        for (const child of level2) {
            if (child.isSymbolicLink() || !child.isDirectory())
                continue;
            await registerDir(child.name, path.join(p1, child.name));
        }
    }
    const entry = { expiresAt: Date.now() + DIR_INDEX_TTL_MS, rootReal, byKey };
    dirIndexCache.set(rootReal, entry);
    return entry;
}
async function locateInDshRoot(root, query) {
    const rootReal = await fs.realpath(root).catch(() => undefined);
    if (!rootReal)
        return undefined;
    let index = dirIndexCache.get(rootReal);
    const keys = [query.id.toLowerCase(), query.normalizedId];
    let file;
    if (index && index.expiresAt > Date.now()) {
        for (const key of keys) {
            file = index.byKey.get(key);
            if (file)
                break;
        }
    }
    if (!file) {
        index = await scanDshRootIndex(root);
        if (!index)
            return undefined;
        for (const key of keys) {
            file = index.byKey.get(key);
            if (file)
                break;
        }
    }
    if (!file || !index)
        return undefined;
    const verified = await safeVerifyFile(index.rootReal, file);
    if (!verified) {
        // Re-scan once in case the file migrated (e.g. v2 → v4) or disappeared.
        index = await scanDshRootIndex(root);
        if (!index)
            return undefined;
        file = keys.map((k) => index.byKey.get(k)).find(Boolean);
        if (!file)
            return undefined;
        const retried = await safeVerifyFile(index.rootReal, file);
        if (!retried)
            return undefined;
        return { provider: 'dsh', file, ...retried, nativeId: query.normalizedId };
    }
    return { provider: 'dsh', file, ...verified, nativeId: query.normalizedId };
}
const OTHER_ADAPTERS = [
    antigravityAdapter,
    grokAdapter,
];
function providerRootFor(provider) {
    const home = sessionHome();
    switch (provider) {
        case 'claude': return path.join(home, '.claude');
        case 'codex': return path.join(home, '.codex');
        case 'antigravity': return path.join(home, '.gemini');
        case 'grok': return path.join(home, '.grok');
        default: return undefined;
    }
}
async function locateInClaudeRoot(query) {
    const root = path.join(sessionHome(), '.claude', 'projects');
    const rootReal = await fs.realpath(root).catch(() => undefined);
    if (!rootReal)
        return undefined;
    const targets = new Set([`${query.id.toLowerCase()}.jsonl`, `${query.normalizedId}.jsonl`]);
    const projects = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const project of projects) {
        if (project.isSymbolicLink() || !project.isDirectory())
            continue;
        const pDir = path.join(root, project.name);
        const files = await fs.readdir(pDir, { withFileTypes: true }).catch(() => []);
        for (const file of files) {
            if (file.isSymbolicLink() || !file.isFile())
                continue;
            if (!targets.has(file.name.toLowerCase()))
                continue;
            const full = path.join(pDir, file.name);
            const verified = await safeVerifyFile(rootReal, full);
            if (verified)
                return { provider: 'claude', file: full, ...verified, nativeId: file.name.slice(0, -'.jsonl'.length) };
        }
    }
    return undefined;
}
async function locateInCodexRoot(query) {
    const root = path.join(sessionHome(), '.codex', 'sessions');
    const rootReal = await fs.realpath(root).catch(() => undefined);
    if (!rootReal)
        return undefined;
    const wantA = query.id.toLowerCase();
    const wantB = query.normalizedId;
    const walk = async (dir, depth) => {
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            if (entry.isSymbolicLink())
                continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory() && depth < 4) {
                const hit = await walk(full, depth + 1);
                if (hit)
                    return hit;
            }
            else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                const lower = entry.name.toLowerCase();
                if (lower === `${wantA}.jsonl` || lower === `${wantB}.jsonl` || lower.endsWith(`-${wantA}.jsonl`) || lower.endsWith(`-${wantB}.jsonl`)) {
                    const verified = await safeVerifyFile(rootReal, full);
                    if (verified)
                        return { provider: 'codex', file: full, ...verified, nativeId: query.id };
                }
            }
        }
        return undefined;
    };
    return walk(root, 0);
}
async function locateSession(query, opts) {
    // Explicit sessionsDirectory restricts lookup to that DSH root (ideal for tests & custom roots).
    if (opts?.sessionsDirectory) {
        if (query.provider && query.provider !== 'dsh')
            return undefined;
        return locateInDshRoot(path.resolve(expandHome(opts.sessionsDirectory)), query);
    }
    if (!query.provider || query.provider === 'dsh') {
        const paths = dshPaths();
        const hot = await locateInDshRoot(paths.sessionsDir, query);
        if (hot)
            return hot;
        const cold = await locateInDshRoot(paths.archiveDir, query);
        if (cold)
            return cold;
        if (query.provider === 'dsh')
            return undefined;
    }
    if (!query.provider || query.provider === 'claude') {
        const hit = await locateInClaudeRoot(query);
        if (hit)
            return hit;
        if (query.provider === 'claude')
            return undefined;
    }
    if (!query.provider || query.provider === 'codex') {
        const hit = await locateInCodexRoot(query);
        if (hit)
            return hit;
        if (query.provider === 'codex')
            return undefined;
    }
    const targets = query.provider
        ? OTHER_ADAPTERS.filter((adapter) => adapter.provider === query.provider)
        : OTHER_ADAPTERS;
    for (const adapter of targets) {
        const candidates = await adapter.listCandidates().catch(() => []);
        const match = candidates.find((c) => c.id.toLowerCase() === query.id.toLowerCase() || c.id.toLowerCase() === query.normalizedId);
        if (!match)
            continue;
        const root = providerRootFor(adapter.provider);
        const rootReal = root ? await fs.realpath(root).catch(() => undefined) : undefined;
        if (rootReal) {
            const verified = await safeVerifyFile(rootReal, match.path);
            if (!verified)
                continue;
            return { provider: adapter.provider, file: match.path, ...verified, adapter, nativeId: match.id };
        }
        const lstat = await fs.lstat(match.path).catch(() => undefined);
        if (!lstat || !lstat.isFile() || lstat.isSymbolicLink())
            continue;
        const realPath = await fs.realpath(match.path).catch(() => undefined);
        if (!realPath)
            continue;
        return { provider: adapter.provider, file: match.path, realPath, mtimeMs: lstat.mtimeMs, size: lstat.size, adapter, nativeId: match.id };
    }
    return undefined;
}
/* ---------- Bounded line reader helper ---------- */
function readBoundedLines(file, options) {
    if (file.endsWith('.zstd')) {
        return readZstdJsonl(file, {
            maxFileBytes: options.maxBytes,
            maxDecompressedBytes: options.maxBytes,
            maxFrames: options.maxFrames ?? DEFAULT_MAX_FRAMES,
            lineFilter: options.lineFilter,
        });
    }
    return readJsonl(file, {
        maxFileBytes: options.maxBytes,
        lineFilter: options.lineFilter,
    });
}
/* ---------- Provider-specific zero-content metadata parsers ---------- */
async function extractMetadata(located, sessionId, maxBytes) {
    let title;
    let cwd;
    if (located.provider === 'dsh') {
        for await (const line of readBoundedLines(located.file, {
            maxBytes,
            lineFilter: (raw) => raw.includes('"session"') || raw.includes('"session/title"'),
        })) {
            if (line.type === 'session') {
                if (typeof line.cwd === 'string' && line.cwd.trim())
                    cwd ??= canonicalizePath(line.cwd);
            }
            else if (line.type === 'session/title') {
                const data = line.data;
                const nextTitle = sanitizeTitle(data?.title);
                if (nextTitle)
                    title = nextTitle;
            }
        }
    }
    else if (located.provider === 'claude') {
        let customTitle;
        let aiTitle;
        for await (const line of readBoundedLines(located.file, {
            maxBytes,
            lineFilter: (raw) => raw.includes('"cwd"') || raw.includes('"custom-title"') || raw.includes('"ai-title"'),
        })) {
            if (!cwd && typeof line.cwd === 'string' && line.cwd.trim())
                cwd = canonicalizePath(line.cwd);
            if (line.type === 'custom-title') {
                const t = sanitizeTitle(line.customTitle);
                if (t)
                    customTitle = t;
            }
            else if (line.type === 'ai-title') {
                const t = sanitizeTitle(line.aiTitle);
                if (t)
                    aiTitle = t;
            }
        }
        title = customTitle ?? aiTitle;
    }
    else if (located.provider === 'codex') {
        for await (const line of readBoundedLines(located.file, {
            maxBytes,
            lineFilter: (raw) => raw.includes('"session_meta"'),
        })) {
            if (line.type === 'session_meta') {
                const payload = line.payload;
                if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
                    cwd = canonicalizePath(payload.cwd);
                    break;
                }
            }
        }
    }
    else if (located.adapter) {
        if (located.size > maxBytes) {
            throw new FileTooLargeError(`file size ${located.size} exceeds limit ${maxBytes}`);
        }
        const ref = await located.adapter.scanRef({
            id: located.nativeId,
            path: located.file,
            mtimeMs: located.mtimeMs,
            sizeBytes: located.size,
        });
        if (ref.workspace)
            cwd = canonicalizePath(ref.workspace);
        // Only take explicit non-prompt titles (e.g. Grok generated_title; never user prompt fallback).
        const explicit = ref.titles?.find((entry) => entry.source !== 'prompt')?.text;
        title = sanitizeTitle(explicit);
    }
    const ws = cwd ? await resolveCanonicalWorkspaceFs(cwd) : undefined;
    return {
        sessionId,
        provider: located.provider,
        ...(title ? { title } : {}),
        ...(cwd ? { cwd } : {}),
        ...(ws ? { workspacePath: ws.workspacePath, workspaceLabel: ws.workspaceLabel, isWorktree: ws.isWorktree } : {}),
    };
}
/* ---------- Provider-specific zero-content turn metric parsers ---------- */
function newTurnMetric(turnNo, nativeTurnId, startedAt) {
    return {
        turn: turnNo,
        ...(nativeTurnId ? { nativeTurnId } : {}),
        ...(startedAt ? { startedAt } : {}),
        steps: 0,
        toolCalls: 0,
        todoCreated: 0,
        todoUpdated: 0,
        todoClosed: 0,
        todoUpdates: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
    };
}
function applyTodoCounts(target, diff) {
    if (!target || !diff)
        return;
    target.todoCreated += diff.created;
    target.todoUpdated += diff.updated;
    target.todoClosed += diff.closed;
    target.todoUpdates = target.todoCreated + target.todoUpdated + target.todoClosed;
}
function numField(obj, key) {
    const val = obj?.[key];
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0;
}
async function extractDshTurns(located, sessionId, maxBytes, maxTurns) {
    let sessionTitle;
    let cwd;
    const turns = [];
    const byNativeId = new Map();
    let activeTurn;
    const prevTodos = new Map();
    const prevTimelineTrees = new Map();
    let hasTimelineTree = false;
    const countedAcpCalls = new Set();
    const countAcpToolCall = (metric, tool) => {
        if (!metric || !tool || typeof tool !== 'object')
            return;
        const callId = tool.toolCallId;
        if (typeof callId === 'string' && callId) {
            if (countedAcpCalls.has(callId))
                return;
            countedAcpCalls.add(callId);
        }
        metric.toolCalls += 1;
    };
    const targetTurn = (nativeId) => {
        if (nativeId !== undefined && nativeId !== null) {
            const hit = byNativeId.get(String(nativeId));
            if (hit)
                return hit;
        }
        return activeTurn;
    };
    for await (const line of readBoundedLines(located.file, { maxBytes })) {
        if (line.type === 'session') {
            if (typeof line.cwd === 'string' && line.cwd.trim())
                cwd ??= canonicalizePath(line.cwd);
            continue;
        }
        const ts = stamp(line.time);
        const data = (line.data && typeof line.data === 'object' ? line.data : {});
        switch (line.type) {
            case 'session/title': {
                const next = sanitizeTitle(data.title);
                if (next)
                    sessionTitle = next;
                break;
            }
            case 'turn/start': {
                const nativeId = String(data.turn ?? turns.length + 1);
                if (turns.length < maxTurns) {
                    const metric = newTurnMetric(turns.length + 1, nativeId, ts);
                    turns.push(metric);
                    byNativeId.set(nativeId, metric);
                    activeTurn = metric;
                }
                else {
                    activeTurn = undefined;
                }
                break;
            }
            case 'turn/end': {
                const nativeId = data.turn !== undefined ? String(data.turn) : undefined;
                const metric = (nativeId ? byNativeId.get(nativeId) : undefined) ?? activeTurn;
                if (metric) {
                    if (ts)
                        metric.endedAt = ts;
                    if (metric.startedAt && metric.endedAt) {
                        metric.durationMs = Math.max(0, Date.parse(metric.endedAt) - Date.parse(metric.startedAt));
                    }
                    const reasonObj = data.reason;
                    metric.reason = sanitizeReason(reasonObj?.kind) ?? 'completed';
                }
                if (activeTurn && metric === activeTurn)
                    activeTurn = undefined;
                break;
            }
            case 'step/start': {
                const metric = targetTurn(data.turn);
                if (metric)
                    metric.steps += 1;
                break;
            }
            case 'tool/call': {
                const metric = targetTurn(data.turn);
                if (metric)
                    metric.toolCalls += 1;
                break;
            }
            case 'assistant/message': {
                const metric = targetTurn(data.turn);
                const msg = data.message;
                const usage = (data.usage ?? msg?.usage);
                if (metric && usage) {
                    const input = numField(usage, 'inputTokens');
                    const cacheRead = numField(usage, 'cacheReadTokens') || numField(usage, 'cachedTokens');
                    const cacheWrite = numField(usage, 'cacheWriteTokens') || numField(usage, 'cacheCreationTokens');
                    const output = numField(usage, 'outputTokens');
                    metric.inputTokens += input + cacheRead + cacheWrite;
                    metric.outputTokens += output;
                    metric.cachedTokens += cacheRead;
                }
                if (metric && Array.isArray(msg?.content)) {
                    for (const block of msg.content) {
                        const acpTool = block?.acpTool;
                        if (acpTool?.tool)
                            countAcpToolCall(metric, acpTool.tool);
                    }
                }
                break;
            }
            case 'assistant/attempt': {
                const metric = targetTurn(data.turn);
                if (metric && Array.isArray(data.stream)) {
                    for (const item of data.stream) {
                        const tool = item?.chunk?.block?.acpTool?.tool;
                        if (tool)
                            countAcpToolCall(metric, tool);
                    }
                }
                break;
            }
            case 'todo/write': {
                // Timeline replaces legacy todo once present in the session.
                if (hasTimelineTree)
                    break;
                // Always fold into baseline even when no turn owns this event.
                const diff = diffTodoSnapshot(prevTodos, data.todos);
                applyTodoCounts(targetTurn(data.turn), diff);
                break;
            }
            case 'plugin:timeline/tree': {
                const tree = data.tree && typeof data.tree === 'object' && !Array.isArray(data.tree)
                    ? data.tree
                    : undefined;
                if (!tree || !Array.isArray(tree.tasks) || tree.tasks.length === 0)
                    break;
                hasTimelineTree = true;
                const treeId = typeof tree.id === 'string' && tree.id.trim() ? tree.id.trim() : '__default__';
                let treePrev = prevTimelineTrees.get(treeId);
                if (!treePrev) {
                    treePrev = new Map();
                    prevTimelineTrees.set(treeId, treePrev);
                }
                const diff = diffTodoSnapshot(treePrev, tree.tasks);
                applyTodoCounts(targetTurn(data.turn), diff);
                break;
            }
            default:
                break;
        }
    }
    for (const turn of turns) {
        if (!turn.reason)
            turn.reason = 'unfinished';
    }
    if (turns.length === 0) {
        return {
            sessionId,
            provider: 'dsh',
            available: false,
            reason: 'session_has_no_turns',
            ...(sessionTitle ? { sessionTitle } : {}),
            ...(cwd ? { cwd } : {}),
            turns: [],
            summary: emptySummary(),
        };
    }
    return {
        sessionId,
        provider: 'dsh',
        available: true,
        ...(sessionTitle ? { sessionTitle } : {}),
        ...(cwd ? { cwd } : {}),
        turns,
        summary: summarizeMetrics(turns),
    };
}
function isClaudeToolResultOnly(content) {
    if (!Array.isArray(content) || content.length === 0)
        return false;
    return content.every((block) => block && typeof block === 'object' && block.type === 'tool_result');
}
async function extractClaudeTurns(located, sessionId, maxBytes, maxTurns) {
    let customTitle;
    let aiTitle;
    let cwd;
    const turns = [];
    let activeTurn;
    const countedUsage = new Set();
    const countedToolCalls = new Set();
    const prevTodos = new Map();
    for await (const line of readBoundedLines(located.file, { maxBytes })) {
        if (!cwd && typeof line.cwd === 'string' && line.cwd.trim())
            cwd = canonicalizePath(line.cwd);
        if (line.type === 'custom-title') {
            const t = sanitizeTitle(line.customTitle);
            if (t)
                customTitle = t;
            continue;
        }
        if (line.type === 'ai-title') {
            const t = sanitizeTitle(line.aiTitle);
            if (t)
                aiTitle = t;
            continue;
        }
        const ts = stamp(line.timestamp);
        const message = line.message;
        if (line.type === 'user' && line.isMeta !== true && !isClaudeToolResultOnly(message?.content)) {
            if (activeTurn && ts) {
                activeTurn.endedAt ??= ts;
                if (activeTurn.startedAt && activeTurn.endedAt) {
                    activeTurn.durationMs = Math.max(0, Date.parse(activeTurn.endedAt) - Date.parse(activeTurn.startedAt));
                }
                activeTurn.reason ??= 'completed';
            }
            if (turns.length < maxTurns) {
                const metric = newTurnMetric(turns.length + 1, undefined, ts);
                turns.push(metric);
                activeTurn = metric;
            }
            else {
                activeTurn = undefined;
            }
            continue;
        }
        if (line.type === 'assistant' && activeTurn) {
            if (ts)
                activeTurn.endedAt = ts;
            const usageKey = (typeof message?.id === 'string' && message.id)
                || (typeof line.requestId === 'string' && line.requestId)
                || (typeof line.uuid === 'string' && line.uuid)
                || undefined;
            if (usageKey && !countedUsage.has(usageKey)) {
                countedUsage.add(usageKey);
                activeTurn.steps += 1;
                const usage = message?.usage;
                if (usage) {
                    const input = numField(usage, 'input_tokens');
                    const cacheWrite = numField(usage, 'cache_creation_input_tokens');
                    const cacheRead = numField(usage, 'cache_read_input_tokens');
                    const output = numField(usage, 'output_tokens');
                    activeTurn.inputTokens += input + cacheWrite + cacheRead;
                    activeTurn.outputTokens += output;
                    activeTurn.cachedTokens += cacheRead;
                }
            }
            if (Array.isArray(message?.content)) {
                for (const block of message.content) {
                    if (!block || typeof block !== 'object')
                        continue;
                    const b = block;
                    if (b.type !== 'tool_use')
                        continue;
                    if (b.id) {
                        if (countedToolCalls.has(b.id))
                            continue;
                        countedToolCalls.add(b.id);
                    }
                    activeTurn.toolCalls += 1;
                    if (b.name === 'TodoWrite' && b.input) {
                        applyTodoCounts(activeTurn, diffTodoSnapshot(prevTodos, b.input.todos));
                    }
                }
            }
        }
    }
    for (const turn of turns) {
        if (turn.startedAt && turn.endedAt) {
            turn.durationMs = Math.max(0, Date.parse(turn.endedAt) - Date.parse(turn.startedAt));
        }
        turn.reason ??= turn.steps > 0 ? 'completed' : 'unfinished';
    }
    const sessionTitle = customTitle ?? aiTitle;
    if (turns.length === 0) {
        return {
            sessionId,
            provider: 'claude',
            available: false,
            reason: 'session_has_no_turns',
            ...(sessionTitle ? { sessionTitle } : {}),
            ...(cwd ? { cwd } : {}),
            turns: [],
            summary: emptySummary(),
        };
    }
    return {
        sessionId,
        provider: 'claude',
        available: true,
        ...(sessionTitle ? { sessionTitle } : {}),
        ...(cwd ? { cwd } : {}),
        turns,
        summary: summarizeMetrics(turns),
    };
}
async function extractCodexTurns(located, sessionId, maxBytes, maxTurns) {
    let cwd;
    const turns = [];
    let activeTurn;
    const prevTodos = new Map();
    let lastTotalInput = 0;
    let lastTotalOutput = 0;
    let lastTotalCached = 0;
    const ensureTurn = (ts, nativeId) => {
        if (activeTurn)
            return activeTurn;
        if (turns.length >= maxTurns)
            return undefined;
        const metric = newTurnMetric(turns.length + 1, nativeId, ts);
        turns.push(metric);
        activeTurn = metric;
        return metric;
    };
    for await (const line of readBoundedLines(located.file, { maxBytes })) {
        const ts = stamp(line.timestamp);
        const payload = (line.payload && typeof line.payload === 'object' ? line.payload : {});
        if (line.type === 'session_meta') {
            if (typeof payload.cwd === 'string' && payload.cwd.trim())
                cwd = canonicalizePath(payload.cwd);
            continue;
        }
        if (line.type === 'event_msg') {
            if (payload.type === 'task_started') {
                const nativeId = typeof payload.turn_id === 'string' ? payload.turn_id : undefined;
                if (turns.length < maxTurns) {
                    const metric = newTurnMetric(turns.length + 1, nativeId, ts);
                    turns.push(metric);
                    activeTurn = metric;
                }
                else {
                    activeTurn = undefined;
                }
            }
            else if (payload.type === 'task_complete') {
                if (activeTurn) {
                    if (ts)
                        activeTurn.endedAt = ts;
                    if (activeTurn.startedAt && activeTurn.endedAt) {
                        activeTurn.durationMs = Math.max(0, Date.parse(activeTurn.endedAt) - Date.parse(activeTurn.startedAt));
                    }
                    activeTurn.reason = 'completed';
                    activeTurn = undefined;
                }
            }
            else if (payload.type === 'token_count') {
                const info = payload.info;
                const metric = activeTurn ?? turns.at(-1);
                if (metric && info?.last_token_usage) {
                    const u = info.last_token_usage;
                    metric.inputTokens += numField(u, 'input_tokens');
                    metric.outputTokens += numField(u, 'output_tokens');
                    metric.cachedTokens += numField(u, 'cached_input_tokens');
                }
                else if (metric && info?.total_token_usage) {
                    const u = info.total_token_usage;
                    const totalIn = numField(u, 'input_tokens');
                    const totalOut = numField(u, 'output_tokens');
                    const totalCached = numField(u, 'cached_input_tokens');
                    metric.inputTokens += Math.max(0, totalIn - lastTotalInput);
                    metric.outputTokens += Math.max(0, totalOut - lastTotalOutput);
                    metric.cachedTokens += Math.max(0, totalCached - lastTotalCached);
                    lastTotalInput = Math.max(lastTotalInput, totalIn);
                    lastTotalOutput = Math.max(lastTotalOutput, totalOut);
                    lastTotalCached = Math.max(lastTotalCached, totalCached);
                }
            }
            continue;
        }
        if (line.type === 'token_usage_record') {
            const metric = activeTurn ?? turns.at(-1);
            const usage = payload.usage;
            if (metric && usage) {
                metric.inputTokens += numField(usage, 'input_tokens');
                metric.outputTokens += numField(usage, 'output_tokens');
                metric.cachedTokens += numField(usage, 'cached_input_tokens');
            }
            continue;
        }
        if (line.type === 'response_item') {
            if (payload.type === 'message' && payload.role === 'user') {
                if (!activeTurn && turns.length < maxTurns) {
                    const metric = newTurnMetric(turns.length + 1, undefined, ts);
                    turns.push(metric);
                    activeTurn = metric;
                }
            }
            else if (payload.type === 'message' && payload.role === 'assistant') {
                const metric = ensureTurn(ts);
                if (metric) {
                    metric.steps += 1;
                    if (ts)
                        metric.endedAt = ts;
                }
            }
            else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
                const metric = ensureTurn(ts);
                if (metric) {
                    metric.toolCalls += 1;
                    if (ts)
                        metric.endedAt = ts;
                    if (payload.name === 'update_plan' && typeof payload.arguments === 'string') {
                        try {
                            const args = JSON.parse(payload.arguments);
                            applyTodoCounts(metric, diffTodoSnapshot(prevTodos, args?.plan));
                        }
                        catch {
                            /* malformed tool args */
                        }
                    }
                }
            }
        }
    }
    for (const turn of turns) {
        if (turn.startedAt && turn.endedAt && turn.durationMs === undefined) {
            turn.durationMs = Math.max(0, Date.parse(turn.endedAt) - Date.parse(turn.startedAt));
        }
        turn.reason ??= 'unfinished';
    }
    if (turns.length === 0) {
        return {
            sessionId,
            provider: 'codex',
            available: false,
            reason: 'session_has_no_turns',
            ...(cwd ? { cwd } : {}),
            turns: [],
            summary: emptySummary(),
        };
    }
    return {
        sessionId,
        provider: 'codex',
        available: true,
        ...(cwd ? { cwd } : {}),
        turns,
        summary: summarizeMetrics(turns),
    };
}
async function extractAdapterTurns(located, sessionId, maxBytes, maxTurns) {
    if (located.size > maxBytes) {
        throw new FileTooLargeError(`file size ${located.size} exceeds limit ${maxBytes}`);
    }
    const parsed = await located.adapter.parse({
        id: located.nativeId,
        path: located.file,
        mtimeMs: located.mtimeMs,
        sizeBytes: located.size,
    });
    const explicitTitle = sanitizeTitle(parsed.ref.titles?.find((entry) => entry.source !== 'prompt')?.text);
    const cwd = parsed.ref.workspace ? canonicalizePath(parsed.ref.workspace) : undefined;
    const summaries = summarizeTurns(parsed).slice(0, maxTurns);
    const prevTodos = new Map();
    const turns = summaries.map((summary) => {
        const events = summary.eventCount > 0 ? parsed.turns.slice(summary.events[0], summary.events[1] + 1) : [];
        const metric = newTurnMetric(summary.no, summary.nativeTurnIds?.[0], summary.startedAt);
        if (summary.endedAt)
            metric.endedAt = summary.endedAt;
        if (summary.durationMs !== undefined)
            metric.durationMs = summary.durationMs;
        metric.reason = sanitizeReason(summary.status) ?? 'completed';
        for (const ev of events) {
            if (ev.kind === 'assistant')
                metric.steps += 1;
            if (ev.kind === 'tool_call') {
                metric.toolCalls += 1;
                if (ev.toolName === 'TodoWrite' && ev.toolArgs) {
                    applyTodoCounts(metric, diffTodoSnapshot(prevTodos, ev.toolArgs.todos));
                }
                else if (ev.toolName === 'update_plan' && ev.toolArgs) {
                    applyTodoCounts(metric, diffTodoSnapshot(prevTodos, ev.toolArgs.plan));
                }
            }
        }
        return metric;
    });
    if (turns.length === 0) {
        return {
            sessionId,
            provider: located.provider,
            available: false,
            reason: 'session_has_no_turns',
            ...(explicitTitle ? { sessionTitle: explicitTitle } : {}),
            ...(cwd ? { cwd } : {}),
            turns: [],
            summary: emptySummary(),
        };
    }
    return {
        sessionId,
        provider: located.provider,
        available: true,
        ...(explicitTitle ? { sessionTitle: explicitTitle } : {}),
        ...(cwd ? { cwd } : {}),
        turns,
        summary: summarizeMetrics(turns),
    };
}
/* ---------- Clone helpers so callers cannot mutate cached entries ---------- */
function cloneMetadata(value) {
    return { ...value };
}
function cloneTurns(value) {
    return {
        ...value,
        turns: value.turns.map((turn) => ({ ...turn })),
        summary: { ...value.summary },
    };
}
/* ---------- Public API ---------- */
/**
 * Synchronous O(1) check for whether metadata for `sessionId` is currently in
 * the bounded in-memory LRU cache (never touches disk or spawns subprocesses).
 */
export function isSessionMetadataCached(sessionId, opts) {
    const query = parseSessionQuery(sessionId, opts?.provider);
    if (!query)
        return false;
    return metadataLru.has(metadataCacheKey(query, opts));
}
/**
 * Read zero-content session metadata (`title`, `cwd`, pure-FS main workspace).
 * Never falls back to `user/message` text and never writes to SQLite.
 */
export async function readSessionMetadata(sessionId, opts) {
    const query = parseSessionQuery(sessionId, opts?.provider);
    if (!query)
        return { sessionId: String(sessionId ?? '') };
    const maxBytes = normalizePositiveInt(opts?.maxBytes, DEFAULT_METADATA_MAX_BYTES);
    const cacheKey = metadataCacheKey(query, opts);
    const cached = metadataLru.get(cacheKey);
    if (cached && cached.maxBytes === maxBytes) {
        const stat = await fs.lstat(cached.realPath).catch(() => undefined);
        if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
            return cloneMetadata({ ...cached.value, sessionId: query.rawSessionId });
        }
        metadataLru.delete(cacheKey);
    }
    const located = await locateSession(query, opts);
    if (!located)
        return { sessionId: query.rawSessionId };
    try {
        const result = await extractMetadata(located, query.rawSessionId, maxBytes);
        metadataLru.set(cacheKey, {
            realPath: located.realPath,
            mtimeMs: located.mtimeMs,
            size: located.size,
            maxBytes,
            value: result,
        });
        return cloneMetadata(result);
    }
    catch {
        return { sessionId: query.rawSessionId, provider: located.provider };
    }
}
/**
 * Read zero-content per-turn structural metrics & summary for one session.
 * Structurally incapable of returning prompt/assistant text, tool arguments or
 * results, file paths, or todo text.
 */
export async function readSessionTurns(sessionId, opts) {
    const query = parseSessionQuery(sessionId, opts?.provider);
    if (!query) {
        return {
            sessionId: String(sessionId ?? ''),
            available: false,
            reason: 'invalid_session_id',
            turns: [],
            summary: emptySummary(),
        };
    }
    const maxBytes = normalizePositiveInt(opts?.maxBytes, DEFAULT_TURNS_MAX_BYTES);
    const maxTurns = normalizePositiveInt(opts?.maxTurns, DEFAULT_MAX_TURNS);
    const cacheKey = turnsCacheKey(query, opts);
    const cached = turnsLru.get(cacheKey);
    if (cached && cached.maxBytes === maxBytes && cached.maxTurns === maxTurns) {
        const stat = await fs.lstat(cached.realPath).catch(() => undefined);
        if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
            return cloneTurns({ ...cached.value, sessionId: query.rawSessionId });
        }
        turnsLru.delete(cacheKey);
    }
    const located = await locateSession(query, opts);
    if (!located) {
        return {
            sessionId: query.rawSessionId,
            ...(query.provider ? { provider: query.provider } : {}),
            available: false,
            reason: 'session_not_found',
            turns: [],
            summary: emptySummary(),
        };
    }
    try {
        let result;
        if (located.provider === 'dsh') {
            result = await extractDshTurns(located, query.rawSessionId, maxBytes, maxTurns);
        }
        else if (located.provider === 'claude') {
            result = await extractClaudeTurns(located, query.rawSessionId, maxBytes, maxTurns);
        }
        else if (located.provider === 'codex') {
            result = await extractCodexTurns(located, query.rawSessionId, maxBytes, maxTurns);
        }
        else {
            result = await extractAdapterTurns(located, query.rawSessionId, maxBytes, maxTurns);
        }
        turnsLru.set(cacheKey, {
            realPath: located.realPath,
            mtimeMs: located.mtimeMs,
            size: located.size,
            maxBytes,
            maxTurns,
            value: result,
        });
        return cloneTurns(result);
    }
    catch (error) {
        const reason = error instanceof FileTooLargeError ? 'file_too_large' : 'session_unreadable';
        return {
            sessionId: query.rawSessionId,
            provider: located.provider,
            available: false,
            reason,
            turns: [],
            summary: emptySummary(),
        };
    }
}
