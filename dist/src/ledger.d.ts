import type { AsyncJob, CommandRecord, DelegationRecord, FileRecord, JobStatus, NormalizedSession, SessionMessageRecord, SessionTimeline, TodoTrajectory, TurnSummary } from './types.js';
/**
 * Every shell command with whatever is known about how it went. Codex records
 * this itself; for the others we pair each call with the result that follows.
 */
export declare function commandLedger(session: NormalizedSession): CommandRecord[];
/**
 * Failed commands, plus whether a similar command later succeeded.
 * A command counts as failed only on a non-zero exit, or on an unknown exit
 * that the provider itself flagged — never merely because stderr had content.
 */
export declare function errorLedger(session: NormalizedSession): CommandRecord[];
/** Background jobs, merged from provider receipts, shell launches and pids. */
export declare function jobLedger(session: NormalizedSession): AsyncJob[];
export declare function jobCounts(jobs: AsyncJob[]): Record<JobStatus, number>;
/** Every file the session wrote, bucketed by what kind of file it is. */
export declare function fileLedger(session: NormalizedSession): FileRecord[];
/** Display helper shared by the CLI: workspace-relative when possible. */
export declare function displayPath(record: FileRecord, workspace: string | undefined): string;
/**
 * Enriches provider-native timeline data (DSH `plugin:timeline/tree` and `plugin:timeline/report`)
 * with non-redundant `effectiveReports` (top-level rollups + uncovered tail reports) and
 * last-mile gap counts for events/turns occurring after the latest report's `contextSeq`.
 */
export declare function sessionTimeline(session: NormalizedSession, summaries?: TurnSummary[]): SessionTimeline | undefined;
/**
 * Deterministic session-wide todo/step milestone trajectory across providers
 * (DSH Timeline `plugin:timeline/tree` when present; otherwise DSH ACP `update_steps`,
 * native DSH `todo/write`, Claude `TodoWrite`, Codex `update_plan`).
 * Deduplicates mirrored `todo/write` + `update_steps` snapshots within the same turn.
 */
export declare function todoTrajectory(session: NormalizedSession): TodoTrajectory | undefined;
/** Observed outbound task delegations and subagent dispatches (facts only; never infers remote outcomes). */
export declare function delegationLedger(session: NormalizedSession): DelegationRecord[];
/** Observed outbound cross-session messages and replies recorded in this session. */
export declare function messageLedger(session: NormalizedSession): SessionMessageRecord[];
