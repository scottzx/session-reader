/**
 * session-reader 作为 DreamMate Network Service 时的 manifest 构建。
 *
 * 节点身份不在这里实现——它是每台机器的公共事实，由 `@1agents/dreammate-node`
 * 统一提供（优先 tailnet，拿不到回退本地）。本机所有服务读到同一份，不会各自
 * 生成 id 把一台机器裂成几个 Node。
 */
import { nodeIdentity } from '@1agents/dreammate-node';
import { DEFAULT_PORTS, PROTOCOL_VERSION, } from '@1agents/dreammate-network';
export { nodeIdentity, PROTOCOL_VERSION };
/* ---------- Manifest ---------- */
/**
 * The capabilities this Service answers for. Names are the network-facing
 * spelling of the CLI verbs: `1session overview` is `sessions.read`.
 */
export const SESSION_CAPABILITIES = [
    'sessions.list',
    'sessions.read',
    'sessions.turns',
    'sessions.search',
    'sessions.graph',
];
/** Formal method contracts advertised in `/manifest` for DreamMate Network callers. */
export const SESSION_METHODS = {
    'sessions.list': {
        description: 'List recent local coding sessions across DSH, Claude, Codex, Antigravity and Grok.',
        parameters: {
            type: 'object',
            properties: {
                limit: { type: 'integer', minimum: 1, description: 'Maximum sessions to return (default 20).' },
                scope: { type: 'string', description: 'Workspace path prefix, or "global" for all workspaces.' },
                since: { type: 'string', description: 'Relative duration (e.g. "24h", "7d") or ISO timestamp.' },
                provider: { type: 'string', enum: ['dsh', 'claude', 'codex', 'antigravity', 'grok'] },
            },
        },
        returns: {
            type: 'object',
            properties: {
                node: { type: 'string' },
                sessions: { type: 'array', items: { type: 'object' } },
            },
            required: ['node', 'sessions'],
        },
    },
    'sessions.read': {
        description: 'Read the structured Tier-1 overview of a single session.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string', description: 'Session id (`<uuid>`, `session-<uuid>`, or `<provider>:<id>`).' },
            },
            required: ['sessionId'],
        },
        returns: {
            type: 'object',
            properties: {
                uri: { type: 'string' },
                session: { type: 'object' },
                stats: { type: 'object' },
                markdown: { type: 'string' },
            },
            required: ['uri', 'session', 'stats'],
        },
    },
    'sessions.turns': {
        description: 'Read per-turn directory for a session, or zero-content structured turn telemetry when metadataOnly=true.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string', description: 'Session id (`<uuid>`, `session-<uuid>`, or `<provider>:<id>`).' },
                metadataOnly: {
                    type: 'boolean',
                    description: 'When true, returns zero-content SessionTurnsResult (steps, toolCalls, tokens, todo diff counts; never prompt/assistant text or tool args).',
                },
                maxTurns: { type: 'integer', minimum: 1, description: 'Maximum turns to include when metadataOnly=true (default 2000).' },
                maxBytes: { type: 'integer', minimum: 1, description: 'Maximum compressed/decompressed bytes when metadataOnly=true (default 64 MiB).' },
            },
            required: ['sessionId'],
        },
        returns: {
            type: 'object',
            description: 'Default returns { uri, turns: TurnSummary[] }; with metadataOnly=true returns zero-content SessionTurnsResult.',
            properties: {
                uri: { type: 'string' },
                sessionId: { type: 'string' },
                provider: { type: 'string' },
                available: { type: 'boolean' },
                reason: { type: 'string' },
                sessionTitle: { type: 'string' },
                cwd: { type: 'string' },
                turns: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            turn: { type: 'integer', minimum: 1 },
                            nativeTurnId: { type: 'string' },
                            startedAt: { type: 'string' },
                            endedAt: { type: 'string' },
                            durationMs: { type: 'number' },
                            reason: { type: 'string' },
                            steps: { type: 'integer', minimum: 0 },
                            toolCalls: { type: 'integer', minimum: 0 },
                            todoCreated: { type: 'integer', minimum: 0 },
                            todoUpdated: { type: 'integer', minimum: 0 },
                            todoClosed: { type: 'integer', minimum: 0 },
                            todoUpdates: { type: 'integer', minimum: 0 },
                            inputTokens: { type: 'integer', minimum: 0 },
                            outputTokens: { type: 'integer', minimum: 0 },
                            cachedTokens: { type: 'integer', minimum: 0 },
                        },
                    },
                },
                summary: {
                    type: 'object',
                    properties: {
                        totalTurns: { type: 'integer', minimum: 0 },
                        totalSteps: { type: 'integer', minimum: 0 },
                        totalToolCalls: { type: 'integer', minimum: 0 },
                        totalTodoCreated: { type: 'integer', minimum: 0 },
                        totalTodoUpdated: { type: 'integer', minimum: 0 },
                        totalTodoClosed: { type: 'integer', minimum: 0 },
                        totalDurationMs: { type: 'number' },
                        totalTokens: { type: 'integer', minimum: 0 },
                    },
                },
            },
            required: ['turns'],
        },
    },
    'sessions.search': {
        description: 'Search local sessions in keyword (default) or semantic mode.',
        parameters: {
            type: 'object',
            properties: {
                q: { type: 'string', description: 'Search query string.' },
                mode: { type: 'string', enum: ['keyword', 'semantic'] },
                model: { type: 'string', enum: ['qwen3', 'embeddinggemma2'] },
                scope: { type: 'string' },
                since: { type: 'string' },
                limit: { type: 'integer', minimum: 1 },
                provider: { type: 'string', enum: ['dsh', 'claude', 'codex', 'antigravity', 'grok'] },
            },
            required: ['q'],
        },
        returns: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                total: { type: 'integer', minimum: 0 },
                hits: { type: 'array', items: { type: 'object' } },
            },
            required: ['query', 'total', 'hits'],
        },
    },
    'sessions.graph': {
        description: 'Read reference/derivation edges observed for a session in the local index.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string', description: 'Session id (`<uuid>`, `session-<uuid>`, or `<provider>:<id>`).' },
            },
            required: ['sessionId'],
        },
        returns: {
            type: 'object',
            properties: {
                session: { type: 'string', description: 'Canonical `<provider>:<native_id>` identifier.' },
                edges: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            from: { type: 'string' },
                            to: { type: 'string' },
                            relation: { type: 'string' },
                            direction: { type: 'string', enum: ['out', 'in'] },
                            count: { type: 'integer', minimum: 1 },
                            evidence: { type: 'array', items: { type: 'object' } },
                        },
                        required: ['from', 'to', 'relation'],
                    },
                },
            },
            required: ['session', 'edges'],
        },
    },
};
export async function buildManifest(baseUrl) {
    const identity = await nodeIdentity();
    const port = new URL(baseUrl).port || String(DEFAULT_PORTS['session-registry']);
    const at = (host) => ({
        protocol: 'http',
        base_url: `http://${host}:${port}/v1`,
    });
    // MagicDNS 名在前（可读，IP 变了也不用改），tailnet IP 兜底：调用方的 DNS
    // 可能被劫持——实测一台装了 fake-ip 代理的 Mac 会把 MagicDNS 名解析到
    // 198.18.x.x，只给名字的话那台机器就永远连不上。
    // 请求里的 Host 只是"调用方碰巧用了哪个地址"，两者都拿不到时才退回它。
    const access = [
        ...(identity.dnsName ? [at(identity.dnsName)] : []),
        ...(identity.ipv4 && identity.ipv4 !== identity.dnsName ? [at(identity.ipv4)] : []),
    ];
    return {
        node_id: identity.node_id,
        name: identity.name,
        type: identity.type,
        tailscale_name: identity.dnsName ?? process.env.DREAMMATE_TAILSCALE_NAME?.trim() ?? null,
        online: true,
        metadata: { protocol_version: PROTOCOL_VERSION, identity_source: identity.source, session_search_modes: ['keyword', 'semantic'], semantic_coverage: 'structural-index-snapshot' },
        services: [
            {
                id: 'session-registry',
                name: 'session-reader',
                kind: 'session_registry',
                capabilities: [...SESSION_CAPABILITIES],
                methods: SESSION_METHODS,
                resources: [{ scheme: 'session', description: 'session://<node>/<runtime>/<session_id>' }],
                access: access.length > 0 ? access : [{ protocol: 'http', base_url: `${baseUrl}/v1` }],
            },
        ],
    };
}
/**
 * `session://<node>/<runtime>/<session_id>` — 一个会话在网络中的地址。
 *
 * `nodeName` 应该来自 {@link nodeIdentity}，也就是 tailnet 的 DNSName 前缀。
 * **不要传 `os.hostname()`**：iOS 设备的 hostname 全是 `localhost`，几台手机
 * 接进来会产出一模一样的 `session://localhost/yima/...`。
 */
export function sessionUri(nodeName, provider, id) {
    return `session://${nodeName}/${provider}/${id}`;
}
