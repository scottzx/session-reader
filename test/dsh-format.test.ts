import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test, { type TestContext } from 'node:test';
import { buildOverview } from '../src/overview.js';
import { dshAdapter } from '../src/parsers/dsh.js';
import { readCall, readEvents, readOriginalRecords, readTurnDirectory, readTurns } from '../src/reader.js';
import { loadSession, resolveSession } from '../src/resolver.js';
import { searchSessions } from '../src/search.js';
import { openStore, resetStoreCache } from '../src/store/db.js';
import { indexSession } from '../src/store/indexer.js';
import { findSessionRow } from '../src/store/read.js';
import { readSessionTurns, resetTelemetryCache } from '../src/telemetry.js';
import { summarizeTurns, turnNoAt, turnStarts } from '../src/turns.js';
import type { SessionCandidate } from '../src/parsers/provider.js';

const id = '43782a8a-68a3-4cfd-a42c-1d40b5bd0a1e';
const sessionId = `dsh:${id}`;
const title = '合并到main并发布npm包';

async function fixture(t: TestContext, run: (dir: string, write: (version: number, lines: unknown[]) => Promise<SessionCandidate>) => Promise<void>) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), '1session-dsh-format-'));
  const dir = path.join(home, '.dsh', 'sessions', 'project', `session-${id}`);
  await fs.mkdir(dir, { recursive: true });
  const previous = process.env.SESSION_READER_DB;
  const previousDshHome = process.env.DSH_HOME;
  process.env.SESSION_READER_DB = path.join(home, 'index.db');
  process.env.DSH_HOME = path.join(home, '.dsh');
  resetStoreCache();
  t.mock.method(os, 'homedir', () => home);
  const write = async (version: number, lines: unknown[]) => {
    const file = path.join(dir, `session.v${version}.jsonl.zstd`);
    await fs.writeFile(file, Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(line) + '\n')))));
    const stat = await fs.stat(file);
    return { id, path: file, mtimeMs: stat.mtimeMs, sizeBytes: stat.size };
  };
  try { await run(dir, write); }
  finally {
    (await openStore()).close(); resetStoreCache(); t.mock.restoreAll();
    if (previous === undefined) delete process.env.SESSION_READER_DB; else process.env.SESSION_READER_DB = previous;
    if (previousDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousDshHome;
    await fs.rm(home, { recursive: true, force: true });
  }
}

function transcript(version: number) {
  const lines: Record<string, unknown>[] = [{ type: 'session', version, id: `session-${id}`, cwd: '/tmp/feature-blueprint', createdAt: 1_700_000_000_000 }];
  const add = (type: string, data: unknown) => lines.push({ type, seq: lines.length, time: 1_700_000_000_000 + lines.length * 1000, data });
  add('session/title', { title: '初始标题' });
  for (let turn = 1; turn <= 9; turn++) {
    add('turn/start', { turn });
    add('user/message', { id: `u${turn}`, source: { kind: 'user' }, content: [{ type: 'text', text: turn === 9 ? 'B' : `第 ${turn} 轮` }] });
    add('user/message', { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'injected context' }] });
    add('assistant/message', { turn, message: { id: `a${turn}`, content: [{ type: 'reasoning', text: 'private thought' }, { type: 'text', text: `第 ${turn} 轮回复` }, { type: 'tool-call', id: `c${turn}` }] } });
    if (turn < 9) add('turn/end', { turn, reason: { kind: 'completed' } });
  }
  add('session/title', { title });
  add('tool/call', { turn: 9, callId: 'publish', name: 'bash', arguments: '{"command":"npm publish @1agents/feature-blueprint"}' });
  add('tool/call', { turn: 9, callId: 'check', name: 'bash', arguments: { command: 'npm view version' } });
  add('tool/result', { turn: 9, message: { id: 'result-check', role: 'tool', toolCallId: 'check', isError: true, content: [{ type: 'text', text: 'check failed [Command finished with exit code 2]' }] } });
  add('tool/result', { turn: 9, message: { id: 'result-publish', role: 'tool', toolCallId: 'publish', isError: false, content: [{ type: 'text', text: 'published 0.2.1 [Command finished with exit code 0]' }] } });
  add('assistant/message', { turn: 9, message: { id: 'final', content: [{ type: 'text', text: '完整原文：发布成功\n等待安装验证' }] } });
  return lines;
}

test('DSH v4 discovers the current transcript and reads title, turn, native calls and original records', async (t) => fixture(t, async (_dir, write) => {
  await write(2, [{ type: 'session', version: 2 }]);
  const lines = transcript(4);
  const candidate = await write(4, lines);
  assert.deepEqual((await dshAdapter.listCandidates()).map((item) => item.path), [candidate.path]);
  assert.equal((await dshAdapter.scanRef(candidate)).title, title);
  const parsed = await dshAdapter.parse(candidate);
  assert.equal(parsed.ref.title, title);
  assert.ok(parsed.ref.titles?.some((item) => item.text === '初始标题'));
  assert.equal(parsed.turns.filter((event) => event.kind === 'user').length, 9);
  assert.equal(parsed.turns.filter((event) => event.kind === 'tool_call').length, 2);
  assert.equal(parsed.turns.at(-1)!.source?.nativeTurnId, '9');
  assert.deepEqual(parsed.turns.filter((event) => event.kind === 'tool_result').map((event) => [event.callId, event.exitCode, event.isError]), [['check', 2, true], ['publish', 0, false]]);
  for (const useIndex of [true, false]) {
    const hits = await searchSessions(title, { provider: 'dsh', useIndex });
    assert.equal(hits[0]!.session.id, id);
    assert.equal(hits[0]!.matches[0]!.kind, 'metadata');
    assert.equal((await searchSessions('private thought', { provider: 'dsh', useIndex })).length, 0);
    const page = await readTurns(sessionId, '9', { useIndex });
    assert.deepEqual(page.items.map((item) => item.content), ['B', '第 9 轮回复', '完整原文：发布成功\n等待安装验证']);
    assert.equal(page.summaries[0]!.no, 9);
    assert.equal((await readTurnDirectory(sessionId, { useIndex })).turns[8]!.status, 'unfinished');
    const call = await readCall(sessionId, 'publish', { useIndex });
    assert.deepEqual(call.items.map((item) => item.kind), ['tool_call', 'tool_result']);
    assert.equal(call.items[1]!.content, 'published 0.2.1 [Command finished with exit code 0]');
    const toolHits = await searchSessions('ignored', { provider: 'dsh', useIndex, area: 'tools', terms: ['@1agents/feature-blueprint', 'published 0.2.1'] });
    assert.equal(toolHits[0]!.groups![0]!.callId, 'publish');
    const raw = await readOriginalRecords(sessionId, [call.items[1]!.locator!], { useIndex });
    assert.equal(JSON.parse(raw.items[0]!.content).data.message.id, 'result-publish');
  }
  const oldLocator = parsed.turns.at(-1)!.locator!;
  await write(4, [...lines, { type: 'turn/end', seq: lines.length, time: 1_700_000_100_000, data: { turn: 9, reason: { kind: 'completed' } } }]);
  assert.equal((await readEvents(sessionId, [oldLocator])).items[0]!.content, '完整原文：发布成功\n等待安装验证');
  assert.equal((await readTurnDirectory(sessionId)).turns[8]!.status, 'completed');
}));

test('an indexed DSH ID follows migration from v2 to v4 without a global sweep', async (t) => fixture(t, async (_dir, write) => {
  const old = await write(2, transcript(2));
  await indexSession(await openStore(), { adapter: dshAdapter, candidate: old });
  const current = await write(4, transcript(4));
  const originalDiscovery = dshAdapter.listCandidates;
  t.mock.method(dshAdapter, 'listCandidates', async () => { throw new Error('must not enumerate sessions'); });
  assert.equal((await readTurns(sessionId, '9')).session.path, current.path);
  const hits = await searchSessions(title, { sessionId });
  assert.equal(hits[0]!.session.path, current.path);
  dshAdapter.listCandidates = originalDiscovery;
}));

test('unsupported DSH versions are reported rather than silently read as an older transcript', async (t) => fixture(t, async (_dir, write) => {
  const warnings: string[] = [];
  t.mock.method(process, 'emitWarning', (message: string | Error) => { warnings.push(String(message)); });
  await write(4, transcript(4));
  const future = await write(9, [{ type: 'session', version: 9 }]);
  assert.equal((await dshAdapter.listCandidates()).length, 0);
  assert.ok(warnings.some((message) => message.includes('v9') && message.includes(future.path)));
  const output = await promisify(execFile)(process.execPath, ['--import', 'tsx', path.resolve('bin/1session.ts'), 'list', '--provider', 'dsh', '--global', '--no-index', '--json'], { env: { ...process.env, HOME: os.homedir() } });
  assert.deepEqual(JSON.parse(output.stdout), []);
  assert.ok(output.stderr.includes('SESSION_FORMAT_UNSUPPORTED') && output.stderr.includes(future.path));
  await fs.rm(future.path);
  const mismatch = await write(4, [{ type: 'session', version: 9 }]);
  await assert.rejects(dshAdapter.parse(mismatch), /unsupported DSH.*v9/i);
  assert.ok(warnings.some((message) => message.includes(mismatch.path)));
}));

test('DSH eventless blocked turns surface in turns/turn without corrupting prior turns or subsequent numbering', async (t) => fixture(t, async (_dir, write) => {
  const lines: unknown[] = [
    { type: 'session', version: 4, id, cwd: '/tmp/work', createdAt: 1_700_000_000_000 },
    { type: 'turn/start', seq: 1, time: 1_700_000_001_000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1_700_000_001_010, data: { turn: 1, id: 'u1', content: [{ type: 'text', text: '第一轮正常提问' }] } },
    { type: 'assistant/message', seq: 3, time: 1_700_000_002_000, data: { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: '第一轮正常回答' }] } } },
    { type: 'turn/end', seq: 4, time: 1_700_000_002_500, data: { turn: 1, reason: { kind: 'completed' } } },
    {
      type: 'agent/inbox/spliced', seq: 5, time: 1_700_000_010_098,
      data: { target: 'next-turn', start: 0, inserted: [{ id: 'msg-1', role: 'user', content: [{ type: 'text', text: '[跨会话留言] 第一次尝试唤醒' }] }] },
    },
    { type: 'turn/start', seq: 6, time: 1_700_000_010_099, data: { turn: 2 } },
    { type: 'agent/inbox/spliced', seq: 7, time: 1_700_000_010_100, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'turn/end', seq: 8, time: 1_700_000_010_154, data: { turn: 2, reason: { kind: 'blocked' } } },
    {
      type: 'agent/inbox/spliced', seq: 9, time: 1_700_000_020_532,
      data: { target: 'next-step', start: 0, inserted: [{ id: 'msg-2', role: 'user', content: [{ type: 'text', text: '[跨会话留言] 第二次 steer 唤醒' }] }] },
    },
    { type: 'turn/start', seq: 10, time: 1_700_000_020_533, data: { turn: 3 } },
    { type: 'agent/inbox/spliced', seq: 11, time: 1_700_000_020_533, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
    { type: 'turn/end', seq: 12, time: 1_700_000_020_549, data: { turn: 3, reason: { kind: 'blocked' } } },
    // Subsequent resumed turn after unarchiving must stay aligned with T4 across turns and search.
    { type: 'turn/start', seq: 13, time: 1_700_000_030_000, data: { turn: 4 } },
    { type: 'user/message', seq: 14, time: 1_700_000_030_010, data: { turn: 4, id: 'u4', content: [{ type: 'text', text: '取消归档后恢复执行关键词' }] } },
    { type: 'assistant/message', seq: 15, time: 1_700_000_031_000, data: { turn: 4, message: { id: 'a4', content: [{ type: 'text', text: '已恢复并继续工作' }] } } },
    { type: 'turn/end', seq: 16, time: 1_700_000_031_500, data: { turn: 4, reason: { kind: 'completed' } } },
  ];
  const candidate = await write(4, lines);
  const parsed = await dshAdapter.parse(candidate);
  assert.equal(parsed.stats.extras['turn:blocked'], 2);

  const starts = turnStarts(parsed);
  const summaries = summarizeTurns(parsed);
  assert.deepEqual(starts, summaries.map((turn) => turn.events[0]));
  assert.equal(summaries.length, 4);
  assert.equal(summaries[0]!.status, 'completed', 'prior completed turn must not be corrupted by subsequent blocked turns');
  assert.equal(summaries[1]!.status, 'blocked');
  assert.equal(summaries[1]!.eventCount, 0);
  assert.equal(summaries[1]!.durationMs, 55);
  assert.match(summaries[1]!.prompt, /第一次尝试唤醒/);
  assert.match(summaries[1]!.evidence[0]!, /blocked.*55ms/);
  assert.equal(summaries[2]!.status, 'blocked');
  assert.equal(summaries[2]!.durationMs, 16);
  assert.match(summaries[2]!.prompt, /第二次 steer 唤醒/);
  assert.equal(summaries[3]!.status, 'completed');
  assert.equal(turnNoAt(starts, summaries[3]!.events[0]), 4);

  for (const useIndex of [false, true]) {
    const dir = await readTurnDirectory(sessionId, { useIndex });
    assert.deepEqual(dir.turns.map((turn) => [turn.no, turn.status]), [
      [1, 'completed'],
      [2, 'blocked'],
      [3, 'blocked'],
      [4, 'completed'],
    ]);
    const blockedPage = await readTurns(sessionId, '2', { useIndex });
    assert.equal(blockedPage.summaries[0]!.no, 2);
    assert.equal(blockedPage.summaries[0]!.status, 'blocked');
    assert.equal(blockedPage.items.length, 0);

    const hits = await searchSessions('取消归档后恢复执行关键词', { provider: 'dsh', useIndex });
    assert.equal(hits[0]!.groups![0]!.turn, 4, 'search turn number must stay aligned with turns after blocked turns');
  }
}));

test('DSH ACP transcripts parse acpTool lifecycle, exit codes, Path edits, attempt chunks, and latest steps', (t) => fixture(t, async (dir) => {
  const acpId = '44444444-1111-4222-8333-444444444444';
  const home = path.resolve(dir, '../../../..');
  const workspace = path.join(home, 'repo');
  const editedFile = path.join(workspace, 'src', 'cache.ts');
  const acpDir = path.join(home, '.dsh', 'sessions', 'proj', `session-${acpId}`);
  await fs.mkdir(acpDir, { recursive: true });
  await fs.writeFile(path.join(acpDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from([
    JSON.stringify({ type: 'session', version: 4, id: `session-${acpId}`, cwd: workspace, createdAt: 1_796_637_000_000 }),
    JSON.stringify({ type: 'session/title', seq: 1, time: 1_796_637_000_500, data: { title: 'ACP Handoff Test' } }),
    JSON.stringify({ type: 'turn/start', seq: 2, time: 1_796_637_001_000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 3, time: 1_796_637_001_010, data: { id: 'u1', content: [{ type: 'text', text: 'Implement cache and open PR #130' }], source: { kind: 'user' } } }),
    JSON.stringify({ type: 'todo/write', seq: 4, time: 1_796_637_002_000, data: { todos: [{ content: 'Implement cache', status: 'in_progress' }, { content: 'Open PR #130', status: 'pending' }] } }),
    JSON.stringify({
      type: 'assistant/message',
      seq: 5,
      time: 1_796_637_005_000,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1',
          role: 'assistant',
          source: { model: 'antigravity' },
          content: [
            {
              type: 'text',
              text: '',
              acpTool: {
                turn: 1,
                step: 1,
                sequence: 1,
                tool: {
                  toolCallId: 'call_bash_ok',
                  title: 'git status',
                  name: 'Bash',
                  status: 'in_progress',
                  kind: 'execute',
                  rawInput: { CommandLine: 'git status', WaitMsBeforeAsync: 5000 },
                },
              },
            },
            {
              type: 'text',
              text: '',
              acpTool: {
                turn: 1,
                step: 1,
                sequence: 2,
                tool: {
                  toolCallId: 'call_bash_ok',
                  title: 'git status',
                  name: 'Bash',
                  status: 'completed',
                  kind: 'execute',
                  rawInput: { CommandLine: 'git status', WaitMsBeforeAsync: 5000 },
                  content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.\n\nCommand output:\non branch main' } }],
                },
              },
            },
            {
              type: 'text',
              text: '',
              acpTool: {
                turn: 1,
                step: 1,
                sequence: 3,
                tool: {
                  toolCallId: 'call_bash_fail',
                  title: 'npm test',
                  name: 'Bash',
                  status: 'failed',
                  kind: 'execute',
                  rawInput: { CommandLine: 'npm test' },
                  content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 1.\n\nfailing test' } }],
                },
              },
            },
            {
              type: 'text',
              text: '',
              acpTool: {
                turn: 1,
                step: 1,
                sequence: 4,
                tool: {
                  toolCallId: 'call_edit_1',
                  title: 'File src/cache.ts',
                  name: 'Edit',
                  status: 'completed',
                  kind: 'edit',
                  rawInput: { Path: editedFile, Target: 'a', Replacement: 'b' },
                  locations: [{ path: editedFile }],
                  content: [{ type: 'content', content: { type: 'text', text: 'edited' } }],
                },
              },
            },
            {
              type: 'text',
              text: '',
              acpTool: {
                turn: 1,
                step: 1,
                sequence: 5,
                tool: {
                  toolCallId: 'call_mcp_1',
                  title: 'Run mcp_dreammate-node_dreammate_invoke',
                  name: 'Tool',
                  status: 'completed',
                  kind: 'other',
                  rawInput: { service_id: 'mcp-a2a-approval', method: 'a2a_task_list' },
                  content: [{ type: 'content', content: { type: 'text', text: '{"ok":true}' } }],
                },
              },
            },
            {
              type: 'text',
              text: '',
              acpTool: {
                turn: 1,
                step: 1,
                sequence: 6,
                tool: {
                  toolCallId: 'call_steps_1',
                  title: 'Run update_steps',
                  name: 'Tool',
                  status: 'completed',
                  kind: 'other',
                  rawInput: {
                    steps: [
                      { title: 'Implement cache', status: 'done' },
                      { title: 'Open PR #130', status: 'in_progress' },
                      { title: 'Polish H5 mobile UX', status: 'pending' },
                    ],
                  },
                },
              },
            },
            { type: 'text', text: 'Cache implemented; opening PR #130 next.' },
          ],
        },
      },
    }),
    JSON.stringify({ type: 'turn/end', seq: 6, time: 1_796_637_006_000, data: { turn: 1, reason: { kind: 'completed' } } }),
    JSON.stringify({ type: 'turn/start', seq: 7, time: 1_796_637_010_000, data: { turn: 2 } }),
    JSON.stringify({ type: 'user/message', seq: 8, time: 1_796_637_010_010, data: { id: 'u2', content: [{ type: 'text', text: 'Continue with H5 worktree' }], source: { kind: 'user' } } }),
    JSON.stringify({
      type: 'assistant/attempt',
      seq: 9,
      time: 1_796_637_020_000,
      data: {
        turn: 2,
        step: 1,
        stream: [
          {
            type: 'chunk',
            time: 1_796_637_012_000,
            chunk: {
              type: 'block-end',
              block: {
                type: 'text',
                text: '',
                acpTool: {
                  turn: 2,
                  step: 1,
                  sequence: 1,
                  tool: {
                    toolCallId: 'call_open_attempt',
                    title: 'git worktree add',
                    name: 'Bash',
                    status: 'in_progress',
                    kind: 'execute',
                    rawInput: { CommandLine: 'git worktree add .1agents/worktrees/h5 origin/main' },
                  },
                },
              },
            },
          },
        ],
      },
    }),
    JSON.stringify({ type: 'turn/end', seq: 10, time: 1_796_637_021_000, data: { turn: 2, reason: { kind: 'error', message: 'quota reached' } } }),
  ].join('\n') + '\n')));

  for (const useIndex of [false, true]) {
    const session = await loadSession(`session-${acpId}`, { useIndex });
    const overview = buildOverview(session);
    assert.equal(overview.stats.events.tool_call, 6, `deduplicated tool_call count (useIndex=${useIndex})`);
    assert.equal(overview.stats.events.tool_result, 5, 'only completed/failed calls emit tool_result; open attempt stays open');
    assert.equal(overview.stats.commands, 3, 'two Bash calls in turn 1 plus one in turn 2 attempt');
    assert.equal(overview.stats.errors, 1, 'exit code 1 counted as error');
    assert.equal(overview.stats.filesChanged, 1, 'ACP Edit with capitalized Path counted as observed file write');
    assert.equal(overview.stats.filesByProvenance.observed, 1);
    assert.ok(session.turns.some((event) => event.kind === 'tool_call' && event.toolName === 'mcp_dreammate-node_dreammate_invoke'));
    assert.ok(session.turns.some((event) => event.kind === 'tool_call' && event.toolName === 'update_steps'));
    assert.equal(overview.steps?.source, 'update_steps');
    assert.equal(overview.steps?.turn, 1);
    assert.deepEqual(overview.steps?.items, [
      { title: 'Implement cache', status: 'done' },
      { title: 'Open PR #130', status: 'in_progress' },
      { title: 'Polish H5 mobile UX', status: 'pending' },
    ]);
    assert.match(overview.markdown, /末轮进度清单（update_steps · T1 · 1\/3 完成）/);
    assert.match(overview.markdown, /\[in_progress\] Open PR #130/);
    assert.equal(overview.todos?.total, 3, 'mirrored todo/write in same turn must not duplicate update_steps items');
    assert.deepEqual(overview.todos?.counts, { done: 1, in_progress: 1, pending: 1, skipped: 0, failed: 0, other: 0 });
    assert.equal(overview.todos?.events.created, 3);
    assert.equal(overview.todos?.events.closed, 1);
    assert.deepEqual(overview.todos?.items.map((item) => item.inLatest), [true, true, true]);
    assert.match(overview.markdown, /## 待办轨迹（共 3 项 · 完成 1 · 进行中 1 · 待办 1｜过程：新建 3 · 推进 0 · 关闭 1）/);

    const turns = summarizeTurns(session);
    assert.equal(turns[0]!.commands, 2);
    assert.equal(turns[0]!.errors, 1);
    assert.equal(turns[0]!.files.length, 1);
    assert.equal(turns[1]!.commands, 1);
    assert.equal(turns[1]!.status, 'unfinished');
  }

  resetTelemetryCache();
  const telemetry = await readSessionTurns(`session-${acpId}`, { metadataOnly: true });
  assert.equal(telemetry.available, true);
  assert.equal(telemetry.turns[0]!.toolCalls, 5);
  assert.equal(telemetry.turns[1]!.toolCalls, 1);
  assert.ok(!JSON.stringify(telemetry).includes('Open PR #130'));
}));

test('session- prefix resolves across resolver, index findSessionRow, reader, search, and enforces ambiguity checks', (t) => fixture(t, async (dir) => {
  const home = path.resolve(dir, '../../../..');
  const idA = 'abcd1234-1111-4222-8333-444444444444';
  const idB = 'abcd1234-9999-4222-8333-444444444444';
  for (const [sid, sessionTitle] of [[idA, 'Session Alpha'], [idB, 'Session Beta']] as const) {
    const sDir = path.join(home, '.dsh', 'sessions', 'proj', `session-${sid}`);
    await fs.mkdir(sDir, { recursive: true });
    await fs.writeFile(path.join(sDir, 'session.v4.jsonl'), [
      JSON.stringify({ type: 'session', version: 4, id: `session-${sid}`, cwd: home }),
      JSON.stringify({ type: 'session/title', seq: 1, time: 1_796_637_000_500, data: { title: sessionTitle } }),
      JSON.stringify({ type: 'user/message', seq: 2, time: 1_796_637_001_000, data: { id: 'u1', content: [{ type: 'text', text: `Needle for ${sessionTitle}` }], source: { kind: 'user' } } }),
    ].join('\n') + '\n');
  }

  for (const form of [`session-${idA}`, `dsh:session-${idA}`, 'session-abcd1234-1111']) {
    const resolved = await resolveSession(form);
    assert.equal(resolved?.ref.id, idA, `resolveSession(${form})`);
    const loaded = await loadSession(form, { useIndex: true });
    assert.equal(loaded.ref.id, idA, `loadSession(${form})`);
    const turnDir = await readTurnDirectory(form, { useIndex: true });
    assert.equal(turnDir.session.id, idA, `readTurnDirectory(${form})`);
    const hits = await searchSessions('Session Alpha', { sessionId: form, useIndex: true });
    assert.equal(hits.length, 1, `searchSessions(${form})`);
    assert.equal(hits[0]!.session.id, idA);
  }

  await loadSession(`session-${idB}`, { useIndex: true });
  const db = await openStore();
  assert.equal(findSessionRow(db, `session-${idA}`)?.id, `dsh:${idA}`);
  assert.equal(findSessionRow(db, `dsh:session-${idA}`)?.id, `dsh:${idA}`);
  assert.equal(findSessionRow(db, 'session-abcd1234-1111')?.id, `dsh:${idA}`);

  await assert.rejects(() => resolveSession('session-abcd1234'), /ambiguous session ID/);
  assert.throws(() => findSessionRow(db, 'session-abcd1234'), /ambiguous session ID/);
}));
