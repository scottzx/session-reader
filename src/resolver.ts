import { selectSession } from './identity.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { antigravityAdapter } from './parsers/antigravity.js';
import { claudeAdapter } from './parsers/claude.js';
import { codexAdapter } from './parsers/codex.js';
import { dshAdapter, dshTranscriptPath } from './parsers/dsh.js';
import { grokAdapter } from './parsers/grok.js';
import type { ProviderAdapter, SessionCandidate } from './parsers/provider.js';
import { canonicalizePath, isInside, slugifyWorkspace } from './util/paths.js';
import type { AgentProvider, NormalizedSession, SessionRef } from './types.js';
import { isIndexWriteError, tryIndex } from './store/db.js';

export const adapters: ProviderAdapter[] = [
  antigravityAdapter,
  claudeAdapter,
  codexAdapter,
  dshAdapter,
  grokAdapter,
];

/** How many files we are willing to open when nothing narrows the search. */
const DEFAULT_SCAN = 60;
/** A workspace filter rejects most candidates, so it needs a wider net. */
const WORKSPACE_SCAN = 600;

export interface ListOptions {
  limit?: number;
  /**
   * Serve the listing from the index (the default). The sweep still checks
   * every session file's fingerprint, but only the ones whose bytes moved are
   * parsed again — so a listing is complete regardless of `scan`, and cheap
   * after the first run. Set false to read the source files directly.
   */
  useIndex?: boolean;
  /**
   * When true (default), fingerprint-sweep every on-disk candidate so the
   * listing is complete and fresh. Set false to query the index only — no
   * parse, no all-files sweep. The DSH panel uses this so opening it does
   * not load every session; click a row to load that one.
   */
  refresh?: boolean;
  /**
   * How many session files may be opened. Defaults to a small budget so an
   * unfiltered `list` stays cheap; pass `Infinity` when completeness matters
   * more than latency (indexing, search).
   */
  scan?: number;
  workspace?: string;
  provider?: AgentProvider;
  /** Only sessions updated at or after this moment (`24h`, `7d`, ISO date). */
  since?: string | Date;
  /** DSH physical state filter. `include` (default) reads both hot and cold sessions. */
  archive?: 'include' | 'hot' | 'cold';
}

/** Cold state is a property of the physical transcript, not of the provider. */
export function matchesArchive(ref: Pick<SessionRef, 'coldArchived'>, archive: ListOptions['archive']): boolean {
  if (archive === 'cold') return ref.coldArchived === true;
  if (archive === 'hot') return ref.coldArchived !== true;
  return true;
}

export interface ResolvedSession {
  ref: SessionRef;
  adapter: ProviderAdapter;
  candidate: SessionCandidate;
}

/** Accepts `24h`, `90m`, `7d`, `2026-09-01` or a Date. */
export function parseSince(since: string | Date | undefined): number | undefined {
  if (!since) return undefined;
  if (since instanceof Date) return since.getTime();
  const relative = /^(\d+)\s*([hdmw])$/i.exec(since.trim());
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2]!.toLowerCase();
    const ms = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[unit] ?? 0;
    return Date.now() - amount * ms;
  }
  const parsed = Date.parse(since);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function matchesWorkspace(ref: SessionRef, workspace: string): boolean {
  if (!ref.workspace) return false;
  return isInside(workspace, ref.workspace);
}

/**
 * Whether a file can possibly belong to the workspace, judged from its path
 * alone. Only ever used to skip an open, so it must never reject a session it
 * is unsure about: Claude's slug is lossy (`-` stands for several characters),
 * Grok's percent-encoded directory is exact, everyone else says "maybe".
 */
function couldBelong(candidate: SessionCandidate, adapter: ProviderAdapter, workspace: string): boolean {
  const exact = adapter.workspaceOf?.(candidate);
  if (exact) return isInside(workspace, exact);
  if (adapter.provider !== 'claude') return true;
  const slug = slugifyWorkspace(workspace);
  const dir = path.basename(path.dirname(candidate.path));
  return dir === slug || dir.startsWith(`${slug}-`);
}

/** Discovery that keeps the adapter handle, so callers can parse without a second scan. */
export async function listResolvedSessions(options: ListOptions = {}): Promise<ResolvedSession[]> {
  const limit = options.limit ?? 20;
  // `/` contains every session by definition, so filtering on it would only
  // cost a scan and drop the sessions whose cwd we could not recover.
  const scoped = options.workspace ? canonicalizePath(options.workspace) : undefined;
  const workspace = scoped && scoped !== '/' ? scoped : undefined;
  const sinceMs = parseSince(options.since);
  const archive = options.archive ?? 'include';
  const found: ResolvedSession[] = [];

  for (const adapter of adapters) {
    if (options.provider && adapter.provider !== options.provider) continue;
    const candidates = await adapter.listCandidates();
    let scanned = 0;
    const budget = options.scan ?? (workspace ? WORKSPACE_SCAN : DEFAULT_SCAN);
    for (const candidate of candidates) {
      if (!matchesArchive(candidate, archive)) continue;
      if (sinceMs && candidate.mtimeMs < sinceMs) break; // candidates are newest first
      if (scanned >= budget) break;
      if (workspace && !couldBelong(candidate, adapter, workspace)) continue;
      scanned++;
      const ref = await adapter.scanRef(candidate).catch(() => undefined);
      if (!ref) continue;
      if (workspace && !matchesWorkspace(ref, workspace)) continue;
      found.push({ ref, adapter, candidate });
    }
  }

  return found
    .sort((a, b) => Date.parse(b.ref.updatedAt ?? '') - Date.parse(a.ref.updatedAt ?? ''))
    .slice(0, limit);
}

export async function listRecentSessions(options: ListOptions = {}): Promise<SessionRef[]> {
  if (options.useIndex === false || process.env.SESSION_READER_NO_INDEX === '1') {
    return (await listResolvedSessions(options)).map((session) => session.ref);
  }
  return await tryIndex(() => listIndexedSessions(options))
    ?? (await listResolvedSessions({ ...options, scan: options.scan ?? Infinity })).map((session) => session.ref);
}

/**
 * The listing as the index sees it: a fingerprint sweep over every candidate
 * (cheap once indexed), then one SQL query. Unlike the scanning path this one
 * has no candidate budget, so a workspace never quietly loses its older
 * sessions once a provider grows past `WORKSPACE_SCAN` files.
 */
async function listIndexedSessions(options: ListOptions): Promise<SessionRef[]> {
  const { openStore } = await import('./store/db.js');
  const { refreshSession } = await import('./store/indexer.js');
  const { listSessionRows, refOf } = await import('./store/read.js');
  const db = await openStore();
  const sinceMs = parseSince(options.since);
  const scoped = options.workspace ? canonicalizePath(options.workspace) : undefined;
  const query = {
    ...(scoped && scoped !== '/' ? { workspace: scoped } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(sinceMs ? { sinceMs } : {}),
    limit: options.limit ?? 20,
  };

  // Skip the all-files fingerprint sweep: the caller only wants whatever
  // the index already knows. Used by the DSH panel's lazy listing.
  if (options.refresh === false) {
    return listSessionRows(db, query).map(refOf).filter((ref) => matchesArchive(ref, options.archive));
  }

  const ids: string[] = [];
  for (const adapter of adapters) {
    if (options.provider && adapter.provider !== options.provider) continue;
    for (const candidate of await adapter.listCandidates()) {
      if (!matchesArchive(candidate, options.archive)) continue;
      if (sinceMs && candidate.mtimeMs < sinceMs) break; // candidates are newest first
      const result = await refreshSession(db, { adapter, candidate }, { edges: false }).catch((error) => {
        if (isIndexWriteError(error)) throw error;
        return undefined;
      });
      if (result) ids.push(result.id);
    }
  }

  return listSessionRows(db, { ids, ...query }).map(refOf).filter((ref) => matchesArchive(ref, options.archive));
}

export async function findSessionsByWorkspace(
  workspacePath: string,
  options: Omit<ListOptions, 'workspace'> = {},
): Promise<SessionRef[]> {
  return listRecentSessions({ ...options, limit: options.limit ?? 50, workspace: workspacePath });
}

export async function findResolvedByWorkspace(
  workspacePath: string,
  options: Omit<ListOptions, 'workspace'> = {},
): Promise<ResolvedSession[]> {
  return listResolvedSessions({ ...options, limit: options.limit ?? 50, workspace: workspacePath });
}

/**
 * DSH stores its on-disk directory (and `1acp` passes the id) as
 * `session-<uuid>`, while `parsers/dsh.ts` records `native_id` as the bare
 * `<uuid>`. When a prefixed id misses, retry against the stripped id.
 */
const SESSION_PREFIX = /^session-([0-9a-fA-F-]{8,})$/;

function sessionPrefixId(sessionId: string): string | undefined {
  return SESSION_PREFIX.exec(sessionId)?.[1];
}

/** Locates a session by full id, id prefix, or native file path. */
export async function resolveSession(sessionId: string, provider?: AgentProvider): Promise<ResolvedSession | undefined> {
  const asPath = sessionId.includes('/') ? canonicalizePath(sessionId) : undefined;
  const handles: { adapter: ProviderAdapter; candidate: SessionCandidate }[] = [];
  for (const adapter of adapters) {
    if (provider && adapter.provider !== provider) continue;
    for (const candidate of await adapter.listCandidates()) handles.push({ adapter, candidate });
  }
  const selectable = handles.map((handle) => ({ ...handle, provider: handle.adapter.provider, native_id: handle.candidate.id, id: `${handle.adapter.provider}:${handle.candidate.id}` }));
  let chosen = asPath ? handles.find((handle) => handle.candidate.path === asPath) : selectSession(selectable, sessionId);
  if (!chosen && !asPath) {
    const bare = sessionPrefixId(sessionId);
    if (bare) chosen = selectSession(selectable, bare);
  }
  if (!chosen) return undefined;
  return { adapter: chosen.adapter, candidate: chosen.candidate, ref: await chosen.adapter.scanRef(chosen.candidate) };

}

export async function parseSession(sessionId: string): Promise<NormalizedSession> {
  const resolved = await resolveSession(sessionId);
  if (!resolved) throw new Error(`session not found: ${sessionId}`);
  return resolved.adapter.parse(resolved.candidate);
}

export interface LoadOptions {
  /** Set false to bypass the index entirely (CI, read-only checkouts). */
  useIndex?: boolean;
  force?: boolean;
}

/**
 * The one seam every command loads sessions through. Whether the events come
 * from the index or straight off disk, the object handed back is the same, so
 * `buildOverview` / `fileLedger` / `summarizeTurns` never learn about caching.
 */
export async function loadSession(
  sessionId: string,
  options: LoadOptions = {},
): Promise<NormalizedSession> {
  if (options.useIndex === false || process.env.SESSION_READER_NO_INDEX === '1') {
    return parseSession(sessionId);
  }
  return await tryIndex(async () => {
    const { openStore } = await import('./store/db.js');
    const { findSessionRow } = await import('./store/read.js');
    const { indexSession } = await import('./store/indexer.js');
    const db = await openStore();

    // A session the index already knows can be re-checked with a single stat,
    // instead of walking every provider directory again.
    const bare = sessionPrefixId(sessionId);
    const row = findSessionRow(db, sessionId) ?? (bare ? findSessionRow(db, bare) : undefined);
    const handle = (row && row.id.toLowerCase() === sessionId.toLowerCase() ? await indexedHandle(row) : undefined)
      ?? (await resolveSession(sessionId));
    if (!handle) throw new Error(`session not found: ${sessionId}`);
    const result = await indexSession(db, handle, { ...(options.force ? { force: true } : {}) });
    return result.session;
  }) ?? parseSession(sessionId);
}

/** Rebuilds an adapter handle from an indexed row without a directory scan. */
async function handleFromPath(
  provider: string,
  nativeId: string,
  sourcePath: string,
): Promise<{ adapter: ProviderAdapter; candidate: SessionCandidate } | undefined> {
  const adapter = adapters.find((item) => item.provider === provider);
  if (!adapter) return undefined;
  const stat = await fs.stat(sourcePath).catch(() => undefined);
  if (!stat) return undefined;
  return {
    adapter,
    candidate: { id: nativeId, path: sourcePath, mtimeMs: stat.mtimeMs, sizeBytes: stat.size },
  };
}

/** Reuses the indexed file path without enumerating providers. */
export async function indexedHandle(row: { provider: string; native_id: string; source_path: string }) {
  if (row.provider === 'dsh') {
    const current = await dshTranscriptPath(path.dirname(row.source_path));
    return current ? handleFromPath(row.provider, row.native_id, current) : undefined;
  }
  return handleFromPath(row.provider, row.native_id, row.source_path);
}
