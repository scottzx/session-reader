import { classifyUserTurn } from './classify.js';
import { commandLedger, displayPath, errorLedger, fileLedger } from './ledger.js';
import { buildOverview } from './overview.js';
import { summarizeTurns } from './turns.js';
import { clip, oneLine } from './util/text.js';
import type {
  AgentProvider,
  DelegationRecord,
  GitCommit,
  NormalizedSession,
  SessionMessageRecord,
  SessionTimeline,
  StepSnapshot,
  TimelineReport,
  TodoTrajectory,
  TurnStatus,
  TurnSummary,
} from './types.js';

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
function selectTurnIndices(
  summaries: TurnSummary[],
  maxTurns: number,
  corrections: boolean[],
  tailFocus = false,
): number[] {
  const n = summaries.length;
  const limit = Math.max(1, Math.floor(maxTurns));
  if (n <= limit) return summaries.map((_, index) => index);
  if (limit === 1) return [0];

  const chosen = new Set<number>([0]);
  // Handoff mode keeps turn 1 (original goal) plus the latest `limit - 1` turns.
  const tailCount = tailFocus
    ? Math.min(n - 1, limit - 1)
    : Math.max(1, Math.min(limit - 1, Math.floor(limit / 4)));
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
  const view: TrajectoryView = options.view ?? 'brief';
  const redact = options.redact !== false;
  const maxChars = options.maxChars ?? (view === 'handoff' ? 8_000 : view === 'brief' ? 24_000 : 120_000);
  const maxTurns = options.maxTurns ?? (view === 'handoff' ? 5 : view === 'brief' ? 40 : 200);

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
  const goalSource = view === 'full' ? clip(firstUser, 4000) : overview.goal;
  let goalText = rd(clip(goalSource, view === 'handoff' ? 600 : view === 'brief' ? 1200 : 4000));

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
    .slice(-(view === 'handoff' ? 12 : view === 'brief' ? 30 : 100))
    .map(rd);

  const pitfalls = unique(overview.pitfalls)
    .slice(-(view === 'handoff' ? 6 : view === 'brief' ? 12 : 40))
    .map(rd);

  const steps: StepSnapshot | undefined = overview.steps
    ? {
        ...overview.steps,
        items: overview.steps.items.map((item) => ({
          ...item,
          title: rd(item.title),
          ...(item.note ? { note: rd(item.note) } : {}),
        })),
      }
    : undefined;

  const todos: TodoTrajectory | undefined = overview.todos
    ? {
        ...overview.todos,
        items: overview.todos.items.map((item) => ({
          ...item,
          title: rd(item.title),
          ...(item.note ? { note: rd(item.note) } : {}),
          ...(item.treeTitle ? { treeTitle: rd(item.treeTitle) } : {}),
        })),
      }
    : undefined;

  const redactReport = (report: TimelineReport): TimelineReport => ({
    ...report,
    summary: {
      progress: report.summary.progress.map(rd),
      uncertainties: report.summary.uncertainties.map(rd),
      userActions: report.summary.userActions.map(rd),
    },
  });

  const timeline: SessionTimeline | undefined = overview.timeline
    ? {
        ...overview.timeline,
        trees: overview.timeline.trees.map((tree) => ({
          ...tree,
          title: rd(tree.title),
          ...(tree.description ? { description: rd(tree.description) } : {}),
          tasks: tree.tasks.map((task) => ({
            ...task,
            title: rd(task.title),
            ...(task.description ? { description: rd(task.description) } : {}),
            ...(task.note ? { note: rd(task.note) } : {}),
            ...(task.details ? { details: rd(task.details) } : {}),
          })),
        })),
        reports: overview.timeline.reports.map(redactReport),
        ...(overview.timeline.effectiveReports
          ? { effectiveReports: overview.timeline.effectiveReports.map(redactReport) }
          : {}),
      }
    : undefined;

  const totalDelegations = overview.delegations?.length ?? 0;
  const delegations: DelegationRecord[] | undefined = totalDelegations
    ? overview.delegations!.slice(-(view === 'handoff' ? 8 : view === 'brief' ? 20 : 100)).map((item) => ({
        ...item,
        ...(item.title ? { title: rd(item.title) } : {}),
        ...(item.purpose ? { purpose: rd(item.purpose) } : {}),
      }))
    : undefined;

  const totalMessages = overview.messages?.length ?? 0;
  const messages: SessionMessageRecord[] | undefined = totalMessages
    ? overview.messages!.slice(-(view === 'handoff' ? 6 : view === 'brief' ? 20 : 100)).map((item) => ({
        ...item,
        ...(item.summary ? { summary: rd(item.summary) } : {}),
      }))
    : undefined;

  const totalCommits = overview.stats.commits.length;
  const commits: GitCommit[] | undefined = totalCommits
    ? overview.stats.commits.slice(-(view === 'handoff' ? 8 : view === 'brief' ? 20 : 100)).map((item) => ({
        ...item,
        message: rd(item.message),
      }))
    : undefined;

  const thinkingCount = session.turns.filter((event) => event.kind === 'thinking').length;
  const toolResultCount = session.turns.filter((event) => event.kind === 'tool_result').length;

  const stats: SessionTrajectory['stats'] = {
    totalTurns: summaries.length,
    includedTurns: 0,
    totalEvents: session.turns.length,
    droppedNoiseEvents: thinkingCount + (view === 'full' ? 0 : toolResultCount),
    filesChanged: files.length,
    commands: commandLedger(session).length,
    errors: errorLedger(session).length,
    models: unique(session.stats.models),
  };

  let caps: Caps =
    view === 'handoff'
      ? { user: 400, assistant: 450, files: 8, tools: 8, errors: 4 }
      : view === 'brief'
        ? { user: 800, assistant: 600, files: 12, tools: 12, errors: 6 }
        : { user: 4000, assistant: 4000, files: 60, tools: 40, errors: 20 };
  let timelineReportCap = view === 'handoff' ? 3 : view === 'brief' ? 8 : 50;
  let timelineLineCap = view === 'handoff' ? 200 : view === 'brief' ? 280 : 600;
  let timelineNoteCap = view === 'handoff' ? 140 : view === 'brief' ? 200 : 400;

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
    );
    if (timeline?.effectiveReports?.length && timelineReportCap > 0) {
      const shown = timeline.effectiveReports.slice(-timelineReportCap);
      const omitted = timeline.effectiveReports.length - shown.length;
      lines.push(
        `## 时间轴报告（DSH 原生摘要 · ${timeline.effectiveReports.length} 段有效汇总）`,
        '',
        ...(omitted > 0 ? [`- …更早 ${omitted} 段报告已折叠`] : []),
      );
      for (const report of shown) {
        const span = report.start || report.end
          ? `${report.start?.slice(11, 19) ?? '?'} → ${report.end?.slice(11, 19) ?? '?'}`
          : '';
        const meta = [
          `L${report.level}`,
          ...(span ? [span] : []),
          ...(report.contextSeq !== undefined ? [`seq:${report.contextSeq}`] : []),
        ].join(' · ');
        lines.push(`### ${meta}`);
        for (const item of report.summary.progress) lines.push(`- 进展：${oneLine(item, timelineLineCap)}`);
        for (const item of report.summary.uncertainties) lines.push(`- 未决：${oneLine(item, timelineLineCap)}`);
        for (const item of report.summary.userActions) lines.push(`- 待确认：${oneLine(item, timelineLineCap)}`);
        lines.push('');
      }
      if (timeline.tailTurnsAfterReport && timeline.latestReportSeq !== undefined) {
        lines.push(
          `> 末次时间轴报告截止 \`seq:${timeline.latestReportSeq}\`；其后仍有 ${timeline.tailTurnsAfterReport} 轮新活动，见下方轮次与产物。`,
          '',
        );
      }
    }
    if (todos?.items.length) {
      const { total, counts, events, items } = todos;
      const fmtSpan = (item: { firstTurn?: number; lastTurn?: number }) =>
        item.firstTurn && item.lastTurn && item.firstTurn !== item.lastTurn
          ? ` \`T${item.firstTurn}→T${item.lastTurn}\``
          : (item.lastTurn ?? item.firstTurn ? ` \`T${item.lastTurn ?? item.firstTurn}\`` : '');
      if (todos.source === 'timeline/tree' && timeline?.trees.length) {
        lines.push(
          `## 任务时间轴（timeline/tree · 共 ${total} 项 · 完成 ${counts.done} · 进行中 ${counts.in_progress} · 待办 ${counts.pending}｜新建 ${events.created} · 推进 ${events.updated} · 关闭 ${events.closed}）`,
          '',
        );
        const activeTrees = timeline.trees.filter((tree) => tree.tasks.length > 0);
        const maxTrees = view === 'handoff' ? 3 : view === 'brief' ? 6 : 20;
        const shownTrees = activeTrees.slice(-maxTrees);
        const omittedTrees = activeTrees.length - shownTrees.length;
        if (omittedTrees > 0) lines.push(`- …更早 ${omittedTrees} 棵任务树已折叠`, '');
        for (const tree of shownTrees) {
          const treeItems = items.filter((item) => item.treeId === tree.id);
          const doneCount = treeItems.filter((item) => item.status === 'done').length;
          const isCurrent = tree.id === (timeline.latestTreeId ?? activeTrees.at(-1)?.id);
          lines.push(`### ${oneLine(tree.title, 100)}（${doneCount}/${treeItems.length} 完成${isCurrent ? ' · 当前' : ''}）`);
          for (const item of treeItems) {
            lines.push(
              `- [${item.status}] ${oneLine(item.title, 120)}${item.note ? ` — ${oneLine(item.note, timelineNoteCap)}` : ''}${fmtSpan(item)}`,
            );
          }
          lines.push('');
        }
      } else {
        const activeItems = items.filter((item) => item.inLatest || item.status === 'in_progress' || item.status === 'pending' || item.status === 'failed');
        const doneEarlier = items.filter((item) => !activeItems.includes(item));
        const maxDone = view === 'handoff' ? 6 : view === 'brief' ? 12 : 40;
        const shownDone = doneEarlier.slice(-maxDone);
        const omitted = doneEarlier.length - shownDone.length;
        lines.push(
          `## 待办轨迹（共 ${total} 项 · 完成 ${counts.done} · 进行中 ${counts.in_progress} · 待办 ${counts.pending}｜新建 ${events.created} · 推进 ${events.updated} · 关闭 ${events.closed}）`,
          '',
          ...(omitted > 0 ? [`- …更早已完成 ${omitted} 项`] : []),
          ...shownDone.map((item) => `- [${item.status}] ${oneLine(item.title, 120)}${fmtSpan(item)}`),
          ...activeItems.map((item) => `- [${item.status}] ${oneLine(item.title, 120)}${fmtSpan(item)}${item.inLatest ? '（当前）' : ''}`),
          '',
        );
      }
    }
    if (delegations?.length) {
      const shown = delegations.slice(-(view === 'handoff' ? 6 : view === 'brief' ? 10 : 30));
      const omitted = totalDelegations - shown.length;
      lines.push(`## 外派任务（${totalDelegations} 次）`, '');
      if (omitted > 0) lines.push(`- …更早 ${omitted} 次`);
      for (const item of shown) {
        const meta = [item.purpose, item.roleId, item.jobId ? `job ${item.jobId.slice(0, 8)}` : undefined].filter(Boolean).join(' · ');
        lines.push(`- ${item.ok === false ? '[失败] ' : ''}${item.title ?? item.method ?? item.tool}${meta ? `（${meta}）` : ''} \`T${item.turn}·E${item.eventIndex}\``);
      }
      lines.push('');
    }
    if (messages?.length) {
      const shown = messages.slice(-(view === 'handoff' ? 5 : view === 'brief' ? 8 : 25));
      const omitted = totalMessages - shown.length;
      lines.push(`## 跨会话消息（${totalMessages} 条）`, '');
      if (omitted > 0) lines.push(`- …更早 ${omitted} 条`);
      for (const item of shown) {
        const target = item.toSessionId ? `→ ${item.toSessionId}` : item.replyToMessageId ? `↩ ${item.replyToMessageId}` : '';
        lines.push(`- ${item.ok === false ? '[失败] ' : ''}${target}${item.summary ? `：${item.summary}` : ''} \`T${item.turn}·E${item.eventIndex}\``);
      }
      lines.push('');
    }
    if (commits?.length) {
      const shown = commits.slice(-(view === 'handoff' ? 6 : view === 'brief' ? 10 : 30));
      const omitted = totalCommits - shown.length;
      lines.push(`## Git 提交（${totalCommits}）`, '');
      if (omitted > 0) lines.push(`- …更早 ${omitted} 次提交`);
      for (const item of shown) {
        lines.push(`- ${item.sha ? `\`${item.sha.slice(0, 7)}\` ` : ''}${item.message}`);
      }
      lines.push('');
    }
    lines.push(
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

  const selected = selectTurnIndices(summaries, maxTurns, corrections, view === 'handoff');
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
      goalText.length > 120 ||
      timelineLineCap > 80 ||
      timelineNoteCap > 60 ||
      (Boolean(timeline?.effectiveReports?.length) && timelineReportCap > 1);
    if (canShrink) {
      caps = {
        user: Math.max(minCaps.user, Math.floor(caps.user * 0.7)),
        assistant: Math.max(minCaps.assistant, Math.floor(caps.assistant * 0.7)),
        files: Math.max(minCaps.files, Math.floor(caps.files * 0.7)),
        tools: caps.tools,
        errors: Math.max(minCaps.errors, Math.floor(caps.errors * 0.7)),
      };
      if (goalText.length > 120) goalText = clip(goalText, Math.max(120, Math.floor(goalText.length * 0.7)));
      if (timelineLineCap > 80) timelineLineCap = Math.max(80, Math.floor(timelineLineCap * 0.7));
      if (timelineNoteCap > 60) timelineNoteCap = Math.max(60, Math.floor(timelineNoteCap * 0.7));
      if (timeline?.effectiveReports?.length && timelineReportCap > 1) {
        timelineReportCap = Math.max(1, timelineReportCap - 1);
      }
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
    ...(steps ? { steps } : {}),
    ...(todos ? { todos } : {}),
    ...(timeline ? { timeline } : {}),
    ...(delegations ? { delegations } : {}),
    ...(messages ? { messages } : {}),
    ...(commits ? { commits } : {}),
    turns: built.turns,
    deliverables,
    pitfalls,
    truncated,
    charBudget: maxChars,
    charCount: markdown.length,
    markdown,
  };
}
