import { readTurnDirectory, readTurns, readEvents, readOriginalRecords, readCall, readArtifact } from '../reader.js';
import { readSessionMetadata, readSessionTurns } from '../telemetry.js';
/**
 * `1session serve` — session-reader 作为 DreamMate Network 的第一个标准 Service。
 *
 * 它把本地 Read Plane 原样暴露成网络能力：`1session overview <id>` 成为
 * `sessions.read`。**不重新实现索引与事实层**，只是换一个调用入口。
 *
 * HTTP 层不引第三方框架，只用 node:http；端口与协议类型来自 L0 包。
 */
import http from 'node:http';
import { listRecentSessions, loadSession } from '../resolver.js';
import { buildOverview } from '../overview.js';
import { buildSessionTrajectory } from '../trajectory.js';
import { retrieveSessions } from '../retrieval.js';
import { canonicalizePath } from '../util/paths.js';
import { buildManifest, nodeIdentity, sessionUri, SESSION_CAPABILITIES, SESSION_METHODS } from './node.js';
import { DEFAULT_PORTS } from '@1agents/dreammate-network';
import { reportAndHoldRegistration } from '@1agents/dreammate-node/client';
/** 约定端口，由 L0 协议包定义——Control Plane 的 pull 探测照着它找服务。 */
export const DEFAULT_PORT = DEFAULT_PORTS['session-registry'];
const json = (res, status, body) => {
    const payload = JSON.stringify(body, null, 2);
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
};
const q = (ctx, name) => ctx.url.searchParams.get(name) ?? undefined;
const qn = (ctx, name) => {
    const raw = q(ctx, name);
    if (raw === undefined)
        return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
};
/**
 * `?scope=` is a path whose subtree is included; omitting it means the whole
 * machine. The CLI defaults to the cwd instead, which is meaningless for a
 * long-running server.
 */
const scopeOf = (ctx) => {
    const scope = q(ctx, 'scope');
    return scope && scope !== 'global' ? canonicalizePath(scope) : undefined;
};
/** Records `caller --references--> target` while the read is happening. */
async function noteRead(verb, target, caller) {
    if (!caller)
        return;
    try {
        const { openStore } = await import('../store/db.js');
        const { captureRuntimeEdge } = await import('../store/edges.js');
        captureRuntimeEdge(await openStore(), verb, target, caller);
    }
    catch {
        // An edge is a nice-to-have; never fail the read over it.
    }
}
async function route(ctx) {
    const { pathname } = ctx.url;
    const identity = await nodeIdentity();
    if (pathname === '/health') {
        return { status: 200, body: { status: 'ok', node_id: identity.node_id, service: 'session-registry' } };
    }
    // 只报本服务自己——节点全貌在本机 agent 的 :36908/manifest。
    if (pathname === '/manifest') {
        return { status: 200, body: await buildManifest(ctx.url.origin) };
    }
    if (pathname === '/v1/sessions') {
        const refs = await listRecentSessions({
            limit: qn(ctx, 'limit') ?? 20,
            workspace: scopeOf(ctx),
            since: q(ctx, 'since'),
            provider: q(ctx, 'provider'),
            useIndex: true,
        });
        return {
            status: 200,
            body: {
                node: identity.name,
                sessions: refs.map((ref) => ({ ...ref, uri: sessionUri(identity.name, ref.provider, ref.id) })),
            },
        };
    }
    const content = /^\/v1\/sessions\/([^/]+)\/content$/.exec(pathname);
    if (content) {
        const id = decodeURIComponent(content[1]);
        const options = { cursor: q(ctx, 'cursor'), maxChars: q(ctx, 'maxChars') === undefined ? undefined : Number(q(ctx, 'maxChars')) };
        if (q(ctx, 'raw') === 'true' && !q(ctx, 'event'))
            throw new Error('raw requires event');
        const body = q(ctx, 'call') ? await readCall(id, q(ctx, 'call'), options)
            : q(ctx, 'artifact') ? await readArtifact(id, q(ctx, 'artifact'), options)
                : q(ctx, 'event') ? await (q(ctx, 'raw') === 'true' ? readOriginalRecords : readEvents)(id, ctx.url.searchParams.getAll('event'), options)
                    : await readTurns(id, q(ctx, 'turns') ?? '1', options);
        await noteRead('turns', id, ctx.caller);
        return { status: 200, body };
    }
    const metadataRoute = /^\/v1\/sessions\/([^/]+)\/metadata$/.exec(pathname);
    if (metadataRoute) {
        const id = decodeURIComponent(metadataRoute[1]);
        const meta = await readSessionMetadata(id, {
            provider: q(ctx, 'provider'),
            maxBytes: qn(ctx, 'maxBytes'),
        });
        return { status: 200, body: meta };
    }
    const trajectoryRoute = /^\/v1\/sessions\/([^/]+)\/trajectory$/.exec(pathname);
    if (trajectoryRoute) {
        const id = decodeURIComponent(trajectoryRoute[1]);
        const viewRaw = q(ctx, 'view');
        if (viewRaw !== undefined && viewRaw !== 'handoff' && viewRaw !== 'brief' && viewRaw !== 'full') {
            return { status: 400, body: { error: 'view must be handoff, brief or full' } };
        }
        const formatRaw = q(ctx, 'format');
        if (formatRaw !== undefined && formatRaw !== 'markdown' && formatRaw !== 'structured' && formatRaw !== 'both') {
            return { status: 400, body: { error: 'format must be markdown, structured or both' } };
        }
        const format = formatRaw ?? 'both';
        const maxCharsRaw = q(ctx, 'maxChars');
        const maxChars = maxCharsRaw === undefined ? undefined : Number(maxCharsRaw);
        if (maxCharsRaw !== undefined && (!Number.isInteger(maxChars) || (maxChars ?? 0) <= 0)) {
            return { status: 400, body: { error: 'maxChars must be a positive integer' } };
        }
        const maxTurnsRaw = q(ctx, 'maxTurns');
        const maxTurns = maxTurnsRaw === undefined ? undefined : Number(maxTurnsRaw);
        if (maxTurnsRaw !== undefined && (!Number.isInteger(maxTurns) || (maxTurns ?? 0) <= 0)) {
            return { status: 400, body: { error: 'maxTurns must be a positive integer' } };
        }
        const redactRaw = q(ctx, 'redact');
        const redact = redactRaw === 'false' ? false : true;
        const session = await loadSession(id, { useIndex: true });
        await noteRead('trajectory', id, ctx.caller);
        const uri = sessionUri(identity.name, session.ref.provider, session.ref.id);
        const trajectory = buildSessionTrajectory(session, {
            view: viewRaw === 'handoff' || viewRaw === 'full' ? viewRaw : 'brief',
            ...(maxChars !== undefined ? { maxChars } : {}),
            ...(maxTurns !== undefined ? { maxTurns } : {}),
            redact,
        });
        if (format === 'markdown') {
            return {
                status: 200,
                body: {
                    uri,
                    format,
                    schemaVersion: trajectory.schemaVersion,
                    view: trajectory.view,
                    redacted: trajectory.redacted,
                    redactionCount: trajectory.redactionCount,
                    session: trajectory.session,
                    stats: trajectory.stats,
                    ...(trajectory.steps ? { steps: trajectory.steps } : {}),
                    ...(trajectory.todos
                        ? {
                            todosSummary: {
                                ...(trajectory.todos.source ? { source: trajectory.todos.source } : {}),
                                total: trajectory.todos.total,
                                counts: trajectory.todos.counts,
                                events: trajectory.todos.events,
                            },
                        }
                        : {}),
                    ...(trajectory.timeline
                        ? {
                            timelineSummary: {
                                trees: trajectory.timeline.trees.length,
                                reports: trajectory.timeline.reports.length,
                                effectiveReports: trajectory.timeline.effectiveReports?.length ?? 0,
                                ...(trajectory.timeline.latestReportSeq !== undefined ? { latestReportSeq: trajectory.timeline.latestReportSeq } : {}),
                                ...(trajectory.timeline.tailTurnsAfterReport ? { tailTurnsAfterReport: trajectory.timeline.tailTurnsAfterReport } : {}),
                            },
                        }
                        : {}),
                    truncated: trajectory.truncated,
                    charBudget: trajectory.charBudget,
                    charCount: trajectory.charCount,
                    markdown: trajectory.markdown,
                },
            };
        }
        if (format === 'structured') {
            const { markdown: _md, ...structured } = trajectory;
            return { status: 200, body: { uri, format, ...structured } };
        }
        return { status: 200, body: { uri, ...trajectory } };
    }
    const detail = /^\/v1\/sessions\/([^/]+)(\/turns)?$/.exec(pathname);
    if (detail) {
        const id = decodeURIComponent(detail[1]);
        const wantTurns = detail[2] !== undefined;
        if (wantTurns) {
            if (q(ctx, 'metadataOnly') === 'true') {
                const result = await readSessionTurns(id, {
                    provider: q(ctx, 'provider'),
                    maxBytes: qn(ctx, 'maxBytes'),
                    maxTurns: qn(ctx, 'maxTurns'),
                    metadataOnly: true,
                });
                return { status: 200, body: result };
            }
            const directory = await readTurnDirectory(id);
            await noteRead('turns', id, ctx.caller);
            return { status: 200, body: { uri: sessionUri(identity.name, directory.session.provider, directory.session.id), turns: directory.turns } };
        }
        const formatRaw = q(ctx, 'format');
        if (formatRaw !== undefined && formatRaw !== 'markdown' && formatRaw !== 'structured' && formatRaw !== 'both') {
            return { status: 400, body: { error: 'format must be markdown, structured or both' } };
        }
        const format = formatRaw ?? 'both';
        const session = await loadSession(id, { useIndex: true });
        await noteRead(wantTurns ? 'turns' : 'overview', id, ctx.caller);
        const uri = sessionUri(identity.name, session.ref.provider, session.ref.id);
        const overview = buildOverview(session);
        if (format === 'markdown') {
            return {
                status: 200,
                body: {
                    uri,
                    format,
                    session: overview.session,
                    stats: {
                        turns: overview.stats.turns,
                        events: overview.stats.events,
                        filesChanged: overview.stats.filesChanged,
                        commands: overview.stats.commands,
                        errors: overview.stats.errors,
                        commits: overview.stats.commits.length,
                        models: overview.stats.models,
                        ...(overview.stats.tokens ? { tokens: overview.stats.tokens } : {}),
                    },
                    ...(overview.steps ? { steps: overview.steps } : {}),
                    ...(overview.todos
                        ? {
                            todosSummary: {
                                ...(overview.todos.source ? { source: overview.todos.source } : {}),
                                total: overview.todos.total,
                                counts: overview.todos.counts,
                                events: overview.todos.events,
                            },
                        }
                        : {}),
                    ...(overview.timeline
                        ? {
                            timelineSummary: {
                                trees: overview.timeline.trees.length,
                                reports: overview.timeline.reports.length,
                                effectiveReports: overview.timeline.effectiveReports?.length ?? 0,
                                ...(overview.timeline.latestReportSeq !== undefined ? { latestReportSeq: overview.timeline.latestReportSeq } : {}),
                                ...(overview.timeline.tailTurnsAfterReport ? { tailTurnsAfterReport: overview.timeline.tailTurnsAfterReport } : {}),
                            },
                        }
                        : {}),
                    markdown: overview.markdown,
                },
            };
        }
        if (format === 'structured') {
            const { markdown: _md, ...structured } = overview;
            return { status: 200, body: { uri, format, ...structured } };
        }
        return { status: 200, body: { uri, ...overview } };
    }
    if (pathname === '/v1/search') {
        const query = q(ctx, 'q') ?? q(ctx, 'query');
        if (!query)
            return { status: 400, body: { error: 'missing ?q=' } };
        const retrieved = await retrieveSessions(query, {
            mode: q(ctx, 'mode'), model: q(ctx, 'model'), selfSessionId: ctx.caller, includeSelf: q(ctx, 'include-self') === 'true',
            workspace: scopeOf(ctx),
            since: q(ctx, 'since'),
            limit: qn(ctx, 'limit'),
            provider: q(ctx, 'provider'),
            kinds: q(ctx, 'kind')?.split(',').map((k) => k.trim()).filter(Boolean),
            regex: q(ctx, 'regex') === 'true',
            caseSensitive: q(ctx, 'case') === 'true',
            context: qn(ctx, 'context'),
            maxPerSession: qn(ctx, 'max-hits'),
            area: q(ctx, 'area'), sessionId: q(ctx, 'session'),
            terms: ctx.url.searchParams.getAll('term').length ? ctx.url.searchParams.getAll('term') : undefined,
            operator: q(ctx, 'operator'), sort: q(ctx, 'sort'), cursor: q(ctx, 'cursor'),
            useIndex: true,
        });
        const hits = retrieved.hits;
        return {
            status: 200,
            body: {
                query,
                ...(retrieved.retrieval.mode === 'semantic' ? { retrieval: retrieved.retrieval } : {}),
                total: hits.reduce((sum, hit) => sum + hit.totalMatches, 0),
                hits: hits.map((hit) => ({
                    ...hit,
                    uri: sessionUri(identity.name, hit.session.provider, hit.session.id),
                })),
            },
        };
    }
    const graph = /^\/v1\/graph\/([^/]+)$/.exec(pathname);
    if (graph) {
        const id = decodeURIComponent(graph[1]);
        const { openStore } = await import('../store/db.js');
        const { edgeEvidence, edgesOf } = await import('../store/edges.js');
        const { findSessionRow } = await import('../store/read.js');
        await loadSession(id, { useIndex: true }); // make sure it is indexed first
        await noteRead('graph', id, ctx.caller);
        const db = await openStore();
        const row = findSessionRow(db, id);
        if (!row)
            return { status: 404, body: { error: `session not found: ${id}` } };
        const edges = edgesOf(db, row.id).map((edge) => ({
            ...edge,
            evidence: edgeEvidence(db, edge.from, edge.to, edge.relation),
        }));
        return { status: 200, body: { session: row.id, edges } };
    }
    return { status: 404, body: { error: `no route: ${pathname}` } };
}
const INVOKE_MAX_BYTES = 64 * 1024;
function readInvokeBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > INVOKE_MAX_BYTES) {
                reject(Object.assign(new Error('invoke request body too large'), { status: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}
function setParam(search, key, value) {
    if (value === undefined || value === null)
        return;
    if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
        search.set(key, String(value));
    }
}
function invokeToUrl(origin, method, params) {
    const requireId = () => {
        const raw = params.sessionId ?? params.id;
        return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
    };
    switch (method) {
        case 'sessions.list': {
            const target = new URL('/v1/sessions', origin);
            setParam(target.searchParams, 'limit', params.limit);
            setParam(target.searchParams, 'scope', params.scope);
            setParam(target.searchParams, 'since', params.since);
            setParam(target.searchParams, 'provider', params.provider);
            return { url: target };
        }
        case 'sessions.read': {
            const id = requireId();
            if (!id)
                return { error: { status: 400, body: { error: 'missing required parameter: sessionId' } } };
            const target = new URL(`/v1/sessions/${encodeURIComponent(id)}`, origin);
            // DreamMate POST /invoke serves agents by default: avoid duplicating structured arrays + markdown.
            setParam(target.searchParams, 'format', params.format ?? 'markdown');
            return { url: target };
        }
        case 'sessions.turns': {
            const id = requireId();
            if (!id)
                return { error: { status: 400, body: { error: 'missing required parameter: sessionId' } } };
            const target = new URL(`/v1/sessions/${encodeURIComponent(id)}/turns`, origin);
            setParam(target.searchParams, 'provider', params.provider);
            setParam(target.searchParams, 'metadataOnly', params.metadataOnly);
            setParam(target.searchParams, 'maxTurns', params.maxTurns);
            setParam(target.searchParams, 'maxBytes', params.maxBytes);
            return { url: target };
        }
        case 'sessions.content': {
            const id = requireId();
            if (!id)
                return { error: { status: 400, body: { error: 'missing required parameter: sessionId' } } };
            const target = new URL(`/v1/sessions/${encodeURIComponent(id)}/content`, origin);
            setParam(target.searchParams, 'turns', params.turns);
            setParam(target.searchParams, 'raw', params.raw);
            setParam(target.searchParams, 'call', params.call);
            setParam(target.searchParams, 'artifact', params.artifact);
            setParam(target.searchParams, 'cursor', params.cursor);
            setParam(target.searchParams, 'maxChars', params.maxChars);
            const events = Array.isArray(params.event) ? params.event : params.event !== undefined ? [params.event] : [];
            for (const item of events) {
                if (typeof item === 'string' && item.trim())
                    target.searchParams.append('event', item);
            }
            return { url: target };
        }
        case 'sessions.metadata': {
            const id = requireId();
            if (!id)
                return { error: { status: 400, body: { error: 'missing required parameter: sessionId' } } };
            const target = new URL(`/v1/sessions/${encodeURIComponent(id)}/metadata`, origin);
            setParam(target.searchParams, 'provider', params.provider);
            setParam(target.searchParams, 'maxBytes', params.maxBytes);
            return { url: target };
        }
        case 'sessions.trajectory': {
            const id = requireId();
            if (!id)
                return { error: { status: 400, body: { error: 'missing required parameter: sessionId' } } };
            const target = new URL(`/v1/sessions/${encodeURIComponent(id)}/trajectory`, origin);
            setParam(target.searchParams, 'view', params.view);
            setParam(target.searchParams, 'format', params.format ?? 'markdown');
            setParam(target.searchParams, 'maxChars', params.maxChars);
            setParam(target.searchParams, 'maxTurns', params.maxTurns);
            setParam(target.searchParams, 'redact', params.redact);
            return { url: target };
        }
        case 'sessions.search': {
            const query = typeof params.q === 'string' ? params.q : (typeof params.query === 'string' ? params.query : undefined);
            if (!query || !query.trim())
                return { error: { status: 400, body: { error: 'missing required parameter: q' } } };
            const target = new URL('/v1/search', origin);
            target.searchParams.set('q', query);
            setParam(target.searchParams, 'mode', params.mode);
            setParam(target.searchParams, 'model', params.model);
            setParam(target.searchParams, 'scope', params.scope);
            setParam(target.searchParams, 'since', params.since);
            setParam(target.searchParams, 'limit', params.limit);
            setParam(target.searchParams, 'provider', params.provider);
            setParam(target.searchParams, 'area', params.area);
            setParam(target.searchParams, 'session', params.sessionId ?? params.session);
            const kinds = params.kinds ?? params.kind;
            if (Array.isArray(kinds))
                target.searchParams.set('kind', kinds.map(String).join(','));
            else
                setParam(target.searchParams, 'kind', kinds);
            setParam(target.searchParams, 'regex', params.regex);
            setParam(target.searchParams, 'case', params.caseSensitive ?? params.case);
            setParam(target.searchParams, 'context', params.context);
            setParam(target.searchParams, 'max-hits', params.maxPerSession ?? params['max-hits']);
            setParam(target.searchParams, 'operator', params.operator);
            setParam(target.searchParams, 'sort', params.sort);
            setParam(target.searchParams, 'cursor', params.cursor);
            setParam(target.searchParams, 'include-self', params.includeSelf ?? params['include-self']);
            const terms = Array.isArray(params.terms) ? params.terms : (Array.isArray(params.term) ? params.term : []);
            for (const term of terms) {
                if (typeof term === 'string' && term)
                    target.searchParams.append('term', term);
            }
            return { url: target };
        }
        case 'sessions.graph': {
            const id = requireId();
            if (!id)
                return { error: { status: 400, body: { error: 'missing required parameter: sessionId' } } };
            return { url: new URL(`/v1/graph/${encodeURIComponent(id)}`, origin) };
        }
        default:
            return { error: { status: 404, body: { error: `unknown method: ${method}` } } };
    }
}
export function createServer(options = {}) {
    return http.createServer((req, res) => {
        void (async () => {
            try {
                const url = new URL(req.url ?? '/', options.baseUrl ?? `http://${req.headers.host ?? 'localhost'}`);
                const isReadOnlyInvoke = req.method === 'POST' && url.pathname === '/invoke';
                if (req.method !== 'GET' && req.method !== 'HEAD' && !isReadOnlyInvoke) {
                    return json(res, 405, { error: 'read-only service: GET only' });
                }
                if (options.token) {
                    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
                    if (bearer !== options.token)
                        return json(res, 401, { error: 'unauthorized' });
                }
                const caller = req.headers['x-caller-session'];
                const callerId = typeof caller === 'string' ? caller : undefined;
                if (isReadOnlyInvoke) {
                    const raw = await readInvokeBody(req);
                    let payload;
                    try {
                        const parsed = raw.trim() ? JSON.parse(raw) : {};
                        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                            return json(res, 400, { error: 'invalid invoke payload: expected JSON object' });
                        }
                        payload = parsed;
                    }
                    catch {
                        return json(res, 400, { error: 'invalid JSON body' });
                    }
                    const method = typeof payload.method === 'string' && payload.method.trim()
                        ? payload.method.trim()
                        : (typeof payload.capability === 'string' && payload.capability.trim() ? payload.capability.trim() : undefined);
                    if (!method)
                        return json(res, 400, { error: 'missing method' });
                    let params;
                    if (payload.params !== undefined) {
                        if (!payload.params || typeof payload.params !== 'object' || Array.isArray(payload.params)) {
                            return json(res, 400, { error: 'invalid params: expected JSON object' });
                        }
                        params = payload.params;
                    }
                    else {
                        const { method: _m, capability: _c, ...rest } = payload;
                        params = rest;
                    }
                    const dispatched = invokeToUrl(url.origin, method, params);
                    if (dispatched.error)
                        return json(res, dispatched.error.status, dispatched.error.body);
                    const { status, body } = await route({ url: dispatched.url, caller: callerId });
                    return json(res, status, body);
                }
                const { status, body } = await route({ url, caller: callerId });
                json(res, status, body);
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const explicitStatus = error.status;
                // A bad session id reads as "not found", not as a server fault.
                const code = error.code;
                const status = explicitStatus ?? (code === 'SEMANTIC_INVALID_QUERY' ? 400 : code?.startsWith('SEMANTIC_') || code === 'EMBEDDING_UNAVAILABLE' ? 503 : /not found|missing|no session/i.test(message) ? 404 : /raw requires event/i.test(message) ? 400 : 500);
                json(res, status, { error: message, ...(code ? { code } : {}) });
            }
        })();
    });
}
export async function serve(options = {}) {
    const host = options.host ?? '127.0.0.1';
    const server = createServer(options);
    // 请求的端口。实际绑定到哪个从 server.address() 读——传 0 时它是随机的。
    const wanted = options.port ?? DEFAULT_PORT;
    // 端口占用是最常见的启动失败，默认会抛一整屏 Node 栈——对着栈猜"是不是
    // 已经起了一个"没意义，直接说清楚怎么办。
    await new Promise((resolve, reject) => {
        server.once('error', (error) => {
            reject(error.code === 'EADDRINUSE'
                ? new Error(`端口 ${wanted} 已被占用。换一个：--port <n>；或先停掉占用它的进程：` +
                    `lsof -nP -iTCP:${wanted} -sTCP:LISTEN`)
                : error);
        });
        server.listen(wanted, host, resolve);
    });
    const { port } = server.address();
    const identity = await nodeIdentity();
    // 只听回环的服务，外部发现得了却连不上——如实说，别让调用方白跑一趟。
    const reachability = host === '127.0.0.1' || host === 'localhost' || host === '::1' ? 'localhost' : 'network';
    const reported = options.report === false
        ? undefined
        : await reportAndHoldRegistration({
            id: 'session-registry',
            name: 'session-reader',
            kind: 'session_registry',
            execution: 'http',
            capabilities: [...SESSION_CAPABILITIES],
            methods: SESSION_METHODS,
            port,
            reachability,
            resources: [{ scheme: 'session' }],
        });
    console.log(`1session serve — node ${identity.name} (${identity.node_id})`);
    console.log(`  http://${host}:${port}/manifest`);
    console.log(`  capabilities: ${SESSION_CAPABILITIES.join(', ')}`);
    if (reported) {
        console.log(reported.ok
            ? `  已向本机 node agent 报备（reachability=${reachability}）`
            : `  未报备：${reported.reason}——不影响本服务，只是外部得靠约定端口找它`);
    }
    if (host !== '127.0.0.1' && host !== 'localhost' && !options.token) {
        console.warn(`  ⚠️  绑定在 ${host} 且未设置 --token：会话原文（代码、shell 历史、密钥）将对该网络开放。`);
    }
    return server;
}
