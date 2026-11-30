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
