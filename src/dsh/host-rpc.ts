/**
 * Minimal client for a running DSH Host's Typert RPC.
 *
 * When DSH is running, it keeps `storages/workspace.json` in memory and
 * rewrites the whole document on every change. Any offline edit to that file
 * is invisible to the running Host and gets overwritten on its next flush.
 * Talking to the Host over `/api/workspace/unarchiveSession` updates both its
 * in-memory registry and the durable document in one step.
 *
 * Authentication uses the same HMAC-signed browser-session cookie the DSH UI
 * uses, minted from `$DSH_HOME/.credentials.yaml`. Because each `DSH_HOME` has
 * its own signing secret, a test or alternate `DSH_HOME` can never authenticate
 * against an unrelated Host running on the same machine.
 */
import { createHash, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DshPaths } from './archive.js';

const execFileAsync = promisify(execFile);

const BROWSER_SESSION_RECORD = 'client-connection/browser-session';
const COOKIE_PREFIX = 'dsh-auth-';
const COOKIE_LIFETIME_MS = 24 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 3_000;
const RPC_TIMEOUT_MS = 15_000;
/** Non-session sentinel used to read `archivedSessionIds` without mutating it. */
const REGISTRY_PROBE_ID = 'session-reader-cli-registry-probe';

export interface DshEndpoint {
  readonly origin: string;
  readonly authority: string;
}

export class DshRpcError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'DshRpcError';
  }
}

export type HostUnarchiveOutcome =
  | { status: 'synced'; origin: string; archivedSessionIds: string[] }
  | { status: 'offline'; reason: string }
  | { status: 'failed'; origin?: string; error: string };

export interface UnarchiveViaHostOptions {
  /** Storage-form session id, e.g. `session-<uuid>`. */
  sessionId: string;
  paths: DshPaths;
  /** Archived ids currently recorded in `workspace.json`, for stale-Host detection. */
  documentArchived?: readonly string[];
  /** Explicit Host origin(s); skips loopback port discovery when provided. */
  hostUrls?: readonly string[];
  /** Override loopback port enumeration (for deterministic tests). */
  discoverPorts?: () => Promise<number[]> | number[];
}

const base64url = (bytes: Buffer): string =>
  bytes.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

export async function readBrowserSessionSecret(credentialsPath: string): Promise<Buffer | undefined> {
  const text = await fs.readFile(credentialsPath, 'utf8').catch(() => undefined);
  if (!text) return undefined;
  const start = text.indexOf(BROWSER_SESSION_RECORD);
  if (start < 0) return undefined;
  const secret = text.slice(start, start + 2048).match(/secret:\s*([A-Za-z0-9_-]+)/);
  if (!secret) return undefined;
  return Buffer.from(secret[1]!, 'base64url');
}

export function mintSessionCookie(secret: Buffer, authority: string): string {
  const issuedAt = Date.now();
  const payload = { version: 1, authority, issuedAt, expiresAt: issuedAt + COOKIE_LIFETIME_MS };
  const body = base64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signature = base64url(createHmac('sha256', secret).update(body).digest());
  const name = COOKIE_PREFIX + createHash('sha256').update(authority).digest('base64url');
  return `${name}=v1.${body}.${signature}`;
}

export async function listLoopbackPorts(): Promise<number[]> {
  let stdout = '';
  try {
    ({ stdout } = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 5_000 }));
  } catch {
    return [];
  }
  const ports = new Set<number>();
  for (const line of stdout.split('\n').slice(1)) {
    const match = line.match(/TCP\s+\S*?:(\d+)\s+\(LISTEN\)\s*$/);
    if (!match) continue;
    const port = Number.parseInt(match[1]!, 10);
    if (Number.isInteger(port) && port > 0) ports.add(port);
  }
  return [...ports].sort((left, right) => left - right);
}

async function callHostRpc<T>(
  endpoint: DshEndpoint,
  cookie: string,
  method: string,
  args: Record<string, unknown>,
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<T> {
  const response = await fetch(`${endpoint.origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: `1session-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      method,
      payload: { args },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new DshRpcError(`http/${response.status}`, `${method} returned HTTP ${response.status}`);
  const body = await response.json() as {
    result?: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } };
  };
  if (body?.result?.ok !== true) {
    const error = body?.result?.error;
    throw new DshRpcError(error?.code ?? 'gateway/unknown', error?.message ?? `${method} failed`);
  }
  return body.result.value as T;
}

async function probeHost(origin: string, secret: Buffer): Promise<{ endpoint: DshEndpoint; cookie: string } | undefined> {
  let authority: string;
  try {
    authority = new URL(origin).host;
  } catch {
    return undefined;
  }
  const endpoint: DshEndpoint = { origin, authority };
  const cookie = mintSessionCookie(secret, authority);
  try {
    await callHostRpc(endpoint, cookie, 'session/list', { _request: {} }, PROBE_TIMEOUT_MS);
    return { endpoint, cookie };
  } catch {
    return undefined;
  }
}

export function staleArchiveIds(hostArchived: readonly string[], documentArchived: readonly string[]): string[] {
  const host = new Set(hostArchived);
  return documentArchived.filter((id) => !host.has(id));
}

function explicitHostOrigins(hostUrls?: readonly string[]): string[] {
  const raw = hostUrls?.length
    ? [...hostUrls]
    : (process.env.DSH_HOST_URL?.trim() ? [process.env.DSH_HOST_URL.trim()] : []);
  const unique: string[] = [];
  for (const origin of raw) {
    const normalized = origin.replace(/\/+$/, '');
    if (normalized && !unique.includes(normalized)) unique.push(normalized);
  }
  return unique;
}

/**
 * Ask a running DSH Host to unarchive `sessionId` in memory and persist it.
 *
 * Returns `offline` when no matching Host is reachable (so the caller can
 * safely update `workspace.json` directly), `synced` when the Host persisted
 * the change, or `failed` when a Host was found (or explicitly targeted) but
 * could not safely perform the update.
 */
export async function unarchiveViaHost(options: UnarchiveViaHostOptions): Promise<HostUnarchiveOutcome> {
  const credentialsPath = path.join(options.paths.home, '.credentials.yaml');
  const secret = await readBrowserSessionSecret(credentialsPath);
  const explicit = explicitHostOrigins(options.hostUrls);
  if (!secret) {
    if (explicit.length > 0) {
      return { status: 'failed', error: `cannot read browser-session secret from ${credentialsPath}` };
    }
    return { status: 'offline', reason: 'no DSH browser-session credentials found' };
  }

  const answering: { endpoint: DshEndpoint; cookie: string }[] = [];
  if (explicit.length > 0) {
    for (const origin of explicit) {
      const hit = await probeHost(origin, secret);
      if (hit) {
        answering.push(hit);
        break;
      }
    }
    if (answering.length === 0) {
      return { status: 'failed', error: `DSH Host did not answer at ${explicit.join(', ')}` };
    }
  } else {
    const ports = await (options.discoverPorts ? options.discoverPorts() : listLoopbackPorts());
    const candidates = ports.map((port) => `http://127.0.0.1:${port}`);
    for (let i = 0; i < candidates.length; i += 8) {
      const batch = candidates.slice(i, i + 8);
      const hits = await Promise.all(batch.map((origin) => probeHost(origin, secret)));
      for (const hit of hits) if (hit) answering.push(hit);
    }
    if (answering.length === 0) {
      return { status: 'offline', reason: 'no reachable DSH Host on loopback' };
    }
  }

  const documentArchived = options.documentArchived ?? [];
  let chosen = answering[0]!;
  let chosenStaleCount = 0;

  if (documentArchived.length > 0) {
    let foundFresh = false;
    for (const candidate of answering) {
      try {
        const probe = await callHostRpc<{ archivedSessionIds?: string[] }>(
          candidate.endpoint,
          candidate.cookie,
          'workspace/unarchiveSession',
          { request: { sessionId: REGISTRY_PROBE_ID } },
        );
        const stale = staleArchiveIds(probe.archivedSessionIds ?? [], documentArchived);
        if (stale.length === 0) {
          chosen = candidate;
          chosenStaleCount = 0;
          foundFresh = true;
          break;
        }
        chosen = candidate;
        chosenStaleCount = stale.length;
      } catch {
        // Keep checking other answering Hosts; fall back to the first if none report.
      }
    }
    if (!foundFresh && chosenStaleCount > 0) {
      return {
        status: 'failed',
        origin: chosen.endpoint.origin,
        error: `running DSH Host (${chosen.endpoint.origin}) is behind workspace.json by ${chosenStaleCount} archived session(s); refusing to overwrite registry — restart DSH or unarchive inside the current DSH instance`,
      };
    }
  }

  try {
    const value = await callHostRpc<{ archivedSessionIds?: string[] }>(
      chosen.endpoint,
      chosen.cookie,
      'workspace/unarchiveSession',
      { request: { sessionId: options.sessionId } },
    );
    const archivedSessionIds = Array.isArray(value?.archivedSessionIds) ? value.archivedSessionIds : [];
    return { status: 'synced', origin: chosen.endpoint.origin, archivedSessionIds };
  } catch (error) {
    return {
      status: 'failed',
      origin: chosen.endpoint.origin,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
