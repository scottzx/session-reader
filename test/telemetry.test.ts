import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import test, { type TestContext } from 'node:test';
import {
  buildManifest,
  createServer,
  diffTodoSnapshot,
  isSessionMetadataCached,
  readSessionMetadata,
  readSessionTurns,
  resetStoreCache,
  resetTelemetryCache,
  SESSION_CAPABILITIES,
  SESSION_METHODS,
} from '../src/index.js';

function compressFrames(chunks: string[]): Buffer {
  return Buffer.concat(chunks.map((chunk) => zlib.zstdCompressSync(Buffer.from(chunk, 'utf8'))));
}

async function makeTempRoot(t: TestContext, prefix = '1session-telemetry-'): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  resetTelemetryCache();
  t.after(async () => {
    resetTelemetryCache();
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

test('diffTodoSnapshot matches 1ACP todo lifecycle semantics without retaining text', () => {
  const prev = new Map<string, string>();
  assert.equal(diffTodoSnapshot(prev, 'not-an-array'), undefined);
  assert.equal(prev.size, 0);

  // Initial snapshot: id key, duplicate content keys, idx fallback, initial closed item, non-object skipped.
  const first = diffTodoSnapshot(prev, [
    null,
    'ignored',
    { id: 't1', content: 'SECRET_TODO_1', status: 'pending' },
    { content: 'DUP_TEXT', status: 'in_progress' },
    { content: 'DUP_TEXT', status: 'done' }, // duplicate key + initial closed -> created & closed
    { status: 'pending' }, // idx:5 fallback
  ]);
  assert.deepEqual(first, { created: 4, updated: 0, closed: 1 });

  // Non-array in the middle must not wipe baseline.
  assert.equal(diffTodoSnapshot(prev, { bad: true }), undefined);
  assert.equal(prev.size, 4);

  // Second snapshot:
  // - t1: pending -> in_progress (updated)
  // - DUP_TEXT (occ 0): in_progress -> completed (closed)
  // - DUP_TEXT#1 (occ 1): done -> in_progress (reopened -> updated)
  // - idx:5 disappeared while unclosed (closed)
  const second = diffTodoSnapshot(prev, [
    { id: 't1', content: 'SECRET_TODO_1', status: 'in_progress' },
    { content: 'DUP_TEXT', status: 'completed' },
    { content: 'DUP_TEXT', status: 'in_progress' },
  ]);
  assert.deepEqual(second, { created: 0, updated: 2, closed: 2 });

  // Third snapshot: already-closed DUP_TEXT disappears (must NOT double-close), t1 cancelled (closed), DUP_TEXT#1 disappears while open (closed).
  const third = diffTodoSnapshot(prev, [
    { id: 't1', status: 'canceled' },
  ]);
  assert.deepEqual(third, { created: 0, updated: 0, closed: 2 });
});

test('readSessionMetadata and readSessionTurns parse multi-frame DSH zstd with zero content leakage and worktree resolution', async (t) => {
  const root = await makeTempRoot(t);
  const sessionsDir = path.join(root, 'sessions');
  const mainRepo = path.join(root, 'repo-main');
  const worktree = path.join(root, 'repo-wt');
  const mainGit = path.join(mainRepo, '.git');
  const wtGitDir = path.join(mainGit, 'worktrees', 'repo-wt');
  await fs.mkdir(wtGitDir, { recursive: true });
  await fs.mkdir(worktree, { recursive: true });
  await fs.writeFile(path.join(worktree, '.git'), `gitdir: ${wtGitDir}\n`);
  await fs.writeFile(path.join(wtGitDir, 'commondir'), '../..\n');

  const id = '11111111-2222-4333-8444-555555555555';
  const sessionDir = path.join(sessionsDir, 'slug-wt', `session-${id}`);
  await fs.mkdir(sessionDir, { recursive: true });

  const longTitle = `  发布验证\t标题\u0007${'x'.repeat(200)}  `;
  const preTurnTodo = JSON.stringify({
    type: 'todo/write',
    seq: 1,
    time: 1_700_000_000_500,
    data: { todos: [{ id: 'pre', content: 'SECRET_PRE_TODO', status: 'pending' }] },
  });
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: `session-${id}`, cwd: worktree, createdAt: 1_700_000_000_000 }),
    preTurnTodo,
    JSON.stringify({ type: 'turn/start', seq: 2, time: 1_700_000_001_000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 3, time: 1_700_000_001_010, data: { turn: 1, content: [{ type: 'text', text: 'SUPER_SECRET_USER_PROMPT_TOKEN_12345' }] } }),
    JSON.stringify({ type: 'step/start', seq: 4, time: 1_700_000_001_020, data: { turn: 1, step: 1 } }),
    JSON.stringify({
      type: 'assistant/message', seq: 5, time: 1_700_000_002_000,
      data: {
        turn: 1,
        usage: { inputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 10, outputTokens: 25 },
        message: { content: [{ type: 'text', text: 'SUPER_SECRET_ASSISTANT_REPLY_67890' }, { type: 'tool-call', id: 'c1' }] },
      },
    }),
    JSON.stringify({ type: 'tool/call', seq: 6, time: 1_700_000_002_050, data: { turn: 1, callId: 'c1', name: 'bash', arguments: '{"command":"echo SECRET_ARG"}' } }),
    JSON.stringify({
      type: 'todo/write', seq: 7, time: 1_700_000_002_100,
      data: {
        turn: 1,
        todos: [
          { id: 'pre', content: 'SECRET_PRE_TODO', status: 'completed' }, // closed from pre-turn baseline!
          { id: 't1', content: 'SECRET_TURN_TODO', status: 'in_progress' }, // created
        ],
      },
    }),
    JSON.stringify({ type: 'step/start', seq: 8, time: 1_700_000_002_200, data: { turn: 1, step: 2 } }),
    JSON.stringify({ type: 'turn/end', seq: 9, time: 1_700_000_003_500, data: { turn: 1, reason: { kind: 'completed' } } }),
    JSON.stringify({ type: 'session/title', seq: 10, time: 1_700_000_003_600, data: { title: longTitle } }),
    JSON.stringify({ type: 'turn/start', seq: 11, time: 1_700_000_010_000, data: { turn: 2 } }),
    JSON.stringify({ type: 'turn/end', seq: 12, time: 1_700_000_010_055, data: { turn: 2, reason: { kind: 'blocked' } } }),
  ];

  // Deliberately split a JSONL line across two zstd frames to verify streaming frame concatenation.
  const fullText = `${lines.join('\n')}\n`;
  const splitAt = Math.floor(fullText.length / 2);
  const file = path.join(sessionDir, 'session.v4.jsonl.zstd');
  await fs.writeFile(file, compressFrames([fullText.slice(0, splitAt), fullText.slice(splitAt)]));

  assert.equal(isSessionMetadataCached(id, { sessionsDirectory: sessionsDir }), false);

  const meta = await readSessionMetadata(id, { sessionsDirectory: sessionsDir });
  assert.equal(isSessionMetadataCached(id, { sessionsDirectory: sessionsDir }), true);
  assert.equal(meta.provider, 'dsh');
  assert.equal([...meta.title!].length, 160);
  assert.ok(meta.title!.startsWith('发布验证 标题'));
  assert.ok(!/[\u0000-\u001f\u007f]/.test(meta.title!));
  assert.equal(meta.isWorktree, true);
  assert.equal(meta.workspaceLabel, 'repo-main');
  assert.equal(path.basename(meta.workspacePath!), 'repo-main');

  // Mutating returned object must not pollute LRU cache.
  meta.title = 'MUTATED';
  const meta2 = await readSessionMetadata(id, { sessionsDirectory: sessionsDir });
  assert.ok(meta2.title!.startsWith('发布验证 标题'));

  const turns = await readSessionTurns(id, { sessionsDirectory: sessionsDir, metadataOnly: true });
  assert.equal(turns.available, true);
  assert.equal(turns.provider, 'dsh');
  assert.equal(turns.turns.length, 2);
  assert.deepEqual(turns.turns[0], {
    turn: 1,
    nativeTurnId: '1',
    startedAt: new Date(1_700_000_001_000).toISOString(),
    endedAt: new Date(1_700_000_003_500).toISOString(),
    durationMs: 2500,
    reason: 'completed',
    steps: 2,
    toolCalls: 1,
    todoCreated: 1,
    todoUpdated: 0,
    todoClosed: 1,
    todoUpdates: 2,
    inputTokens: 150, // 100 + 40 + 10
    outputTokens: 25,
    cachedTokens: 40,
  });
  assert.equal(turns.turns[1]!.reason, 'blocked');
  assert.equal(turns.turns[1]!.durationMs, 55);
  assert.deepEqual(turns.summary, {
    totalTurns: 2,
    totalSteps: 2,
    totalToolCalls: 1,
    totalTodoCreated: 1,
    totalTodoUpdated: 0,
    totalTodoClosed: 1,
    totalDurationMs: 2555,
    totalTokens: 175,
  });

  // Zero-content leakage audit.
  const serialized = JSON.stringify({ meta: meta2, turns });
  for (const secret of ['SUPER_SECRET_USER_PROMPT', 'SUPER_SECRET_ASSISTANT_REPLY', 'SECRET_ARG', 'SECRET_PRE_TODO', 'SECRET_TURN_TODO']) {
    assert.ok(!serialized.includes(secret), `leaked secret content: ${secret}`);
  }

  // File change must invalidate LRU automatically.
  const updatedTitleLine = JSON.stringify({ type: 'session/title', seq: 13, time: 1_700_000_020_000, data: { title: '新标题' } }) + '\n';
  await fs.writeFile(file, compressFrames([fullText, updatedTitleLine]));
  const meta3 = await readSessionMetadata(id, { sessionsDirectory: sessionsDir });
  assert.equal(meta3.title, '新标题');
});

test('readSessionMetadata never falls back to user/message text when session/title is absent', async (t) => {
  const root = await makeTempRoot(t);
  const sessionsDir = path.join(root, 'sessions');
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const dir = path.join(sessionsDir, 'slug', `session-${id}`);
  await fs.mkdir(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: `session-${id}`, cwd: root }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: 1_700_000_001_000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: 1_700_000_001_010, data: { turn: 1, content: [{ type: 'text', text: 'CONFIDENTIAL_PROMPT_MUST_NOT_BE_TITLE' }] } }),
    JSON.stringify({ type: 'turn/end', seq: 3, time: 1_700_000_001_500, data: { turn: 1, reason: { kind: 'completed' } } }),
  ];
  await fs.writeFile(path.join(dir, 'session.v4.jsonl'), `${lines.join('\n')}\n`);

  const meta = await readSessionMetadata(id, { sessionsDirectory: sessionsDir });
  assert.equal(meta.title, undefined);
  assert.ok(!JSON.stringify(meta).includes('CONFIDENTIAL_PROMPT'));
});

test('security guards reject invalid sessionIds, symlink escapes, and oversized files', async (t) => {
  const root = await makeTempRoot(t);
  const sessionsDir = path.join(root, 'sessions');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(path.join(sessionsDir, 'proj'), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });

  // 1. Invalid sessionId inputs
  for (const bad of ['', '../etc/passwd', 'a/b', 'a\\b', 'foo\0bar', 'unknown:abc']) {
    const res = await readSessionTurns(bad, { sessionsDirectory: sessionsDir });
    assert.equal(res.available, false);
    assert.equal(res.reason, 'invalid_session_id');
    assert.equal(isSessionMetadataCached(bad, { sessionsDirectory: sessionsDir }), false);
  }

  // 2. Symlink escape rejection (both symlinked directory and symlinked file)
  const secretFile = path.join(outsideDir, 'session.v4.jsonl');
  await fs.writeFile(secretFile, `${JSON.stringify({ type: 'session', version: 4, cwd: outsideDir })}\n${JSON.stringify({ type: 'turn/start', seq: 1, time: 1_700_000_001_000, data: { turn: 1 } })}\n`);
  await fs.symlink(outsideDir, path.join(sessionsDir, 'proj', 'session-11111111-1111-4111-8111-111111111111'));
  const symDirRes = await readSessionTurns('11111111-1111-4111-8111-111111111111', { sessionsDirectory: sessionsDir });
  assert.equal(symDirRes.available, false);
  assert.equal(symDirRes.reason, 'session_not_found');

  const realSessionDir = path.join(sessionsDir, 'proj', 'session-22222222-2222-4222-8222-222222222222');
  await fs.mkdir(realSessionDir, { recursive: true });
  await fs.symlink(secretFile, path.join(realSessionDir, 'session.v4.jsonl'));
  const symFileRes = await readSessionTurns('22222222-2222-4222-8222-222222222222', { sessionsDirectory: sessionsDir });
  assert.equal(symFileRes.available, false);
  assert.equal(symFileRes.reason, 'session_not_found');

  // 3. Decompression bomb cap (small compressed zstd frame expanding past maxBytes)
  const bombId = '33333333-3333-4333-8333-333333333333';
  const bombDir = path.join(sessionsDir, 'proj', `session-${bombId}`);
  await fs.mkdir(bombDir, { recursive: true });
  const hugePayload = `${JSON.stringify({ type: 'session', version: 4, cwd: root })}\n${JSON.stringify({ type: 'user/message', data: { pad: 'A'.repeat(200_000) } })}\n`;
  const compressed = zlib.zstdCompressSync(Buffer.from(hugePayload, 'utf8'));
  assert.ok(compressed.length < 4096, 'compressed frame is tiny relative to inflated size');
  await fs.writeFile(path.join(bombDir, 'session.v4.jsonl.zstd'), compressed);

  const bombRes = await readSessionTurns(bombId, { sessionsDirectory: sessionsDir, maxBytes: 8192 });
  assert.equal(bombRes.available, false);
  assert.equal(bombRes.reason, 'file_too_large');
});

test('readSessionMetadata and readSessionTurns work for Claude and Codex sessions', async (t) => {
  const home = await makeTempRoot(t, '1session-telemetry-multi-');
  t.mock.method(os, 'homedir', () => home);

  // Claude fixture
  const claudeId = 'cccccccc-1111-4222-8333-444444444444';
  const claudeDir = path.join(home, '.claude', 'projects', 'demo');
  await fs.mkdir(claudeDir, { recursive: true });
  await fs.writeFile(path.join(claudeDir, `${claudeId}.jsonl`), [
    JSON.stringify({ type: 'ai-title', aiTitle: 'AI 标题' }),
    JSON.stringify({ type: 'custom-title', customTitle: '自定义标题' }),
    JSON.stringify({ type: 'user', cwd: home, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'SECRET_CLAUDE_PROMPT' } }),
    JSON.stringify({
      type: 'assistant', timestamp: '2026-01-01T00:00:05.000Z',
      message: {
        id: 'm1',
        usage: { input_tokens: 50, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 15 },
        content: [
          { type: 'tool_use', id: 'tu1', name: 'TodoWrite', input: { todos: [{ id: 'a', content: 'SECRET', status: 'in_progress' }] } },
        ],
      },
    }),
    // Duplicate message id must not double-count steps or usage
    JSON.stringify({
      type: 'assistant', timestamp: '2026-01-01T00:00:06.000Z',
      message: {
        id: 'm1',
        usage: { input_tokens: 50, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 15 },
        content: [{ type: 'text', text: 'SECRET_CLAUDE_ANSWER' }],
      },
    }),
  ].join('\n') + '\n');

  const claudeMeta = await readSessionMetadata(`claude:${claudeId}`);
  assert.equal(claudeMeta.provider, 'claude');
  assert.equal(claudeMeta.title, '自定义标题');
  const claudeTurns = await readSessionTurns(`claude:${claudeId}`);
  assert.equal(claudeTurns.available, true);
  assert.equal(claudeTurns.turns.length, 1);
  assert.equal(claudeTurns.turns[0]!.steps, 1);
  assert.equal(claudeTurns.turns[0]!.toolCalls, 1);
  assert.equal(claudeTurns.turns[0]!.todoCreated, 1);
  assert.equal(claudeTurns.turns[0]!.inputTokens, 100);
  assert.equal(claudeTurns.turns[0]!.outputTokens, 15);
  assert.equal(claudeTurns.turns[0]!.cachedTokens, 30);
  assert.ok(!JSON.stringify(claudeTurns).includes('SECRET_CLAUDE'));

  // Codex fixture
  const codexId = 'dddddddd-1111-4222-8333-444444444444';
  const codexDir = path.join(home, '.codex', 'sessions', '2026', '01', '01');
  await fs.mkdir(codexDir, { recursive: true });
  await fs.writeFile(path.join(codexDir, `rollout-2026-01-01-${codexId}.jsonl`), [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-01-01T00:00:00.000Z', payload: { id: codexId, cwd: home } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T00:00:01.000Z', payload: { type: 'task_started', turn_id: 'turn-1' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-01-01T00:00:01.500Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SECRET_CODEX_PROMPT' }] } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-01-01T00:00:02.000Z', payload: { type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ plan: [{ step: 'SECRET_STEP', status: 'completed' }] }) } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T00:00:03.000Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, cached_input_tokens: 80, output_tokens: 40 } } } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T00:00:04.000Z', payload: { type: 'task_complete', turn_id: 'turn-1' } }),
  ].join('\n') + '\n');

  const codexMeta = await readSessionMetadata(`codex:${codexId}`);
  assert.equal(codexMeta.provider, 'codex');
  assert.equal(codexMeta.title, undefined);
  const codexTurns = await readSessionTurns(`codex:${codexId}`);
  assert.equal(codexTurns.available, true);
  assert.equal(codexTurns.turns[0]!.reason, 'completed');
  assert.equal(codexTurns.turns[0]!.toolCalls, 1);
  assert.equal(codexTurns.turns[0]!.todoCreated, 1);
  assert.equal(codexTurns.turns[0]!.todoClosed, 1);
  assert.equal(codexTurns.turns[0]!.inputTokens, 200);
  assert.equal(codexTurns.turns[0]!.cachedTokens, 80);
  assert.equal(codexTurns.turns[0]!.outputTokens, 40);
  assert.ok(!JSON.stringify(codexTurns).includes('SECRET_CODEX'));
});

test('DreamMate session-registry exposes formal methods schemas and metadataOnly turns endpoint', async (t) => {
  const root = await makeTempRoot(t, '1session-telemetry-http-');
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, '.dsh');
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
  });

  const id = 'eeeeeeee-1111-4222-8333-444444444444';
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj', `session-${id}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'session.v4.jsonl'), [
    JSON.stringify({ type: 'session', version: 4, id: `session-${id}`, cwd: root }),
    JSON.stringify({ type: 'session/title', seq: 1, time: 1_700_000_000_500, data: { title: '网关测试会话' } }),
    JSON.stringify({ type: 'turn/start', seq: 2, time: 1_700_000_001_000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 3, time: 1_700_000_001_010, data: { turn: 1, content: [{ type: 'text', text: 'SECRET_HTTP_PROMPT' }] } }),
    JSON.stringify({ type: 'step/start', seq: 4, time: 1_700_000_001_020, data: { turn: 1, step: 1 } }),
    JSON.stringify({ type: 'turn/end', seq: 5, time: 1_700_000_002_000, data: { turn: 1, reason: { kind: 'completed' } } }),
  ].join('\n') + '\n');

  const manifest = await buildManifest('http://127.0.0.1:7777');
  const service = manifest.services[0]!;
  assert.ok(service.methods?.['sessions.turns']?.parameters);
  assert.ok(service.methods?.['sessions.turns']?.returns);
  assert.ok(service.methods?.['sessions.graph']?.parameters);
  assert.ok(service.methods?.['sessions.graph']?.returns);

  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  const metaRes = await fetch(`${base}/v1/sessions/${id}/metadata`);
  assert.equal(metaRes.status, 200);
  const metaBody = await metaRes.json() as { title?: string };
  assert.equal(metaBody.title, '网关测试会话');

  const turnsRes = await fetch(`${base}/v1/sessions/${id}/turns?metadataOnly=true`);
  assert.equal(turnsRes.status, 200);
  const turnsBody = await turnsRes.json() as { available: boolean; turns: { steps: number; reason: string }[] };
  assert.equal(turnsBody.available, true);
  assert.equal(turnsBody.turns[0]!.steps, 1);
  assert.equal(turnsBody.turns[0]!.reason, 'completed');
  assert.ok(!JSON.stringify(turnsBody).includes('SECRET_HTTP_PROMPT'));
});

test('session-registry POST /invoke supports read-only DreamMate methods, session- prefix, token auth, and exposes full method schemas', async (t) => {
  const root = await makeTempRoot(t, '1session-invoke-http-');
  const prevDshHome = process.env.DSH_HOME;
  const prevDb = process.env.SESSION_READER_DB;
  process.env.DSH_HOME = path.join(root, '.dsh');
  process.env.SESSION_READER_DB = path.join(root, 'index.db');
  resetStoreCache();
  t.after(() => {
    resetStoreCache();
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    if (prevDb === undefined) delete process.env.SESSION_READER_DB;
    else process.env.SESSION_READER_DB = prevDb;
  });

  const id = 'ffffffff-1111-4222-8333-444444444444';
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj', `session-${id}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'session.v4.jsonl'), [
    JSON.stringify({ type: 'session', version: 4, id: `session-${id}`, cwd: root }),
    JSON.stringify({ type: 'session/title', seq: 1, time: 1_700_000_000_500, data: { title: 'Invoke Gateway Contract' } }),
    JSON.stringify({ type: 'turn/start', seq: 2, time: 1_700_000_001_000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 3, time: 1_700_000_001_010, data: { turn: 1, content: [{ type: 'text', text: 'Invoke needle handoff-token-42' }], source: { kind: 'user' } } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, time: 1_700_000_001_500, data: { turn: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Handoff reply complete.' }] } } }),
    JSON.stringify({ type: 'turn/end', seq: 5, time: 1_700_000_002_000, data: { turn: 1, reason: { kind: 'completed' } } }),
  ].join('\n') + '\n');

  for (const cap of SESSION_CAPABILITIES) {
    assert.ok(SESSION_METHODS[cap]?.description, `${cap} must declare description`);
    assert.ok(SESSION_METHODS[cap]?.parameters, `${cap} must declare parameters JSON Schema`);
    assert.ok(SESSION_METHODS[cap]?.returns, `${cap} must declare returns JSON Schema`);
  }

  const server = createServer({ token: 'secret-token' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;
  const authHeaders = { 'content-type': 'application/json', authorization: 'Bearer secret-token' };

  // Strict read-only & auth guards
  assert.equal((await fetch(`${base}/invoke`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'sessions.list', params: {} }) })).status, 401);
  assert.equal((await fetch(`${base}/manifest`, { method: 'POST', headers: authHeaders, body: '{}' })).status, 405);
  assert.equal((await fetch(`${base}/invoke`, { method: 'DELETE', headers: authHeaders })).status, 405);
  assert.equal((await fetch(`${base}/invoke`, { method: 'POST', headers: authHeaders, body: 'not-json' })).status, 400);
  assert.equal((await fetch(`${base}/invoke`, { method: 'POST', headers: authHeaders, body: JSON.stringify({}) })).status, 400);
  assert.equal((await fetch(`${base}/invoke`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ method: 'sessions.delete', params: {} }) })).status, 404);
  assert.equal((await fetch(`${base}/invoke`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ method: 'sessions.read', params: {} }) })).status, 400);

  const invoke = async (method: string, params: Record<string, unknown>) => {
    const res = await fetch(`${base}/invoke`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ method, params }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  const list = await invoke('sessions.list', { provider: 'dsh', limit: 5 });
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body.sessions) && (list.body.sessions as { id: string }[]).some((s) => s.id === id));

  const read = await invoke('sessions.read', { sessionId: `session-${id}` });
  assert.equal(read.status, 200);
  assert.equal(read.body.format, 'markdown', 'POST /invoke defaults to compact markdown without duplicated arrays');
  assert.equal((read.body.session as { id: string }).id, id);
  assert.ok(typeof read.body.markdown === 'string');
  assert.equal(read.body.writes, undefined);

  const readStructured = await invoke('sessions.read', { sessionId: `session-${id}`, format: 'structured' });
  assert.equal(readStructured.status, 200);
  assert.equal(readStructured.body.format, 'structured');
  assert.equal(readStructured.body.markdown, undefined);
  assert.ok(Array.isArray(readStructured.body.writes));

  const badReadFormat = await invoke('sessions.read', { sessionId: `session-${id}`, format: 'xml' });
  assert.equal(badReadFormat.status, 400);

  const turns = await invoke('sessions.turns', { sessionId: `session-${id}` });
  assert.equal(turns.status, 200);
  assert.equal((turns.body.turns as unknown[]).length, 1);

  const turnsMeta = await invoke('sessions.turns', { sessionId: `session-${id}`, metadataOnly: true });
  assert.equal(turnsMeta.status, 200);
  assert.equal(turnsMeta.body.available, true);
  assert.ok(!JSON.stringify(turnsMeta.body).includes('handoff-token-42'));

  const content = await invoke('sessions.content', { sessionId: `session-${id}`, turns: '1' });
  assert.equal(content.status, 200);
  assert.ok(JSON.stringify(content.body.items).includes('Handoff reply complete.'));

  const metadata = await invoke('sessions.metadata', { sessionId: `session-${id}` });
  assert.equal(metadata.status, 200);
  assert.equal(metadata.body.title, 'Invoke Gateway Contract');

  const search = await invoke('sessions.search', { q: 'Handoff reply complete', sessionId: `session-${id}` });
  assert.equal(search.status, 200);
  assert.equal(search.body.total, 1);

  const graph = await invoke('sessions.graph', { sessionId: `session-${id}` });
  assert.equal(graph.status, 200);
  assert.equal(graph.body.session, `dsh:${id}`);

  const traj = await invoke('sessions.trajectory', { sessionId: `session-${id}`, view: 'handoff' });
  assert.equal(traj.status, 200);
  assert.equal(traj.body.view, 'handoff');
  assert.equal(traj.body.format, 'markdown');
  assert.equal(traj.body.redacted, true);
  assert.equal(traj.body.turns, undefined, 'markdown format omits duplicated turn array');
  assert.equal((traj.body.session as { id: string }).id, id);
  assert.ok(typeof traj.body.markdown === 'string' && (traj.body.markdown as string).includes('Handoff reply complete.'));

  const trajStructured = await invoke('sessions.trajectory', { sessionId: `session-${id}`, view: 'brief', format: 'structured' });
  assert.equal(trajStructured.status, 200);
  assert.equal(trajStructured.body.format, 'structured');
  assert.equal(trajStructured.body.markdown, undefined);
  assert.ok(Array.isArray(trajStructured.body.turns));

  const badTraj = await invoke('sessions.trajectory', { sessionId: `session-${id}`, view: 'bogus' });
  assert.equal(badTraj.status, 400);

  const getTrajRes = await fetch(`${base}/v1/sessions/session-${id}/trajectory?view=full`, {
    headers: { authorization: 'Bearer secret-token' },
  });
  assert.equal(getTrajRes.status, 200);
  const getTraj = await getTrajRes.json() as { view: string; session: { id: string }; markdown?: string; turns?: unknown[] };
  assert.equal(getTraj.view, 'full');
  assert.equal(getTraj.session.id, id);
  assert.ok(typeof getTraj.markdown === 'string' && Array.isArray(getTraj.turns), 'HTTP GET defaults to format=both');

  const manifestRes = await fetch(`${base}/manifest`, { headers: { authorization: 'Bearer secret-token' } });
  const manifest = await manifestRes.json() as { services: { methods?: Record<string, unknown>; capabilities?: string[] }[] };
  assert.deepEqual(manifest.services[0]!.capabilities, [...SESSION_CAPABILITIES]);
  assert.ok(manifest.services[0]!.methods?.['sessions.content']);
  assert.ok(manifest.services[0]!.methods?.['sessions.metadata']);
  assert.ok(manifest.services[0]!.methods?.['sessions.trajectory']);
});

test('readSessionTurns tracks todo lifecycle counts from DSH plugin:timeline/tree with zero content leakage', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-reader-telemetry-timeline-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const id = '99990000-1111-4222-8333-444455556666';
  const sDir = path.join(dir, 'proj', `session-${id}`);
  await fs.mkdir(sDir, { recursive: true });
  await fs.writeFile(path.join(sDir, 'session.v4.jsonl'), [
    JSON.stringify({ type: 'session', version: 4, id: `session-${id}`, cwd: '/tmp/proj' }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: 1_797_300_000_000, data: { turn: 1 } }),
    JSON.stringify({
      type: 'plugin:timeline/tree', seq: 2, time: 1_797_300_001_000, ignorable: true,
      data: {
        version: 1, sessionId: `session-${id}`,
        tree: {
          id: 'tree-a', title: 'Secret Tree Name',
          tasks: [
            { id: 'a1', title: 'Secret Task One', status: 'in_progress', note: 'Private note 1' },
            { id: 'a2', title: 'Secret Task Two', status: 'pending', note: '' },
          ],
        },
      },
    }),
    JSON.stringify({
      type: 'plugin:timeline/tree', seq: 3, time: 1_797_300_002_000, ignorable: true,
      data: {
        version: 1, sessionId: `session-${id}`,
        tree: {
          id: 'tree-a', title: 'Secret Tree Name',
          tasks: [
            { id: 'a1', title: 'Secret Task One', status: 'done', note: 'Finished private note' },
            { id: 'a2', title: 'Secret Task Two', status: 'in_progress', note: '' },
          ],
        },
      },
    }),
    JSON.stringify({ type: 'turn/end', seq: 4, time: 1_797_300_003_000, data: { turn: 1, reason: { kind: 'completed' } } }),
  ].join('\n') + '\n');

  const res = await readSessionTurns(`session-${id}`, { sessionsDirectory: dir, provider: 'dsh' });
  assert.equal(res.available, true);
  assert.equal(res.turns.length, 1);
  assert.equal(res.turns[0]!.todoCreated, 2);
  assert.equal(res.turns[0]!.todoUpdated, 1);
  assert.equal(res.turns[0]!.todoClosed, 1);
  const raw = JSON.stringify(res);
  assert.ok(!raw.includes('Secret Task One') && !raw.includes('Private note'), 'telemetry must never leak timeline text');
});
