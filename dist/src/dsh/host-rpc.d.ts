import type { DshPaths } from './archive.js';
export interface DshEndpoint {
    readonly origin: string;
    readonly authority: string;
}
export declare class DshRpcError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export type HostUnarchiveOutcome = {
    status: 'synced';
    origin: string;
    archivedSessionIds: string[];
} | {
    status: 'offline';
    reason: string;
} | {
    status: 'failed';
    origin?: string;
    error: string;
};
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
export declare function readBrowserSessionSecret(credentialsPath: string): Promise<Buffer | undefined>;
export declare function mintSessionCookie(secret: Buffer, authority: string): string;
export declare function listLoopbackPorts(): Promise<number[]>;
export declare function staleArchiveIds(hostArchived: readonly string[], documentArchived: readonly string[]): string[];
/**
 * Ask a running DSH Host to unarchive `sessionId` in memory and persist it.
 *
 * Returns `offline` when no matching Host is reachable (so the caller can
 * safely update `workspace.json` directly), `synced` when the Host persisted
 * the change, or `failed` when a Host was found (or explicitly targeted) but
 * could not safely perform the update.
 */
export declare function unarchiveViaHost(options: UnarchiveViaHostOptions): Promise<HostUnarchiveOutcome>;
