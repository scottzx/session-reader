export interface SuperagentBindings {
    /** Session IDs currently bound by discovered SuperAgent instances. */
    boundIds: Set<string>;
    /** True when a configured database or patch file could not be read safely. */
    fallbackPrefixes: boolean;
    /** Diagnostic warnings describing any fail-safe fallback triggers. */
    warnings: string[];
}
export interface SuperagentDiscoveryOptions {
    home: string;
    profilesDir?: string;
    /** Explicit state directories override profile discovery (tests / custom installs). */
    stateDirs?: string[];
}
/**
 * Extract the effective `config.stateDir` for `id: dsh-superagent` from a
 * `cordis.patch.yml` file. Handles `!!js` tags, block scalars, comments, and
 * `- insert:` nested entries without requiring a full YAML runtime.
 */
export declare function extractSuperagentStateDir(yamlText: string): string | undefined;
/**
 * Discover all configured SuperAgent instances and read their bound session IDs
 * strictly read-only. Never writes to any SQLite database or WAL file.
 */
export declare function readSuperagentBindings(options: SuperagentDiscoveryOptions): Promise<SuperagentBindings>;
/** Return the skip reason if a DSH session is protected as a SuperAgent binding. */
export declare function superagentSkipReason(sessionId: string, bindings: SuperagentBindings): string | undefined;
