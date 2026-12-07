const DSH_SESSION_PREFIX = /^(?:dsh:)?session-([0-9a-fA-F-]{6,})$/i;

/**
 * Strips the `session-` directory/ledger prefix used by DSH & A2A ledgers
 * (e.g. `session-<uuid>`, `session-<prefix6+>`, or `dsh:session-<uuid>`) into
 * a `dsh`-scoped bare lookup target.
 */
export function stripSessionPrefix(input: string): { provider: 'dsh'; bare: string } | undefined {
  const match = DSH_SESSION_PREFIX.exec(input.trim());
  return match ? { provider: 'dsh', bare: match[1]! } : undefined;
}

/** True when `input` names `row` by its full canonical ID (including `session-` prefixed DSH IDs). */
export function isExactSessionMatch(row: { id: string; native_id: string; provider: string }, input: string): boolean {
  const lower = input.trim().toLowerCase();
  if (row.id.toLowerCase() === lower) return true;
  const stripped = stripSessionPrefix(input);
  return Boolean(stripped && row.provider === stripped.provider && row.native_id.toLowerCase() === stripped.bare.toLowerCase());
}

function selectExactOrPrefix<T extends { id: string; native_id: string; provider: string }>(
  rows: T[],
  input: string,
  originalInput: string,
): T | undefined {
  const needle = input.toLowerCase();
  const colon = needle.indexOf(':');
  const provider = colon >= 0 ? needle.slice(0, colon) : undefined;
  const native = colon >= 0 ? needle.slice(colon + 1) : needle;
  const scope = rows.filter((row) => !provider || row.provider === provider);
  const exact = scope.filter((row) => row.id.toLowerCase() === needle || row.native_id.toLowerCase() === native);
  const matches = exact.length ? exact : native.length >= 6 ? scope.filter((row) => row.native_id.toLowerCase().startsWith(native)) : [];
  if (matches.length > 1) throw new Error(`ambiguous session ID ${originalInput}: ${matches.map((row) => row.id).join(', ')}`);
  return matches[0];
}

/** Exact IDs win; a prefix may never silently choose among multiple sessions. */
export function selectSession<T extends { id: string; native_id: string; provider: string }>(rows: T[], input: string): T | undefined {
  const direct = selectExactOrPrefix(rows, input, input);
  if (direct) return direct;
  const stripped = stripSessionPrefix(input);
  if (!stripped) return undefined;
  return selectExactOrPrefix(rows, `${stripped.provider}:${stripped.bare}`, input);
}
