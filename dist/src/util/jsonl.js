import fs from 'node:fs';
import fsp from 'node:fs/promises';
import readline from 'node:readline';
import { FileTooLargeError } from './zstd.js';
/** Streams a `.jsonl` file, silently skipping blank or malformed lines. */
export async function* readJsonl(file, options = {}) {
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
            if (!trimmed)
                continue;
            if (options.lineFilter && !options.lineFilter(trimmed))
                continue;
            let parsed;
            try {
                parsed = JSON.parse(trimmed);
            }
            catch {
                continue;
            }
            if (!parsed || typeof parsed !== 'object')
                continue;
            yield parsed;
            emitted++;
            if (options.maxLines && emitted >= options.maxLines)
                return;
        }
    }
    finally {
        rl.close();
        stream.destroy();
    }
}
