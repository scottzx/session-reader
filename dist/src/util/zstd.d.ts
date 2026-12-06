/** Every complete frame in the buffer, in order. */
export declare function frameRanges(buf: Buffer): [number, number][];
/** Concatenated payload of every frame that decompresses. */
export declare function decodeZstd(buf: Buffer): string;
export declare class FileTooLargeError extends Error {
    constructor(message: string);
}
export interface ZstdJsonlOptions {
    /**
     * Read only this many bytes from the head of the file. Frames are
     * self-delimiting, so a prefix decodes to a prefix of the session — which is
     * all `scanRef` ever needs.
     */
    headBytes?: number;
    /** Reject files whose on-disk size exceeds this many bytes before reading. */
    maxFileBytes?: number;
    /** Abort decompression if cumulative inflated bytes exceed this cap. */
    maxDecompressedBytes?: number;
    /** Abort if the file contains more zstd frames than this cap. */
    maxFrames?: number;
    /** Optional raw-line pre-filter run before `JSON.parse` (huge speedup for metadata scans). */
    lineFilter?: (line: string) => boolean;
}
/** Streams a zstd-framed `.jsonl`, silently skipping malformed lines. */
export declare function readZstdJsonl(file: string, options?: ZstdJsonlOptions): AsyncGenerator<Record<string, unknown>>;
