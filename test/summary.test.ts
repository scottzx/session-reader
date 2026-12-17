import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import test, { type TestContext } from 'node:test';
import {
  buildSessionSummary,
  SessionSummaryError,
  SUMMARY_DEFAULT_MAX_CHARS,
  SUMMARY_MAX_MAX_CHARS,
  SUMMARY_MIN_MAX_CHARS,
} from '../src/summary.js';
import { emptyProviderStats, type NormalizedSession, type TurnBoundary, type TurnEvent } from '../src/types.js';

const SESSION_ID = '9f8e7d6c-1234-4abc-8def-0123456789ab';
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const stamp = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, '0')}Z`;

type DraftEvent = Omit<TurnEvent, 'id' | 'index' | 'locator'>;

function sessionOf(
  drafts: DraftEvent[],
  options: { title?: string; boundaries?: TurnBoundary[] } = {},
): NormalizedSession {
  const stats = emptyProviderStats();
  stats.turnBoundaries = options.boundaries ?? [];
  return {
    ref: {
      id: SESSION_ID,
      provider: 'dsh',
      path: '/tmp/summary-test.jsonl',
      title: options.title ?? '摘要测试会话',
    },
    turns: drafts.map((draft, index) => ({ id: `e${index}`, index, locator: `event:test-${index}`, ...draft })),
    artifacts: [],
    stats,
  };
}

test('summarize reads only the last completed turn and its final assistant answer', () => {
  const session = sessionOf([
    { kind: 'user', text: '先做第一项', timestamp: stamp(1) },
    { kind: 'assistant', text: '第一轮的旧答复', timestamp: stamp(2) },
    { kind: 'user', text: '再做第二项', timestamp: stamp(3) },
    { kind: 'assistant', text: '中间过程说明，不是最终答复', timestamp: stamp(4) },
    { kind: 'tool_call', toolName: 'Bash', toolArgs: { command: 'ls' }, callId: 'c1', timestamp: stamp(5) },
    { kind: 'tool_result', toolResult: 'ok', isError: false, exitCode: 0, callId: 'c1', timestamp: stamp(6) },
    { kind: 'assistant', text: '最终答复：完成。', timestamp: stamp(7) },
    { kind: 'user', text: '再来一项', timestamp: stamp(8) },
    { kind: 'tool_call', toolName: 'Bash', toolArgs: { command: 'sleep 10' }, callId: 'c2', timestamp: stamp(9) },
  ]);

  const brief = buildSessionSummary(session, { scope: 'final-answer' });
  assert.equal(brief.schemaVersion, '1.0.0');
  assert.equal(brief.kind, 'session-notice-brief');
  assert.deepEqual(brief.session, { provider: 'dsh', id: SESSION_ID, title: '摘要测试会话' });
  assert.equal(brief.source.scope, 'final-answer');
  assert.equal(brief.source.turn, 2, 'the trailing interrupted turn is not a completed turn');
  assert.equal(brief.source.locator, 'event:test-6');
  assert.equal(brief.source.finishedAt, stamp(7));
  assert.equal(brief.source.textSha256, createHash('sha256').update('最终答复：完成。').digest('hex'));
  assert.equal(brief.summary.format, 'markdown');
  assert.equal(brief.summary.text, '最终答复：完成。');
  assert.equal(brief.summary.charCount, Array.from('最终答复：完成。').length);
  assert.equal(brief.summary.maxChars, SUMMARY_DEFAULT_MAX_CHARS);
  assert.equal(brief.summary.truncated, false);
  assert.equal(brief.redacted, true);
  assert.equal(brief.redactionCount, 0);
  assert.equal(JSON.stringify(brief).includes('第一轮的旧答复'), false);
  assert.equal(JSON.stringify(brief).includes('中间过程说明'), false);
  assert.deepEqual(Object.keys(brief).sort(), [
    'kind', 'redacted', 'redactionCount', 'schemaVersion', 'session', 'source', 'summary',
  ]);
});

test('summarize is deterministic and does not require a template to choose a boundary', () => {
  const session = sessionOf([
    { kind: 'user', text: '问', timestamp: stamp(1) },
    { kind: 'assistant', text: '甲'.repeat(600), timestamp: stamp(2) },
  ]);
  const first = buildSessionSummary(session, { maxChars: 500 });
  const second = buildSessionSummary(session, { maxChars: 500 });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.summary.truncated, true);
  assert.equal(first.summary.charCount, 500);
  assert.equal(first.summary.text, '甲'.repeat(500));
});

test('500 code points: an exact sentence boundary is kept instead of cutting the next sentence', () => {
  const sentence = `${'甲'.repeat(499)}。`;
  assert.equal(Array.from(sentence).length, 500);
  const session = sessionOf([
    { kind: 'user', text: '问', timestamp: stamp(1) },
    { kind: 'assistant', text: `${sentence}${'乙'.repeat(200)}。`, timestamp: stamp(2) },
  ]);
  const brief = buildSessionSummary(session, { maxChars: 500 });
  assert.equal(brief.summary.charCount, 500);
  assert.equal(brief.summary.text, sentence);
  assert.equal(brief.summary.truncated, true);
  assert.equal(brief.summary.maxChars, 500);
});

test('under 500 code points: the cut lands on the sentence end before the budget', () => {
  const sentence = `${'甲'.repeat(497)}。`;
  assert.equal(Array.from(sentence).length, 498);
  const session = sessionOf([
    { kind: 'user', text: '问', timestamp: stamp(1) },
    { kind: 'assistant', text: `${sentence}${'乙'.repeat(200)}。`, timestamp: stamp(2) },
  ]);
  const brief = buildSessionSummary(session, { maxChars: 500 });
  assert.equal(brief.summary.text, sentence);
  assert.equal(brief.summary.charCount, 498);
  assert.equal(brief.summary.truncated, true);
});

test('a 500-code-point answer is not truncated', () => {
  const answer = `${'甲'.repeat(499)}。`;
  const session = sessionOf([
    { kind: 'user', text: '问', timestamp: stamp(1) },
    { kind: 'assistant', text: answer, timestamp: stamp(2) },
  ]);
  const brief = buildSessionSummary(session, { maxChars: 500 });
  assert.equal(brief.summary.text, answer);
  assert.equal(brief.summary.charCount, 500);
  assert.equal(brief.summary.truncated, false);
});

test('the 80-character minimum truncates on a list boundary rather than inside an item', () => {
  const items = ['a', 'b', 'c'].map((letter) => `- ${letter.repeat(30)}`);
  const session = sessionOf([
    { kind: 'user', text: '问', timestamp: stamp(1) },
    { kind: 'assistant', text: `${items.join('\n')}\n`, timestamp: stamp(2) },
  ]);
  const brief = buildSessionSummary(session, { maxChars: SUMMARY_MIN_MAX_CHARS });
  assert.equal(brief.summary.maxChars, 80);
  assert.equal(brief.summary.text, `${items[0]}\n${items[1]}`);
  assert.equal(brief.summary.charCount, 65);
  assert.equal(brief.summary.truncated, true);
  assert.equal(brief.summary.text.includes('cccc'), false);
});

test('truncation counts Unicode code points and never splits a surrogate pair', () => {
  const emoji = '😀'.repeat(300);
  const session = sessionOf([
    { kind: 'user', text: '问', timestamp: stamp(1) },
    { kind: 'assistant', text: emoji, timestamp: stamp(2) },
  ]);
  const brief = buildSessionSummary(session, { maxChars: 80 });
  assert.equal(brief.summary.charCount, 80);
  assert.equal(brief.summary.text.length, 160, 'UTF-16 length differs from code point count');
  assert.equal(Array.from(brief.summary.text).length, 80);
  assert.equal(brief.summary.text, '😀'.repeat(80));
  assert.equal(loneSurrogate.test(brief.summary.text), false);
  assert.equal(brief.summary.truncated, true);

  const punctuated = sessionOf([
    { kind: 'user', text: '问', timestamp: stamp(1) },
    { kind: 'assistant', text: `${'😀'.repeat(79)}。${'乙'.repeat(100)}`, timestamp: stamp(2) },
  ]);
  const atBoundary = buildSessionSummary(punctuated, { maxChars: 80 });
  assert.equal(atBoundary.summary.text, `${'😀'.repeat(79)}。`);
  assert.equal(atBoundary.summary.charCount, 80);
  assert.equal(loneSurrogate.test(atBoundary.summary.text), false);
});

test('credential redaction is on by default, happens before truncation, and can be disabled', () => {
  const token = `ghp_${'a'.repeat(24)}`;
  const answer = `${'甲'.repeat(20)}${token}是凭证。${'乙'.repeat(600)}`;
  const session = sessionOf(
    [
      { kind: 'user', text: '问', timestamp: stamp(1) },
      { kind: 'assistant', text: answer, timestamp: stamp(2) },
    ],
    { title: `摘要 ${token}` },
  );
  const redacted = buildSessionSummary(session, { maxChars: 80 });
  assert.equal(redacted.redacted, true);
  assert.ok(redacted.redactionCount >= 2, 'title and answer each contain a credential');
  assert.equal(redacted.summary.text.includes(token), false);
  assert.equal(redacted.summary.text.includes('ghp_'), false);
  assert.ok(redacted.summary.text.includes('[REDACTED]'));
  assert.equal(redacted.session.title.includes(token), false);
  assert.equal(redacted.session.title.includes('[REDACTED]'), true);
  assert.equal(redacted.source.textSha256, createHash('sha256').update(answer).digest('hex'));
  assert.equal(redacted.summary.truncated, true);

  const plain = buildSessionSummary(session, { maxChars: 80, redact: false });
  assert.equal(plain.redacted, false);
  assert.equal(plain.redactionCount, 0);
  assert.ok(plain.summary.text.includes(token));
  assert.equal(plain.session.title, `摘要 ${token}`);
});

test('unfinished and missing answers fail with NO_FINAL_ANSWER', () => {
  const noTurns = sessionOf([]);
  assert.throws(
    () => buildSessionSummary(noTurns),
    (error: unknown) => error instanceof SessionSummaryError && error.code === 'NO_FINAL_ANSWER',
  );

  const onlyUser = sessionOf([{ kind: 'user', text: '只有提问', timestamp: stamp(1) }]);
  assert.throws(
    () => buildSessionSummary(onlyUser),
    (error: unknown) => error instanceof SessionSummaryError && error.code === 'NO_FINAL_ANSWER',
  );

  // An explicit provider boundary that never completed must not be promoted to a final answer.
  const unfinished = sessionOf(
    [
      { kind: 'user', text: '进行中的提问', timestamp: stamp(1) },
      { kind: 'assistant', text: '看似是答复但轮次未完成', timestamp: stamp(2) },
    ],
    { boundaries: [{ id: '1', startedAt: stamp(1), completed: false }] },
  );
  assert.throws(
    () => buildSessionSummary(unfinished),
    (error: unknown) => error instanceof SessionSummaryError && error.code === 'NO_FINAL_ANSWER',
  );
});

test('a completed turn whose final assistant text is empty fails with SUMMARY_EMPTY', () => {
  const session = sessionOf([
    { kind: 'user', text: '给我结论', timestamp: stamp(1) },
    { kind: 'assistant', text: '   \n\t  ', timestamp: stamp(2) },
  ]);
  assert.throws(
    () => buildSessionSummary(session),
    (error: unknown) =>
      error instanceof SessionSummaryError &&
      error.code === 'SUMMARY_EMPTY' &&
      /empty final assistant answer/.test(error.message),
  );
});

test('--max-chars is validated as an integer from 80 to 2000 and defaults to 500', () => {
  const session = sessionOf([
    { kind: 'user', text: '问', timestamp: stamp(1) },
    { kind: 'assistant', text: '答。', timestamp: stamp(2) },
  ]);
  assert.equal(buildSessionSummary(session).summary.maxChars, SUMMARY_DEFAULT_MAX_CHARS);
  for (const maxChars of [79, 2_001, 80.5, Number.NaN]) {
    assert.throws(
      () => buildSessionSummary(session, { maxChars }),
      /--max-chars must be an integer between 80 and 2000/,
    );
  }
  assert.equal(buildSessionSummary(session, { maxChars: 80 }).summary.maxChars, 80);
  assert.equal(buildSessionSummary(session, { maxChars: SUMMARY_MAX_MAX_CHARS }).summary.maxChars, 2000);
  assert.throws(() => buildSessionSummary(session, { scope: 'full-transcript' as never }), /--scope must be final-answer/);
});

async function dshFixture(t: TestContext): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), '1session-summary-cli-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    SESSION_READER_HOME: home,
    SESSION_READER_DB: path.join(home, 'index.db'),
    SESSION_READER_CALLER_SESSION: '',
  };
  delete env.SESSION_READER_NO_INDEX;
  delete env.SESSION_READER_SEMANTIC_DB;
  delete env.DSH_HOME;
  t.after(async () => {
    await fs.rm(home, { recursive: true, force: true });
  });
  return { home, env };
}

async function writeDshSession(
  home: string,
  id: string,
  options: { turnEnd?: boolean; answer?: string } = {},
): Promise<void> {
  const dir = path.join(home, '.dsh', 'sessions', 'project', `session-${id}`);
  await fs.mkdir(dir, { recursive: true });
  const at = (n: number) => 1_700_000_000_000 + n * 1_000;
  const lines: unknown[] = [
    { type: 'session', version: 4, id: `session-${id}`, cwd: path.join(home, 'workspace'), createdAt: at(0) },
    { type: 'session/title', seq: 1, time: at(1), data: { title: '最终答复 CLI' } },
    { type: 'turn/start', seq: 2, time: at(2), data: { turn: 1 } },
    {
      type: 'user/message', seq: 3, time: at(3),
      data: { id: `u-${id}`, source: { kind: 'user' }, content: [{ type: 'text', text: '请给出最终答复' }] },
    },
    {
      type: 'assistant/message', seq: 4, time: at(4),
      data: {
        message: {
          id: `a-${id}`,
          content: [{ type: 'text', text: options.answer ?? '这是最终答复。' }],
        },
      },
    },
  ];
  if (options.turnEnd !== false) {
    lines.push({ type: 'turn/end', seq: 5, time: at(5), data: { turn: 1, reason: { kind: 'completed' } } });
  }
  const transcript = path.join(dir, 'session.v4.jsonl.zstd');
  await fs.writeFile(transcript, Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(line)}\n`)))));
}

test('the CLI emits the session-notice-brief JSON and the documented error codes', async (t) => {
  const { home, env } = await dshFixture(t);
  const id = '11111111-1111-4111-8111-111111111111';
  const emptyId = '22222222-2222-4222-8222-222222222222';
  await writeDshSession(home, id);
  await writeDshSession(home, emptyId, { turnEnd: false });
  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, ['--import', 'tsx', path.resolve('bin/1session.ts'), ...args], { env })
      .then(
        (value) => ({ code: 0, stdout: value.stdout, stderr: value.stderr }),
        (error: { code?: number; stdout?: string; stderr?: string }) => ({
          code: error.code ?? 1,
          stdout: error.stdout ?? '',
          stderr: error.stderr ?? '',
        }),
      );

  const ok = await cli('summarize', id, '--scope', 'final-answer', '--max-chars', '500', '--json');
  const brief = JSON.parse(ok.stdout);
  assert.equal(brief.kind, 'session-notice-brief');
  assert.equal(brief.session.provider, 'dsh');
  assert.equal(brief.summary.text, '这是最终答复。');
  assert.equal(brief.summary.maxChars, 500);
  assert.equal(brief.summary.charCount, Array.from('这是最终答复。').length);
  assert.equal(brief.summary.truncated, false);
  assert.equal(brief.redacted, true);
  assert.equal(brief.source.scope, 'final-answer');
  assert.equal(brief.source.turn, 1);
  assert.equal(brief.source.locator.startsWith('event:'), true);
  assert.equal(typeof brief.source.textSha256, 'string');

  const plain = await cli('summarize', id);
  assert.match(plain.stdout, /这是最终答复。/);

  const notFound = await cli('summarize', '33333333-3333-4333-8333-333333333333', '--json');
  assert.notEqual(notFound.code, 0);
  assert.match(notFound.stderr, /SESSION_NOT_FOUND/);

  const noAnswer = await cli('summarize', emptyId, '--json');
  assert.notEqual(noAnswer.code, 0);
  assert.match(noAnswer.stderr, /NO_FINAL_ANSWER/);

  const tooSmall = await cli('summarize', id, '--max-chars', '79');
  assert.notEqual(tooSmall.code, 0);
  assert.match(tooSmall.stderr, /--max-chars must be an integer between 80 and 2000/);

  const tooLarge = await cli('summarize', id, '--max-chars', '2001');
  assert.notEqual(tooLarge.code, 0);
  assert.match(tooLarge.stderr, /--max-chars must be an integer between 80 and 2000/);

  const badScope = await cli('summarize', id, '--scope', 'transcript');
  assert.notEqual(badScope.code, 0);
  assert.match(badScope.stderr, /--scope must be final-answer/);
});
