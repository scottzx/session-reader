export interface JsonlOptions {
    /** Stop after this many parsed objects. */
    maxLines?: number;
    /** Reject files whose on-disk size exceeds this many bytes before reading. */
    maxFileBytes?: number;
    /** Optional raw-line pre-filter run before `JSON.parse`. */
    lineFilter?: (line: string) => boolean;
}
/** Streams a `.jsonl` file, silently skipping blank or malformed lines. */
export declare function readJsonl(file: string, options?: JsonlOptions): AsyncGenerator<Record<string, unknown>>;
