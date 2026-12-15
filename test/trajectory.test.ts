import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { buildSessionTrajectory, redactTrajectoryText } from '../src/trajectory.js';
import { adapters, resolveSession } from '../src/resolver.js';
import type { ProviderAdapter } from '../src/parsers/provider.js';
import { emptyProviderStats, type NormalizedSession, type TurnEvent } from '../src/types.js';

const SESSION_ID = '9f8e7d6c-1234-4abc-8def-0123456789ab';

// Synthetic credentials are assembled at runtime so no real key material ever
// lands in this source file, while still exercising every redaction pattern.
const PEM_BEGIN = '-----BEGIN' + ' RSA ' + 'PRIVATE KEY-----';
const PEM_END = '-----END' + ' RSA ' + 'PRIVATE KEY-----';
const FAKE_PEM = [PEM_BEGIN, 'MIIBOgIBAAJBAK' + 'FakeBodyNotAKey'.repeat(4), PEM_END].join('\n');
const FAKE_GHP = 'ghp_' + 'a'.repeat(24);
const FAKE_GITHUB_PAT = 'github_pat_' + 'b'.repeat(24);
const FAKE_SK = 'sk-' + 'c'.repeat(24);
const FAKE_AIZA = 'AIza' + 'd'.repeat(24);
const FAKE_AKIA = 'AKIA' + 'E'.repeat(16);
const FAKE_XOX = 'xoxb-' + '1'.repeat(12);
const FAKE_API_KEY = 'sk-' + 'k'.repeat(24);

interface Sample {
  secretInFirst?: boolean;
}

function makeSession(turnCount: number, sample: Sample = {}): NormalizedSession {
  const turns: TurnEvent[] = [];
  let index = 0;
  const at = (turn: number) => `2026-01-01T00:00:${String(turn % 60).padStart(2, '0')}Z`;
  for (let turn = 1; turn <= turnCount; turn++) {
    const callId = `c${turn}`;
    const failed = turn === 2;
    const userText =
      turn === 1 && sample.secretInFirst
        ? `帮我构建，接口用 ${FAKE_API_KEY} 调一下`
        : `第 ${turn} 轮：请继续实现功能 X`;
    turns.push({ id: `u${turn}`, index: index++, kind: 'user', text: userText, timestamp: at(turn) });
    turns.push({ id: `th${turn}`, index: index++, kind: 'thinking', text: '内部推理，不应出现在轨迹里', timestamp: at(turn) });
    turns.push({
      id: `call${turn}`,
      index: index++,
      kind: 'tool_call',
      toolName: 'Bash',
      toolArgs: { command: 'ls -la' },
      callId,
      timestamp: at(turn),
    });
    turns.push({
      id: `res${turn}`,
      index: index++,
      kind: 'tool_result',
      toolResult: failed ? 'boom: command exploded' : 'total 0',
      isError: failed,
      exitCode: failed ? 1 : 0,
      callId,
      timestamp: at(turn),
    });
    turns.push({ id: `a${turn}`, index: index++, kind: 'assistant', text: `第 ${turn} 轮完成，结论是 OK`, timestamp: at(turn) });
  }
  return {
    ref: {
      id: SESSION_ID,
      provider: 'dsh',
      path: '/tmp/session.jsonl',
      title: '构建功能 X',
      workspace: '/tmp/work',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T01:00:00Z',
      sizeBytes: 4096,
    },
    turns,
    artifacts: [{ name: 'report.md', path: '/tmp/work/report.md', kind: 'markdown' }],
    stats: emptyProviderStats(),
  };
}

test('redactTrajectoryText scrubs every credential pattern and is deterministic', () => {
  const cases: string[] = [
    FAKE_PEM,
    `Authorization: Bearer ${'x'.repeat(12)}`,
    `a standalone Bearer ${'y'.repeat(12)} here`,
    `token ${FAKE_GHP}`,
    `pat ${FAKE_GITHUB_PAT}`,
    `key ${FAKE_SK}`,
    `google ${FAKE_AIZA}`,
    `aws ${FAKE_AKIA}`,
    `slack ${FAKE_XOX}`,
    `GITHUB_TOKEN=${FAKE_GHP}`,
    'db_password: hunter2',
    `api_key="${'z'.repeat(12)}"`,
    `url https://user:${'p'.repeat(12)}@example.com/path`,
  ];
  for (const input of cases) {
    const first = redactTrajectoryText(input);
    const second = redactTrajectoryText(input);
    assert.deepEqual(first, second, 'same input must be byte-identical');
    assert.ok(first.redactions >= 1, `expected a redaction in case: ${JSON.stringify(input.slice(0, 24))}`);
    assert.ok(first.text.includes('[REDACTED]'), `missing [REDACTED] for case: ${JSON.stringify(input.slice(0, 24))}`);
  }

  // The key and its separator survive; only the value is replaced.
  const pair = redactTrajectoryText('db_password: hunter2');
  assert.ok(pair.text.startsWith('db_password:'));
  assert.ok(!pair.text.includes('hunter2'));

  // A URL keeps its host and path.
  const url = redactTrajectoryText(`https://user:${'p'.repeat(12)}@example.com/a/b`);
  assert.equal(url.text, 'https://[REDACTED]@example.com/a/b');

  // Plain text with no credentials is untouched.
  const clean = redactTrajectoryText('nothing secret here');
  assert.deepEqual(clean, { text: 'nothing secret here', redactions: 0 });
});

test('buildSessionTrajectory defaults to a redacted brief view with correct stats', () => {
  const trajectory = buildSessionTrajectory(makeSession(3));
  assert.equal(trajectory.schemaVersion, '1.0.0');
  assert.equal(trajectory.view, 'brief');
  assert.equal(trajectory.redacted, true);
  assert.equal(trajectory.charBudget, 24_000);
  assert.equal(trajectory.truncated, false);

  assert.equal(trajectory.session.id, SESSION_ID);
  assert.equal(trajectory.session.provider, 'dsh');
  assert.equal(trajectory.session.workspace, '/tmp/work');
  assert.equal(trajectory.session.sizeBytes, 4096);

  assert.equal(trajectory.stats.totalTurns, 3);
  assert.equal(trajectory.stats.includedTurns, 3);
  assert.equal(trajectory.stats.totalEvents, 15);
  assert.equal(trajectory.stats.droppedNoiseEvents, 6); // 3 thinking + 3 tool_result stripped in brief
  assert.equal(trajectory.stats.commands, 3);
  assert.equal(trajectory.stats.errors, 1);

  assert.equal(trajectory.turns.length, 3);
  assert.equal(trajectory.turns[0]!.no, 1);
  assert.ok(trajectory.turns.every((turn) => turn.user.length > 0));
  assert.ok(trajectory.turns.every((turn) => turn.status));
  assert.ok(trajectory.turns[0]!.tools?.includes('Bash'));

  assert.ok(trajectory.deliverables.some((item) => item.includes('report.md')));
  assert.ok(trajectory.pitfalls.some((item) => item.includes('boom')));

  assert.ok(trajectory.markdown.includes('## 目标'));
  assert.ok(trajectory.markdown.includes('## 轮次'));
  assert.ok(!trajectory.markdown.includes('内部推理'), 'thinking must be stripped');
  assert.equal(trajectory.charCount, trajectory.markdown.length);
});

test('buildSessionTrajectory redacts a secret by default and keeps it when disabled', () => {
  const redacted = buildSessionTrajectory(makeSession(1, { secretInFirst: true }));
  assert.equal(redacted.redacted, true);
  assert.ok(redacted.redactionCount >= 1);
  assert.ok(!redacted.goal.includes(FAKE_API_KEY));
  assert.ok(redacted.goal.includes('[REDACTED]'));
  assert.ok(!redacted.markdown.includes(FAKE_API_KEY));

  const raw = buildSessionTrajectory(makeSession(1, { secretInFirst: true }), { redact: false });
  assert.equal(raw.redacted, false);
  assert.equal(raw.redactionCount, 0);
  assert.ok(raw.goal.includes(FAKE_API_KEY));
});

test('buildSessionTrajectory keeps the goal and tail when turns exceed maxTurns', () => {
  const trajectory = buildSessionTrajectory(makeSession(100), { maxTurns: 10 });
  assert.equal(trajectory.stats.totalTurns, 100);
  assert.ok(trajectory.stats.includedTurns <= 10);
  assert.equal(trajectory.turns.length, trajectory.stats.includedTurns);
  assert.equal(trajectory.truncated, true);
  assert.equal(trajectory.turns[0]!.no, 1);
  assert.equal(trajectory.turns.at(-1)!.no, 100);
});

test('buildSessionTrajectory respects the character budget and reports charCount truthfully', () => {
  const trajectory = buildSessionTrajectory(makeSession(20), { maxChars: 500 });
  assert.equal(trajectory.charBudget, 500);
  assert.ok(trajectory.markdown.length <= 500, `markdown length ${trajectory.markdown.length} > 500`);
  assert.equal(trajectory.charCount, trajectory.markdown.length);
  assert.equal(trajectory.truncated, true);
});

test('the full view keeps more turns, larger text and only drops thinking', () => {
  const trajectory = buildSessionTrajectory(makeSession(3), { view: 'full' });
  assert.equal(trajectory.view, 'full');
  assert.equal(trajectory.charBudget, 120_000);
  assert.equal(trajectory.stats.droppedNoiseEvents, 3); // only thinking is stripped in full
  assert.equal(trajectory.turns.length, 3);
});

test('buildSessionTrajectory output is deterministic', () => {
  const a = buildSessionTrajectory(makeSession(5), { view: 'full' });
  const b = buildSessionTrajectory(makeSession(5), { view: 'full' });
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('1session trajectory rejects an invalid --view and non-positive numeric flags', async () => {
  const run = async (args: string[]): Promise<{ code: number; stderr: string }> => {
    try {
      await promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', path.resolve('bin/1session.ts'), ...args],
        { env: { ...process.env, HOME: os.homedir() } },
      );
      return { code: 0, stderr: '' };
    } catch (error) {
      const failure = error as { code?: number; stderr?: string };
      return { code: failure.code ?? 1, stderr: failure.stderr ?? '' };
    }
  };

  const badView = await run(['trajectory', 'x', '--view', 'bogus', '--no-index']);
  assert.notEqual(badView.code, 0);
  assert.match(badView.stderr, /--view must be handoff, brief or full/);

  const zeroChars = await run(['trajectory', 'x', '--max-chars', '0', '--no-index']);
  assert.notEqual(zeroChars.code, 0);
  assert.match(zeroChars.stderr, /--max-chars must be a positive integer/);

  const zeroTurns = await run(['trajectory', 'x', '--max-turns', '0', '--no-index']);
  assert.notEqual(zeroTurns.code, 0);
  assert.match(zeroTurns.stderr, /--max-turns must be a positive integer/);
});

test('resolveSession resolves a session-<uuid> prefixed id against the bare uuid', async () => {
  const uuid = '27eaacb3-14b2-4078-8565-225448b83b7e';
  const candidate = { id: uuid, path: '/tmp/fake-session.jsonl', mtimeMs: 0, sizeBytes: 0 };
  const adapter: ProviderAdapter = {
    provider: 'dsh',
    async listCandidates() {
      return [candidate];
    },
    async scanRef(item) {
      return { id: item.id, provider: 'dsh', path: item.path };
    },
    async parse() {
      throw new Error('parse is not used by resolveSession');
    },
  };

  // Isolate the resolver to the single fake adapter so nothing touches real disks.
  const original = adapters.splice(0, adapters.length, adapter);
  try {
    assert.equal((await resolveSession(uuid))?.candidate.id, uuid);
    assert.equal((await resolveSession(`session-${uuid}`))?.candidate.id, uuid);
    assert.equal(await resolveSession('session-not-a-uuid'), undefined);
  } finally {
    adapters.splice(0, adapters.length, ...original);
  }
});

test('buildSessionTrajectory includes redacted todo trajectory, delegations, and cross-session messages across turns', () => {
  const session: NormalizedSession = {
    ref: {
      id: 'traj-collab-1',
      provider: 'dsh',
      path: '/tmp/traj-collab-1.jsonl',
      workspace: '/tmp/ws',
      title: 'Multi-turn handoff session',
      createdAt: '2026-12-07T08:00:00.000Z',
      updatedAt: '2026-12-07T08:10:00.000Z',
    },
    artifacts: [],
    stats: {
      models: ['antigravity'],
      branches: ['main'],
      fileChanges: [],
      uploads: [],
      backgroundTasks: [],
      turnBoundaries: [],
      commands: [],
      extras: {},
    },
    turns: [
      { id: 't#0', index: 0, kind: 'user', text: 'Run PR-T1 and PR-T2', timestamp: '2026-12-07T08:00:01.000Z' },
      {
        id: 't#1', index: 1, kind: 'tool_call', callId: 'c1', toolName: 'update_steps',
        toolArgs: {
          steps: [
            { title: 'Ship PR-T1 with token=sk-secretvalue1234567890', status: 'in_progress' },
            { title: 'Ship PR-T2', status: 'pending' },
          ],
        },
        timestamp: '2026-12-07T08:00:05.000Z',
      },
      { id: 't#2', index: 2, kind: 'tool_result', callId: 'c1', toolResult: 'OK', isError: false, timestamp: '2026-12-07T08:00:06.000Z' },
      {
        id: 't#3', index: 3, kind: 'tool_call', callId: 'c2', toolName: 'mcp_dreammate-node_dreammate_invoke',
        toolArgs: {
          service_id: 'mcp-a2a-approval',
          method: 'mcp-a2a-approval.a2a_task_dispatch',
          params: { title: 'PR-T1 worker ghp_secret1234567890', purpose: 'pr-delivery-worker', roleId: 'pr-delivery', targetId: 'legacy:scott-mac-dsh' },
        },
        timestamp: '2026-12-07T08:01:00.000Z',
      },
      {
        id: 't#4', index: 4, kind: 'tool_result', callId: 'c2',
        toolResult: JSON.stringify({ jobId: 'job-1111-2222' }),
        isError: false, timestamp: '2026-12-07T08:01:01.000Z',
      },
      {
        id: 't#5', index: 5, kind: 'tool_call', callId: 'c3', toolName: 'mcp_oneagents-conversation_conversation_send',
        toolArgs: { toSessionId: 'session-peer-1', summary: 'Aligned PR-T1 Bearer tok_secret999', expectsReply: true },
        timestamp: '2026-12-07T08:02:00.000Z',
      },
      {
        id: 't#6', index: 6, kind: 'tool_result', callId: 'c3',
        toolResult: JSON.stringify({ messageId: 'session-msg:msg-1', toSessionId: 'session-peer-1' }),
        isError: false, timestamp: '2026-12-07T08:02:01.000Z',
      },
      { id: 't#7', index: 7, kind: 'assistant', text: 'PR-T1 dispatched.', timestamp: '2026-12-07T08:02:10.000Z' },
      { id: 't#8', index: 8, kind: 'user', text: 'Move on to PR-T2 and PR-T3', timestamp: '2026-12-07T08:05:00.000Z' },
      {
        id: 't#9', index: 9, kind: 'tool_call', callId: 'c4', toolName: 'update_steps',
        toolArgs: {
          steps: [
            { title: 'Ship PR-T1 with token=sk-secretvalue1234567890', status: 'done' },
            { title: 'Ship PR-T2', status: 'in_progress' },
          ],
        },
        timestamp: '2026-12-07T08:05:10.000Z',
      },
      { id: 't#10', index: 10, kind: 'tool_result', callId: 'c4', toolResult: 'OK', isError: false, timestamp: '2026-12-07T08:05:11.000Z' },
      {
        id: 't#11', index: 11, kind: 'tool_call', callId: 'c5', toolName: 'update_steps',
        toolArgs: {
          steps: [
            { title: 'Ship PR-T2', status: 'done' },
            { title: 'Ship PR-T3', status: 'pending' },
          ],
        },
        timestamp: '2026-12-07T08:06:00.000Z',
      },
      { id: 't#12', index: 12, kind: 'tool_result', callId: 'c5', toolResult: 'OK', isError: false, timestamp: '2026-12-07T08:06:01.000Z' },
      { id: 't#13', index: 13, kind: 'assistant', text: 'PR-T2 done; PR-T3 pending.', timestamp: '2026-12-07T08:06:10.000Z' },
    ],
  };

  const traj = buildSessionTrajectory(session, { view: 'brief' });
  assert.equal(traj.todos?.total, 3);
  assert.deepEqual(traj.todos?.counts, { done: 2, in_progress: 0, pending: 1, skipped: 0, failed: 0, other: 0 });
  assert.deepEqual(traj.todos?.events, { snapshots: 3, created: 3, updated: 1, closed: 2 });
  assert.equal(traj.todos?.items[0]!.inLatest, false, 'earlier done milestone remains in history with inLatest=false');
  assert.deepEqual(traj.todos?.items[0]!.transitions, ['in_progress', 'done']);
  assert.deepEqual(traj.todos?.items[1]!.transitions, ['pending', 'in_progress', 'done']);
  assert.equal(traj.todos?.items[1]!.firstTurn, 1);
  assert.equal(traj.todos?.items[1]!.lastTurn, 2);
  assert.equal(traj.delegations?.length, 1);
  assert.equal(traj.delegations![0]!.jobId, 'job-1111-2222');
  assert.equal(traj.delegations![0]!.ok, true);
  assert.equal(traj.messages?.length, 1);
  assert.equal(traj.messages![0]!.messageId, 'session-msg:msg-1');
  assert.equal(traj.messages![0]!.toSessionId, 'session-peer-1');

  const serialized = JSON.stringify(traj);
  assert.ok(!serialized.includes('sk-secretvalue1234567890'), 'todo secret must be redacted');
  assert.ok(!serialized.includes('ghp_secret1234567890'), 'delegation secret must be redacted');
  assert.ok(!serialized.includes('tok_secret999'), 'message secret must be redacted');
  assert.match(traj.markdown, /## 待办轨迹（共 3 项 · 完成 2 · 进行中 0 · 待办 1/);
  assert.match(traj.markdown, /## 外派任务（1 次）/);
  assert.match(traj.markdown, /## 跨会话消息（1 条）/);
});

test('buildSessionTrajectory handoff view keeps turn 1 plus the tail within an 8k budget', () => {
  const handoff = buildSessionTrajectory(makeSession(30), { view: 'handoff' });
  assert.equal(handoff.view, 'handoff');
  assert.equal(handoff.charBudget, 8_000);
  assert.ok(handoff.markdown.length <= 8_000);
  assert.deepEqual(handoff.turns.map((turn) => turn.no), [1, 27, 28, 29, 30]);
  assert.equal(handoff.truncated, true);
});

test('buildSessionTrajectory surfaces redacted DSH Timeline reports, task trees, last-mile gap, and obeys maxChars', () => {
  const base = makeSession(4);
  base.turns.forEach((turn, idx) => {
    turn.source = { record: idx, block: 0, key: `k:${idx}`, checksum: `c:${idx}`, nativeId: `seq:${idx + 1}` };
  });
  base.stats.timeline = {
    source: 'dsh:timeline',
    latestTreeId: 'tree-main',
    treeEvents: { snapshots: 2, created: 2, updated: 1, closed: 1 },
    trees: [
      {
        id: 'tree-main',
        title: 'Handoff Tree',
        description: 'Deliver feature with token=sk-treeSecretValue1234567890',
        tasks: [
          {
            id: 't1',
            title: 'Implement parser',
            status: 'done',
            note: 'Completed using Bearer secretBearerToken999',
            firstEventIndex: 0,
            lastEventIndex: 4,
            transitions: ['in_progress', 'done'],
          },
          {
            id: 't2',
            title: 'Ship release',
            status: 'in_progress',
            note: 'Pending final check',
            firstEventIndex: 5,
            lastEventIndex: 10,
            transitions: ['pending', 'in_progress'],
          },
        ],
      },
    ],
    reports: [
      {
        id: 'r0-covered',
        level: 0,
        start: '2026-12-15T08:00:00.000Z',
        end: '2026-12-15T08:15:00.000Z',
        children: [],
        source: 'model',
        contextSeq: 5,
        summary: { progress: ['Covered child report should be hidden.'], uncertainties: [], userActions: [] },
      },
      {
        id: 'r1-rollup',
        level: 1,
        start: '2026-12-15T08:00:00.000Z',
        end: '2026-12-15T08:30:00.000Z',
        children: ['r0-covered'],
        source: 'model',
        contextSeq: 10,
        summary: {
          progress: ['Verified parser with ghp_secretTimelineToken123456.'],
          uncertainties: ['Waiting on integration test.'],
          userActions: ['Approve release tag.'],
        },
      },
    ],
  };

  const handoff = buildSessionTrajectory(base, { view: 'handoff' });
  assert.equal(handoff.todos?.source, 'timeline/tree');
  assert.equal(handoff.todos?.total, 2);
  assert.deepEqual(handoff.timeline?.effectiveReports?.map((r) => r.id), ['r1-rollup']);
  assert.equal(handoff.timeline?.latestReportSeq, 10);
  assert.ok((handoff.timeline?.tailTurnsAfterReport ?? 0) >= 1, 'tail turns after seq:10 must be detected');

  const serialized = JSON.stringify(handoff);
  assert.ok(!serialized.includes('sk-treeSecretValue1234567890'), 'tree description secret must be redacted');
  assert.ok(!serialized.includes('secretBearerToken999'), 'task note secret must be redacted');
  assert.ok(!serialized.includes('ghp_secretTimelineToken123456'), 'report progress secret must be redacted');
  assert.match(handoff.markdown, /## 时间轴报告（DSH 原生摘要/);
  assert.match(handoff.markdown, /## 任务时间轴（timeline\/tree/);
  assert.match(handoff.markdown, /末次时间轴报告截止 `seq:10`/);
  assert.ok(!handoff.markdown.includes('Covered child report should be hidden'));
  assert.ok(!handoff.markdown.includes('## 待办轨迹'));

  const tight = buildSessionTrajectory(base, { view: 'handoff', maxChars: 600 });
  assert.ok(tight.markdown.length <= 600, `tight markdown length ${tight.markdown.length} > 600`);
  assert.equal(tight.charCount, tight.markdown.length);
  assert.equal(tight.truncated, true);
});
