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
  assert.match(badView.stderr, /--view must be brief or full/);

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
