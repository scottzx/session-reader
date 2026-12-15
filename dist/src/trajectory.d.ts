import type { AgentProvider, DelegationRecord, GitCommit, NormalizedSession, SessionMessageRecord, SessionTimeline, StepSnapshot, TodoTrajectory, TurnStatus } from './types.js';
export interface SessionTrajectoryTurn {
    no: number;
    timestamp?: string;
    status: TurnStatus;
    user: string;
    assistant?: string;
    tools?: string[];
    files?: string[];
    errors?: string[];
}
export type TrajectoryView = 'handoff' | 'brief' | 'full';
export interface SessionTrajectory {
    schemaVersion: '1.0.0';
    view: TrajectoryView;
    redacted: boolean;
    redactionCount: number;
    session: {
        id: string;
        provider: AgentProvider;
        workspace?: string;
        title?: string;
        createdAt?: string;
        updatedAt?: string;
        sizeBytes?: number;
    };
    stats: {
        totalTurns: number;
        includedTurns: number;
        totalEvents: number;
        droppedNoiseEvents: number;
        filesChanged: number;
        commands: number;
        errors: number;
        models: string[];
    };
    goal: string;
    steps?: StepSnapshot;
    todos?: TodoTrajectory;
    timeline?: SessionTimeline;
    delegations?: DelegationRecord[];
    messages?: SessionMessageRecord[];
    commits?: GitCommit[];
    turns: SessionTrajectoryTurn[];
    deliverables: string[];
    pitfalls: string[];
    truncated: boolean;
    charBudget: number;
    charCount: number;
    markdown: string;
}
export interface BuildTrajectoryOptions {
    view?: TrajectoryView;
    maxChars?: number;
    maxTurns?: number;
    redact?: boolean;
}
/**
 * Deterministic credential scrubber. Every match is replaced with `[REDACTED]`
 * and counted, so the same input always yields byte-identical output.
 */
export declare function redactTrajectoryText(text: string): {
    text: string;
    redactions: number;
};
/**
 * A deterministic, redacted, bounded trajectory view for an upstream consumer
 * (`1acp` `exemplar_capture`, `role-distiller`) or the `1session` CLI.
 */
export declare function buildSessionTrajectory(session: NormalizedSession, options?: BuildTrajectoryOptions): SessionTrajectory;
