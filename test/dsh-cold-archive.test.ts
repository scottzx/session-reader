import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import test, { type TestContext } from 'node:test';
import {
  DEFAULT_RETENTION_DAYS,
  archiveSessions,
  listColdArchive,
  planArchive,
  restoreSession,
  type DshPaths,
} from '../src/dsh/archive.js';
import { extractSuperagentStateDir } from '../src/dsh/superagent.js';
import { importSqlite } from '../src/util/sqlite.js';
import { dshAdapter } from '../src/parsers/dsh.js';
import { listRecentSessions, resolveSession } from '../src/resolver.js';
import { readTurns } from '../src/reader.js';
import { searchSessions } from '../src/search.js';
import { indexSession } from '../src/store/indexer.js';
import { openStore, resetStoreCache } from '../src/store/db.js';
import { apply } from '../src/dsh/plugin.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const PINNED = '33333333-3333-4333-8333-333333333333';
const LOCKED = '44444444-4444-4444-8444-444444444444';
const RECENT = '55555555-5555-4555-8555-555555555555';
const LIVE = '66666666-6666-4666-8666-666666666666';
const C = '77777777-7777-4777-8777-777777777777';
const D = '88888888-8888-4888-8888-888888888888';
const E = '99999999-9999-4999-8999-999999999999';
const F = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const G = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface Fixture {
  paths: DshPaths;
  writeWorkspace(archived: string[], pinned?: string[], grouped?: string[]): Promise<void>;
  makeSession(id: string, options?: { workspaceDir?: string; daysOld?: number; lock?: 'stale' | 'active' | 'pid'; title?: string }): Promise<string>;
  workspace(): Promise<any>;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), '1session-cold-archive-'));
  const paths: DshPaths = {
    home,
    sessionsDir: path.join(home, '.dsh', 'sessions'),
    archiveDir: path.join(home, '.dsh', 'sessions-archive'),
    workspaceFile: path.join(home, '.dsh', 'storages', 'workspace.json'),
  };
  const keys = ['DSH_HOME', 'DSH_SESSIONS_DIR', 'DSH_SESSIONS_ARCHIVE_DIR', 'DSH_WORKSPACE_STORAGE',
    'DSH_PROFILES_DIR', 'DSH_SUPERAGENT_STATE_DIRS',
    'SESSION_READER_DB', 'SESSION_READER_COLD_ARCHIVE_ENABLED', 'SESSION_READER_COLD_ARCHIVE_EVENT'];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.DSH_HOME = path.join(home, '.dsh');
  for (const key of keys.slice(1, 6)) delete process.env[key];
  process.env.SESSION_READER_DB = path.join(home, 'index.db');
  resetStoreCache();
  t.after(async () => {
    (await openStore()).close();
    resetStoreCache();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(home, { recursive: true, force: true });
  });

  const nativeName = (id: string) => /^(session|superagent|orchestrator|worker)-/.test(id) ? id : `session-${id}`;

  const writeWorkspace = async (archived: string[], pinned: string[] = [], grouped: string[] = []) => {
    await fs.mkdir(path.dirname(paths.workspaceFile), { recursive: true });
    await fs.writeFile(paths.workspaceFile, JSON.stringify({
      unit: { name: 'dsh', version: 3 },
      global: { initialized: true, workspaceIds: [], archivedSessionIds: archived, pinnedSessionIds: pinned },
      tables: { workspaces: { 'workspace-1': { path: '/tmp/workspace-1', title: 'workspace-1', sessionIds: grouped.map(nativeName) } } },
    }, null, 2));
  };

  const makeSession: Fixture['makeSession'] = async (id, options = {}) => {
    const workspaceDir = options.workspaceDir ?? 'project';
    const nativeId = nativeName(id);
    const dir = path.join(paths.sessionsDir, workspaceDir, nativeId);
    await fs.mkdir(dir, { recursive: true });
    const lines = [
      { type: 'session', version: 4, id: nativeId, cwd: path.join(home, 'workspace'), createdAt: 1_700_000_000_000 },
      { type: 'session/title', seq: 1, time: 1_700_000_001_000, data: { title: options.title ?? '冷归档检索关键词' } },
      { type: 'turn/start', seq: 2, time: 1_700_000_002_000, data: { turn: 1 } },
      { type: 'user/message', seq: 3, time: 1_700_000_003_000, data: { id: `u-${id}`, source: { kind: 'user' }, content: [{ type: 'text', text: '冷归档检索关键词' }] } },
      { type: 'assistant/message', seq: 4, time: 1_700_000_004_000, data: { message: { id: `a-${id}`, content: [{ type: 'text', text: '已确认原文可读' }] } } },
    ];
    const transcript = path.join(dir, 'session.v4.jsonl.zstd');
    await fs.writeFile(transcript, Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(line)}\n`)))));
    const daysOld = options.daysOld ?? 60;
    const stamp = new Date(Date.now() - daysOld * 86_400_000);
    await fs.utimes(dir, stamp, stamp);
    await fs.utimes(transcript, stamp, stamp);
    if (options.lock) {
      const lock = path.join(dir, 'session.lock');
      await fs.writeFile(lock, options.lock === 'pid' ? String(process.pid) : '');
      if (options.lock !== 'active') await fs.utimes(lock, stamp, stamp);
    }
    return transcript;
  };

  return {
    paths, writeWorkspace, makeSession,
    workspace: async () => JSON.parse(await fs.readFile(paths.workspaceFile, 'utf8')),
  };
}

test('planArchive is read-only and skips pinned and actively locked sessions', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([A, PINNED, LOCKED, RECENT], [PINNED]);
  await f.makeSession(A, { daysOld: 60, lock: 'stale' });
  await f.makeSession(PINNED, { workspaceDir: 'other', daysOld: 60 });
  await f.makeSession(LOCKED, { daysOld: 60, lock: 'active' });
  await f.makeSession(RECENT, { daysOld: 1 });
  await f.makeSession(LIVE, { daysOld: 60 });

  const plan = await planArchive({ days: 30 });
  // A manually archived session is eligible at any age — the retention
  // threshold only gates active conversations.
  assert.deepEqual(plan.eligible.map((item) => item.sessionId).sort(), [A, RECENT].sort());
  assert.deepEqual(Object.fromEntries(plan.skipped.map((item) => [item.sessionId, item.reason])), {
    [PINNED]: 'pinned session', [LOCKED]: 'active session.lock',
  });
  await assert.rejects(fs.stat(f.paths.archiveDir), { code: 'ENOENT' });
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, [A, PINNED, LOCKED, RECENT]);

  const immediate = await planArchive({ sessionId: RECENT });
  assert.deepEqual(immediate.eligible.map((item) => item.sessionId), [RECENT]);
  assert.ok(immediate.bytes > 0);
  await assert.rejects(planArchive({ sessionId: LIVE }), /not archived in DSH/);
  await f.writeWorkspace([A, PINNED, LOCKED, RECENT, B], [PINNED]);
  await assert.rejects(planArchive({ sessionId: B }), /directory not found/);
});

test('default retention is 7 days, with only archived and unpinned sessions eligible', async (t) => {
  const f = await fixture(t);
  assert.equal(DEFAULT_RETENTION_DAYS, 7);
  await f.writeWorkspace([A, PINNED], [PINNED]);
  await f.makeSession(A, { daysOld: 10 });
  await f.makeSession(PINNED, { daysOld: 10, workspaceDir: 'pinned-project' });
  const plan = await planArchive();
  assert.deepEqual(plan.eligible.map((item) => item.sessionId), [A]);
  assert.deepEqual(plan.skipped.map((item) => [item.sessionId, item.reason]), [[PINNED, 'pinned session']]);
});

test('rule one ignores the retention window: a fresh manually archived session is eligible', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([RECENT], [], [C]);
  await f.makeSession(RECENT, { daysOld: 0 });
  await f.makeSession(C, { daysOld: 0 });

  const plan = await planArchive({ days: 7 });
  assert.deepEqual(plan.eligible.map((item) => [item.sessionId, item.rule]), [[RECENT, 'archived']]);
  assert.deepEqual(plan.skipped, []);
  // A fresh active session is not a candidate at all, so it does not appear.
  assert.equal(plan.items.some((item) => item.sessionId === C), false);

  const result = await archiveSessions({ days: 7 });
  assert.deepEqual(result.moved.map((entry) => entry.sessionId), [RECENT]);
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, []);
  assert.equal(await fs.stat(path.join(f.paths.sessionsDir, 'project', `session-${C}`)).then(() => true), true);
});

test('rule two sweeps stale active conversations, but every pwd keeps three active ones', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([], [], [C, D, E, F, G]);
  await f.makeSession(C, { daysOld: 60 });
  await f.makeSession(D, { daysOld: 40 });
  await f.makeSession(E, { daysOld: 30 });
  await f.makeSession(F, { daysOld: 2 });
  await f.makeSession(G, { daysOld: 1 });

  const plan = await planArchive({ days: 30 });
  // Two conversations stay active, so the pwd would drop below three: the
  // newest stale one is kept instead.
  assert.deepEqual(plan.eligible.map((item) => item.sessionId).sort(), [C, D].sort());
  assert.deepEqual(plan.eligible.every((item) => item.rule === 'active'), true);
  assert.deepEqual(plan.skipped.map((item) => [item.sessionId, item.reason]), [[E, 'kept active for the pwd floor']]);
  assert.equal(plan.items.some((item) => item.sessionId === F || item.sessionId === G), false, 'recent conversations are not plan items');

  const kept = await planArchive({ days: 30, keepActive: 1 });
  assert.deepEqual(kept.eligible.map((item) => item.sessionId).sort(), [C, D, E].sort());
});

test('a session DSH never attached to a workspace is out of scope', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([], [], [C]);
  await f.makeSession(C, { daysOld: 60 });
  await f.makeSession(D, { daysOld: 60 });

  const plan = await planArchive({ days: 30 });
  assert.deepEqual(plan.items.map((item) => item.sessionId), [C]);
  assert.deepEqual(plan.eligible, []);
  assert.deepEqual(plan.skipped.map((item) => [item.sessionId, item.reason]), [[C, 'kept active for the pwd floor']]);
});

test('a pinned session never takes a slot of the pwd floor', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([], [PINNED], [C, D, PINNED]);
  await f.makeSession(PINNED, { daysOld: 60 });
  await f.makeSession(C, { daysOld: 50 });
  await f.makeSession(D, { daysOld: 40 });

  const plan = await planArchive({ days: 30 });
  assert.deepEqual(plan.eligible, []);
  assert.deepEqual(plan.skipped.map((item) => [item.sessionId, item.reason]).sort(),
    [[C, 'kept active for the pwd floor'], [D, 'kept active for the pwd floor'], [PINNED, 'pinned session']].sort());
});

test('each pwd keeps its own floor', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([], [], [C, D, E, F, G]);
  await f.makeSession(C, { daysOld: 90, workspaceDir: 'one' });
  await f.makeSession(D, { daysOld: 80, workspaceDir: 'one' });
  await f.makeSession(E, { daysOld: 70, workspaceDir: 'one' });
  await f.makeSession(F, { daysOld: 60, workspaceDir: 'one' });
  await f.makeSession(G, { daysOld: 60, workspaceDir: 'two' });

  const plan = await planArchive({ days: 30 });
  // 'one' keeps three of its four stale conversations, 'two' keeps its only one.
  assert.deepEqual(plan.eligible.map((item) => item.sessionId), [C]);
  assert.deepEqual(plan.skipped.map((item) => item.sessionId).sort(), [D, E, F, G].sort());
});

test('an explicit session sweeps one active conversation whatever the floor says', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([], [], [C, D]);
  await f.makeSession(C, { daysOld: 60 });
  await f.makeSession(D, { daysOld: 1 });

  const plan = await planArchive({ days: 30, sessionId: C });
  assert.deepEqual(plan.eligible.map((item) => item.sessionId), [C]);
  const result = await archiveSessions({ days: 30, sessionId: C });
  assert.deepEqual(result.moved.map((entry) => entry.sessionId), [C]);
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, []);
  await assert.rejects(planArchive({ sessionId: LIVE }), /not archived in DSH/);
});

test('the CLI takes --keep-active and reports the floor it applied', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([], [], [C, D]);
  await f.makeSession(C, { daysOld: 60 });
  await f.makeSession(D, { daysOld: 40 });
  const run = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [
    '--import', 'tsx', path.resolve('bin/1session.ts'), 'dsh-archive', '--dry-run', '--days', '30', ...args, '--json',
  ], { env: { ...process.env, SESSION_READER_CALLER_SESSION: '' } })).stdout);

  const floored = await run();
  assert.equal(floored.dryRun, true);
  assert.equal(floored.eligible.length, 0, 'the default floor keeps three conversations alive');
  const open = await run('--keep-active', '0');
  assert.equal(open.eligible.length, 2);
  await assert.rejects(promisify(execFile)(process.execPath, [
    '--import', 'tsx', path.resolve('bin/1session.ts'), 'dsh-archive', '--dry-run', '--keep-active', 'many', '--json',
  ], { env: { ...process.env, SESSION_READER_CALLER_SESSION: '' } }), /--keep-active must be a non-negative integer/);
});

test('archiveSessions moves losslessly, writes an indexed metadata record and a workspace backup; restore reverses it', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([A, B]);
  const first = await f.makeSession(A, { workspaceDir: 'project-one', daysOld: 60 });
  const second = await f.makeSession(B, { workspaceDir: 'project-two', daysOld: 45 });
  const originalFirst = await fs.readFile(first);
  const originalSecond = await fs.readFile(second);

  const result = await archiveSessions({ days: 30 });
  assert.equal(result.moved.length, 2);
  assert.equal(result.freedBytes, result.bytes);
  assert.equal(result.indexUpdated, true);
  assert.ok(result.backupPath?.includes('.cold-archive-backup-'));
  const backup = JSON.parse(await fs.readFile(result.backupPath!, 'utf8'));
  assert.deepEqual(backup.global.archivedSessionIds, [A, B]);
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, []);
  const entries = await listColdArchive();
  assert.deepEqual(entries.map((entry) => entry.sessionId).sort(), [A, B].sort());
  assert.equal(entries.find((entry) => entry.sessionId === A)!.workspaceDir, 'project-one');
  for (const [entry, original] of [[entries.find((entry) => entry.sessionId === A)!, originalFirst], [entries.find((entry) => entry.sessionId === B)!, originalSecond]] as const) {
    assert.equal(await fs.stat(entry.archivePath).then((stat) => stat.isDirectory()), true);
    assert.deepEqual(await fs.readFile(path.join(entry.archivePath, 'session.v4.jsonl.zstd')), original);
    await assert.rejects(fs.stat(entry.originalPath), { code: 'ENOENT' });
  }

  const restore = await restoreSession({ sessionId: A });
  assert.equal(restore.restored, true);
  assert.ok(restore.backupPath?.includes('.restore-backup-'));
  assert.deepEqual(await fs.readFile(path.join(restore.to, 'session.v4.jsonl.zstd')), originalFirst);
  assert.equal((await listColdArchive()).length, 1);
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, [], 'restored session becomes visible to DSH');
  await assert.rejects(restoreSession({ sessionId: A }), /not found/);
  assert.equal((await archiveSessions({ days: 30 })).moved.length, 0, 'restored session is not re-archived while not DSH-archived');
});

test('archive never overwrites an existing cold target', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([A]);
  await f.makeSession(A, { daysOld: 60 });
  const target = path.join(f.paths.archiveDir, 'project', `session-${A}`);
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, 'keep.txt'), 'existing');

  const plan = await planArchive({ days: 30 });
  assert.equal(plan.items[0]!.status, 'conflict');
  const result = await archiveSessions({ days: 30 });
  assert.equal(result.moved.length, 0);
  assert.equal(await fs.readFile(path.join(target, 'keep.txt'), 'utf8'), 'existing');
  assert.equal(await fs.stat(path.join(f.paths.sessionsDir, 'project', `session-${A}`)).then((s) => s.isDirectory()), true);
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, [A]);
});

test('cold archive sessions remain discoverable, searchable, readable and filterable', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([A]);
  const candidate = { ...(await (async () => {
    await f.makeSession(A, { daysOld: 60 });
    await archiveSessions({ days: 30 });
    return (await dshAdapter.listCandidates()).find((item) => item.id === A)!;
  })()) };

  assert.equal(candidate.coldArchived, true);
  const cold = await listRecentSessions({ provider: 'dsh', archive: 'cold', useIndex: false });
  const hot = await listRecentSessions({ provider: 'dsh', archive: 'hot', useIndex: false });
  assert.deepEqual(cold.map((ref) => ref.id), [A]);
  assert.equal(cold[0]!.coldArchived, true);
  assert.equal(hot.length, 0);
  assert.equal((await listRecentSessions({ provider: 'dsh', useIndex: false })).length, 1);

  const resolved = await resolveSession(A);
  assert.equal(resolved?.ref.coldArchived, true);
  const page = await readTurns(A, '1', { useIndex: false });
  assert.equal(page.items[0]!.content, '冷归档检索关键词');
  assert.equal((await searchSessions('冷归档检索关键词', { provider: 'dsh', useIndex: false }))[0]!.session.coldArchived, true);

  await indexSession(await openStore(), { adapter: dshAdapter, candidate });
  const indexed = await listRecentSessions({ provider: 'dsh', archive: 'cold', refresh: false });
  assert.equal(indexed[0]!.coldArchived, true, 'index-backed listings also mark cold sessions');

  // Both the index-backed and direct search paths must find the cold transcript.
  for (const useIndex of [true, false]) {
    const hits = await searchSessions('冷归档检索关键词', { provider: 'dsh', useIndex });
    assert.deepEqual(hits.map((hit) => hit.session.id), [A]);
    assert.equal(hits[0]!.session.coldArchived, true);
    assert.equal((await searchSessions('冷归档检索关键词', { provider: 'dsh', useIndex, archive: 'cold' })).length, 1);
    assert.equal((await searchSessions('冷归档检索关键词', { provider: 'dsh', useIndex, archive: 'hot' })).length, 0);
  }

  const cli = await promisify(execFile)(process.execPath, [
    '--import', 'tsx', path.resolve('bin/1session.ts'),
    'search', '冷归档检索关键词', '--provider', 'dsh', '--global', '--json',
  ], { env: { ...process.env, SESSION_READER_CALLER_SESSION: '' } });
  const cliHits = JSON.parse(cli.stdout);
  assert.deepEqual(cliHits.map((hit: any) => hit.session.id), [A]);
  assert.equal(cliHits[0]!.session.coldArchived, true);
});

test('DSH plugin is read-only for archiving: no auto listener or run endpoint, but browse and restore work', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([A, B]);
  await f.makeSession(A, { daysOld: 60 });
  await f.makeSession(B, { workspaceDir: 'event-workspace', daysOld: 60 });

  const tools = new Map<string, any>();
  const effects: (() => void)[] = [];
  const events = new Map<string, (payload: any) => void>();
  let route: any;
  apply({
    effect: (setup: any) => { const disposal = setup(); if (typeof disposal === 'function') effects.push(disposal); },
    on: (event: string, listener: (payload: any) => void) => { events.set(event, listener); return () => events.delete(event); },
    tools: { register: (tool: any) => { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
    webServer: { register: (value: any) => { route = value; return () => {}; } },
  });
  t.after(() => effects.forEach((dispose) => dispose()));
  assert.deepEqual([...tools.keys()].filter((name) => name.startsWith('cold_archive_')),
    ['cold_archive_list', 'cold_archive_restore']);
  assert.deepEqual(tools.get('cold_archive_restore').parameters.required, ['sessionId']);
  assert.equal(events.size, 0, 'the plugin must not listen to DSH archive events');

  // Simulate the CLI: the library performs the physical move; the plugin never does.
  const run = await archiveSessions({ days: 30 });
  assert.equal(run.moved.length, 2);
  assert.equal((await tools.get('cold_archive_list').execute()).count, 2);

  const request = (url: string, method: string, body?: unknown, origin?: string) => Object.assign(
    Readable.from([body === undefined ? '' : JSON.stringify(body)]),
    { url, method, headers: { host: 'localhost', ...(origin ? { origin } : {}) } },
  );
  const response = () => ({ statusCode: 200, body: '', setHeader() {}, end(value: string) { this.body = value; } });
  const listRes: any = response();
  await route.handler(request('/api/session-reader/cold-archive/list', 'GET'), listRes);
  assert.equal(listRes.statusCode, 200);
  assert.equal(JSON.parse(listRes.body).count, 2);

  const archiveRes: any = response();
  await route.handler(request('/api/session-reader/cold-archive/archive', 'POST', { sessionId: A }, 'http://localhost'), archiveRes);
  assert.equal(archiveRes.statusCode, 404, 'cold archive execution is CLI-only');

  const blocked: any = response();
  await route.handler(request('/api/session-reader/cold-archive/restore', 'POST', { sessionId: A }, 'http://elsewhere'), blocked);
  assert.equal(blocked.statusCode, 403);

  const restored: any = response();
  await route.handler(request('/api/session-reader/cold-archive/restore', 'POST', { sessionId: A }, 'http://localhost'), restored);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(JSON.parse(restored.body).restored, true);
});

test('extractSuperagentStateDir parses cordis.patch.yml safely across comments, !!js tags, inserts and disables', () => {
  assert.equal(extractSuperagentStateDir(`
- id: connection
  config:
    trustedHosts: !!js ctx.webStartup.trustedHosts
- id: tool-email
  config:
    accountsYaml: |
      - id: dsh-superagent
        config:
          stateDir: /decoy/inside-block-scalar
- id: dsh-superagent-feishu
  config:
    stateDir: /decoy/wrong-id
- id: dsh-superagent # real entry
  config:
    stateDir: "/tmp/superagent state" # inline comment
`), '/tmp/superagent state');

  assert.equal(extractSuperagentStateDir(`
- insert:
    - name: "@deepseek-ai/dsh-superagent"
      id: dsh-superagent
      config: { stateDir: '/tmp/inserted-state' }
`), '/tmp/inserted-state');

  assert.equal(extractSuperagentStateDir(`
- id: dsh-superagent
  config:
    stateDir: /tmp/disabled-state
- id: dsh-superagent
  disabled: true
`), undefined);

  assert.equal(extractSuperagentStateDir(`
- id: dsh-superagent
  disabled: true
  config:
    stateDir: /tmp/re-enabled
- id: dsh-superagent
  disabled: false
`), '/tmp/re-enabled');
});

test('planArchive and archiveSessions exclude SuperAgent-bound sessions while allowing orphans and ended workers', async (t) => {
  const f = await fixture(t);
  const dshHome = process.env.DSH_HOME!;
  const stateDir = path.join(dshHome, 'state', 'superagent');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(path.join(dshHome, 'profiles', 'superagent'), { recursive: true });
  await fs.writeFile(path.join(dshHome, 'profiles', 'superagent', 'cordis.patch.yml'), [
    '- id: dsh-superagent',
    '  config:',
    `    stateDir: ${stateDir}`,
    '',
  ].join('\n'));

  const { DatabaseSync } = await importSqlite();
  const db = new DatabaseSync(path.join(stateDir, 'orchestrator.sqlite'));
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE superagent (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE ticket (
        id TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        open INTEGER AS (CASE WHEN value -> '$.ended' IS NULL THEN 1 END)
      );
    `);
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('master-id', JSON.stringify('orchestrator-master1'));
    const insertAgent = db.prepare('INSERT INTO superagent (id, value) VALUES (?, ?)');
    insertAgent.run('me', JSON.stringify({ role: 'human' }));
    insertAgent.run('alice', JSON.stringify({ role: 'specialist', companionRoleId: 'advisor' }));
    insertAgent.run('bob', JSON.stringify({ role: 'specialist', disabled: { at: 1, by: 'me' }, companionRoleId: 'advisor' }));
    insertAgent.run('charlie', JSON.stringify({ role: 'specialist' }));
    const insertTicket = db.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)');
    insertTicket.run('open1', JSON.stringify({ title: 'running' }));
    insertTicket.run('done1', JSON.stringify({ title: 'finished', ended: 1_700_000_000_000 }));
  } finally {
    db.close();
  }

  const master = 'orchestrator-master1';
  const alice = 'superagent-alice';
  const aliceCompanion = 'superagent-companion-alice';
  const bob = 'superagent-bob';
  const bobCompanion = 'superagent-companion-bob';
  const charlie = 'superagent-charlie';
  const charlieCompanion = 'superagent-companion-charlie';
  const orphan = 'superagent-deleted';
  const openWorker = 'worker-open1';
  const doneWorker = 'worker-done1';

  // Mix Rule 1 (archived) and Rule 2 (grouped, stale) sessions across bound & unbound entries.
  await f.writeWorkspace(
    [master, aliceCompanion, bobCompanion, orphan, openWorker, doneWorker],
    [],
    [alice, bob, charlie, charlieCompanion, C, D],
  );
  for (const id of [master, alice, aliceCompanion, bob, bobCompanion, charlie, charlieCompanion, orphan, openWorker, doneWorker, C, D]) {
    await f.makeSession(id, { daysOld: 60 });
  }

  const plan = await planArchive({ days: 30, keepActive: 0 });
  assert.equal(plan.warnings, undefined);
  assert.deepEqual(
    plan.eligible.map((item) => item.sessionId).sort(),
    [C, D, bobCompanion, charlieCompanion, doneWorker, orphan].sort(),
  );
  assert.deepEqual(
    Object.fromEntries(plan.skipped.map((item) => [item.sessionId, item.reason])),
    {
      [master]: 'superagent bound session',
      [alice]: 'superagent bound session',
      [aliceCompanion]: 'superagent bound session',
      [bob]: 'superagent bound session',
      [charlie]: 'superagent bound session',
      [openWorker]: 'superagent bound session',
    },
  );

  // Explicit --session on a bound SuperAgent session must also skip rather than move it.
  const targeted = await planArchive({ sessionId: alice });
  assert.deepEqual(targeted.eligible, []);
  assert.deepEqual(targeted.skipped.map((item) => [item.sessionId, item.reason]), [[alice, 'superagent bound session']]);

  // Execute archive: only unbound orphans, ended workers and normal stale sessions move.
  const result = await archiveSessions({ days: 30, keepActive: 0 });
  assert.deepEqual(
    result.moved.map((entry) => entry.sessionId).sort(),
    [C, D, bobCompanion, charlieCompanion, doneWorker, orphan].sort(),
  );
  for (const bound of [master, alice, aliceCompanion, bob, charlie, openWorker]) {
    assert.equal(
      await fs.stat(path.join(f.paths.sessionsDir, 'project', bound)).then((s) => s.isDirectory()),
      true,
      `${bound} must remain in the hot directory`,
    );
  }
});

test('SuperAgent-bound sessions never consume the per-pwd keepActive floor', async (t) => {
  const f = await fixture(t);
  const dshHome = process.env.DSH_HOME!;
  const stateDir = path.join(dshHome, 'state', 'superagent');
  await fs.mkdir(stateDir, { recursive: true });
  const { DatabaseSync } = await importSqlite();
  const db = new DatabaseSync(path.join(stateDir, 'orchestrator.sqlite'));
  try {
    db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE superagent (id TEXT PRIMARY KEY, value TEXT NOT NULL);');
    db.prepare('INSERT INTO superagent (id, value) VALUES (?, ?)').run('pm', JSON.stringify({ role: 'specialist' }));
    db.prepare('INSERT INTO superagent (id, value) VALUES (?, ?)').run('ops', JSON.stringify({ role: 'specialist' }));
  } finally {
    db.close();
  }

  // One recent + one stale SuperAgent-bound session alongside three stale human sessions.
  await f.writeWorkspace([], [], ['superagent-pm', 'superagent-ops', C, D, E]);
  await f.makeSession('superagent-pm', { daysOld: 1 });
  await f.makeSession('superagent-ops', { daysOld: 60 });
  await f.makeSession(C, { daysOld: 50 });
  await f.makeSession(D, { daysOld: 40 });
  await f.makeSession(E, { daysOld: 35 });

  // Override via DSH_SUPERAGENT_STATE_DIRS without any cordis.patch.yml.
  process.env.DSH_SUPERAGENT_STATE_DIRS = stateDir;
  const plan = await planArchive({ days: 30 });
  assert.deepEqual(plan.eligible, [], 'all three human sessions are kept for the default floor of 3');
  assert.deepEqual(
    Object.fromEntries(plan.skipped.map((item) => [item.sessionId, item.reason])),
    {
      'superagent-ops': 'superagent bound session',
      [C]: 'kept active for the pwd floor',
      [D]: 'kept active for the pwd floor',
      [E]: 'kept active for the pwd floor',
    },
  );
});

test('SuperAgent exclusion matches by sessionId across any workspace directory (not by cwd or stateDir)', async (t) => {
  const f = await fixture(t);
  const dshHome = process.env.DSH_HOME!;
  const stateDir = path.join(dshHome, 'state', 'superagent');
  await fs.mkdir(stateDir, { recursive: true });
  const { DatabaseSync } = await importSqlite();
  const db = new DatabaseSync(path.join(stateDir, 'orchestrator.sqlite'));
  try {
    db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE superagent (id TEXT PRIMARY KEY, value TEXT NOT NULL);');
    db.prepare('INSERT INTO superagent (id, value) VALUES (?, ?)').run('pm-1acp', JSON.stringify({ role: 'specialist' }));
  } finally {
    db.close();
  }

  // `superagent-pm-1acp` lives in a regular repo workspace slug, unrelated to stateDir/.agents/role.
  const repoWorkspace = '--Users-scott-Documents-1agents-network-1acp--';
  await f.writeWorkspace([], [], ['superagent-pm-1acp', C]);
  await f.makeSession('superagent-pm-1acp', { workspaceDir: repoWorkspace, daysOld: 60 });
  await f.makeSession(C, { workspaceDir: repoWorkspace, daysOld: 60 });

  process.env.DSH_SUPERAGENT_STATE_DIRS = stateDir;
  const plan = await planArchive({ days: 30, keepActive: 0 });
  assert.deepEqual(plan.eligible.map((item) => item.sessionId), [C]);
  assert.deepEqual(
    plan.skipped.map((item) => [item.sessionId, item.workspaceDir, item.reason]),
    [['superagent-pm-1acp', repoWorkspace, 'superagent bound session']],
  );
});

test('unreadable SuperAgent database falls back to fail-safe prefix skipping with a warning', async (t) => {
  const f = await fixture(t);
  const dshHome = process.env.DSH_HOME!;
  const stateDir = path.join(dshHome, 'state', 'superagent');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(path.join(stateDir, 'orchestrator.sqlite'), 'not-a-valid-sqlite-file');
  await fs.mkdir(path.join(dshHome, 'profiles', 'superagent'), { recursive: true });
  await fs.writeFile(path.join(dshHome, 'profiles', 'superagent', 'cordis.patch.yml'), [
    '- id: dsh-superagent',
    '  config:',
    `    stateDir: ${stateDir}`,
    '',
  ].join('\n'));

  const master = 'orchestrator-corrupt';
  const specialist = 'superagent-corrupt';
  const companion = 'superagent-companion-corrupt';
  const worker = 'worker-done';
  await f.writeWorkspace([master, specialist, companion, worker, A]);
  for (const id of [master, specialist, companion, worker, A]) {
    await f.makeSession(id, { daysOld: 60 });
  }

  const plan = await planArchive({ days: 30 });
  assert.equal(plan.warnings?.length, 1);
  assert.match(plan.warnings![0]!, /orchestrator\.sqlite/);
  assert.deepEqual(plan.eligible.map((item) => item.sessionId).sort(), [A, worker].sort());
  assert.deepEqual(
    Object.fromEntries(plan.skipped.map((item) => [item.sessionId, item.reason])),
    {
      [master]: 'superagent session (database unreadable, fail-safe)',
      [specialist]: 'superagent session (database unreadable, fail-safe)',
      [companion]: 'superagent session (database unreadable, fail-safe)',
    },
  );
});

async function startMockDshHost(
  t: TestContext,
  options: { secret: Buffer; archived: string[]; workspaceFile: string; persistOnUnarchive?: boolean },
): Promise<{ origin: string; port: number; unarchiveCalls: string[]; archived: string[] }> {
  const archived = [...options.archived];
  const unarchiveCalls: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const authority = req.headers.host ?? '';
    const expectedName = 'dsh-auth-' + createHash('sha256').update(authority).digest('base64url');
    const cookieHeader = String(req.headers.cookie ?? '');
    const match = cookieHeader.match(new RegExp(`${expectedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=v1\\.([^.;]+)\\.([^.;]+)`));
    if (!match) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const expectedSig = createHmac('sha256', options.secret).update(match[1]!).digest('base64url');
    if (match[2] !== expectedSig) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'invalid signature' }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      method?: string;
      payload?: { args?: { request?: { sessionId?: string } } };
    };
    res.setHeader('content-type', 'application/json');
    if (body.method === 'session/list') {
      res.end(JSON.stringify({ result: { ok: true, value: { items: [] } } }));
      return;
    }
    if (body.method === 'workspace/unarchiveSession') {
      const targetId = body.payload?.args?.request?.sessionId ?? '';
      unarchiveCalls.push(targetId);
      const idx = archived.indexOf(targetId);
      if (idx >= 0) {
        archived.splice(idx, 1);
        if (options.persistOnUnarchive !== false) {
          const doc = JSON.parse(await fs.readFile(options.workspaceFile, 'utf8'));
          doc.global.archivedSessionIds = [...archived];
          await fs.writeFile(options.workspaceFile, `${JSON.stringify(doc, null, 2)}\n`);
        }
      }
      res.end(JSON.stringify({ result: { ok: true, value: { archivedSessionIds: [...archived] } } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ result: { ok: false, error: { code: 'not_found', message: 'unknown method' } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { origin: `http://127.0.0.1:${address.port}`, port: address.port, unarchiveCalls, archived };
}

test('restoreSession removes session-<uuid> from workspace.json offline for both bare UUID and prefixed input', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([`session-${A}`, `session-${B}`]);
  await f.makeSession(A, { daysOld: 60 });
  await f.makeSession(B, { daysOld: 60 });
  await archiveSessions({ days: 30 });
  // Simulate DSH Host having re-persisted both ids into workspace.json before shutdown.
  await f.writeWorkspace([`session-${A}`, `session-${B}`, `session-${C}`]);

  const first = await restoreSession({ sessionId: A });
  assert.equal(first.restored, true);
  assert.equal(first.registrySync, 'disk');
  assert.equal(first.warning, undefined);
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, [`session-${B}`, `session-${C}`]);

  const second = await restoreSession({ sessionId: `session-${B}` });
  assert.equal(second.restored, true);
  assert.equal(second.registrySync, 'disk');
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, [`session-${C}`]);
});

test('restoreSession syncs a running DSH Host over signed Host RPC without clobbering workspace.json', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([`session-${A}`, `session-${B}`]);
  await f.makeSession(A, { daysOld: 60 });
  await archiveSessions({ days: 30 });
  // Simulate Host still holding session-A in memory and on disk.
  await f.writeWorkspace([`session-${A}`, `session-${B}`]);

  const secret = Buffer.from('0123456789abcdef0123456789abcdef');
  await fs.writeFile(
    path.join(process.env.DSH_HOME!, '.credentials.yaml'),
    `records:\n  - id: client-connection/browser-session\n    payload:\n      secret: ${secret.toString('base64url')}\n`,
  );
  const host = await startMockDshHost(t, {
    secret,
    archived: [`session-${A}`, `session-${B}`],
    workspaceFile: f.paths.workspaceFile,
  });

  const restored = await restoreSession({ sessionId: A, discoverHostPorts: () => [host.port] });
  assert.equal(restored.restored, true);
  assert.equal(restored.registrySync, 'host-rpc');
  assert.equal(restored.hostOrigin, host.origin);
  assert.equal(restored.backupPath, undefined, 'Host persisted workspace.json; CLI must not race it');
  assert.equal(restored.warning, undefined);
  assert.ok(host.unarchiveCalls.includes(`session-${A}`));
  assert.deepEqual(host.archived, [`session-${B}`]);
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, [`session-${B}`]);
});

test('restoreSession warns and falls back to disk when a running DSH Host has a stale registry', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([`session-${A}`]);
  await f.makeSession(A, { daysOld: 60 });
  await archiveSessions({ days: 30 });
  await f.writeWorkspace([`session-${A}`, `session-${B}`]);

  const secret = Buffer.from('fedcba9876543210fedcba9876543210');
  await fs.writeFile(
    path.join(process.env.DSH_HOME!, '.credentials.yaml'),
    `records:\n  - id: client-connection/browser-session\n    payload:\n      secret: ${secret.toString('base64url')}\n`,
  );
  // Stale Host is missing session-B which is already on disk.
  const staleHost = await startMockDshHost(t, {
    secret,
    archived: [`session-${A}`],
    workspaceFile: f.paths.workspaceFile,
  });

  const restored = await restoreSession({ sessionId: A, discoverHostPorts: () => [staleHost.port] });
  assert.equal(restored.restored, true);
  assert.equal(restored.registrySync, 'disk');
  assert.equal(restored.hostOrigin, staleHost.origin);
  assert.match(restored.warning ?? '', /behind workspace\.json/);
  assert.ok(!staleHost.unarchiveCalls.includes(`session-${A}`), 'must not call unarchiveSession on a stale Host');
  assert.deepEqual((await f.workspace()).global.archivedSessionIds, [`session-${B}`]);
});

test('DSH plugin cold_archive_restore uses in-process workspaceRegistry.unarchiveSession when available', async (t) => {
  const f = await fixture(t);
  await f.writeWorkspace([`session-${A}`]);
  await f.makeSession(A, { daysOld: 60 });
  await archiveSessions({ days: 30 });
  await f.writeWorkspace([`session-${A}`]);

  const tools = new Map<string, any>();
  const unarchivedInProcess: string[] = [];
  apply({
    effect: (fn: () => void) => fn(),
    tools: { register: (tool: any) => tools.set(tool.name, tool) },
    workspaceRegistry: {
      unarchiveSession: async (id: string) => { unarchivedInProcess.push(id); },
    },
  });

  const restored = await tools.get('cold_archive_restore').execute({ sessionId: A });
  assert.equal(restored.restored, true);
  assert.equal(restored.registrySync, 'host-service');
  assert.deepEqual(unarchivedInProcess, [`session-${A}`]);
});
