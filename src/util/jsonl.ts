import fs from 'node:fs';
import fsp from 'node:fs/promises';
import readline from 'node:readline';
import { FileTooLargeError } from './zstd.js';

export interface JsonlOptions {
  /** Stop after this many parsed objects. */
  maxLines?: number;
  /** Reject files whose on-disk size exceeds this many bytes before reading. */
  maxFileBytes?: number;
  /** Optional raw-line pre-filter run before `JSON.parse`. */
  lineFilter?: (line: string) => boolean;
}

/** Streams a `.jsonl` file, silently skipping blank or malformed lines. */
export async function* readJsonl(
  file: string,
  options: JsonlOptions = {},
): AsyncGenerator<Record<string, unknown>> {
  if (options.maxFileBytes !== undefined) {
    const stat = await fsp.stat(file);
    if (stat.size > options.maxFileBytes) {
      throw new FileTooLargeError(`file size ${stat.size} exceeds limit ${options.maxFileBytes}`);
    }
  }
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let emitted = 0;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (options.lineFilter && !options.lineFilter(trimmed)) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      yield parsed as Record<string, unknown>;
      emitted++;
      if (options.maxLines && emitted >= options.maxLines) return;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}
