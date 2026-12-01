import { classifyUserTurn } from './classify.js';
import { commandLedger, displayPath, errorLedger, fileLedger } from './ledger.js';
import { buildOverview } from './overview.js';
import { summarizeTurns } from './turns.js';
import { clip, oneLine } from './util/text.js';
import type { AgentProvider, NormalizedSession, TurnSummary, TurnStatus } from './types.js';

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

export interface SessionTrajectory {
  schemaVersion: '1.0.0';
  view: 'brief' | 'full';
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
  turns: SessionTrajectoryTurn[];
  deliverables: string[];
  pitfalls: string[];
  truncated: boolean;
  charBudget: number;
  charCount: number;
  markdown: string;
}

export interface BuildTrajectoryOptions {
  view?: 'brief' | 'full';
  maxChars?: number;
  maxTurns?: number;
  redact?: boolean;
}

const REDACTED = '[REDACTED]';

/**
 * Deterministic credential scrubber. Every match is replaced with `[REDACTED]`
 * and counted, so the same input always yields byte-identical output.
 */
export function redactTrajectoryText(text: string): { text: string; redactions: number } {
  let result = text;
  let redactions = 0;

  const run = (re: RegExp, replacer: (groups: string[]) => string): void => {
    result = result.replace(re, (match: string, ...rest: unknown[]) => {
      // The trailing two arguments of a replace callback are offset and input.
      const captures = rest.slice(0, -2).map((value) => String(value ?? ''));
      redactions += 1;
      return replacer([match, ...captures]);
    });
  };

  // 1. PEM private key blocks (whole block, so inner secrets are not double-counted).
  run(/-----BEGIN[^\n]*PRIVATE KEY-----[\s\S]*?-----END[^\n]*PRIVATE KEY-----/g, () => REDACTED);
  // 2. Credentials embedded in a URL authority.
  run(/\bhttps?:\/\/[^\s/@:]+:[^\s/@]+@/g, () => 'https://[REDACTED]@');
  // 3. Authorization: Bearer <token>.
  run(/\bAuthorization:\s*Bearer\s+[^\s"',;]+/gi, () => REDACTED);
  // 4. A bare Bearer <token>.
  run(/\bBearer\s+[A-Za-z0-9._-]+/g, () => REDACTED);
  // 5. key=value / key: value pairs — keep the key and separator, redact the value.
  run(
    /([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[-_]?key|access[-_]?key|private[-_]?key|cookie)[A-Za-z0-9_.-]*[ \t]*[:=][ \t]*)(?:"[^"]*"|'[^']*'|[^\r\n,;]+)/gi,
    (m) => `${m[1] ?? ''}${REDACTED}`,
  );
  // 6. Common credential prefixes.
  run(/\bghp_[A-Za-z0-9_]+/g, () => REDACTED);
  run(/\bgithub_pat_[A-Za-z0-9_]+/g, () => REDACTED);
  run(/\bsk-[A-Za-z0-9_-]{16,}/g, () => REDACTED);
  run(/\bAIza[0-9A-Za-z_-]{20,}/g, () => REDACTED);
  run(/\bAKIA[0-9A-Z]{16}\b/g, () => REDACTED);
  run(/\bxox[baprs]-[A-Za-z0-9-]+/g, () => REDACTED);

  return { text: result, redactions };
}

interface Caps {
  user: number;
  assistant: number;
  files: number;
  tools: number;
  errors: number;
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Which turn indices survive `maxTurns`: first goal, high-signal middles, then the tail. */
function selectTurnIndices(summaries: TurnSummary[], maxTurns: number, corrections: boolean[]): number[] {
  const n = summaries.length;
  const limit = Math.max(1, Math.floor(maxTurns));
  if (n <= limit) return summaries.map((_, index) => index);
  if (limit === 1) return [0];

  const chosen = new Set<number>([0]);
  const tailCount = Math.max(1, Math.min(limit - 1, Math.floor(limit / 4)));
  for (let i = n - tailCount; i < n; i++) chosen.add(i);

  const middleEnd = n - tailCount;
  for (let i = 1; i < middleEnd && chosen.size < limit; i++) {
    const summary = summaries[i]!;
    if (summary.status !== 'completed' || summary.errors > 0 || corrections[i]) chosen.add(i);
  }
  // Fill any remaining budget with the most recent middle turns.
  for (let i = middleEnd - 1; i >= 1 && chosen.size < limit; i--) chosen.add(i);

  return [...chosen].sort((a, b) => a - b);
}

function turnOf(
  session: NormalizedSession,
  summary: TurnSummary,
  caps: Caps,
  rd: (value: string) => string,
): SessionTrajectoryTurn {
  const events = session.turns.slice(summary.events[0], summary.events[1] + 1);
  const userEvent = events.find((event) => event.kind === 'user' && event.text?.trim());
  const assistantEvent = [...events].reverse().find((event) => event.kind === 'assistant' && event.text?.trim());
  const tools = unique(
    events.filter((event) => event.kind === 'tool_call' && event.toolName).map((event) => event.toolName!),
  ).slice(0, caps.tools);
  const files = unique(summary.files).slice(0, caps.files).map(rd);
  const errors = unique(
    events
      .filter((event) => event.kind === 'tool_result' && event.isError)
      .map((event) => oneLine(event.toolResult, 200)),
  )
    .slice(0, caps.errors)
    .map(rd);

  return {
    no: summary.no,
    ...(summary.startedAt ? { timestamp: summary.startedAt } : {}),
    status: summary.status,
    user: rd(clip(userEvent?.text, caps.user)),
    ...(assistantEvent ? { assistant: rd(clip(assistantEvent.text, caps.assistant)) } : {}),
    ...(tools.length ? { tools } : {}),
    ...(files.length ? { files } : {}),
    ...(errors.length ? { errors } : {}),
  };
}

/**
 * A deterministic, redacted, bounded trajectory view for an upstream consumer
 * (`1acp` `exemplar_capture`, `role-distiller`) or the `1session` CLI.
 */
export function buildSessionTrajectory(
  session: NormalizedSession,
  options: BuildTrajectoryOptions = {},
): SessionTrajectory {
  const view = options.view ?? 'brief';
  const redact = options.redact !== false;
  const maxChars = options.maxChars ?? (view === 'brief' ? 24_000 : 120_000);
  const maxTurns = options.maxTurns ?? (view === 'brief' ? 40 : 200);

  const overview = buildOverview(session);
  const summaries = summarizeTurns(session);
  const files = fileLedger(session);

  let redactionCount = 0;
  const rd = (value: string): string => {
    if (!redact || !value) return value;
    const out = redactTrajectoryText(value);
    redactionCount += out.redactions;
    return out.text;
  };

  const firstUser = session.turns.find((event) => event.kind === 'user' && event.text?.trim())?.text;
  const goalSource = view === 'brief' ? overview.goal : clip(firstUser, 4000);
  let goalText = rd(clip(goalSource, view === 'brief' ? 1200 : 4000));

  const sessionBlock: SessionTrajectory['session'] = {
    id: session.ref.id,
    provider: session.ref.provider,
    ...(session.ref.workspace ? { workspace: session.ref.workspace } : {}),
    ...(session.ref.title ? { title: rd(session.ref.title) } : {}),
    ...(session.ref.createdAt ? { createdAt: session.ref.createdAt } : {}),
    ...(session.ref.updatedAt ? { updatedAt: session.ref.updatedAt } : {}),
    ...(session.ref.sizeBytes !== undefined ? { sizeBytes: session.ref.sizeBytes } : {}),
  };

  const corrections = summaries.map((summary) => {
    const events = session.turns.slice(summary.events[0], summary.events[1] + 1);
    const text = events.find((event) => event.kind === 'user' && event.text?.trim())?.text ?? '';
    return classifyUserTurn(text) === 'correction';
  });

  const deliverables = unique([
    ...session.artifacts.map((artifact) => (artifact.path ? `${artifact.name} — ${artifact.path}` : artifact.name)),
    ...files.filter((file) => file.group === 'project').map((file) => displayPath(file, session.ref.workspace)),
  ])
    .slice(0, view === 'brief' ? 30 : 100)
    .map(rd);

  const pitfalls = unique(overview.pitfalls)
    .slice(0, view === 'brief' ? 12 : 40)
    .map(rd);

  const thinkingCount = session.turns.filter((event) => event.kind === 'thinking').length;
  const toolResultCount = session.turns.filter((event) => event.kind === 'tool_result').length;

  const stats: SessionTrajectory['stats'] = {
    totalTurns: summaries.length,
    includedTurns: 0,
    totalEvents: session.turns.length,
    droppedNoiseEvents: thinkingCount + (view === 'brief' ? toolResultCount : 0),
    filesChanged: files.length,
    commands: commandLedger(session).length,
    errors: errorLedger(session).length,
    models: unique(session.stats.models),
  };

  let caps: Caps =
    view === 'brief'
      ? { user: 800, assistant: 600, files: 12, tools: 12, errors: 6 }
      : { user: 4000, assistant: 4000, files: 60, tools: 40, errors: 20 };

  const buildTurns = (indices: number[]): { turns: SessionTrajectoryTurn[]; redactions: number } => {
    let redactions = 0;
    const rdTurn = (value: string): string => {
      if (!redact || !value) return value;
      const out = redactTrajectoryText(value);
      redactions += out.redactions;
      return out.text;
    };
    return { turns: indices.map((index) => turnOf(session, summaries[index]!, caps, rdTurn)), redactions };
  };

  const render = (turns: SessionTrajectoryTurn[]): string => {
    const lines: string[] = [
      `# 会话轨迹 · ${sessionBlock.provider}:${sessionBlock.id.slice(0, 8)}（${view}）`,
    ];
    if (sessionBlock.title) lines.push('', `**${sessionBlock.title}**`);
    lines.push(
      '',
      `- 工作区：${sessionBlock.workspace ?? '未知'}`,
      `- 时间：${sessionBlock.createdAt ?? '?'} → ${sessionBlock.updatedAt ?? '?'}`,
      `- 规模：${stats.totalTurns} 轮（收录 ${turns.length}）· ${stats.totalEvents} 事件 · ` +
        `文件 ${stats.filesChanged} · 命令 ${stats.commands} · 失败 ${stats.errors}`,
      ...(stats.models.length ? [`- 模型：${stats.models.join(', ')}`] : []),
      '',
      '## 目标',
      '',
      goalText || '（未能识别）',
      '',
      '## 轮次',
      '',
    );
    for (const turn of turns) {
      const clock = turn.timestamp ? ` · ${turn.timestamp.slice(11, 19)}` : '';
      lines.push(`### T${turn.no} · ${turn.status}${clock}`);
      lines.push(`- 用户：${turn.user || '（无）'}`);
      if (turn.assistant) lines.push(`- 助手：${turn.assistant}`);
      if (turn.tools?.length) lines.push(`- 工具：${turn.tools.join(', ')}`);
      if (turn.files?.length) lines.push(`- 文件：${turn.files.join(', ')}`);
      if (turn.errors?.length) lines.push(`- 错误：${turn.errors.join('；')}`);
      lines.push('');
    }
    lines.push('## 产物', '');
    lines.push(...(deliverables.length ? deliverables.map((item) => `- ${item}`) : ['- （无）']));
    lines.push('', '## 失败教训', '');
    lines.push(...(pitfalls.length ? pitfalls.map((item) => `- ${item}`) : ['- （无）']));
    return lines.join('\n');
  };

  const selected = selectTurnIndices(summaries, maxTurns, corrections);
  let active = selected;
  let built = buildTurns(active);
  let markdown = render(built.turns);
  let turnRedactions = built.redactions;
  let truncated = summaries.length > selected.length;

  const minCaps: Caps = { user: 60, assistant: 60, files: 1, tools: 1, errors: 1 };
  while (markdown.length > maxChars) {
    truncated = true;
    const canShrink =
      caps.user > minCaps.user ||
      caps.assistant > minCaps.assistant ||
      caps.files > minCaps.files ||
      caps.errors > minCaps.errors ||
      goalText.length > 120;
    if (canShrink) {
      caps = {
        user: Math.max(minCaps.user, Math.floor(caps.user * 0.7)),
        assistant: Math.max(minCaps.assistant, Math.floor(caps.assistant * 0.7)),
        files: Math.max(minCaps.files, Math.floor(caps.files * 0.7)),
        tools: caps.tools,
        errors: Math.max(minCaps.errors, Math.floor(caps.errors * 0.7)),
      };
      if (goalText.length > 120) goalText = clip(goalText, Math.max(120, Math.floor(goalText.length * 0.7)));
    } else if (active.length > 1) {
      active = active.slice(0, -1);
    } else {
      break;
    }
    built = buildTurns(active);
    turnRedactions = built.redactions;
    markdown = render(built.turns);
  }

  if (markdown.length > maxChars) {
    truncated = true;
    const suffix = '\n…（已按字符预算截断）';
    const keep = Math.max(0, maxChars - suffix.length);
    markdown = markdown.slice(0, keep) + suffix;
    if (markdown.length > maxChars) markdown = markdown.slice(0, maxChars);
  }

  redactionCount += turnRedactions;
  stats.includedTurns = built.turns.length;

  return {
    schemaVersion: '1.0.0',
    view,
    redacted: redact,
    redactionCount,
    session: sessionBlock,
    stats,
    goal: goalText,
    turns: built.turns,
    deliverables,
    pitfalls,
    truncated,
    charBudget: maxChars,
    charCount: markdown.length,
    markdown,
  };
}
