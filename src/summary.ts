import { createHash } from 'node:crypto';
import { redactTrajectoryText } from './trajectory.js';
import { summarizeTurns } from './turns.js';
import type { AgentProvider, NormalizedSession, TurnEvent } from './types.js';

/** The only source a notice brief may read: the final assistant answer of a completed turn. */
export const SUMMARY_SCOPE = 'final-answer' as const;
export const SUMMARY_DEFAULT_MAX_CHARS = 500;
export const SUMMARY_MIN_MAX_CHARS = 80;
export const SUMMARY_MAX_MAX_CHARS = 2_000;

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
export class SessionSummaryError extends Error {
  readonly code: SessionSummaryErrorCode;

  constructor(code: SessionSummaryErrorCode, message: string) {
    super(message);
    this.name = 'SessionSummaryError';
    this.code = code;
  }
}

const SENTENCE_END = new Set(['。', '！', '？', '!', '?', '.']);
const TRAILING_CLOSERS = new Set(['”', '’', '"', "'", '）', ')', '」', '』', '】', '》', '〉', '»', '*', '_', '`', '~']);

function isListItemLine(line: string): boolean {
  return /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
}

function isHeadingLine(line: string): boolean {
  return /^\s{0,3}#{1,6}\s+/.test(line);
}

function lineStart(cps: string[], newline: number): number {
  let i = newline - 1;
  while (i >= 0 && cps[i] !== '\n') i--;
  return i + 1;
}

/**
 * Pick the cut (a count of code points, 1..limit) for an oversized answer.
 *
 * Preference order: the latest sentence end or list/paragraph boundary; then
 * any line end; then any whitespace; and only then the hard code-point limit.
 * The result is always an exact code-point prefix, so a surrogate pair is
 * never split.
 */
function chooseCut(cps: string[], limit: number): number {
  let bestBoundary = -1;
  let bestLine = -1;
  let bestSpace = -1;

  for (let i = 0; i < limit; i++) {
    const ch = cps[i]!;
    if (SENTENCE_END.has(ch)) {
      // A dot inside a decimal or identifier ("3.14", "v1.2") is not a sentence end.
      if (ch === '.' && i + 1 < cps.length && /[A-Za-z0-9]/.test(cps[i + 1]!)) continue;
      let end = i + 1;
      while (end < cps.length && SENTENCE_END.has(cps[end]!)) end++;
      while (end < cps.length && TRAILING_CLOSERS.has(cps[end]!)) end++;
      // Keep the cut inside the budget; suffixes beyond it cannot be included.
      bestBoundary = Math.max(bestBoundary, Math.min(end, limit));
      i = end - 1;
      continue;
    }
    if (ch === '\n') {
      const previous = cps.slice(lineStart(cps, i), i).join('');
      let nextEnd = i + 1;
      while (nextEnd < cps.length && cps[nextEnd] !== '\n') nextEnd++;
      const next = cps.slice(i + 1, nextEnd).join('');
      const semantic =
        previous.trim() === '' ||
        next.trim() === '' ||
        isListItemLine(previous) ||
        isListItemLine(next) ||
        isHeadingLine(previous) ||
        isHeadingLine(next);
      if (i > 0) {
        if (semantic) bestBoundary = Math.max(bestBoundary, i);
        bestLine = Math.max(bestLine, i);
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') bestSpace = i;
  }

  const cut = bestBoundary > 0 ? bestBoundary : bestLine > 0 ? bestLine : bestSpace > 0 ? bestSpace : limit;
  return Math.min(cut, limit);
}

function codePointCount(text: string): number {
  return Array.from(text).length;
}

function boundText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const cps = Array.from(text);
  if (cps.length <= maxChars) return { text, truncated: false };
  const cut = chooseCut(cps, maxChars);
  return { text: cps.slice(0, cut).join('').trimEnd(), truncated: true };
}

function redactOrKeep(text: string, enabled: boolean): { text: string; redactions: number } {
  if (!enabled || !text) return { text, redactions: 0 };
  return redactTrajectoryText(text);
}

function finalAssistantEvent(events: TurnEvent[], redact: boolean): { event: TurnEvent; text: string; redactions: number } | undefined {
  const assistants = events.filter((event) => event.kind === 'assistant');
  if (!assistants.length) return undefined;
  for (const event of [...assistants].reverse()) {
    const raw = event.fullText ?? event.text ?? '';
    if (!raw.trim()) continue;
    const scrubbed = redactOrKeep(raw, redact);
    return { event, text: scrubbed.text, redactions: scrubbed.redactions };
  }
  return undefined;
}

/**
 * Build the deterministic `session-notice-brief` for a terminal answer.
 *
 * Only the last turn whose status is exactly `completed` is considered, and
 * only its last non-empty assistant event is read. No LLM is called, no raw
 * session file is written, and the existing trajectory contract is untouched.
 */
export function buildSessionSummary(
  session: NormalizedSession,
  options: BuildSessionSummaryOptions = {},
): SessionNoticeBrief {
  const scope = options.scope ?? SUMMARY_SCOPE;
  if (scope !== SUMMARY_SCOPE) throw new Error(`--scope must be ${SUMMARY_SCOPE}`);
  const maxChars = options.maxChars ?? SUMMARY_DEFAULT_MAX_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < SUMMARY_MIN_MAX_CHARS || maxChars > SUMMARY_MAX_MAX_CHARS) {
    throw new Error(`--max-chars must be an integer between ${SUMMARY_MIN_MAX_CHARS} and ${SUMMARY_MAX_MAX_CHARS}`);
  }
  const redact = options.redact !== false;

  const turns = summarizeTurns(session);
  const completed = turns.filter((turn) => turn.status === 'completed');
  const turn = completed.at(-1);
  if (!turn) throw new SessionSummaryError('NO_FINAL_ANSWER', 'session has no completed turn');
  const events = session.turns.slice(turn.events[0], turn.events[1] + 1);
  const assistant = finalAssistantEvent(events, redact);
  if (!assistant) {
    if (events.some((event) => event.kind === 'assistant')) {
      throw new SessionSummaryError('SUMMARY_EMPTY', `turn ${turn.no} has an empty final assistant answer`);
    }
    throw new SessionSummaryError('NO_FINAL_ANSWER', `turn ${turn.no} has no assistant answer`);
  }

  const rawText = assistant.event.fullText ?? assistant.event.text ?? '';
  const title = redactOrKeep(session.ref.title ?? '', redact);
  const bounded = boundText(assistant.text.trim(), maxChars);
  if (!bounded.text) throw new SessionSummaryError('SUMMARY_EMPTY', `turn ${turn.no} summary is empty`);

  return {
    schemaVersion: '1.0.0',
    kind: 'session-notice-brief',
    session: {
      provider: session.ref.provider,
      id: session.ref.id,
      title: title.text,
    },
    source: {
      scope,
      turn: turn.no,
      locator: assistant.event.locator ?? String(assistant.event.index),
      finishedAt: turn.endedAt ?? assistant.event.timestamp ?? null,
      textSha256: createHash('sha256').update(rawText).digest('hex'),
    },
    summary: {
      format: 'markdown',
      text: bounded.text,
      charCount: codePointCount(bounded.text),
      maxChars,
      truncated: bounded.truncated,
    },
    redacted: redact,
    redactionCount: assistant.redactions + title.redactions,
  };
}
