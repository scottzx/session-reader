export interface SessionHomeResolution {
    home: string;
    source: 'env' | 'homedir' | 'passwd-fallback';
    envHome: string;
    passwdHome?: string;
}
export interface SessionHomeOptions {
    envHome?: string;
    passwdHome?: string;
    override?: string;
    allowFallback?: boolean;
    /** Allows fallback even when `envHome` is under a temp directory (for tests). */
    allowTmpFallback?: boolean;
}
/**
 * Resolves the home directory holding agent session stores and 1session indexes.
 *
 * Precedence:
 * 1. Explicit `SESSION_READER_HOME` env override.
 * 2. `os.homedir()` when it contains any known provider session store or index.
 * 3. Safe fallback to `os.userInfo().homedir` when `$HOME` has drifted (e.g. an
 *    isolated ACP profile like `~/.1agents/acp-profiles/agy2`) and the real
 *    user home holds session stores. Never falls back out of temp directories
 *    so isolated test sandboxes stay clean.
 */
export declare function resolveSessionHome(options?: SessionHomeOptions): SessionHomeResolution;
/**
 * Returns the resolved session home, emitting a one-time stderr notice when
 * falling back from a drifted `$HOME` (e.g. isolated ACP profile).
 */
export declare function sessionHome(): string;
/** Reset one-time fallback notice cache (tests only). */
export declare function resetSessionHomeWarning(): void;
export declare function expandHome(p: string): string;
/**
 * Normalizes anything a session file may contain into one comparable absolute
 * path: `~`, relative paths, `file://` URIs, percent-encoding and symlinks.
 */
export declare function canonicalizePath(input: string): string;
/**
 * Canonicalizes a path a command wrote to: the parent chain is resolved
 * through symlinks, the final component stays as written.
 *
 * A shell redirect names the path it writes, not the inode behind it, so
 * `echo hi > /tmp/out.txt` is recorded as the real path of `/tmp` plus
 * `out.txt`. Resolving the whole path instead made the ledger depend on
 * whether the target file happened to exist already: on macOS the same
 * command read as `/tmp/out.txt` before the file appeared and as
 * `/private/tmp/out.txt` afterwards.
 */
export declare function canonicalizeWritePath(input: string): string;
/** True when `child` is `parent` itself or lives under it. */
export declare function isInside(parent: string, child: string): boolean;
/**
 * Claude Code names its project directories by replacing every non-alphanumeric
 * character of the cwd with `-` (lossy, so we only ever slugify forwards).
 */
export declare function slugifyWorkspace(p: string): string;
/** Walks up from a file to the closest directory holding `.git`. */
export declare function findRepoRoot(from: string): string | undefined;
