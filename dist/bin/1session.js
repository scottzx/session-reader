#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { aggregateWorkspaceSessions } from '../src/aggregator.js';
import { distillSession } from '../src/distiller.js';
import { buildOverview } from '../src/overview.js';
import { buildSessionTrajectory } from '../src/trajectory.js';
import { buildSessionSummary, SessionSummaryError } from '../src/summary.js';
import { readTurnDirectory, readTurns, readEvents, readOriginalRecords, readCall, readArtifact } from '../src/reader.js';
import { commandLedger, displayPath, errorLedger, fileLedger, jobLedger } from '../src/ledger.js';
import { listRecentSessions, loadSession } from '../src/resolver.js';
import { listProjects, listProjectWeeks } from '../src/projects.js';
import { retrieveSessions } from '../src/retrieval.js';
import { archiveSessions, listColdArchive, restoreSession, DEFAULT_KEEP_ACTIVE, DEFAULT_RETENTION_DAYS, } from '../src/dsh/archive.js';
import { canonicalizePath } from '../src/util/paths.js';
import { oneLine } from '../src/util/text.js';
const USAGE = `1session — cross-agent session Read Plane

  1session list [--limit <n>] [--scope <path>|cwd|global] [--provider <name>] [--since 24h] [--archive include|hot|cold] [--json]
  1session projects [--weekly] [--page <n>] [--limit <n>] [--scope <path>|cwd|global] [--provider <name>]
                          [--project-map <file.json>] [--timezone <IANA zone>] [--json]
                          跨智能体合并项目；--weekly 按周统计，均从新到旧分页（默认 global）
  1session overview <session-id> [--json]              第 1 层：会话概要
  1session turns <session-id> [--json]                 第 2 层：逐轮概要
  1session turn <session-id> <n|a-b|a,b,c> [--event <k|a-b|a,b,c>] [--locator <ref>] [--raw]
                          [--call <id>] [--artifact <path>] [--cursor <cursor>] [--max-chars n] [--json]
                          第 3 层：单轮 / 单次或多次工具调用明细
  1session jobs <session-id> [--json]                  异步作业账本
  1session commands <session-id> [--failed] [--host h] [--turn n] [--json]
  1session files <session-id> [--group project|runtime|log|all] [--json]
  1session errors <session-id> [--json]
  1session digest <session-id> [--focus marketing|review|full] [--json]
  1session trajectory <session-id> [--view handoff|brief|full] [--max-chars <n>] [--max-turns <n>] [--no-redact] [--json]
                          脱敏有界的轨迹视图（handoff 紧凑接力 / brief 默认 / full 蒸馏；--no-redact 关闭脱敏）
  1session summarize <session-id> [--scope final-answer] [--max-chars <n>] [--no-redact] [--json]
                          最后一个已完成轮次的最终 assistant 回答 → 有界、脱敏的 session-notice-brief
                          （--max-chars 80–2000，默认 500，按 Unicode code points）
  1session workspace [path] [--since 24h] [--limit <n>] [--digest] [--focus <f>] [--json]
  1session index [<session-id>] [--all] [--scope <path>|cwd|global] [--force] [--since 30d]  建立/刷新索引
  1session index build|status|forget --semantic [--model qwen3|embeddinggemma2] [--session <id>] [--global] [--json]
  1session dsh-archive [--list | --restore <session-id> | --session <session-id>] [--days <n>] [--keep-active <n>] [--dry-run] [--json]
                         DSH 真归档（默认 7 天只约束活跃会话）：已标记归档的会话立即迁出；活跃会话闲置超阈值才归档，
                         但每个 pwd 至少保留 --keep-active（默认 3）条活跃会话；--dry-run 完全只读
   1session graph <session-id> [--json]                 会话之间的引用关系
  1session serve [--port 7777] [--host 127.0.0.1] [--token <t>] [--no-report]
                          起 HTTP Service，把本机会话接入 DreamMate Network
  1session web [--port 7780] [--host 127.0.0.1] [--open] [--scope <path>|cwd|global]
                          起独立 Web 端，浏览历史会话列表、对话与文件（无需 DSH）
  1session skill install|status|uninstall [--agent claude,codex,antigravity,grok,dsh]
                          [--home <dir>] [--acp-profiles] [--copy] [--force] [--dry-run] [--json]
                          装到五家智能体（及可选隔离 ACP profiles）的 skills 目录
  1session search <query> [--scope <path>|cwd|global] [--since 24h] [--limit n] [--provider name]
                          [--kind user,assistant,thinking,tool_call,tool_result]
                          [--regex] [--case] [--context n] [--max-hits n]
                          [--area dialogue|tools|artifacts|all] [--session <id>]
                          [--terms <JSON array>] [--operator and|or] [--sort relevance|time] [--cursor <cursor>] [--archive include|hot|cold]
                          [--include-self] [--mode keyword|semantic] [--model qwen3|embeddinggemma2] [--json]

search 命中附带稳定 locator；元数据与产物命中不属于某一轮。--raw 按需读取原始记录。
默认折叠本次检索自身在活跃会话里留下的回声，--include-self 展开。

全局：--no-index 绕过索引直读源文件。索引位于 ~/.1agents/session-reader/index-v3.db（旧 index.db 不自动修改）
     索引不可写时，搜索、列表和会话读取自动直读源文件；提示输出到 stderr。
     list / search / index --all 默认只看当前 pwd 目录（含子目录）下的会话。
     --scope 取当前目录的相对路径或绝对路径，按子树匹配：--scope .. 含同级项目，
     --scope ~ 含 home 下全部；--global（= --scope global，= --scope /）跨全部项目。

Providers: antigravity (~/.gemini/antigravity/brain), claude (~/.claude/projects),
           codex (~/.codex/sessions), dsh (~/.dsh/sessions), grok (~/.grok/sessions).
`;
/** Flags that never take a value, so they cannot swallow a positional. */
const BOOLEAN_FLAGS = new Set([
    'json', 'failed', 'digest', 'regex', 'case', 'all', 'force', 'no-index', 'global',
    'copy', 'dry-run', 'no-report', 'include-self', 'open', 'weekly', 'semantic', 'list',
    'no-redact', 'redact', 'acp-profiles',
]);
function parseArgs(argv) {
    const [command = 'help', ...rest] = argv;
    const positional = [];
    const flags = {};
    for (let i = 0; i < rest.length; i++) {
        const token = rest[i];
        if (token === '-n') {
            flags.n = rest[++i] ?? '';
        }
        else if (token.startsWith('--')) {
            const name = token.slice(2);
            const next = rest[i + 1];
            if (!BOOLEAN_FLAGS.has(name) && next && !next.startsWith('--')) {
                flags[name] = next;
                i++;
            }
            else {
                flags[name] = true;
            }
        }
        else {
            positional.push(token);
        }
    }
    return { command, positional, flags };
}
const TURN_MARK = {
    completed: '✓',
    blocked: '⊗',
    unfinished: '⚠',
    nudged: '↻',
    interrupted: '✂',
    no_response: '⊘',
    failed_tail: '✗',
};
const str = (value) => typeof value === 'string' ? value : undefined;
const num = (value) => {
    const text = typeof value === 'string' ? value : undefined;
    if (text === undefined)
        return undefined;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : undefined;
};
const kindsOf = (value) => str(value)
    ?.split(',')
    .map((kind) => kind.trim())
    .filter(Boolean);
const focusOf = (value) => {
    const focus = str(value);
    return focus === 'marketing' || focus === 'full' ? focus : 'review';
};
/** Physical DSH state filter shared by list and search. */
function archiveOf(flags) {
    const value = str(flags.archive) ?? 'include';
    if (value !== 'include' && value !== 'hot' && value !== 'cold') {
        throw new Error('--archive must be include, hot or cold');
    }
    return value;
}
/**
 * Which folder a listing covers. `cwd` (the default) is the current working
 * directory, `global` is everything, and anything else is read as a path —
 * relative to the cwd or absolute — whose whole subtree is included, so
 * `--scope ..` covers the sibling projects too and `--scope /` is `global`.
 * `--workspace <path>` is the older spelling of the path form and wins.
 */
function scopeWorkspace(flags) {
    const scope = str(flags.workspace) ?? str(flags.scope) ?? (flags.global === true ? 'global' : 'cwd');
    if (scope === 'global')
        return undefined;
    const target = canonicalizePath(scope === 'cwd' ? process.cwd() : scope);
    // A mistyped path would otherwise read as an honest "no sessions found".
    if (!existsSync(target))
        throw new Error(`--scope 目录不存在：${scope}`);
    return target;
}
function print(json, data, text) {
    console.log(json ? JSON.stringify(data, null, 2) : text);
}
let useIndex = true;
async function load(sessionId) {
    if (!sessionId)
        throw new Error('missing <session-id>');
    return loadSession(sessionId, { useIndex });
}
/**
 * Records "this session read that one" while it is happening, when the caller
 * identity was injected. Costs nothing and is silently skipped otherwise.
 */
async function noteRead(verb, target) {
    if (!useIndex || process.env.SESSION_READER_NO_INDEX === '1' || !target || !process.env.SESSION_READER_CALLER_SESSION)
        return;
    const { openStore, isIndexWriteError } = await import('../src/store/db.js');
    const { captureRuntimeEdge } = await import('../src/store/edges.js');
    try {
        captureRuntimeEdge(await openStore(), verb, target);
    }
    catch (error) {
        if (!isIndexWriteError(error))
            throw error;
    }
}
async function main() {
    const { command, positional, flags } = parseArgs(process.argv.slice(2));
    const json = flags.json === true;
    for (const key of ['mode', 'model'])
        if (flags[key] !== undefined && !str(flags[key]))
            throw new Error(`--${key} requires a value`);
    useIndex = flags['no-index'] !== true;
    // dsh-archive --dry-run must be strictly read-only, including the index.
    if (command !== 'dsh-archive' && !(command === 'index' && flags.semantic === true) && !(command === 'search' && flags.mode === 'semantic'))
        await noteRead(command, positional[0]);
    switch (command) {
        case 'projects': {
            for (const name of ['project-map', 'timezone']) {
                if (flags[name] !== undefined && !str(flags[name])?.trim())
                    throw new Error(`--${name} requires a value`);
            }
            if (flags.timezone !== undefined && !flags.weekly)
                throw new Error('--timezone requires --weekly');
            const options = {
                page: flags.page === undefined ? undefined : num(flags.page) ?? NaN,
                limit: flags.limit === undefined ? undefined : num(flags.limit) ?? NaN,
                workspace: scopeWorkspace({ scope: 'global', ...flags }),
                provider: str(flags.provider),
                useIndex,
                ...(str(flags['project-map']) ? { projectMap: JSON.parse(readFileSync(canonicalizePath(str(flags['project-map'])), 'utf8')) } : {}),
            };
            if (flags.weekly === true) {
                const result = await listProjectWeeks({ ...options, timeZone: str(flags.timezone) });
                print(json, result, [
                    `周度项目统计 · ${result.timeZone} · 周一至周日 · 按会话创建时间`,
                    ...result.weeks.flatMap(week => [
                        `${week.week} — ${week.endDate}  活跃 ${week.projectCount}  首次出现 ${week.newProjectCount}  累计 ${week.cumulativeProjectCount}  会话 ${week.sessionCount}`,
                        ...week.projects.map(project => `  ${project.isNew ? '[首次]' : '[既有]'} ${project.name}  ${project.sessionCount} 会话  ` +
                            project.providers.map(provider => `${provider}:${project.providerSessionCounts[provider]}`).join(',') + `  ${project.workspace}`),
                    ]),
                    ...(result.weeks.length ? [] : ['(no dated project sessions found)']),
                    ...(result.undatedSessionCount ? [`未计入周度统计：${result.undatedSessionCount} 条会话缺少有效创建时间`] : []),
                    `第 ${result.page} 页 · 每页 ${result.limit} 周 · 共 ${result.total} 周` +
                        (result.hasMore ? ` · 下一页：--page ${result.nextPage}` : ''),
                ].join('\n'));
                break;
            }
            const result = await listProjects(options);
            print(json, result, [
                '项目名  最近修改时间（最新会话创建时间）  智能体  会话数  历史目录数  项目路径',
                ...result.projects.map((project) => `${project.name}  ${project.updatedAt ?? '?'}  ${project.providers.join(',')}  ` +
                    `${project.sessionCount}  ${project.workspaces.length}  ${project.workspace}`),
                ...(result.projects.length ? [] : ['(no projects found)']),
                `第 ${result.page} 页 · 每页 ${result.limit} 个 · 共 ${result.total} 个项目` +
                    (result.hasMore ? ` · 下一页：--page ${result.nextPage}` : ''),
            ].join('\n'));
            break;
        }
        case 'list': {
            const refs = await listRecentSessions({
                limit: num(flags.limit) ?? 20,
                workspace: scopeWorkspace(flags),
                since: str(flags.since),
                provider: str(flags.provider),
                useIndex,
                archive: archiveOf(flags),
            });
            print(json, refs, refs
                .map((ref) => `${ref.provider.padEnd(11)} ${ref.coldArchived ? '冷归档' : '热目录'} ${ref.id.slice(0, 8)}  ${ref.updatedAt ?? '?'}  ` +
                `${ref.workspace ? path.basename(ref.workspace) : '-'}  ${oneLine(ref.title, 70)}`)
                .join('\n') || '(no sessions found)');
            break;
        }
        case 'dsh-archive': {
            const dryRun = flags['dry-run'] === true;
            if (flags.list === true) {
                const entries = await listColdArchive();
                print(json, entries, entries.length
                    ? entries.map((entry) => `${entry.sessionId.slice(0, 8)}  ${entry.workspaceDir}/${entry.nativeDir}  ` +
                        `${entry.archivedAt}  ${(entry.sizeBytes / 1024 / 1024).toFixed(2)} MB  → ${entry.archivePath}`).join('\n')
                    : '(cold archive is empty)');
                break;
            }
            const restoreId = str(flags.restore);
            if (restoreId) {
                const hostUrl = str(flags['host-url']);
                const result = await restoreSession({ sessionId: restoreId, dryRun, ...(hostUrl ? { hostUrl } : {}) });
                const syncLine = result.registrySync === 'host-rpc'
                    ? `\n已同步运行中的 DSH Host 取消归档：${result.hostOrigin}`
                    : result.registrySync === 'host-service'
                        ? '\n已同步 DSH 宿主取消归档'
                        : result.registrySync === 'disk' && !result.warning
                            ? '\n已离线更新 workspace.json（未检测到运行中的 DSH Host）'
                            : '';
                print(json, result, `${dryRun ? '将还原' : '已还原'} ${result.sessionId}：${result.from} → ${result.to}` +
                    syncLine +
                    (result.backupPath ? `\nworkspace.json 备份：${result.backupPath}` : '') +
                    (result.warning ? `\n警告：${result.warning}` : ''));
                break;
            }
            const days = flags.days === undefined ? DEFAULT_RETENTION_DAYS : num(flags.days) ?? NaN;
            if (!Number.isFinite(days) || days < 0)
                throw new Error('--days must be a non-negative number');
            const keepActive = flags['keep-active'] === undefined ? DEFAULT_KEEP_ACTIVE : num(flags['keep-active']) ?? NaN;
            if (!Number.isInteger(keepActive) || keepActive < 0)
                throw new Error('--keep-active must be a non-negative integer');
            const sessionId = str(flags.session);
            const result = await archiveSessions({ ...(sessionId ? { sessionId } : {}), days, keepActive, dryRun });
            const swept = result.eligible.filter((item) => item.rule === 'active').length;
            const report = [
                `${dryRun ? '只读预览' : '已执行'}冷归档 · 条件：已标记归档 或 活跃会话 mtime 早于 ${days === 0 ? '全部' : `${days} 天`} · 每个 pwd 至少保留 ${keepActive} 条活跃会话`,
                `可迁移 ${result.eligible.length} 个会话（其中活跃会话 ${swept} 个） · 跳过 ${result.skipped.length} 个 · 可释放 ${(result.bytes / 1024 / 1024).toFixed(2)} MB`,
                ...(result.warnings ?? []).map((warning) => `  警告：${warning}`),
                ...result.skipped.slice(0, 10).map((item) => `  跳过 ${item.sessionId.slice(0, 8)}：${item.reason}`),
                ...(dryRun ? result.eligible.slice(0, 20).map((item) => `  将迁移 ${item.sessionId.slice(0, 8)}  ${item.workspaceDir}/${item.nativeDir}  ${(item.sizeBytes / 1024 / 1024).toFixed(2)} MB`) : []),
                ...result.moved.map((item) => `  ${dryRun ? '将迁移' : '已迁移'} ${item.sessionId.slice(0, 8)}  ${item.workspaceDir}/${item.nativeDir}`),
                ...(result.backupPath ? [`workspace.json 备份：${result.backupPath}`] : []),
            ];
            print(json, result, report.join('\n'));
            break;
        }
        case 'overview': {
            const session = await load(positional[0]);
            const overview = buildOverview(session);
            print(json, overview, overview.markdown);
            break;
        }
        case 'jobs': {
            const session = await load(positional[0]);
            const jobs = jobLedger(session);
            print(json, jobs, jobs.length
                ? jobs
                    .map((job) => `[${job.status}] ${job.log ?? job.id}${job.pid ? ` pid ${job.pid}` : ''}` +
                    `${job.host ? ` @${job.host}` : ''}` +
                    `${job.startedAt ? `  ${job.startedAt.slice(0, 19)}` : ''}` +
                    `  [${job.provenance} · ${job.extractor}]` +
                    `\n    ${job.evidence.join('；')}` +
                    `${job.command ? `\n    ${oneLine(job.command, 150)}` : ''}`)
                    .join('\n')
                : '（该会话没有发现后台作业）');
            break;
        }
        case 'commands': {
            const session = await load(positional[0]);
            const host = str(flags.host);
            const turn = num(flags.turn);
            const records = commandLedger(session).filter((record) => (flags.failed !== true || (record.exitCode ?? 0) !== 0) &&
                (host === undefined || record.host === host) &&
                (turn === undefined || record.turn === turn));
            print(json, records, [
                `${records.length} 条命令（来源：${[...new Set(records.map((r) => `${r.provenance}/${r.extractor}`))].join('  ') || '-'}）`,
                '',
                ...records.map((record) => `T${String(record.turn).padStart(2, ' ')} #${String(record.eventIndex).padStart(4, ' ')} ` +
                    `exit ${String(record.exitCode ?? '?').padStart(3, ' ')}` +
                    `${record.durationMs ? ` ${(record.durationMs / 1000).toFixed(1)}s` : ''}` +
                    `${record.host ? ` @${record.host}` : ''}  ${oneLine(record.command, 130)}`),
            ].join('\n'));
            break;
        }
        case 'files': {
            const session = await load(positional[0]);
            const wanted = str(flags.group);
            const records = fileLedger(session).filter((record) => 
            // `all` means all; only the default view hides logs.
            wanted === 'all' ? true : wanted === undefined ? record.group !== 'log' : record.group === wanted);
            print(json, records, [
                `${records.length} 个文件${wanted ? `（group=${wanted}）` : '（默认不含 log，用 --group all 看全部）'}`,
                '',
                ...records.map((record) => `[${record.group}] ${record.provenance.padEnd(9)} T${record.turn} ` +
                    `${displayPath(record, session.ref.workspace)}　\`${record.extractor}${record.eventIndex >= 0 ? ` E${record.eventIndex}` : ''}\``),
            ].join('\n'));
            break;
        }
        case 'errors': {
            const session = await load(positional[0]);
            const records = errorLedger(session);
            print(json, records, [
                `${records.length} 条失败命令`,
                '',
                ...records.map((record) => `T${record.turn} #${record.eventIndex} exit ${record.exitCode ?? '?'}` +
                    `${record.laterSucceeded ? '  → 同前缀命令后续成功过' : ''}` +
                    `\n    ${oneLine(record.command, 150)}` +
                    `${record.stderr ? `\n    ${oneLine(record.stderr, 150)}` : ''}`),
            ].join('\n'));
            break;
        }
        case 'digest': {
            const session = await load(positional[0]);
            const digest = distillSession(session, { focus: focusOf(flags.focus) });
            print(json, digest, digest.markdown);
            break;
        }
        case 'trajectory': {
            const id = positional[0];
            if (!id)
                throw new Error('missing <session-id>');
            const viewRaw = str(flags.view);
            if (viewRaw !== undefined && viewRaw !== 'handoff' && viewRaw !== 'brief' && viewRaw !== 'full') {
                throw new Error('--view must be handoff, brief or full');
            }
            const view = viewRaw === 'handoff' || viewRaw === 'full' ? viewRaw : 'brief';
            const maxChars = flags['max-chars'] === undefined ? undefined : num(flags['max-chars']);
            if (flags['max-chars'] !== undefined && (maxChars === undefined || !Number.isInteger(maxChars) || maxChars <= 0)) {
                throw new Error('--max-chars must be a positive integer');
            }
            const maxTurns = flags['max-turns'] === undefined ? undefined : num(flags['max-turns']);
            if (flags['max-turns'] !== undefined && (maxTurns === undefined || !Number.isInteger(maxTurns) || maxTurns <= 0)) {
                throw new Error('--max-turns must be a positive integer');
            }
            const session = await load(id);
            const trajectory = buildSessionTrajectory(session, {
                view,
                ...(maxChars !== undefined ? { maxChars } : {}),
                ...(maxTurns !== undefined ? { maxTurns } : {}),
                redact: flags['no-redact'] !== true,
            });
            print(json, trajectory, trajectory.markdown);
            break;
        }
        case 'summarize': {
            const id = positional[0];
            if (!id)
                throw new Error('missing <session-id>');
            const scope = str(flags.scope);
            if (scope !== undefined && scope !== 'final-answer')
                throw new Error('--scope must be final-answer');
            const maxChars = flags['max-chars'] === undefined ? undefined : num(flags['max-chars']);
            if (flags['max-chars'] !== undefined &&
                (maxChars === undefined || !Number.isInteger(maxChars) || maxChars < 80 || maxChars > 2000)) {
                throw new Error('--max-chars must be an integer between 80 and 2000');
            }
            let session;
            try {
                session = await load(id);
            }
            catch (error) {
                if (error instanceof Error && /session not found/i.test(error.message)) {
                    throw new SessionSummaryError('SESSION_NOT_FOUND', error.message);
                }
                throw error;
            }
            const brief = buildSessionSummary(session, {
                scope: 'final-answer',
                ...(maxChars !== undefined ? { maxChars } : {}),
                redact: flags['no-redact'] !== true,
            });
            print(json, brief, [
                `${brief.session.provider}:${brief.session.id} · T${brief.source.turn} · ` +
                    `${brief.summary.charCount}/${brief.summary.maxChars} 字符` +
                    `${brief.summary.truncated ? '（已截断）' : ''}` +
                    `${brief.redacted ? ` · 脱敏 ${brief.redactionCount} 处` : ' · 未脱敏'}`,
                ...(brief.session.title ? [brief.session.title] : []),
                '',
                brief.summary.text,
            ].join('\n'));
            break;
        }
        case 'workspace': {
            const target = canonicalizePath(positional[0] ?? '.');
            if (flags.digest === true || flags.focus) {
                const digest = await aggregateWorkspaceSessions(target, {
                    since: str(flags.since),
                    limit: num(flags.limit),
                    focus: focusOf(flags.focus),
                });
                print(json, digest, digest.markdown);
                break;
            }
            const refs = await listRecentSessions({
                workspace: target,
                since: str(flags.since),
                limit: num(flags.limit) ?? 50,
                useIndex,
            });
            print(json, { workspace: target, sessions: refs }, [
                `workspace ${target}`,
                `sessions  ${refs.length} across ${new Set(refs.map((r) => r.provider)).size} agents`,
                '',
                ...refs.map((ref) => `${ref.provider.padEnd(11)} ${ref.id.slice(0, 8)}  ${ref.updatedAt ?? '?'}  ${oneLine(ref.title, 70)}`),
            ].join('\n'));
            break;
        }
        case 'turns': {
            if (!positional[0])
                throw new Error('missing session ID');
            const directory = await readTurnDirectory(positional[0], { useIndex });
            const summaries = directory.turns;
            print(json, summaries, [
                `${summaries.length} 轮 · 共 ${directory.eventCount} 个事件`,
                '',
                ...summaries.flatMap((turn) => [
                    `${TURN_MARK[turn.status] ?? '·'} T${String(turn.no).padStart(2, ' ')} ${turn.startedAt?.slice(0, 19) ?? '?'}` +
                        `${turn.durationMs !== undefined ? ` (${turn.durationMs >= 1000 ? `${Math.round(turn.durationMs / 1000)}s` : `${turn.durationMs}ms`})` : ''}` +
                        `${turn.eventCount ? `  事件 ${turn.events[0]}–${turn.events[1]}` : '  无事件'}` +
                        `  文件 ${turn.files.length} · 命令 ${turn.commands} · 失败 ${turn.errors}` +
                        `${turn.status === 'completed' ? '' : `  [${turn.status}${turn.nudgeCount > 1 ? ` ×${turn.nudgeCount}` : ''}]`}`,
                    ...(turn.evidence.length ? [`    ! ${turn.evidence.join('；')}`] : []),
                    `    ▸ ${turn.prompt}`,
                    ...(turn.outcome ? [`    ◂ ${turn.outcome}`] : []),
                ]),
            ].join('\n'));
            break;
        }
        case 'turn': {
            const id = positional[0];
            if (!id)
                throw new Error('missing session ID');
            const options = { useIndex, cursor: str(flags.cursor), maxChars: num(flags['max-chars']) };
            const selectors = str(flags.locator)?.split(',') ?? (str(flags.event) ? [str(flags.event)] : undefined);
            const page = str(flags.call) ? await readCall(id, str(flags.call), options)
                : str(flags.artifact) ? await readArtifact(id, str(flags.artifact), options)
                    : selectors ? await (flags.raw === true ? readOriginalRecords : readEvents)(id, selectors, options)
                        : await readTurns(id, positional[1] ?? '1', options);
            if (flags.raw === true && !selectors)
                throw new Error('--raw requires --event or --locator');
            const turnPage = 'summaries' in page ? page : undefined;
            print(json, page, [
                `${page.session.provider}:${page.session.id}`,
                ...(turnPage ? turnPage.summaries.flatMap((summary) => [
                    summary.eventCount
                        ? `T${summary.no} 事件 ${summary.events[0]}–${summary.events[1]}`
                        : `T${summary.no} 无事件 [${summary.status}]`,
                    ...(!summary.eventCount && summary.evidence.length ? [`  ! ${summary.evidence.join('；')}`] : []),
                    ...(!summary.eventCount && summary.prompt ? [`  ▸ ${summary.prompt}`] : []),
                ]) : []),
                ...page.items.map((item) => `\n#${item.index} ${item.kind}${item.toolName ? ` (${item.toolName})` : ''} ${item.field}` +
                    `${item.offset || item.content.length < item.totalChars ? ` [${item.offset}–${item.offset + item.content.length}/${item.totalChars}]` : ''}` +
                    `${item.recovered ? ' [已从 steps/ 补全]' : item.providerTruncated ? ' [来源已截断]' : ''}` +
                    `\n${item.content}${item.truncationNote ? `\n${item.truncationNote}` : ''}`),
                ...(turnPage ? [`\n工具调用 ${turnPage.tools.length} 次`, ...turnPage.tools.map((call) => `  #${call.event} ${call.toolName ?? '?'} [${call.status}] ${call.association}\n    ↳ 1session turn ${page.session.provider}:${page.session.id} --call '${call.id}'`)] : []),
                ...(page.nextCursor ? [`\n继续读取：添加 --cursor '${page.nextCursor}'`] : []),
            ].join('\n'));
            break;
        }
        case 'search': {
            const query = positional.join(' ');
            const includeSelf = flags['include-self'] === true;
            const retrieved = await retrieveSessions(query, {
                mode: str(flags.mode), model: str(flags.model), includeSelf,
                workspace: scopeWorkspace(flags),
                since: str(flags.since),
                limit: num(flags.limit),
                provider: str(flags.provider),
                kinds: kindsOf(flags.kind),
                regex: flags.regex === true,
                caseSensitive: flags.case === true,
                context: num(flags.context),
                maxPerSession: num(flags['max-hits']),
                useIndex,
                area: str(flags.area),
                sessionId: str(flags.session),
                terms: str(flags.terms) ? JSON.parse(str(flags.terms)) : undefined,
                operator: str(flags.operator),
                sort: str(flags.sort),
                cursor: str(flags.cursor),
                archive: archiveOf(flags),
            });
            const found = retrieved.hits;
            // The searcher's own live transcript is noise by default: the query is
            // in it because this very command put it there.
            const hits = includeSelf ? found : found.filter((hit) => !hit.self);
            const total = hits.reduce((sum, hit) => sum + hit.totalMatches, 0);
            const foldedSessions = found.length - hits.length;
            const foldedMatches = found.reduce((sum, hit) => sum + (hit.suppressed ?? 0) + (hits.includes(hit) ? 0 : hit.totalMatches), 0);
            const foldNote = !includeSelf && foldedMatches
                ? `（已折叠 ${foldedMatches} 处本次检索自身留下的回声` +
                    `${foldedSessions ? `，涉及 ${foldedSessions} 个会话` : ''}；--include-self 展开）`
                : undefined;
            const semanticNote = retrieved.retrieval.mode === 'semantic'
                ? [`语义检索 · ${retrieved.retrieval.model} · ${retrieved.retrieval.indexedChunks} 已索引片段 · ${retrieved.retrieval.pendingEvents} 待索引事件 · partial=${retrieved.retrieval.partial} · 范围：结构化索引快照（未扫描源目录）；相似度不代表事实已成立`]
                : [];
            print(json, retrieved.retrieval.mode === 'semantic' ? { ...retrieved, hits } : hits, hits.length
                ? [
                    `${total} 处命中，分布在 ${hits.length} 个会话`,
                    ...semanticNote,
                    ...(foldNote ? [foldNote] : []),
                    ...hits.flatMap((hit) => [
                        '',
                        `### ${hit.session.provider}:${hit.session.id}  ` +
                            `${hit.session.createdAt ?? '?'} → ${hit.session.updatedAt ?? '?'}  (${hit.totalMatches} 命中)`,
                        `    ${oneLine(hit.session.title, 80)}`,
                        ...(hit.groups ?? [{ turn: 0, matches: hit.matches }]).flatMap((group) => [
                            `  ${group.turn ? `T${group.turn}` : '会话 / 产物'}`,
                            ...group.matches.map((match) => `    ${match.index >= 0 ? `E${match.index}` : ''} ${match.kind}${match.toolName ? `(${match.toolName})` : ''} [${match.similarity !== undefined ? `semantic ${match.similarity.toFixed(4)}` : match.fields?.map((field) => field.field).join(', ') ?? ''}] ${match.excerpt}`),
                            ...(group.matches[0] ? (() => {
                                const match = group.matches[0];
                                const id = `${hit.session.provider}:${hit.session.id}`;
                                const selector = match.artifactPath ? `--artifact '${match.artifactPath}'`
                                    : match.callId ? `--call '${match.callId}'` : group.turn ? `${group.turn}` : '';
                                return selector ? [`    ↳ 1session turn ${id} ${selector}`] : [`    ↳ 1session turns ${id}`];
                            })() : []),
                        ]),
                        ...(hit.nextCursor ? [`  下一页：--cursor '${hit.nextCursor}'`] : []),
                        ...(!includeSelf && hit.suppressed
                            ? [`  …另折叠 ${hit.suppressed} 处本次检索自身的回声（--include-self 展开）`]
                            : []),
                    ]),
                ].join('\n')
                : [`无命中：${query}`, ...semanticNote, ...(foldNote ? [foldNote] : [])].join('\n'));
            break;
        }
        case 'index': {
            if (flags.semantic === true) {
                if (!useIndex)
                    throw new Error('--semantic is incompatible with --no-index');
                const { buildSemanticIndex, forgetSemanticSession, semanticStatus } = await import('../src/semantic/index.js');
                const action = positional[0] ?? 'status';
                for (const key of ['limit', 'scan', 'force', 'all'])
                    if (flags[key] !== undefined)
                        throw new Error(`--${key} is not supported by semantic indexing; select --session or --scope instead`);
                if (action === 'forget') {
                    const id = str(flags.session);
                    if (!id)
                        throw new Error('index forget --semantic requires --session <complete provider:session-id>');
                    const result = await forgetSemanticSession(id);
                    print(json, result, JSON.stringify(result, null, 2));
                    break;
                }
                if (action !== 'build' && action !== 'status')
                    throw new Error('semantic index action must be build, status or forget');
                const options = { workspace: scopeWorkspace(flags), provider: str(flags.provider),
                    since: str(flags.since), sessionId: str(flags.session), model: str(flags.model) };
                const result = action === 'build' ? await buildSemanticIndex(options) : await semanticStatus(options);
                print(json, result, JSON.stringify(result, null, 2));
                break;
            }
            const { openStore } = await import('../src/store/db.js');
            const { indexSession } = await import('../src/store/indexer.js');
            const { deriveEdges } = await import('../src/store/edges.js');
            const { readSession, sessionRow } = await import('../src/store/read.js');
            const { listResolvedSessions } = await import('../src/resolver.js');
            const db = await openStore();
            const force = flags.force === true;
            if (flags.all !== true) {
                const target = positional[0];
                if (!target)
                    throw new Error('missing <session-id> (or pass --all)');
                const { resolveSession } = await import('../src/resolver.js');
                const handle = await resolveSession(target);
                if (!handle)
                    throw new Error(`session not found: ${target}`);
                const result = await indexSession(db, handle, { force });
                print(json, result, `${result.id}  ${result.action}  ${result.session.turns.length} 个事件`);
                break;
            }
            // Backfill indexes L1+L2 first and derives edges in a second pass, so a
            // reference to a session that had not been indexed yet still lands.
            const started = Date.now();
            const handles = await listResolvedSessions({
                limit: num(flags.limit) ?? Number.POSITIVE_INFINITY,
                scan: num(flags.scan) ?? Number.POSITIVE_INFINITY,
                workspace: scopeWorkspace(flags),
                ...(str(flags.since) ? { since: str(flags.since) } : {}),
                ...(str(flags.provider) ? { provider: str(flags.provider) } : {}),
            });
            const counts = {};
            for (const handle of handles) {
                const result = await indexSession(db, handle, { force, edges: false });
                counts[result.action] = (counts[result.action] ?? 0) + 1;
            }
            let edges = 0;
            for (const handle of handles) {
                const id = `${handle.adapter.provider}:${handle.candidate.id}`;
                const row = sessionRow(db, id);
                if (row)
                    edges += deriveEdges(db, id, readSession(db, row));
            }
            const summary = {
                sessions: handles.length,
                actions: counts,
                edges,
                seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
            };
            print(json, summary, `已索引 ${summary.sessions} 个会话，耗时 ${summary.seconds}s\n` +
                Object.entries(counts)
                    .map(([action, n]) => `  ${action.padEnd(16)} ${n}`)
                    .join('\n') +
                `\n  边证据             ${edges}`);
            break;
        }
        case 'graph':
        case 'related': {
            // An inbound edge is the same fact read from the other end.
            const INVERSE = {
                references: 'referenced_by',
                handoff_from: 'handed_off_to',
                forked_from: 'forked_into',
                resumed_from: 'resumed_into',
                sends_to: 'sent_from',
            };
            const { openStore } = await import('../src/store/db.js');
            const { edgeEvidence, edgesOf } = await import('../src/store/edges.js');
            const { findSessionRow } = await import('../src/store/read.js');
            const target = positional[0];
            if (!target)
                throw new Error('missing <session-id>');
            await load(target); // make sure it is indexed before we look it up
            const db = await openStore();
            const row = findSessionRow(db, target);
            if (!row)
                throw new Error(`session not found: ${target}`);
            const edges = edgesOf(db, row.id).map((edge) => ({
                ...edge,
                evidence: edgeEvidence(db, edge.from, edge.to, edge.relation),
            }));
            print(json, { session: row.id, edges }, edges.length
                ? [
                    `${row.id}　${oneLine(row.title ?? '', 60)}`,
                    '',
                    ...edges.map((edge) => edge.direction === 'out'
                        ? `  → ${edge.relation.padEnd(13)} ${edge.to}　证据 ${edge.evidenceCount} 次` +
                            `（${edge.evidence.map((item) => item.operation).join(' ')}）`
                        : `  ← ${(INVERSE[edge.relation] ?? edge.relation).padEnd(13)} ${edge.from}　证据 ${edge.evidenceCount} 次` +
                            `（${edge.evidence.map((item) => item.operation).join(' ')}）`),
                    '',
                    '> → 本会话查过对方；← 对方查过本会话。证据可下钻：1session turn <会话> <轮次>',
                ].join('\n')
                : `${row.id} 尚无关系边（没有任何会话通过 1session 查过它，它也没查过别人）`);
            break;
        }
        case 'serve': {
            const { serve, DEFAULT_PORT } = await import('../src/serve/http.js');
            await serve({
                port: num(flags.port) ?? DEFAULT_PORT,
                ...(str(flags.host) ? { host: str(flags.host) } : {}),
                ...(str(flags.token) ? { token: str(flags.token) } : {}),
                ...(str(flags['base-url']) ? { baseUrl: str(flags['base-url']) } : {}),
                ...(flags['no-report'] === true ? { report: false } : {}),
            });
            // The server owns the process from here; nothing after this resolves.
            await new Promise(() => { });
            break;
        }
        case 'web': {
            const { serveWeb, DEFAULT_WEB_PORT } = await import('../src/web/server.js');
            const scope = str(flags.scope) ?? (flags.global === true ? 'global' : 'cwd');
            let cwd = process.cwd();
            let defaultScope = 'cwd';
            if (scope === 'global') {
                defaultScope = 'global';
            }
            else if (scope !== 'cwd') {
                cwd = canonicalizePath(scope);
                if (!existsSync(cwd))
                    throw new Error(`--scope 目录不存在：${scope}`);
            }
            await serveWeb({
                port: num(flags.port) ?? DEFAULT_WEB_PORT,
                host: str(flags.host) ?? '127.0.0.1',
                cwd,
                defaultScope,
                open: flags.open === true,
            });
            await new Promise(() => { });
            break;
        }
        case 'skill': {
            const { describeState, installSkill, skillStatus, uninstallSkill, bundledSkillDir, } = await import('../src/skill.js');
            const agents = str(flags.agent)
                ?.split(',')
                .map((name) => name.trim())
                .filter(Boolean);
            const home = str(flags.home) ? canonicalizePath(str(flags.home)) : undefined;
            const includeAcpProfiles = flags['acp-profiles'] === true;
            const options = {
                ...(agents?.length ? { agents } : {}),
                ...(home ? { home } : {}),
                ...(includeAcpProfiles ? { includeAcpProfiles: true } : {}),
                mode: flags.copy === true ? 'copy' : 'link',
                force: flags.force === true,
                dryRun: flags['dry-run'] === true,
            };
            const action = positional[0] ?? 'status';
            const labelOf = (row) => row.profile ? `${row.profile}:${row.agent}` : row.agent;
            if (action === 'status') {
                const rows = skillStatus({ ...(home ? { home } : {}), ...(includeAcpProfiles ? { includeAcpProfiles: true } : {}) });
                print(json, { source: bundledSkillDir(), agents: rows }, [
                    `skill 源：${bundledSkillDir()}`,
                    '',
                    ...rows.map((row) => `  ${labelOf(row).padEnd(20)} ${row.installed ? '✓' : '·'} ${describeState(row.state).padEnd(28)} ${row.entryPath}`),
                    '',
                    '> ✓ = 该智能体已安装。1session skill install 装入（--acp-profiles 覆盖隔离 ACP profiles），--copy 用拷贝代替链接。',
                ].join('\n'));
                break;
            }
            if (action === 'install' || action === 'uninstall') {
                const results = action === 'install' ? await installSkill(options) : await uninstallSkill(options);
                print(json, results, results
                    .map((row) => `  ${labelOf(row).padEnd(20)} ${row.action.padEnd(10)} ${row.note}`)
                    .join('\n') || '  无目标');
                break;
            }
            throw new Error(`unknown skill action: ${action}（install | status | uninstall）`);
        }
        default:
            console.log(USAGE);
            if (command !== 'help' && command !== '--help')
                process.exitCode = 1;
    }
}
main().catch((error) => {
    const code = error instanceof SessionSummaryError ? `[${error.code}] ` : '';
    console.error(`1session: ${code}${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
});
