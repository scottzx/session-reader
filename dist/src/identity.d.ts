/**
 * Strips the `session-` directory/ledger prefix used by DSH & A2A ledgers
 * (e.g. `session-<uuid>`, `session-<prefix6+>`, or `dsh:session-<uuid>`) into
 * a `dsh`-scoped bare lookup target.
 */
export declare function stripSessionPrefix(input: string): {
    provider: 'dsh';
    bare: string;
} | undefined;
/** True when `input` names `row` by its full canonical ID (including `session-` prefixed DSH IDs). */
export declare function isExactSessionMatch(row: {
    id: string;
    native_id: string;
    provider: string;
}, input: string): boolean;
/** Exact IDs win; a prefix may never silently choose among multiple sessions. */
export declare function selectSession<T extends {
    id: string;
    native_id: string;
    provider: string;
}>(rows: T[], input: string): T | undefined;
