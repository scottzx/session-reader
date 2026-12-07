import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROVIDER_SESSION_ROOTS = [
  ['.dsh', 'sessions'],
  ['.dsh', 'sessions-archive'],
  ['.claude', 'projects'],
  ['.codex', 'sessions'],
  ['.gemini', 'antigravity', 'brain'],
  ['.grok', 'sessions'],
] as const;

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
 * True when `root` holds at least one populated provider session directory.
 * Checks for a non-hidden subdirectory inside each provider root so empty
 * skeleton directories or standalone sqlite init files (like Grok's empty
 * `session_search.sqlite` inside an ACP profile) do not mask a drifted `$HOME`.
 */
function hasAnySessionStore(root: string): boolean {
  for (const parts of PROVIDER_SESSION_ROOTS) {
    const dir = path.join(root, ...parts);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((entry) => entry.isDirectory() && !entry.name.startsWith('.'))) {
      return true;
    }
  }
  return false;
}

function isTempPath(target: string): boolean {
  const normalized = path.resolve(target);
  const tmpRoots = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders'];
  for (const root of tmpRoots) {
    if (!root) continue;
    const resolvedRoot = path.resolve(root);
    if (isInside(resolvedRoot, normalized)) return true;
    try {
      const realRoot = fs.realpathSync.native(resolvedRoot);
      if (isInside(realRoot, normalized)) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

let warnedFallbackPair: string | undefined;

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
export function resolveSessionHome(options: SessionHomeOptions = {}): SessionHomeResolution {
  const override = (options.override ?? process.env.SESSION_READER_HOME)?.trim();
  const envHome = options.envHome ?? os.homedir();
  if (override) {
    return { home: path.resolve(override), source: 'env', envHome };
  }

  let passwdHome = options.passwdHome;
  if (passwdHome === undefined) {
    try {
      passwdHome = os.userInfo().homedir;
    } catch {
      passwdHome = undefined;
    }
  }

  if (hasAnySessionStore(envHome)) {
    return { home: envHome, source: 'homedir', envHome, ...(passwdHome ? { passwdHome } : {}) };
  }

  const allowFallback = options.allowFallback ?? (process.env.SESSION_READER_NO_HOME_FALLBACK !== '1');
  if (
    allowFallback &&
    passwdHome &&
    path.resolve(passwdHome) !== path.resolve(envHome) &&
    (options.allowTmpFallback || !isTempPath(envHome)) &&
    hasAnySessionStore(passwdHome)
  ) {
    return { home: passwdHome, source: 'passwd-fallback', envHome, passwdHome };
  }

  return { home: envHome, source: 'homedir', envHome, ...(passwdHome ? { passwdHome } : {}) };
}

/**
 * Returns the resolved session home, emitting a one-time stderr notice when
 * falling back from a drifted `$HOME` (e.g. isolated ACP profile).
 */
export function sessionHome(): string {
  const resolved = resolveSessionHome();
  if (resolved.source === 'passwd-fallback') {
    const pair = `${resolved.envHome}=>${resolved.home}`;
    if (warnedFallbackPair !== pair) {
      warnedFallbackPair = pair;
      console.warn(
        `1session: $HOME (${resolved.envHome}) has no session stores; falling back to ${resolved.home} (set SESSION_READER_HOME to override).`,
      );
    }
  }
  return resolved.home;
}

/** Reset one-time fallback notice cache (tests only). */
export function resetSessionHomeWarning(): void {
  warnedFallbackPair = undefined;
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Normalizes anything a session file may contain into one comparable absolute
 * path: `~`, relative paths, `file://` URIs, percent-encoding and symlinks.
 */
export function canonicalizePath(input: string): string {
  return normalizePath(input, true);
}

/**
 * The same normalization without resolving symlinks, for callers that must
 * keep the path as it was written.
 */
function canonicalizeLexicalPath(input: string): string {
  return normalizePath(input, false);
}

function normalizePath(input: string, symlinks: boolean): string {
  let p = (input ?? '').trim();
  if (!p) return '';
  if (p.startsWith('file://')) {
    try {
      p = fileURLToPath(p);
    } catch {
      p = decodeURIComponent(p.slice('file://'.length));
    }
  } else if (/%[0-9A-Fa-f]{2}/.test(p)) {
    try {
      p = decodeURIComponent(p);
    } catch {
      /* keep as-is */
    }
  }
  p = path.resolve(expandHome(p));
  if (symlinks) {
    try {
      p = fs.realpathSync.native(p);
    } catch {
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
export function canonicalizeWritePath(input: string): string {
  const p = canonicalizeLexicalPath(input);
  if (!p) return '';
  const directory = path.dirname(p);
  const base = path.basename(p);
  try {
    return path.join(fs.realpathSync.native(directory), base);
  } catch {
    /* the parent may not exist either; the lexical form is still comparable */
    return p;
  }
}

/** True when `child` is `parent` itself or lives under it. */
export function isInside(parent: string, child: string): boolean {
  if (!parent || !child) return false;
  if (parent === child) return true;
  return child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

/**
 * Claude Code names its project directories by replacing every non-alphanumeric
 * character of the cwd with `-` (lossy, so we only ever slugify forwards).
 */
export function slugifyWorkspace(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Walks up from a file to the closest directory holding `.git`. */
export function findRepoRoot(from: string): string | undefined {
  let dir = path.dirname(canonicalizePath(from));
  for (let i = 0; i < 40 && dir && dir !== '/'; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    dir = path.dirname(dir);
  }
  return undefined;
}
