import type { AgentProvider, NormalizedSession } from './types.js';
/** The only source a notice brief may read: the final assistant answer of a completed turn. */
export declare const SUMMARY_SCOPE: "final-answer";
export declare const SUMMARY_DEFAULT_MAX_CHARS = 500;
export declare const SUMMARY_MIN_MAX_CHARS = 80;
export declare const SUMMARY_MAX_MAX_CHARS = 2000;
export type SummaryScope = typeof SUMMARY_SCOPE;
export type SessionSummaryErrorCode = 'SESSION_NOT_FOUND' | 'NO_FINAL_ANSWER' | 'SUMMARY_EMPTY';
export interface SessionNoticeBrief {
    schemaVersion: '1.0.0';
    kind: 'session-notice-brief';
    session: {
        provider: AgentProvider;
        id: string;
        title: string;
    };
    source: {
        scope: SummaryScope;
        turn: number;
        /** Stable event locator; the numeric event index when the provider has no locator. */
        locator: string;
        finishedAt: string | null;
        /** SHA-256 of the unredacted, unbounded final answer text (UTF-8). */
        textSha256: string;
    };
    summary: {
        format: 'markdown';
        text: string;
        /** Unicode code points in `text`, not UTF-16 units or bytes. */
        charCount: number;
        maxChars: number;
        truncated: boolean;
    };
    redacted: boolean;
    redactionCount: number;
}
export interface BuildSessionSummaryOptions {
    scope?: SummaryScope;
    /** Integer 80–2000; defaults to 500. */
    maxChars?: number;
    /** Credential redaction is on by default. */
    redact?: boolean;
}
/**
 * A failed summarize read with a stable, machine-readable error code.
 * `code` is one of the three values in {@link SessionSummaryErrorCode}.
 */
export declare class SessionSummaryError extends Error {
    readonly code: SessionSummaryErrorCode;
    constructor(code: SessionSummaryErrorCode, message: string);
}
/**
 * Build the deterministic `session-notice-brief` for a terminal answer.
 *
 * Only the last turn whose status is exactly `completed` is considered, and
 * only its last non-empty assistant event is read. No LLM is called, no raw
 * session file is written, and the existing trajectory contract is untouched.
 */
export declare function buildSessionSummary(session: NormalizedSession, options?: BuildSessionSummaryOptions): SessionNoticeBrief;
