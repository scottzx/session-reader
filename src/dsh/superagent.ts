/**
 * Offline read-only discovery of DSH sessions bound by SuperAgent instances.
 *
 * Source of truth: each enabled `dsh-superagent` plugin entry in
 * `<DSH_HOME>/profiles/*\/cordis.patch.yml` (and `<DSH_HOME>/cordis.patch.yml`)
 * points to `<stateDir>/orchestrator.sqlite`, which records:
 *   - `kv['master-id']` -> `orchestrator-<hex>`
 *   - `superagent` (`role === 'specialist'`, including paused `disabled` rows) -> `superagent-<id>`
 *   - `superagent` (`!disabled && companionRoleId?.trim()`) -> `superagent-companion-<id>`
 *   - `ticket` (`open = 1`) -> `worker-<id>`
 *
 * When a configured database or patch file exists but cannot be read safely,
 * fail-safe prefix matching skips `orchestrator-*` and `superagent-*` and emits
 * a warning rather than risking physical archival of live bindings.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expandHome } from '../util/paths.js';
import { importSqlite } from '../util/sqlite.js';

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

interface PatchEntry {
  dashIndent: number;
  keyIndent?: number;
  id?: string;
  disabled?: boolean;
  stateDir?: string;
  configIndent?: number;
  configChildIndent?: number;
}

function stripYamlComment(line: string): string {
  let quote: '\'' | '"' | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') quote = undefined;
    } else if (quote === '\'') {
      if (ch === '\'' && line[i + 1] === '\'') { i += 1; continue; }
      if (ch === '\'') quote = undefined;
    } else if (ch === '"' || ch === '\'') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed) as string; } catch { return trimmed.slice(1, -1); }
  }
  if (trimmed.length >= 2 && trimmed.startsWith('\'') && trimmed.endsWith('\'')) {
    return trimmed.slice(1, -1).replace(/''/g, '\'');
  }
  return trimmed;
}

function parseYamlBool(raw: string): boolean | undefined {
  const lower = unquoteYaml(raw).toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  return undefined;
}

function parseKeyValue(text: string): { key: string; value: string } | undefined {
  const match = /^([A-Za-z0-9_-]+)\s*:(?:\s+(.*)|\s*)$/.exec(text);
  if (!match) return undefined;
  return { key: match[1]!, value: (match[2] ?? '').trim() };
}

function parseInlineStateDir(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  const match = /(?:^|[{,\s])stateDir\s*:\s*("(?:\\.|[^"])*"|'(?:''|[^'])*'|[^,}\s]+)/.exec(trimmed);
  return match ? unquoteYaml(match[1]!) : undefined;
}

function startsBlockScalar(text: string): boolean {
  return /(?:^|:\s+)[|>][+-]?\d*\s*$/.test(text);
}

/**
 * Extract the effective `config.stateDir` for `id: dsh-superagent` from a
 * `cordis.patch.yml` file. Handles `!!js` tags, block scalars, comments, and
 * `- insert:` nested entries without requiring a full YAML runtime.
 */
export function extractSuperagentStateDir(yamlText: string): string | undefined {
  let fileDisabled = false;
  let fileStateDir: string | undefined;
  let current: PatchEntry | undefined;
  let blockScalarIndent: number | undefined;

  const flush = () => {
    if (current?.id === 'dsh-superagent') {
      if (current.disabled !== undefined) fileDisabled = current.disabled;
      if (current.stateDir !== undefined) fileStateDir = current.stateDir;
    }
    current = undefined;
  };

  const applyField = (entry: PatchEntry, key: string, value: string, indent: number) => {
    if (key === 'id') entry.id = unquoteYaml(value);
    else if (key === 'disabled') {
      const flag = parseYamlBool(value);
      if (flag !== undefined) entry.disabled = flag;
    } else if (key === 'config') {
      const inline = parseInlineStateDir(value);
      if (inline) entry.stateDir = inline;
      else if (!value) {
        entry.configIndent = indent;
        entry.configChildIndent = undefined;
      }
    }
  };

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const line = stripYamlComment(rawLine).trimEnd();
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;

    if (blockScalarIndent !== undefined) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = undefined;
    }

    const trimmed = line.slice(indent);
    const listMatch = /^-(?:\s+(.*)|\s*)$/.exec(trimmed);
    if (listMatch) {
      if (current && indent <= current.dashIndent) flush();
      const rest = (listMatch[1] ?? '').trim();
      const kv = rest ? parseKeyValue(rest) : undefined;
      if (kv?.key === 'insert') {
        flush();
        continue;
      }
      if (current && indent > current.dashIndent) {
        // Nested sequence inside a field (e.g. models/indexes), not a patch entry.
        continue;
      }
      flush();
      const entry: PatchEntry = { dashIndent: indent };
      if (kv) {
        const keyOffset = rawLine.indexOf(kv.key, indent);
        entry.keyIndent = keyOffset >= 0 ? keyOffset : indent + 2;
        applyField(entry, kv.key, kv.value, entry.keyIndent);
        if (startsBlockScalar(kv.value)) blockScalarIndent = entry.keyIndent;
      }
      current = entry;
      continue;
    }

    if (startsBlockScalar(trimmed)) {
      blockScalarIndent = indent;
    }

    if (!current) continue;
    if (indent <= current.dashIndent) {
      flush();
      continue;
    }

    if (current.configIndent !== undefined) {
      if (indent <= current.configIndent) {
        current.configIndent = undefined;
        current.configChildIndent = undefined;
      } else {
        if (current.configChildIndent === undefined) current.configChildIndent = indent;
        if (indent === current.configChildIndent) {
          const kv = parseKeyValue(trimmed);
          if (kv?.key === 'stateDir' && kv.value) {
            current.stateDir = unquoteYaml(kv.value);
          }
        }
        continue;
      }
    }

    if (current.keyIndent === undefined) current.keyIndent = indent;
    if (indent === current.keyIndent) {
      const kv = parseKeyValue(trimmed);
      if (kv) applyField(current, kv.key, kv.value, indent);
    }
  }

  flush();
  return !fileDisabled && fileStateDir ? fileStateDir : undefined;
}

function envStateDirs(): string[] | undefined {
  const raw = process.env.DSH_SUPERAGENT_STATE_DIRS?.trim();
  if (!raw) return undefined;
  return raw.split(path.delimiter).map((item) => item.trim()).filter(Boolean).map(expandHome);
}

async function discoverStateDirs(options: SuperagentDiscoveryOptions): Promise<{
  stateDirs: string[];
  fallbackPrefixes: boolean;
  warnings: string[];
}> {
  const explicit = options.stateDirs ?? envStateDirs();
  if (explicit !== undefined) {
    const deduped = [...new Set(explicit.map((dir) => path.resolve(expandHome(dir))))];
    return { stateDirs: deduped, fallbackPrefixes: false, warnings: [] };
  }

  const patchFiles: string[] = [path.join(options.home, 'cordis.patch.yml')];
  const profilesDir = options.profilesDir ?? path.join(options.home, 'profiles');
  let entries: { name: string; isDirectory(): boolean }[] = [];
  let fallbackPrefixes = false;
  const warnings: string[] = [];

  try {
    entries = await fs.readdir(profilesDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      fallbackPrefixes = true;
      warnings.push(`cannot scan DSH profiles directory (${profilesDir}): ${(error as Error).message}`);
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      patchFiles.push(path.join(profilesDir, entry.name, 'cordis.patch.yml'));
    }
  }

  const found = new Set<string>();
  for (const patchFile of patchFiles) {
    let text: string;
    try {
      text = await fs.readFile(patchFile, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      fallbackPrefixes = true;
      warnings.push(`cannot read ${patchFile}: ${(error as Error).message}`);
      continue;
    }
    const rawDir = extractSuperagentStateDir(text);
    if (!rawDir) continue;
    const expanded = expandHome(rawDir);
    found.add(path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(path.dirname(patchFile), expanded));
  }

  return { stateDirs: [...found], fallbackPrefixes, warnings };
}

function readOpenTicketIds(db: DatabaseSync): string[] {
  try {
    const rows = db.prepare('SELECT id FROM ticket WHERE open = 1').all() as { id?: unknown }[];
    return rows.map((row) => row.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  } catch (error) {
    if (!/no such column:\s*open/i.test((error as Error).message)) throw error;
    // Compatibility fallback if a schema omits the generated `open` column.
    const rows = db.prepare('SELECT id, value FROM ticket').all() as { id?: unknown; value?: unknown }[];
    const ids: string[] = [];
    for (const row of rows) {
      if (typeof row.id !== 'string' || !row.id || typeof row.value !== 'string') continue;
      const parsed = JSON.parse(row.value) as { ended?: unknown } | null;
      if (parsed && parsed.ended == null) ids.push(row.id);
    }
    return ids;
  }
}

function readInstanceBindings(db: DatabaseSync, boundIds: Set<string>): void {
  const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name?: unknown }[];
  const tables = new Set(tableRows.map((row) => row.name).filter((name): name is string => typeof name === 'string'));
  if (!tables.has('kv') && !tables.has('superagent')) {
    throw new Error('orchestrator.sqlite is missing expected kv/superagent tables');
  }

  if (tables.has('kv')) {
    const row = db.prepare("SELECT value FROM kv WHERE key = 'master-id'").get() as { value?: unknown } | undefined;
    if (row && typeof row.value === 'string') {
      const masterId = JSON.parse(row.value);
      if (typeof masterId === 'string' && masterId.trim()) {
        boundIds.add(masterId.trim());
      }
    }
  }

  if (tables.has('superagent')) {
    const rows = db.prepare('SELECT id, value FROM superagent').all() as { id?: unknown; value?: unknown }[];
    for (const row of rows) {
      if (typeof row.id !== 'string' || !row.id || typeof row.value !== 'string') continue;
      const parsed = JSON.parse(row.value) as {
        role?: unknown;
        disabled?: unknown;
        companionRoleId?: unknown;
      } | null;
      if (parsed?.role !== 'specialist') continue;
      // Paused specialists (`disabled`) keep their identity and stay bound.
      boundIds.add(`superagent-${row.id}`);
      if (!parsed.disabled && typeof parsed.companionRoleId === 'string' && parsed.companionRoleId.trim()) {
        boundIds.add(`superagent-companion-${row.id}`);
      }
    }
  }

  if (tables.has('ticket')) {
    for (const ticketId of readOpenTicketIds(db)) {
      boundIds.add(`worker-${ticketId}`);
    }
  }
}

/**
 * Discover all configured SuperAgent instances and read their bound session IDs
 * strictly read-only. Never writes to any SQLite database or WAL file.
 */
export async function readSuperagentBindings(options: SuperagentDiscoveryOptions): Promise<SuperagentBindings> {
  const discovered = await discoverStateDirs(options);
  const boundIds = new Set<string>();
  let fallbackPrefixes = discovered.fallbackPrefixes;
  const warnings = [...discovered.warnings];

  if (discovered.stateDirs.length === 0) {
    return { boundIds, fallbackPrefixes, warnings };
  }

  let Sqlite: (typeof import('node:sqlite'))['DatabaseSync'] | undefined;
  for (const stateDir of discovered.stateDirs) {
    const dbPath = path.join(stateDir, 'orchestrator.sqlite');
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(dbPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      fallbackPrefixes = true;
      warnings.push(`cannot stat SuperAgent database (${dbPath}): ${(error as Error).message}`);
      continue;
    }
    if (!stat.isFile() || stat.size === 0) {
      fallbackPrefixes = true;
      warnings.push(`SuperAgent database is empty or not a file (${dbPath}); using prefix fail-safe`);
      continue;
    }

    let db: DatabaseSync | undefined;
    try {
      Sqlite ??= (await importSqlite()).DatabaseSync;
      db = new Sqlite(dbPath, { readOnly: true, timeout: 5000 });
      readInstanceBindings(db, boundIds);
    } catch (error) {
      fallbackPrefixes = true;
      warnings.push(`cannot read SuperAgent database (${dbPath}): ${(error as Error).message}; using prefix fail-safe`);
    } finally {
      try { db?.close(); } catch { /* ignore close error after read failure */ }
    }
  }

  return { boundIds, fallbackPrefixes, warnings };
}

/** Return the skip reason if a DSH session is protected as a SuperAgent binding. */
export function superagentSkipReason(sessionId: string, bindings: SuperagentBindings): string | undefined {
  if (bindings.boundIds.has(sessionId)) return 'superagent bound session';
  if (bindings.fallbackPrefixes && (sessionId.startsWith('orchestrator-') || sessionId.startsWith('superagent-'))) {
    return 'superagent session (database unreadable, fail-safe)';
  }
  return undefined;
}
