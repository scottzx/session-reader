import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export function expandHome(p) {
    if (p === '~')
        return os.homedir();
    if (p.startsWith('~/'))
        return path.join(os.homedir(), p.slice(2));
    return p;
}
/**
 * Normalizes anything a session file may contain into one comparable absolute
 * path: `~`, relative paths, `file://` URIs, percent-encoding and symlinks.
 */
export function canonicalizePath(input) {
    return normalizePath(input, true);
}
/**
 * The same normalization without resolving symlinks, for callers that must
 * keep the path as it was written.
 */
function canonicalizeLexicalPath(input) {
    return normalizePath(input, false);
}
function normalizePath(input, symlinks) {
    let p = (input ?? '').trim();
    if (!p)
        return '';
    if (p.startsWith('file://')) {
        try {
            p = fileURLToPath(p);
        }
        catch {
            p = decodeURIComponent(p.slice('file://'.length));
        }
    }
    else if (/%[0-9A-Fa-f]{2}/.test(p)) {
        try {
            p = decodeURIComponent(p);
        }
        catch {
            /* keep as-is */
        }
    }
    p = path.resolve(expandHome(p));
    if (symlinks) {
        try {
            p = fs.realpathSync.native(p);
        }
        catch {
            /* path may not exist any more; the lexical form is still comparable */
        }
    }
    return p.length > 1 ? p.replace(/\/+$/, '') : p;
}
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
export function canonicalizeWritePath(input) {
    const p = canonicalizeLexicalPath(input);
    if (!p)
        return '';
    const directory = path.dirname(p);
    const base = path.basename(p);
    try {
        return path.join(fs.realpathSync.native(directory), base);
    }
    catch {
        /* the parent may not exist either; the lexical form is still comparable */
        return p;
    }
}
/** True when `child` is `parent` itself or lives under it. */
export function isInside(parent, child) {
    if (!parent || !child)
        return false;
    if (parent === child)
        return true;
    return child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}
/**
 * Claude Code names its project directories by replacing every non-alphanumeric
 * character of the cwd with `-` (lossy, so we only ever slugify forwards).
 */
export function slugifyWorkspace(p) {
    return p.replace(/[^a-zA-Z0-9]/g, '-');
}
/** Walks up from a file to the closest directory holding `.git`. */
export function findRepoRoot(from) {
    let dir = path.dirname(canonicalizePath(from));
    for (let i = 0; i < 40 && dir && dir !== '/'; i++) {
        if (fs.existsSync(path.join(dir, '.git')))
            return dir;
        dir = path.dirname(dir);
    }
    return undefined;
}
