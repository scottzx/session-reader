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
    'sessions.content',
    'sessions.metadata',
    'sessions.trajectory',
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
        description: 'Read the structured Tier-1 overview of a single session. Over DreamMate POST /invoke, defaults to format="markdown" to avoid duplicating large arrays into agent context; pass format="structured" for programmatic JSON without markdown.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string', description: 'Session id (`<uuid>`, `session-<uuid>`, or `<provider>:<id>`).' },
                format: {
                    type: 'string',
                    enum: ['markdown', 'structured', 'both'],
                    description: 'Payload shape: "markdown" (default for POST /invoke — compact summary + rendered markdown without duplicated arrays), "structured" (full JSON without markdown), or "both" (default for HTTP GET).',
                },
            },
            required: ['sessionId'],
        },
        returns: {
            type: 'object',
            properties: {
                uri: { type: 'string' },
                session: { type: 'object' },
                stats: { type: 'object' },
                steps: {
                    type: 'object',
                    description: 'Latest checklist/todo snapshot (`timeline/tree`, `update_steps`, or `todo/write`), when present.',
                    properties: {
                        source: { type: 'string', enum: ['timeline/tree', 'update_steps', 'todo/write'] },
                        turn: { type: 'integer', minimum: 1 },
                        eventIndex: { type: 'integer', minimum: 0 },
                        timestamp: { type: 'string' },
                        items: {
                            type: 'array',
                            items: {
                                type: 'object',
                                properties: {
                                    title: { type: 'string' },
                                    status: { type: 'string' },
                                    note: { type: 'string' },
                                },
                                required: ['title', 'status'],
                            },
                        },
                    },
                    required: ['source', 'items'],
                },
                todos: {
                    type: 'object',
                    description: 'Session-wide deduplicated todo milestone trajectory (projected from DSH Timeline trees when present, otherwise legacy todo/step snapshots).',
                    properties: {
                        source: { type: 'string', enum: ['timeline/tree', 'todo'] },
                        total: { type: 'integer', minimum: 0 },
                        counts: { type: 'object' },
                        events: { type: 'object' },
                        items: { type: 'array', items: { type: 'object' } },
                    },
                    required: ['total', 'counts', 'events', 'items'],
                },
                timeline: {
                    type: 'object',
                    description: 'Provider-native timeline (DSH `plugin:timeline/tree` task trees and `plugin:timeline/report` periodic/rollup summaries with `effectiveReports` and last-mile gap counts).',
                    properties: {
                        source: { type: 'string', enum: ['dsh:timeline'] },
                        trees: { type: 'array', items: { type: 'object' } },
                        reports: { type: 'array', items: { type: 'object' } },
                        effectiveReports: { type: 'array', items: { type: 'object' } },
                        latestReportSeq: { type: 'integer' },
                        tailEventsAfterReport: { type: 'integer' },
                        tailTurnsAfterReport: { type: 'integer' },
                    },
                },
                timelineSummary: {
                    type: 'object',
                    description: 'Compact timeline counters included when format="markdown".',
                },
                delegations: {
                    type: 'array',
                    description: 'Observed outbound task delegations / subagent dispatches with jobId and evidence handles.',
                    items: { type: 'object' },
                },
                messages: {
                    type: 'array',
                    description: 'Observed outbound cross-session messages and replies with messageId and summary.',
                    items: { type: 'object' },
                },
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
                provider: { type: 'string', enum: ['dsh', 'claude', 'codex', 'antigravity', 'grok'], description: 'Optional provider hint when metadataOnly=true.' },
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
    'sessions.content': {
        description: 'Read paginated Tier-3 session content by turn range, event selector/locator, native tool call ID, or artifact path.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string', description: 'Session id (`<uuid>`, `session-<uuid>`, or `<provider>:<id>`).' },
                turns: { type: 'string', description: 'Turn selector (e.g. "1", "74-76", "1,3,5"). Defaults to "1" when event/call/artifact are omitted.' },
                event: {
                    oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
                    description: 'Event index/range (e.g. "2690-2706") or exact locator (`event:...`).',
                },
                raw: { type: 'boolean', description: 'When true (requires event), returns original JSONL records verbatim.' },
                call: { type: 'string', description: 'Native tool call ID or locator to inspect arguments and paired results.' },
                artifact: { type: 'string', description: 'Registered artifact path to read.' },
                cursor: { type: 'string', description: 'Opaque pagination cursor returned by a previous call.' },
                maxChars: { type: 'integer', minimum: 1, maximum: 1000000, description: 'Character budget per page (default 32000).' },
            },
            required: ['sessionId'],
        },
        returns: {
            type: 'object',
            properties: {
                session: { type: 'object' },
                items: { type: 'array', items: { type: 'object' } },
                summaries: { type: 'array', items: { type: 'object' } },
                tools: { type: 'array', items: { type: 'object' } },
                nextCursor: { type: 'string' },
            },
            required: ['session', 'items'],
        },
    },
    'sessions.metadata': {
        description: 'Read zero-content metadata (title, cwd, canonical workspace, worktree flag) for a single session.',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string', description: 'Session id (`<uuid>`, `session-<uuid>`, or `<provider>:<id>`).' },
                provider: { type: 'string', enum: ['dsh', 'claude', 'codex', 'antigravity', 'grok'] },
                maxBytes: { type: 'integer', minimum: 1, description: 'Maximum bytes to scan (default 16 MiB).' },
            },
            required: ['sessionId'],
        },
        returns: {
            type: 'object',
            properties: {
                sessionId: { type: 'string' },
                provider: { type: 'string' },
                title: { type: 'string' },
                cwd: { type: 'string' },
                workspacePath: { type: 'string' },
                workspaceLabel: { type: 'string' },
                isWorktree: { type: 'boolean' },
            },
            required: ['sessionId'],
        },
    },
    'sessions.trajectory': {
        description: 'Read a deterministic, redacted, character-bounded session trajectory (goal, DSH Timeline reports & task trees or legacy todo milestone trajectory, delegations, cross-session messages, commits, turns, deliverables, pitfalls). Supports view="handoff" (compact ~8k chars, turn 1 + tail 4 turns), "brief" (default 24k), or "full" (120k for distillation). Over DreamMate POST /invoke, defaults to format="markdown".',
        parameters: {
            type: 'object',
            properties: {
                sessionId: { type: 'string', description: 'Session id (`<uuid>`, `session-<uuid>`, or `<provider>:<id>`).' },
                view: {
                    type: 'string',
                    enum: ['handoff', 'brief', 'full'],
                    description: 'Detail preset: "handoff" (compact 8k / 5 turns for session handoff), "brief" (default 24k / 40 turns), or "full" (120k / 200 turns for distillation).',
                },
                format: {
                    type: 'string',
                    enum: ['markdown', 'structured', 'both'],
                    description: 'Payload shape: "markdown" (default for POST /invoke — avoids duplicating structured arrays), "structured" (pure JSON without markdown), or "both" (default for HTTP GET).',
                },
                maxChars: { type: 'integer', minimum: 1, description: 'Maximum rendered markdown character budget (default 8000 handoff / 24000 brief / 120000 full).' },
                maxTurns: { type: 'integer', minimum: 1, description: 'Maximum turns retained before sampling (default 5 handoff / 40 brief / 200 full).' },
                redact: { type: 'boolean', description: 'Redact credential patterns (default true).' },
            },
            required: ['sessionId'],
        },
        returns: {
            type: 'object',
            properties: {
                uri: { type: 'string' },
                format: { type: 'string', enum: ['markdown', 'structured', 'both'] },
                schemaVersion: { type: 'string' },
                view: { type: 'string', enum: ['handoff', 'brief', 'full'] },
                redacted: { type: 'boolean' },
                redactionCount: { type: 'integer', minimum: 0 },
                session: { type: 'object' },
                stats: { type: 'object' },
                goal: { type: 'string' },
                steps: { type: 'object' },
                todos: { type: 'object' },
                timeline: { type: 'object' },
                timelineSummary: { type: 'object' },
                delegations: { type: 'array', items: { type: 'object' } },
                messages: { type: 'array', items: { type: 'object' } },
                commits: { type: 'array', items: { type: 'object' } },
                turns: { type: 'array', items: { type: 'object' } },
                deliverables: { type: 'array', items: { type: 'string' } },
                pitfalls: { type: 'array', items: { type: 'string' } },
                truncated: { type: 'boolean' },
                charBudget: { type: 'integer', minimum: 1 },
                charCount: { type: 'integer', minimum: 0 },
                markdown: { type: 'string' },
            },
            required: ['uri', 'schemaVersion', 'view', 'session', 'stats', 'turns', 'markdown'],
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
                scope: { type: 'string', description: 'Workspace path prefix, or "global" for all workspaces.' },
                since: { type: 'string', description: 'Relative duration (e.g. "24h", "7d") or ISO timestamp.' },
                limit: { type: 'integer', minimum: 1 },
                provider: { type: 'string', enum: ['dsh', 'claude', 'codex', 'antigravity', 'grok'] },
                area: { type: 'string', enum: ['dialogue', 'tools', 'artifacts', 'all'] },
                sessionId: { type: 'string', description: 'Restrict search to one session (`<uuid>`, `session-<uuid>`, or `<provider>:<id>`).' },
                kinds: {
                    oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string', enum: ['user', 'assistant', 'thinking', 'tool_call', 'tool_result'] } }],
                    description: 'Filter event kinds (comma-separated string or array).',
                },
                regex: { type: 'boolean' },
                caseSensitive: { type: 'boolean' },
                context: { type: 'integer', minimum: 0 },
                maxPerSession: { type: 'integer', minimum: 1 },
                terms: { type: 'array', items: { type: 'string' } },
                operator: { type: 'string', enum: ['and', 'or'] },
                sort: { type: 'string', enum: ['relevance', 'time'] },
                cursor: { type: 'string' },
                includeSelf: { type: 'boolean' },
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
