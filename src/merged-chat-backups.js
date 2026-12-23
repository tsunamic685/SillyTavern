import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';

import { generateTimestamp } from './util.js';

/**
 * Merged chat backups: gzipped JSONL storing an index on line 1 followed by deduplicated chat lines.
 * Uses a distinct prefix (`merged-`) so upstream SillyTavern's prefix-based backup pruning won't touch them.
 */

export const MERGED_PREFIX = 'merged-';
export const CORRUPT_MERGED_PREFIX = 'corrupt-';
const MERGED_EXTENSION = '.jsonl.gz';
const MERGED_VERSION = 1;
const MAX_FILE_NAME_LENGTH = 255;

/** Maximum number of characters in a merged file. */
const MAX_MERGED_LENGTH = 256 * 1024 * 1024;

/** Target character chunk size when streaming merged lines into gzip. */
const STREAM_WRITE_CHUNK_CHARS = 64 * 1024;

/** Maximum length of the message previews in the list of backups */
const MAX_PREVIEW_LENGTH = 400;

/** Error codes where syncing a directory descriptor is unsupported on the OS/filesystem. */
const IGNORED_DIR_SYNC_CODES = new Set(['EINVAL', 'EPERM', 'EACCES', 'EBADF', 'EROFS', 'EISDIR', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

/** Error codes where hardlinking is unsupported on the filesystem. */
const IGNORED_LINK_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

/** Zlib error codes that indicate corrupted/truncated stream data rather than OOM or OS errors. */
export const ZLIB_CORRUPTION_CODES = new Set(['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT', 'Z_STREAM_ERROR']);

/**
 * Normalizes a gzip compression level to a valid zlib level (1-9, or Z_DEFAULT_COMPRESSION).
 * @param {any} level
 * @param {number} [fallback]
 * @returns {number}
 */
export function normalizeCompressionLevel(level, fallback = zlib.constants.Z_DEFAULT_COMPRESSION) {
    if (level === null || level === undefined || typeof level === 'boolean' || (typeof level === 'string' && level.trim() === '')) {
        return fallback;
    }
    const num = Number(level);
    if (!Number.isFinite(num)) {
        return fallback;
    }
    const rounded = Math.trunc(num);
    if (rounded === zlib.constants.Z_DEFAULT_COMPRESSION) {
        return rounded;
    }
    return Math.min(9, Math.max(1, rounded));
}

/**
 * Checks whether a name is a safe single path component without traversal, separators, or NUL bytes.
 * @param {any} name
 * @returns {boolean}
 */
export function isSafeFileName(name) {
    return typeof name === 'string'
        && name.length > 0
        && name !== '.'
        && name !== '..'
        && !name.includes('\0')
        && !name.includes('/')
        && !name.includes('\\')
        && path.basename(name) === name;
}

class MergedBackupCorruptError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'MergedBackupCorruptError';
    }
}

class UnknownMergedVersionError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'UnknownMergedVersionError';
    }
}

/**
 * Syncs a directory's metadata so atomic renames and unlinks survive sudden power loss.
 * Silently ignores platforms/filesystems that do not support fsync on directories.
 * @param {string} directory
 */
export async function syncDirectory(directory) {
    let handle;
    try {
        handle = await fs.promises.open(directory, 'r');
        await handle.sync();
    } catch (error) {
        if (!IGNORED_DIR_SYNC_CODES.has(error?.code)) {
            throw error;
        }
    } finally {
        await handle?.close().catch(() => { });
    }
}

/**
 * Best-effort directory sync for use after a rename/unlink has already committed on disk.
 * Never throws so callers don't roll back or skip cache updates for an already-committed operation.
 * @param {string} directory
 */
export async function syncDirectoryBestEffort(directory) {
    try {
        await syncDirectory(directory);
    } catch (error) {
        console.warn('Could not sync backup directory', directory, error?.message ?? error);
    }
}

/**
 * Fsyncs a file path, falling back from 'r+' to 'r' for read-only files on POSIX.
 * @param {string} filePath
 */
export async function syncFile(filePath) {
    let handle;
    try {
        try {
            handle = await fs.promises.open(filePath, 'r+');
        } catch (error) {
            if (error?.code === 'EACCES' || error?.code === 'EPERM') {
                handle = await fs.promises.open(filePath, 'r');
            } else {
                throw error;
            }
        }
        await handle.sync();
    } catch (error) {
        if (!IGNORED_DIR_SYNC_CODES.has(error?.code)) {
            throw error;
        }
    } finally {
        await handle?.close().catch(() => { });
    }
}

/**
 * Synchronous version of syncDirectory for shutdown writes.
 * @param {string} directory
 */
export function syncDirectorySync(directory) {
    let fd = null;
    try {
        fd = fs.openSync(directory, 'r');
        fs.fsyncSync(fd);
    } catch (error) {
        if (!IGNORED_DIR_SYNC_CODES.has(error?.code)) {
            throw error;
        }
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {
                // ignore
            }
        }
    }
}

/**
 * Checks whether an error indicates on-disk corruption of a merged file rather than
 * a transient filesystem/OS error or a newer unsupported format version.
 * @param {any} error
 * @returns {boolean}
 */
function isCorruptionError(error) {
    if (!error || error instanceof UnknownMergedVersionError) {
        return false;
    }
    if (error instanceof MergedBackupCorruptError || error instanceof SyntaxError) {
        return true;
    }
    return typeof error.code === 'string' && ZLIB_CORRUPTION_CODES.has(error.code);
}

/**
 * A backup in a merged file.
 * @typedef {object} MergedBackup
 * @property {string} name - Name of the file that was merged
 * @property {number} mtimeMs - Modification time
 * @property {number} size - Uncompressed size in bytes
 * @property {string} sha256 - Hash of the contents
 * @property {number} chat_items - Number of chat messages
 * @property {string} mes - Preview of the last message
 * @property {number|string} last_mes - Time of the last message
 * @property {[number, number][]} ranges - First and last line numbers of each range
 */

/**
 * Contents of a backup that is added to a merged file.
 * @typedef {object} BackupContents
 * @property {string} name - File name
 * @property {number} mtimeMs - Modification time
 * @property {Buffer} data - Uncompressed contents
 */

/**
 * @param {string} directory
 * @param {string} key
 * @param {string} prefix
 */
export function getMergedBackupsPath(directory, key, prefix) {
    return path.join(directory, `${MERGED_PREFIX}${prefix}${key}${MERGED_EXTENSION}`);
}

/**
 * Extracts the backup key from a merged backup filename, or null if it isn't one.
 * @param {string} fileName
 * @param {string} prefix
 */
export function parseMergedBackupsName(fileName, prefix) {
    if (!isSafeFileName(fileName)) {
        return null;
    }
    const start = `${MERGED_PREFIX}${prefix}`;
    return fileName.startsWith(start) && fileName.endsWith(MERGED_EXTENSION) && fileName.length > start.length + MERGED_EXTENSION.length
        ? fileName.slice(start.length, -MERGED_EXTENSION.length)
        : null;
}

/**
 * Checks whether a filename is a quarantined corrupt merged chat backup.
 * @param {string} fileName
 * @param {string} prefix
 * @returns {boolean}
 */
export function isCorruptMergedBackupsName(fileName, prefix) {
    if (!isSafeFileName(fileName)) {
        return false;
    }
    const start = `${CORRUPT_MERGED_PREFIX}${MERGED_PREFIX}${prefix}`;
    return fileName.startsWith(start) && fileName.endsWith(MERGED_EXTENSION) && fileName.length > start.length + MERGED_EXTENSION.length;
}

/** @param {Buffer} data */
function getHash(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Validates a backup entry in a merged index.
 * @param {any} backup
 * @returns {boolean}
 */
function isValidBackupEntry(backup) {
    return isSafeFileName(backup?.name)
        && typeof backup.sha256 === 'string'
        && Number.isFinite(backup.mtimeMs)
        && Array.isArray(backup.ranges)
        && backup.ranges.every(range => Array.isArray(range)
            && range.length === 2
            && Number.isSafeInteger(range[0])
            && Number.isSafeInteger(range[1])
            && range[0] >= 0
            && range[1] >= range[0]);
}

/**
 * @param {string} line
 * @returns {MergedBackup[]}
 */
function parseIndex(line) {
    const index = JSON.parse(line);
    if (typeof index?.version === 'number' && index.version > MERGED_VERSION) {
        throw new UnknownMergedVersionError(`Unsupported merged chat backups version: ${index.version}`);
    }
    if (index?.version !== MERGED_VERSION || !Array.isArray(index.backups)) {
        throw new MergedBackupCorruptError('Unknown format of merged chat backups');
    }
    const seenNames = new Set();
    for (const backup of index.backups) {
        if (!isValidBackupEntry(backup) || seenNames.has(backup.name)) {
            throw new MergedBackupCorruptError('Invalid list of merged chat backups');
        }
        seenNames.add(backup.name);
    }
    return index.backups;
}

/** @type {Map<string, { size: number, mtimeMs: number, ino: number, backups: MergedBackup[] }>} */
const indexCache = new Map();

/**
 * Clears the merged backup index cache. Only for tests.
 */
export function clearMergedIndexCacheForTests() {
    indexCache.clear();
}

/**
 * Reads the header index of a merged file without decompressing the rest.
 * @param {string} filePath
 * @returns {Promise<{ backups: MergedBackup[], size: number }>}
 */
export async function readMergedIndex(filePath) {
    const resolvedPath = path.resolve(filePath);
    let stats;
    try {
        stats = await fs.promises.stat(resolvedPath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            indexCache.delete(resolvedPath);
        }
        throw error;
    }
    const cached = indexCache.get(resolvedPath);
    if (cached && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs && cached.ino === stats.ino) {
        return { backups: cached.backups, size: stats.size };
    }

    try {
        /** @type {MergedBackup[]|undefined} */
        let backups;
        try {
            await streamMergedLines(resolvedPath, line => {
                backups = parseIndex(line);
                return false;
            });
        } catch (error) {
            // A damaged header or gzip trailer can hide otherwise intact snapshots.
            // Only list entries that recovery can actually verify.
            if (!isCorruptionError(error)) {
                throw error;
            }
            const recovered = await salvageMergedPool(resolvedPath);
            if (!recovered.backups.length) {
                throw error;
            }
            backups = recovered.backups;
        }
        if (!backups) {
            throw new MergedBackupCorruptError('Merged chat backups have no contents');
        }
        indexCache.set(resolvedPath, { size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino, backups });
        return { backups, size: stats.size };
    } catch (error) {
        indexCache.delete(resolvedPath);
        throw error;
    }
}

/**
 * Streams a gzipped merged file line-by-line without buffering the entire decompressed payload.
 * Waits for the underlying ReadStream fd to close before settling so callers can safely rename/unlink immediately.
 * Calls `onLine(line, streamLineIndex)` for line 0 (the JSON index) and every body line.
 * Returning `false` from `onLine` aborts reading early cleanly.
 * @param {string} filePath
 * @param {(line: string, streamLineIndex: number) => boolean|void} onLine
 * @param {object} [options]
 * @param {boolean} [options.lenient] If true, uses Z_SYNC_FLUSH and flushes any buffered partial line before rejecting on corruption
 * @param {number} [options.endByte] Optional inclusive last byte offset to read (used in lenient mode to bypass a damaged 8-byte gzip trailer)
 * @returns {Promise<void>}
 */
async function streamMergedLines(filePath, onLine, { lenient = false, endByte } = {}) {
    await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
        const readOptions = typeof endByte === 'number' && Number.isSafeInteger(endByte) && endByte >= 0 ? { start: 0, end: endByte } : undefined;
        const file = fs.createReadStream(filePath, readOptions);
        const gunzipStream = zlib.createGunzip(lenient ? { finishFlush: zlib.constants.Z_SYNC_FLUSH } : undefined);
        const decoder = new StringDecoder('utf8');
        let settled = false;
        let sawData = false;
        let ended = false;
        let lineIndex = 0;
        let remainder = '';

        /** @param {() => void} callback */
        const settle = (callback) => {
            if (settled) {
                return;
            }
            settled = true;
            file.unpipe(gunzipStream);
            gunzipStream.destroy();
            if (file.closed) {
                callback();
            } else {
                file.once('close', callback);
                file.destroy();
            }
        };
        const done = () => settle(() => resolve());
        const fail = (/** @type {any} */ error, fromStream = false) => {
            if (settled) {
                return;
            }
            if (fromStream && lenient && sawData && !ended && isCorruptionError(error)) {
                try {
                    const tail = remainder + decoder.end();
                    remainder = '';
                    if (tail.length > 0 || lineIndex > 0) {
                        onLine(tail, lineIndex++);
                    }
                } catch {
                    // Best-effort partial line flush before reporting stream corruption
                }
            }
            settle(() => reject(error));
        };

        file.on('error', error => fail(error, false));
        gunzipStream.on('error', error => fail(error, true));
        gunzipStream.on('data', (/** @type {Buffer} */ chunk) => {
            if (settled) {
                return;
            }
            sawData = true;
            try {
                const text = decoder.write(chunk);
                let start = 0;
                let nl = text.indexOf('\n', start);
                while (nl !== -1) {
                    const line = remainder + text.slice(start, nl);
                    remainder = '';
                    const keepGoing = onLine(line, lineIndex++);
                    if (keepGoing === false) {
                        done();
                        return;
                    }
                    start = nl + 1;
                    nl = text.indexOf('\n', start);
                }
                remainder += text.slice(start);
            } catch (error) {
                fail(error, false);
            }
        });
        gunzipStream.on('end', () => {
            if (settled) {
                return;
            }
            ended = true;
            try {
                const finalLine = remainder + decoder.end();
                remainder = '';
                onLine(finalLine, lineIndex++);
                done();
            } catch (error) {
                fail(error, false);
            }
        });
        file.pipe(gunzipStream);
    }));
}

/**
 * Streams a merged file into its parsed index and body lines array without allocating a single full-file string.
 * @param {string} filePath
 * @returns {Promise<{ backups: MergedBackup[], lines: string[] }>}
 */
async function readMergedFile(filePath) {
    /** @type {MergedBackup[]|null} */
    let backups = null;
    /** @type {string[]} */
    const lines = [];
    await streamMergedLines(filePath, (line, streamIndex) => {
        if (streamIndex === 0) {
            backups = parseIndex(line);
        } else {
            lines.push(line);
        }
    });
    if (!backups) {
        throw new MergedBackupCorruptError('Merged chat backups have no contents');
    }
    return { backups, lines };
}

/**
 * Computes a backup's SHA-256 hash and uncompressed byte size directly from the deduplicated line pool
 * without materializing a joined string or full Buffer copy.
 * @param {MergedBackup} backup
 * @param {string[]} lines
 * @returns {{ sha256: string, size: number }}
 */
function hashMergedBackupLines(backup, lines) {
    const hash = crypto.createHash('sha256');
    let firstLine = true;
    let size = 0;
    for (const [first, last] of backup.ranges) {
        for (let i = first; i <= last; i++) {
            if (i >= lines.length) {
                throw new MergedBackupCorruptError(`Merged chat backup is incomplete: ${backup.name}`);
            }
            if (!firstLine) {
                hash.update('\n');
                size += 1;
            }
            firstLine = false;
            const line = lines[i];
            hash.update(line, 'utf8');
            size += Buffer.byteLength(line, 'utf8');
        }
    }
    return { sha256: hash.digest('hex'), size };
}

/**
 * Verifies a single backup entry against the deduplicated line pool using streaming SHA-256.
 * @param {MergedBackup} backup
 * @param {string[]} lines
 * @returns {number} Verified uncompressed byte size
 */
function verifyMergedBackup(backup, lines) {
    const { sha256, size } = hashMergedBackupLines(backup, lines);
    if (sha256 !== backup.sha256) {
        throw new MergedBackupCorruptError(`Merged chat backup is damaged: ${backup.name}`);
    }
    return size;
}

/**
 * Computes chat summary metadata from a backup's ranges in the line pool (used as fallback if summary fields are missing).
 * @param {[number, number][]} ranges
 * @param {string[]} lines
 * @param {number} mtimeMs
 * @returns {{ chat_items: number, mes: string, last_mes: number|string }}
 */
function getChatSummaryFromRanges(ranges, lines, mtimeMs) {
    let totalLines = 0;
    let lastLine = '';
    let prevLine = '';
    for (const [first, last] of ranges) {
        const span = last - first + 1;
        if (span >= 2) {
            prevLine = lines[last - 1];
            lastLine = lines[last];
        } else if (span === 1) {
            prevLine = lastLine;
            lastLine = lines[last];
        }
        totalLines += span;
    }
    if (totalLines === 0) {
        return getChatSummary([''], mtimeMs);
    }
    const hasFinalLineBreak = totalLines > 1 && lastLine === '';
    const lineCount = hasFinalLineBreak ? totalLines - 1 : totalLines;
    const effectiveLastLine = (hasFinalLineBreak ? prevLine : lastLine).replace(/\r$/, '');
    return buildChatSummary(lineCount, effectiveLastLine, mtimeMs);
}

/**
 * Merges and sorts a backup's ranges into disjoint ascending intervals for O(1) streaming membership checks.
 * @param {[number, number][]} ranges
 * @returns {[number, number][]}
 */
function mergeSortedRanges(ranges) {
    if (ranges.length === 0) {
        return [];
    }
    const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    /** @type {[number, number][]} */
    const merged = [[sorted[0][0], sorted[0][1]]];
    for (let i = 1; i < sorted.length; i++) {
        const [first, last] = sorted[i];
        const prev = merged[merged.length - 1];
        if (first <= prev[1] + 1) {
            if (last > prev[1]) {
                prev[1] = last;
            }
        } else {
            merged.push([first, last]);
        }
    }
    return merged;
}

/**
 * Returns the byte offset excluding the 8-byte gzip trailer if the file is large enough to have one.
 * Distinguishes ENOENT from small/unreadable files so callers can handle vanished files consistently.
 * @param {string} filePath
 * @returns {Promise<{ endByte: number|null, missing: boolean }>}
 */
async function getEndByteWithoutGzipTrailer(filePath) {
    try {
        const stats = await fs.promises.stat(filePath);
        // Minimum gzip header is 10 bytes + 8-byte trailer
        return { endByte: stats.size > 18 ? stats.size - 9 : null, missing: false };
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return { endByte: null, missing: true };
        }
        return { endByte: null, missing: false };
    }
}

/**
 * Parses a salvaged header line and SHA-256-verifies all recoverable backup entries against `lines`.
 * @param {string|null} headerLine
 * @param {string[]} lines
 * @param {boolean} streamDamaged
 * @returns {{ backups: MergedBackup[], lines: string[], damaged: string[], parsedIndex: boolean }}
 */
function extractSalvagedPool(headerLine, lines, streamDamaged) {
    if (headerLine === null) {
        return { backups: [], lines: [], damaged: [streamDamaged ? '<unreadable gzip stream>' : '<unreadable index>'], parsedIndex: false };
    }

    let index;
    try {
        index = JSON.parse(headerLine);
    } catch {
        return { backups: [], lines: [], damaged: ['<unreadable index>'], parsedIndex: false };
    }

    if (typeof index?.version === 'number' && index.version > MERGED_VERSION) {
        throw new UnknownMergedVersionError(`Unsupported merged chat backups version: ${index.version}`);
    }
    if (index?.version !== MERGED_VERSION || !Array.isArray(index.backups)) {
        return { backups: [], lines: [], damaged: ['<invalid index format>'], parsedIndex: false };
    }

    /** @type {MergedBackup[]} */
    const salvaged = [];
    /** @type {string[]} */
    const damaged = [];
    const seen = new Set();
    for (const backup of index.backups) {
        if (!isValidBackupEntry(backup)) {
            damaged.push(typeof backup?.name === 'string' ? backup.name : '<invalid entry>');
            continue;
        }
        if (seen.has(backup.name)) {
            continue;
        }
        try {
            const verifiedSize = verifyMergedBackup(backup, lines);
            seen.add(backup.name);
            salvaged.push(normalizeExistingBackupMetadata(backup, lines, verifiedSize));
        } catch {
            damaged.push(backup.name);
        }
    }
    return { backups: salvaged, lines, damaged, parsedIndex: true };
}

/**
 * Attempts to recover all SHA-256-verified backup entries and their backing line pool
 * from a damaged or truncated merged file without materializing full per-backup Buffers.
 * Throws non-corruption errors (e.g. filesystem errors or unsupported future versions).
 * @param {string} filePath
 * @returns {Promise<{ backups: MergedBackup[], lines: string[], damaged: string[] }>}
 */
async function salvageMergedPool(filePath) {
    /**
     * @param {number|undefined} endByte
     * @returns {Promise<{ headerLine: string|null, lines: string[], streamDamaged: boolean }>}
     */
    const readAttempt = async (endByte) => {
        /** @type {string|null} */
        let headerLine = null;
        /** @type {string[]} */
        const lines = [];
        try {
            await streamMergedLines(filePath, (line, streamIndex) => {
                if (streamIndex === 0) {
                    headerLine = line;
                } else {
                    lines.push(line);
                }
            }, { lenient: true, endByte });
            return { headerLine, lines, streamDamaged: false };
        } catch (error) {
            if (!isCorruptionError(error)) {
                throw error;
            }
            return { headerLine, lines, streamDamaged: true };
        }
    };

    const primary = await readAttempt(undefined);
    let best = extractSalvagedPool(primary.headerLine, primary.lines, primary.streamDamaged);

    if (primary.streamDamaged) {
        // A corrupted 8-byte gzip CRC32/ISIZE trailer causes zlib to drop its final buffered output block;
        // retrying without the trailing 8 bytes lets Z_SYNC_FLUSH recover every intact deflate block.
        const { endByte } = await getEndByteWithoutGzipTrailer(filePath);
        if (endByte !== null) {
            const withoutTrailer = await readAttempt(endByte);
            const candidate = extractSalvagedPool(withoutTrailer.headerLine, withoutTrailer.lines, true);
            if (candidate.backups.length > best.backups.length || (!best.parsedIndex && candidate.parsedIndex)) {
                best = candidate;
            }
        }
    }

    return { backups: best.backups, lines: best.lines, damaged: best.damaged };
}

/**
 * Builds a unique quarantine path for a corrupted merged file without exceeding MAX_FILE_NAME_LENGTH.
 * @param {string} filePath
 * @param {number} [attempt]
 * @returns {string}
 */
function buildQuarantinePath(filePath, attempt = 0) {
    const directory = path.dirname(filePath);
    const baseName = path.basename(filePath, MERGED_EXTENSION);
    const suffix = `_${generateTimestamp()}${attempt > 0 ? `_${String(attempt).padStart(2, '0')}` : ''}${MERGED_EXTENSION}`;
    const candidate = `${CORRUPT_MERGED_PREFIX}${baseName}${suffix}`;
    if (candidate.length <= MAX_FILE_NAME_LENGTH) {
        return path.join(directory, candidate);
    }
    const hash = crypto.createHash('sha256').update(baseName).digest('hex').slice(0, 12);
    const maxBaseLength = MAX_FILE_NAME_LENGTH - CORRUPT_MERGED_PREFIX.length - hash.length - 1 - suffix.length;
    const shortBase = baseName.slice(0, Math.max(0, maxBaseLength));
    return path.join(directory, `${CORRUPT_MERGED_PREFIX}${shortBase}_${hash}${suffix}`);
}

/**
 * Atomically copies a corrupted merged file to a unique quarantine path and fsyncs it before replacement.
 * @param {string} filePath
 * @returns {Promise<string>} Path to the quarantined file
 */
async function copyToQuarantine(filePath) {
    const directory = path.dirname(filePath);
    const tempName = crypto.randomBytes(20).toString('hex');
    const tempPath = path.join(directory, `${MERGED_PREFIX}${tempName}.${process.pid}.tmp`);
    let fallbackData = null;
    try {
        await fs.promises.copyFile(filePath, tempPath);
        await syncFile(tempPath);

        for (let attempt = 0; attempt < 1000; attempt++) {
            const quarantinePath = buildQuarantinePath(filePath, attempt);
            try {
                await fs.promises.link(tempPath, quarantinePath);
                await syncDirectoryBestEffort(directory);
                return quarantinePath;
            } catch (error) {
                if (error?.code === 'EEXIST') {
                    continue;
                }
                if (IGNORED_LINK_CODES.has(error?.code)) {
                    // Filesystem does not support hardlinks: fall back to exclusive create + fsync
                    fallbackData ??= await fs.promises.readFile(tempPath);
                    let handle;
                    let created = false;
                    let completed = false;
                    try {
                        handle = await fs.promises.open(quarantinePath, 'wx');
                        created = true;
                        await handle.writeFile(fallbackData);
                        try {
                            await handle.sync();
                        } catch (syncError) {
                            if (!IGNORED_DIR_SYNC_CODES.has(syncError?.code)) {
                                throw syncError;
                            }
                        }
                        completed = true;
                    } catch (wxError) {
                        if (wxError?.code === 'EEXIST') {
                            continue;
                        }
                        throw wxError;
                    } finally {
                        await handle?.close().catch(() => { });
                        if (created && !completed) {
                            await fs.promises.rm(quarantinePath, { force: true }).catch(() => { });
                        }
                    }
                    await syncDirectoryBestEffort(directory);
                    return quarantinePath;
                }
                throw error;
            }
        }
        throw new Error(`Could not allocate quarantine filename for ${path.basename(filePath)}`);
    } finally {
        await fs.promises.rm(tempPath, { force: true }).catch(() => { });
    }
}

/**
 * Builds chat preview metadata from a chat's effective line count and last non-empty line.
 * @param {number} lineCount
 * @param {string} lastLine
 * @param {number} mtimeMs
 * @returns {{ chat_items: number, mes: string, last_mes: number|string }}
 */
function buildChatSummary(lineCount, lastLine, mtimeMs) {
    const summary = { chat_items: 0, mes: '[The chat is empty]', last_mes: mtimeMs };
    if (!lastLine) {
        return summary;
    }
    summary.mes = '[The message is empty]';
    let message = null;
    try {
        message = JSON.parse(lastLine);
    } catch {
        // Handled like a line without known fields
    }
    if (message && (message.name || message.character_name || message.chat_metadata)) {
        // A single line is the header, unless it is a message from a file without one
        const isEmpty = lineCount === 1 && message.mes === undefined;
        const mes = isEmpty ? '[The chat is empty]' : String(message.mes || summary.mes);
        summary.chat_items = lineCount - 1;
        summary.mes = mes.length > MAX_PREVIEW_LENGTH ? `...${mes.slice(-MAX_PREVIEW_LENGTH)}` : mes;
        summary.last_mes = message.send_date || new Date(Math.round(mtimeMs)).toISOString();
    } else {
        summary.chat_items = Math.max(lineCount - 2, 0);
    }
    return summary;
}

/**
 * @param {string[]} lines
 * @param {number} mtimeMs
 * @returns {{ chat_items: number, mes: string, last_mes: number|string }}
 */
function getChatSummary(lines, mtimeMs) {
    const hasFinalLineBreak = lines.length > 1 && lines[lines.length - 1] === '';
    const lineCount = hasFinalLineBreak ? lines.length - 1 : lines.length;
    const lastLine = lines[lineCount - 1].replace(/\r$/, '');
    return buildChatSummary(lineCount, lastLine, mtimeMs);
}

/**
 * Ensures an existing verified MergedBackup entry has complete metadata fields.
 * @param {MergedBackup} backup
 * @param {string[]} lines
 * @param {number} verifiedSize
 * @returns {MergedBackup}
 */
function normalizeExistingBackupMetadata(backup, lines, verifiedSize) {
    const hasSummary = typeof backup.chat_items === 'number'
        && typeof backup.mes === 'string'
        && (typeof backup.last_mes === 'number' || typeof backup.last_mes === 'string');
    const summary = hasSummary
        ? { chat_items: backup.chat_items, mes: backup.mes, last_mes: backup.last_mes }
        : getChatSummaryFromRanges(backup.ranges, lines, backup.mtimeMs);
    return {
        name: backup.name,
        mtimeMs: backup.mtimeMs,
        size: verifiedSize,
        sha256: backup.sha256,
        ...summary,
        ranges: backup.ranges,
    };
}

/**
 * Builds a slot-clustered, deduplicated merged pool from existing verified entries
 * (without re-materializing their full Buffers) plus newly added backups.
 * Grouping unique line versions by their first-seen logical message slot places
 * edited/swiped versions and updated chat headers adjacent within gzip's 32 KiB
 * sliding window while staying 100% compatible with Format v1.
 * @param {MergedBackup[]} existingBackups
 * @param {string[]} existingLines
 * @param {Array<{ item: BackupContents, sha256: string }>} addedEntries
 * @returns {{ backups: MergedBackup[], lines: string[] }}
 */
function buildClusteredMergedPool(existingBackups, existingLines, addedEntries) {
    /**
     * @type {Array<{ kind: 'existing', name: string, mtimeMs: number, backup: MergedBackup } | { kind: 'added', name: string, mtimeMs: number, item: BackupContents, sha256: string }>}
     */
    const entries = [
        ...existingBackups.map(backup => ({ kind: /** @type {'existing'} */ ('existing'), name: backup.name, mtimeMs: backup.mtimeMs, backup })),
        ...addedEntries.map(({ item, sha256 }) => ({ kind: /** @type {'added'} */ ('added'), name: item.name, mtimeMs: item.mtimeMs, item, sha256 })),
    ].sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    /** @type {Map<string, number>} */
    const lineToId = new Map();
    /** @type {string[]} */
    const uniqueLines = [];
    /** @type {number[]} */
    const uniqueSlots = [];
    let totalLength = 0;

    // Maps existingLines index -> uniqueId (-1 = unvisited), avoiding per-backup index arrays for existing backups.
    const oldIdxToId = new Int32Array(existingLines.length).fill(-1);

    /**
     * @param {string} line
     * @param {number} slot
     * @returns {number}
     */
    const internLine = (line, slot) => {
        let id = lineToId.get(line);
        if (id === undefined) {
            id = uniqueLines.length;
            lineToId.set(line, id);
            uniqueLines.push(line);
            uniqueSlots.push(slot);
            totalLength += line.length + 1;
            if (totalLength > MAX_MERGED_LENGTH) {
                throw new Error('Merged chat backups would be too large');
            }
        }
        return id;
    };

    /**
     * @type {Array<{ meta: Omit<MergedBackup, 'ranges'>, existingRanges?: [number, number][], addedIds?: Int32Array }>}
     */
    const prepared = [];

    for (const entry of entries) {
        if (entry.kind === 'existing') {
            const { backup } = entry;
            let pos = 0;
            for (const [first, last] of backup.ranges) {
                for (let i = first; i <= last; i++) {
                    if (oldIdxToId[i] === -1) {
                        oldIdxToId[i] = internLine(existingLines[i], pos);
                    }
                    pos++;
                }
            }
            prepared.push({
                meta: {
                    name: backup.name,
                    mtimeMs: backup.mtimeMs,
                    size: backup.size,
                    sha256: backup.sha256,
                    chat_items: backup.chat_items,
                    mes: backup.mes,
                    last_mes: backup.last_mes,
                },
                existingRanges: backup.ranges,
            });
        } else {
            const { item: { name, mtimeMs, data }, sha256 } = entry;
            const chatLines = data.toString('utf8').split('\n');
            const addedIds = new Int32Array(chatLines.length);
            for (let pos = 0; pos < chatLines.length; pos++) {
                addedIds[pos] = internLine(chatLines[pos], pos);
            }
            prepared.push({
                meta: {
                    name,
                    mtimeMs,
                    size: data.length,
                    sha256,
                    ...getChatSummary(chatLines, mtimeMs),
                },
                addedIds,
            });
        }
    }

    // Cluster unique lines by first-seen logical message slot, preserving chronological first-seen order within each slot.
    const count = uniqueLines.length;
    const order = Array.from({ length: count }, (_, i) => i);
    order.sort((a, b) => uniqueSlots[a] - uniqueSlots[b] || a - b);

    /** @type {string[]} */
    const lines = new Array(count);
    const idToOutIdx = new Int32Array(count);
    for (let outIdx = 0; outIdx < count; outIdx++) {
        const id = order[outIdx];
        lines[outIdx] = uniqueLines[id];
        idToOutIdx[id] = outIdx;
    }

    /** @type {MergedBackup[]} */
    const backups = prepared.map(({ meta, existingRanges, addedIds }) => {
        /** @type {[number, number][]} */
        const ranges = [];
        /** @param {number} outIdx */
        const pushIdx = (outIdx) => {
            const last = ranges[ranges.length - 1];
            if (last && last[1] === outIdx - 1) {
                last[1] = outIdx;
            } else {
                ranges.push([outIdx, outIdx]);
            }
        };
        if (existingRanges) {
            for (const [first, last] of existingRanges) {
                for (let i = first; i <= last; i++) {
                    pushIdx(idToOutIdx[oldIdxToId[i]]);
                }
            }
        } else if (addedIds) {
            for (let i = 0; i < addedIds.length; i++) {
                pushIdx(idToOutIdx[addedIds[i]]);
            }
        }
        return { ...meta, ranges };
    });

    return { backups, lines };
}

/**
 * Serialize the v1 header one entry at a time, followed by the body lines.
 * @param {MergedBackup[]} backups
 * @param {string[]} lines
 */
function* mergedTextParts(backups, lines) {
    yield `{"version":${MERGED_VERSION},"backups":[`;
    for (let i = 0; i < backups.length; i++) {
        if (i > 0) {
            yield ',';
        }
        yield JSON.stringify(backups[i]);
    }
    yield ']}\n';
    for (let i = 0; i < lines.length; i++) {
        if (i > 0) {
            yield '\n';
        }
        yield lines[i];
    }
}

/**
 * Batch small parts and split oversized index entries or messages before gzip
 * encodes each chunk independently as UTF-8.
 * @param {MergedBackup[]} backups
 * @param {string[]} lines
 * @returns {Generator<string>}
 */
function* generateMergedChunks(backups, lines) {
    let batch = '';
    for (const part of mergedTextParts(backups, lines)) {
        if (batch.length + part.length <= STREAM_WRITE_CHUNK_CHARS) {
            batch += part;
            continue;
        }
        if (batch) {
            yield batch;
        }
        let start = 0;
        while (part.length - start > STREAM_WRITE_CHUNK_CHARS) {
            let end = start + STREAM_WRITE_CHUNK_CHARS;
            // Keep both UTF-16 code units of a surrogate pair together.
            const last = part.charCodeAt(end - 1);
            if (last >= 0xD800 && last <= 0xDBFF) {
                end--;
            }
            yield part.slice(start, end);
            start = end;
        }
        batch = part.slice(start);
    }
    if (batch) {
        yield batch;
    }
}

/**
 * Writes an entire Buffer chunk to an open FileHandle, handling partial POSIX writes.
 * @param {fs.promises.FileHandle} handle
 * @param {Buffer} chunk
 */
async function writeAllToHandle(handle, chunk) {
    let offset = 0;
    while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
        if (bytesWritten <= 0) {
            throw new Error('Short write to merged chat backup file');
        }
        offset += bytesWritten;
    }
}

/**
 * Reads back a written merged file via streaming gunzip and verifies every backup's
 * SHA-256 hash, byte size, and mtimeMs against expected entries without materializing full Buffers.
 * @param {string} filePath
 * @param {MergedBackup[]} expectedBackups
 */
async function verifyMergedFileOnDisk(filePath, expectedBackups) {
    const { backups, lines } = await readMergedFile(filePath);
    if (backups.length !== expectedBackups.length) {
        throw new Error('Merged chat backups could not be verified');
    }
    const expectedByName = new Map(expectedBackups.map(x => [x.name, x]));
    for (const backup of backups) {
        const expected = expectedByName.get(backup.name);
        if (!expected || backup.mtimeMs !== expected.mtimeMs) {
            throw new Error('Merged chat backups could not be verified');
        }
        const { sha256, size } = hashMergedBackupLines(backup, lines);
        if (sha256 !== backup.sha256 || sha256 !== expected.sha256 || size !== expected.size || backup.size !== expected.size) {
            throw new Error('Merged chat backups could not be verified');
        }
    }
}

/**
 * Writes a merged pool via streaming gzip and verifies the written file via streaming gunzip + SHA-256
 * before atomically replacing the destination.
 * @param {string} filePath Path to the merged file
 * @param {{ backups: MergedBackup[], lines: string[] }} pool Merged index and deduplicated line pool
 * @param {object} [options]
 * @param {boolean} [options.quarantineExisting] If true, copy existing filePath to a quarantine file before replacing it
 * @param {number} [options.compressionLevel] Gzip compression level (1-9 or Z_DEFAULT_COMPRESSION)
 * @returns {Promise<string|null>} Path to quarantined file, if one was created
 */
async function writeMergedPool(filePath, pool, { quarantineExisting = false, compressionLevel } = {}) {
    const resolvedPath = path.resolve(filePath);
    const level = normalizeCompressionLevel(compressionLevel);
    // Random 40-hex temp name stays short and avoids collisions across concurrent or shutdown writes
    const tempName = crypto.randomBytes(20).toString('hex');
    const tempPath = path.join(path.dirname(resolvedPath), `${MERGED_PREFIX}${tempName}.${process.pid}.tmp`);
    let quarantinePath = null;
    let renamed = false;
    try {
        const handle = await fs.promises.open(tempPath, 'w');
        let activeWrite = Promise.resolve();
        let writeSucceeded = false;
        try {
            const sink = new Writable({
                write(chunk, _encoding, callback) {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    const writePromise = writeAllToHandle(handle, buf);
                    activeWrite = writePromise.catch(() => { });
                    writePromise.then(() => callback(), callback);
                },
                destroy(err, callback) {
                    activeWrite.finally(() => callback(err));
                },
            });
            await pipeline(
                generateMergedChunks(pool.backups, pool.lines),
                zlib.createGzip({ level }),
                sink,
            );
            try {
                await handle.sync();
            } catch (syncError) {
                if (!IGNORED_DIR_SYNC_CODES.has(syncError?.code)) {
                    throw syncError;
                }
            }
            writeSucceeded = true;
        } finally {
            await activeWrite;
            if (writeSucceeded) {
                await handle.close();
            } else {
                await handle.close().catch(() => { });
            }
        }

        await verifyMergedFileOnDisk(tempPath, pool.backups);

        if (quarantineExisting && fs.existsSync(resolvedPath)) {
            quarantinePath = await copyToQuarantine(resolvedPath);
        }

        await fs.promises.rename(tempPath, resolvedPath);
        renamed = true;
        indexCache.delete(resolvedPath);
        await syncDirectoryBestEffort(path.dirname(resolvedPath));
        return quarantinePath;
    } catch (error) {
        if (quarantinePath && !renamed) {
            await fs.promises.rm(quarantinePath, { force: true }).catch(() => { });
        }
        await fs.promises.rm(tempPath, { force: true }).catch(() => { });
        throw error;
    }
}

/** @type {Map<string, Promise<any>>} Changes of merged files, so that each file is changed by one at a time */
const pendingChanges = new Map();

/**
 * Runs a function when no other one is changing a merged file.
 * @template T
 * @param {string} filePath Path to the merged file
 * @param {() => Promise<T>} change Function that changes the file
 * @returns {Promise<T>}
 */
async function runChange(filePath, change) {
    const lockKey = path.resolve(filePath);
    const previous = pendingChanges.get(lockKey) ?? Promise.resolve();
    const current = previous.catch(() => { }).then(change);
    pendingChanges.set(lockKey, current);
    try {
        return await current;
    } finally {
        if (pendingChanges.get(lockKey) === current) {
            pendingChanges.delete(lockKey);
        }
    }
}

/**
 * Reads and SHA-256-verifies all backups in a merged file directly against its line pool
 * without allocating full per-backup Buffers.
 * @param {string} filePath Path to the merged file
 * @returns {Promise<{ backups: MergedBackup[], lines: string[] }>} Pool, or empty pool if the file doesn't exist
 */
async function readVerifiedMergedPool(filePath) {
    try {
        const { backups, lines } = await readMergedFile(filePath);
        const verifiedBackups = backups.map(backup => {
            const verifiedSize = verifyMergedBackup(backup, lines);
            return normalizeExistingBackupMetadata(backup, lines, verifiedSize);
        });
        return { backups: verifiedBackups, lines };
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return { backups: [], lines: [] };
        }
        throw error;
    }
}

/**
 * Adds backups to a merged file incrementally using its deduplicated line pool.
 * If the existing merged file is damaged, salvages all SHA-256-verified backups from it
 * and quarantines the damaged file before replacing it.
 * @param {string} filePath Path to the merged file
 * @param {BackupContents[]} contents Contents of the backups
 * @param {object} [options]
 * @param {number} [options.compressionLevel] Gzip compression level (1-9 or Z_DEFAULT_COMPRESSION)
 * @returns {Promise<string[]>} Names of the given backups that are now stored in the merged file with the same contents
 */
export async function addMergedBackups(filePath, contents, { compressionLevel } = {}) {
    // Files that aren't valid UTF-8 can't be stored as text
    const valid = contents
        .filter(x => Buffer.from(x.data.toString('utf8'), 'utf8').equals(x.data))
        .map(item => ({ item, sha256: getHash(item.data) }));
    if (valid.length === 0) {
        return [];
    }
    return await runChange(filePath, async () => {
        /** @type {{ backups: MergedBackup[], lines: string[] }} */
        let existingPool;
        let wasCorrupt = false;
        let damagedCount = 0;
        try {
            existingPool = await readVerifiedMergedPool(filePath);
        } catch (error) {
            if (!isCorruptionError(error)) {
                throw error;
            }
            const salvagedResult = await salvageMergedPool(filePath);
            existingPool = { backups: salvagedResult.backups, lines: salvagedResult.lines };
            damagedCount = salvagedResult.damaged.length;
            wasCorrupt = true;
        }

        const existingByName = new Map(existingPool.backups.map(x => [x.name, x]));
        /** @type {Array<{ item: BackupContents, sha256: string }>} */
        const added = [];
        const addedNames = new Set();
        for (const entry of valid) {
            if (!existingByName.has(entry.item.name) && !addedNames.has(entry.item.name)) {
                added.push(entry);
                addedNames.add(entry.item.name);
            }
        }

        let storedBackups = existingPool.backups;
        if (added.length > 0 || wasCorrupt) {
            const nextPool = buildClusteredMergedPool(existingPool.backups, existingPool.lines, added);
            const quarantinePath = await writeMergedPool(filePath, nextPool, {
                quarantineExisting: wasCorrupt,
                compressionLevel,
            });
            if (quarantinePath) {
                console.warn(`Quarantined damaged merged chat backup as ${path.basename(quarantinePath)} (salvaged ${existingPool.backups.length}, lost ${damagedCount})`);
            }
            storedBackups = nextPool.backups;
        }
        const storedByName = new Map(storedBackups.map(x => [x.name, x]));
        return valid
            .filter(({ item, sha256 }) => {
                const stored = storedByName.get(item.name);
                return stored?.sha256 === sha256 && stored.size === item.data.length;
            })
            .map(({ item }) => item.name);
    });
}

/**
 * Removes backups from a merged file incrementally without materializing per-backup Buffers.
 * Deletes the file if there are none left.
 * @param {string} filePath Path to the merged file
 * @param {string[]} names Names of the backups
 * @param {object} [options]
 * @param {number} [options.compressionLevel] Gzip compression level (1-9 or Z_DEFAULT_COMPRESSION)
 * @returns {Promise<boolean>} Whether any backups were removed
 */
export async function removeMergedBackups(filePath, names, { compressionLevel } = {}) {
    const resolvedPath = path.resolve(filePath);
    const removeSet = new Set(names);
    return await runChange(resolvedPath, async () => {
        if (!fs.existsSync(resolvedPath)) {
            return false;
        }
        // Reading the other contents takes longer, and fails if they are damaged
        const { backups } = await readMergedIndex(resolvedPath);
        if (!backups.some(x => removeSet.has(x.name))) {
            return false;
        }
        const pool = await readVerifiedMergedPool(resolvedPath);
        const kept = pool.backups.filter(x => !removeSet.has(x.name));
        if (kept.length > 0) {
            const nextPool = buildClusteredMergedPool(kept, pool.lines, []);
            await writeMergedPool(resolvedPath, nextPool, { compressionLevel });
        } else {
            await fs.promises.rm(resolvedPath, { force: true });
            indexCache.delete(resolvedPath);
            await syncDirectoryBestEffort(path.dirname(resolvedPath));
        }
        return true;
    });
}

/**
 * Deletes an entire merged backup file while synchronized with pending changes and invalidates its index cache.
 * @param {string} filePath Path to the merged file
 * @returns {Promise<boolean>} Whether the file existed
 */
export async function deleteMergedFile(filePath) {
    const resolvedPath = path.resolve(filePath);
    return await runChange(resolvedPath, async () => {
        try {
            await fs.promises.unlink(resolvedPath);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                indexCache.delete(resolvedPath);
                return false;
            }
            throw error;
        }
        indexCache.delete(resolvedPath);
        await syncDirectoryBestEffort(path.dirname(resolvedPath));
        return true;
    });
}

/**
 * Streams a single backup from a merged file, retaining only the line indices referenced by that backup
 * and stopping early once past its highest needed line.
 * @param {string} filePath
 * @param {string} name
 * @param {object} [options]
 * @param {boolean} [options.lenient] If true, uses Z_SYNC_FLUSH and validates only the requested entry
 * @param {number} [options.endByte] Optional inclusive last byte offset (used to bypass a damaged gzip trailer)
 * @returns {Promise<Buffer|null>}
 */
async function readSingleBackupFromStream(filePath, name, { lenient = false, endByte } = {}) {
    /** @type {MergedBackup[]} */
    let candidates = [];
    /** @type {[number, number][]} */
    let sortedRanges = [];
    let rangePos = 0;
    /** @type {Map<number, string>} */
    const neededLines = new Map();

    try {
        await streamMergedLines(filePath, (line, streamIndex) => {
            if (streamIndex === 0) {
                if (lenient) {
                    const index = JSON.parse(line);
                    if (typeof index?.version === 'number' && index.version > MERGED_VERSION) {
                        throw new UnknownMergedVersionError(`Unsupported merged chat backups version: ${index.version}`);
                    }
                    if (index?.version !== MERGED_VERSION || !Array.isArray(index.backups)) {
                        return false;
                    }
                    candidates = index.backups.filter(entry => isValidBackupEntry(entry) && entry.name === name);
                } else {
                    const backups = parseIndex(line);
                    candidates = backups.filter(entry => entry.name === name);
                }
                // A damaged index can contain the same name more than once. Match
                // salvageMergedPool by returning the first copy that verifies.
                sortedRanges = mergeSortedRanges(candidates.length === 1 ? candidates[0].ranges : candidates.flatMap(entry => entry.ranges));
                if (sortedRanges.length === 0) {
                    return false;
                }
                return;
            }

            const bodyIndex = streamIndex - 1;
            while (rangePos < sortedRanges.length && bodyIndex > sortedRanges[rangePos][1]) {
                rangePos++;
            }
            if (rangePos >= sortedRanges.length) {
                return false;
            }
            if (bodyIndex >= sortedRanges[rangePos][0]) {
                neededLines.set(bodyIndex, line);
                if (bodyIndex === sortedRanges[rangePos][1] && rangePos === sortedRanges.length - 1) {
                    return false;
                }
            }
        }, { lenient, endByte });
    } catch (error) {
        // In lenient mode, if the target entry was already identified before a late gzip corruption/CRC error,
        // proceed to assemble and SHA-256-verify it from the lines already decoded.
        if (!lenient || candidates.length === 0 || !isCorruptionError(error)) {
            throw error;
        }
    }

    if (!candidates.length) {
        return null;
    }

    candidate: for (const backup of candidates) {
        /** @type {string[]} */
        const result = [];
        for (const [first, last] of backup.ranges) {
            for (let i = first; i <= last; i++) {
                const line = neededLines.get(i);
                if (line === undefined) {
                    continue candidate;
                }
                result.push(line);
            }
        }
        const data = Buffer.from(result.join('\n'), 'utf8');
        if (getHash(data) === backup.sha256) {
            return data;
        }
    }
    throw new MergedBackupCorruptError(`Merged chat backup is damaged: ${name}`);
}

/**
 * Reads a backup from a merged file via targeted streaming gunzip, falling back to
 * lenient Z_SYNC_FLUSH salvage if the stream or another index entry is damaged.
 * @param {string} filePath Path to the merged file
 * @param {string} name Name of the backup
 * @returns {Promise<Buffer|null>} Contents, or null if the backup isn't in the file
 */
export async function readMergedBackup(filePath, name) {
    try {
        return await readSingleBackupFromStream(filePath, name, { lenient: false });
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return null;
        }
        if (!isCorruptionError(error)) {
            throw error;
        }
        const tryLenient = async (/** @type {number|undefined} */ endByte) => {
            try {
                return await readSingleBackupFromStream(filePath, name, { lenient: true, endByte });
            } catch (lenientError) {
                if (lenientError?.code === 'ENOENT') {
                    return { missing: true };
                }
                if (!isCorruptionError(lenientError)) {
                    throw lenientError;
                }
                return null;
            }
        };

        const salvaged = await tryLenient(undefined);
        if (Buffer.isBuffer(salvaged)) {
            return salvaged;
        }
        if (salvaged && 'missing' in salvaged) {
            return null;
        }
        const trailerInfo = await getEndByteWithoutGzipTrailer(filePath);
        if (trailerInfo.missing) {
            return null;
        }
        if (trailerInfo.endByte !== null) {
            const salvagedWithoutTrailer = await tryLenient(trailerInfo.endByte);
            if (Buffer.isBuffer(salvagedWithoutTrailer)) {
                return salvagedWithoutTrailer;
            }
            if (salvagedWithoutTrailer && 'missing' in salvagedWithoutTrailer) {
                return null;
            }
        }
        throw error;
    }
}
