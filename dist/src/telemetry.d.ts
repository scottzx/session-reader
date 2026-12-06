export declare const DEFAULT_METADATA_MAX_BYTES: number;
export declare const DEFAULT_TURNS_MAX_BYTES: number;
export declare const DEFAULT_MAX_TURNS = 2000;
export declare const DEFAULT_MAX_FRAMES = 200000;
export interface ReadSessionMetadataOptions {
    sessionsDirectory?: string;
    provider?: string;
    maxBytes?: number;
}
export interface SessionMetadataResult {
    sessionId: string;
    provider?: string;
    title?: string;
    cwd?: string;
    workspacePath?: string;
    workspaceLabel?: string;
    isWorktree?: boolean;
}
export interface ReadSessionTurnsOptions {
    sessionsDirectory?: string;
    provider?: string;
    maxBytes?: number;
    maxTurns?: number;
    metadataOnly?: true;
}
export interface SessionTurnMetrics {
    turn: number;
    nativeTurnId?: string;
    startedAt?: string;
    endedAt?: string;
    durationMs?: number;
    reason?: string;
    steps: number;
    toolCalls: number;
    todoCreated: number;
    todoUpdated: number;
    todoClosed: number;
    todoUpdates?: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
}
export interface SessionTurnsSummary {
    totalTurns: number;
    totalSteps: number;
    totalToolCalls: number;
    totalTodoCreated: number;
    totalTodoUpdated: number;
    totalTodoClosed: number;
    totalDurationMs?: number;
    totalTokens: number;
}
export interface SessionTurnsResult {
    sessionId: string;
    provider?: string;
    available: boolean;
    reason?: string;
    sessionTitle?: string;
    cwd?: string;
    turns: SessionTurnMetrics[];
    summary: SessionTurnsSummary;
}
export interface TodoDiffCounts {
    created: number;
    updated: number;
    closed: number;
}
/** Clear all in-memory telemetry caches (mainly for isolated tests). */
export declare function resetTelemetryCache(): void;
/**
 * Pure in-memory diff of a todo snapshot against the previous baseline.
 *
 * Temporary keys exist only in `prev` during one session parse and are never
 * persisted, returned, or logged. Non-array inputs are ignored without
 * mutating `prev`.
 */
export declare function diffTodoSnapshot(prev: Map<string, string>, todos: unknown): TodoDiffCounts | undefined;
/**
 * Synchronous O(1) check for whether metadata for `sessionId` is currently in
 * the bounded in-memory LRU cache (never touches disk or spawns subprocesses).
 */
export declare function isSessionMetadataCached(sessionId: string, opts?: ReadSessionMetadataOptions): boolean;
/**
 * Read zero-content session metadata (`title`, `cwd`, pure-FS main workspace).
 * Never falls back to `user/message` text and never writes to SQLite.
 */
export declare function readSessionMetadata(sessionId: string, opts?: ReadSessionMetadataOptions): Promise<SessionMetadataResult>;
/**
 * Read zero-content per-turn structural metrics & summary for one session.
 * Structurally incapable of returning prompt/assistant text, tool arguments or
 * results, file paths, or todo text.
 */
export declare function readSessionTurns(sessionId: string, opts?: ReadSessionTurnsOptions): Promise<SessionTurnsResult>;
