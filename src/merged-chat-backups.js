import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

import { generateTimestamp } from './util.js';

/**
 * Merged chat backups: gzipped JSONL storing an index on line 1 followed by deduplicated chat lines.
 * Uses a distinct prefix (`merged-`) so upstream SillyTavern's prefix-based backup pruning won't touch them.
 */

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

export const MERGED_PREFIX = 'merged-';
export const CORRUPT_MERGED_PREFIX = 'corrupt-';
const MERGED_EXTENSION = '.jsonl.gz';
const MERGED_VERSION = 1;
const MAX_FILE_NAME_LENGTH = 255;

/** Maximum number of characters in a merged file. Strings can't be much longer. */
const MAX_MERGED_LENGTH = 256 * 1024 * 1024;

/** Maximum length of the message previews in the list of backups */
const MAX_PREVIEW_LENGTH = 400;

/** Error codes where syncing a directory descriptor is unsupported on the OS/filesystem. */
const IGNORED_DIR_SYNC_CODES = new Set(['EINVAL', 'EPERM', 'EACCES', 'EBADF', 'EROFS', 'EISDIR', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

/** Error codes where hardlinking is unsupported on the filesystem. */
const IGNORED_LINK_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

/** Zlib error codes that indicate corrupted/truncated stream data rather than OOM or OS errors. */
export const ZLIB_CORRUPTION_CODES = new Set(['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT', 'Z_STREAM_ERROR']);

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
    if (!index.backups.every(isValidBackupEntry)) {
        throw new MergedBackupCorruptError('Invalid list of merged chat backups');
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
        const line = await new Promise((resolve, reject) => {
            /** @type {Buffer[]} */
            const chunks = [];
            const file = fs.createReadStream(resolvedPath);
            const stream = zlib.createGunzip();
            const finish = () => {
                file.destroy();
                stream.destroy();
            };
            const fail = (/** @type {Error} */ error) => {
                finish();
                reject(error);
            };
            file.on('error', fail);
            stream.on('error', fail);
            stream.on('data', (/** @type {Buffer} */ chunk) => {
                const end = chunk.indexOf(10);
                chunks.push(end === -1 ? chunk : chunk.subarray(0, end));
                if (end !== -1) {
                    finish();
                    resolve(Buffer.concat(chunks).toString('utf8'));
                }
            });
            stream.on('end', () => fail(new MergedBackupCorruptError('Merged chat backups have no contents')));
            file.pipe(stream);
        });

        const backups = parseIndex(line);
        indexCache.set(resolvedPath, { size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino, backups });
        return { backups, size: stats.size };
    } catch (error) {
        indexCache.delete(resolvedPath);
        throw error;
    }
}

/**
 * Decompresses a merged file buffer, optionally falling back to Z_SYNC_FLUSH for truncated streams.
 * @param {Buffer} compressed
 * @param {object} [options]
 * @param {boolean} [options.lenient]
 * @returns {Promise<string>}
 */
async function decompressMergedBuffer(compressed, { lenient = false } = {}) {
    try {
        return (await gunzip(compressed)).toString('utf8');
    } catch (error) {
        if (!lenient || !isCorruptionError(error)) {
            throw error;
        }
        return (await gunzip(compressed, { finishFlush: zlib.constants.Z_SYNC_FLUSH })).toString('utf8');
    }
}

/**
 * @param {string} filePath
 * @returns {Promise<{ backups: MergedBackup[], lines: string[] }>}
 */
async function readMergedFile(filePath) {
    const text = await decompressMergedBuffer(await fs.promises.readFile(filePath));
    const lines = text.split('\n');
    const backups = parseIndex(lines.shift() ?? '');
    return { backups, lines };
}

/**
 * Reconstructs and SHA-256 verifies a single backup's bytes from merged lines.
 * @param {MergedBackup} backup
 * @param {string[]} lines
 * @returns {Buffer}
 */
function getContents(backup, lines) {
    const result = [];
    for (const [first, last] of backup.ranges) {
        for (let i = first; i <= last; i++) {
            if (i >= lines.length) {
                throw new MergedBackupCorruptError(`Merged chat backup is incomplete: ${backup.name}`);
            }
            result.push(lines[i]);
        }
    }
    const data = Buffer.from(result.join('\n'), 'utf8');
    if (getHash(data) !== backup.sha256) {
        throw new MergedBackupCorruptError(`Merged chat backup is damaged: ${backup.name}`);
    }
    return data;
}

/**
 * Attempts to recover all SHA-256-verified backups from a damaged or truncated merged file.
 * Throws non-corruption errors (e.g. filesystem errors or unsupported future versions).
 * @param {string} filePath
 * @returns {Promise<{ salvaged: BackupContents[], damaged: string[] }>}
 */
async function salvageMergedFile(filePath) {
    const compressed = await fs.promises.readFile(filePath);
    let text;
    try {
        text = await decompressMergedBuffer(compressed, { lenient: true });
    } catch (error) {
        if (!isCorruptionError(error)) {
            throw error;
        }
        return { salvaged: [], damaged: ['<unreadable gzip stream>'] };
    }

    const lines = text.split('\n');
    const headerLine = lines.shift() ?? '';
    let index;
    try {
        index = JSON.parse(headerLine);
    } catch {
        return { salvaged: [], damaged: ['<unreadable index>'] };
    }

    if (typeof index?.version === 'number' && index.version > MERGED_VERSION) {
        throw new UnknownMergedVersionError(`Unsupported merged chat backups version: ${index.version}`);
    }
    if (index?.version !== MERGED_VERSION || !Array.isArray(index.backups)) {
        return { salvaged: [], damaged: ['<invalid index format>'] };
    }

    /** @type {BackupContents[]} */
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
            const data = getContents(backup, lines);
            seen.add(backup.name);
            salvaged.push({ name: backup.name, mtimeMs: backup.mtimeMs, data });
        } catch {
            damaged.push(backup.name);
        }
    }
    return { salvaged, damaged };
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
 * @param {string[]} lines
 * @param {number} mtimeMs
 * @returns {{ chat_items: number, mes: string, last_mes: number|string }}
 */
function getChatSummary(lines, mtimeMs) {
    const summary = { chat_items: 0, mes: '[The chat is empty]', last_mes: mtimeMs };
    const hasFinalLineBreak = lines.length > 1 && lines[lines.length - 1] === '';
    const lineCount = hasFinalLineBreak ? lines.length - 1 : lines.length;
    const lastLine = lines[lineCount - 1].replace(/\r$/, '');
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
        const mes = String(message.mes || summary.mes);
        summary.chat_items = lineCount - 1;
        summary.mes = mes.length > MAX_PREVIEW_LENGTH ? `...${mes.slice(-MAX_PREVIEW_LENGTH)}` : mes;
        summary.last_mes = message.send_date || new Date(Math.round(mtimeMs)).toISOString();
    } else {
        summary.chat_items = Math.max(lineCount - 2, 0);
    }
    return summary;
}

/**
 * @param {BackupContents[]} contents
 * @returns {string}
 */
function createMergedText(contents) {
    /** @type {Map<string, number>} */
    const lineNumbers = new Map();
    /** @type {string[]} */
    const lines = [];
    let length = 0;

    /** @type {MergedBackup[]} */
    const backups = [...contents].sort((a, b) => a.mtimeMs - b.mtimeMs).map(({ name, mtimeMs, data }) => {
        const chatLines = data.toString('utf8').split('\n');
        /** @type {[number, number][]} */
        const ranges = [];
        for (const line of chatLines) {
            let number = lineNumbers.get(line);
            if (number === undefined) {
                number = lines.length;
                lineNumbers.set(line, number);
                lines.push(line);
                length += line.length + 1;
                if (length > MAX_MERGED_LENGTH) {
                    throw new Error('Merged chat backups would be too large');
                }
            }
            const range = ranges[ranges.length - 1];
            if (range && range[1] === number - 1) {
                range[1] = number;
            } else {
                ranges.push([number, number]);
            }
        }
        return { name, mtimeMs, size: data.length, sha256: getHash(data), ...getChatSummary(chatLines, mtimeMs), ranges };
    });

    return `${JSON.stringify({ version: MERGED_VERSION, backups })}\n${lines.join('\n')}`;
}

/**
 * Writes a merged file. The previous one is only replaced after the new one was read again and is correct.
 * @param {string} filePath Path to the merged file
 * @param {BackupContents[]} contents Contents of the backups
 * @param {object} [options]
 * @param {boolean} [options.quarantineExisting] If true, copy existing filePath to a quarantine file before replacing it
 * @returns {Promise<string|null>} Path to quarantined file, if one was created
 */
async function writeMergedFile(filePath, contents, { quarantineExisting = false } = {}) {
    const resolvedPath = path.resolve(filePath);
    // Random 40-hex temp name stays short and avoids collisions across concurrent or shutdown writes
    const tempName = crypto.randomBytes(20).toString('hex');
    const tempPath = path.join(path.dirname(resolvedPath), `${MERGED_PREFIX}${tempName}.${process.pid}.tmp`);
    let quarantinePath = null;
    let renamed = false;
    try {
        const handle = await fs.promises.open(tempPath, 'w');
        try {
            await handle.writeFile(await gzip(createMergedText(contents)));
            await handle.sync();
        } finally {
            await handle.close();
        }

        const { backups, lines } = await readMergedFile(tempPath);
        const expected = new Map(contents.map(x => [x.name, x.data]));
        const isCorrect = backups.length === contents.length
            && backups.every(backup => expected.get(backup.name)?.equals(getContents(backup, lines)));
        if (!isCorrect) {
            throw new Error('Merged chat backups could not be verified');
        }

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
 * Reads all backups of a merged file.
 * @param {string} filePath Path to the merged file
 * @returns {Promise<BackupContents[]>} Backups, or an empty array if the file doesn't exist
 */
async function readAllMerged(filePath) {
    try {
        const { backups, lines } = await readMergedFile(filePath);
        return backups.map(backup => ({ name: backup.name, mtimeMs: backup.mtimeMs, data: getContents(backup, lines) }));
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return [];
        }
        throw error;
    }
}

/**
 * Adds backups to a merged file. If the existing merged file is damaged, salvages all
 * SHA-256-verified backups from it and quarantines the damaged file before replacing it.
 * @param {string} filePath Path to the merged file
 * @param {BackupContents[]} contents Contents of the backups
 * @returns {Promise<string[]>} Names of the given backups that are now stored in the merged file with the same contents
 */
export async function addMergedBackups(filePath, contents) {
    // Files that aren't valid UTF-8 can't be stored as text
    const valid = contents.filter(x => Buffer.from(x.data.toString('utf8'), 'utf8').equals(x.data));
    if (valid.length === 0) {
        return [];
    }
    return await runChange(filePath, async () => {
        let merged;
        let wasCorrupt = false;
        let damagedCount = 0;
        try {
            merged = await readAllMerged(filePath);
        } catch (error) {
            if (!isCorruptionError(error)) {
                throw error;
            }
            const salvagedResult = await salvageMergedFile(filePath);
            merged = salvagedResult.salvaged;
            damagedCount = salvagedResult.damaged.length;
            wasCorrupt = true;
        }

        const mergedByName = new Map(merged.map(x => [x.name, x]));
        /** @type {BackupContents[]} */
        const added = [];
        const addedNames = new Set();
        for (const item of valid) {
            if (!mergedByName.has(item.name) && !addedNames.has(item.name)) {
                added.push(item);
                addedNames.add(item.name);
            }
        }

        if (added.length > 0 || wasCorrupt) {
            const quarantinePath = await writeMergedFile(filePath, [...merged, ...added], { quarantineExisting: wasCorrupt });
            if (quarantinePath) {
                console.warn(`Quarantined damaged merged chat backup as ${path.basename(quarantinePath)} (salvaged ${merged.length}, lost ${damagedCount})`);
            }
        }
        const storedByName = new Map([...merged, ...added].map(x => [x.name, x]));
        return valid.filter(x => storedByName.get(x.name)?.data.equals(x.data)).map(x => x.name);
    });
}

/**
 * Removes backups from a merged file. Deletes the file if there are none left.
 * @param {string} filePath Path to the merged file
 * @param {string[]} names Names of the backups
 * @returns {Promise<boolean>} Whether any backups were removed
 */
export async function removeMergedBackups(filePath, names) {
    const resolvedPath = path.resolve(filePath);
    return await runChange(resolvedPath, async () => {
        if (!fs.existsSync(resolvedPath)) {
            return false;
        }
        // Reading the other contents takes longer, and fails if they are damaged
        const { backups } = await readMergedIndex(resolvedPath);
        if (!backups.some(x => names.includes(x.name))) {
            return false;
        }
        const merged = await readAllMerged(resolvedPath);
        const kept = merged.filter(x => !names.includes(x.name));
        if (kept.length > 0) {
            await writeMergedFile(resolvedPath, kept);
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
 * Reads a single backup from a merged file using lenient Z_SYNC_FLUSH decompression,
 * verifying only the requested entry by SHA-256.
 * @param {string} filePath
 * @param {string} name
 * @returns {Promise<Buffer|null>}
 */
async function readSingleBackupLenient(filePath, name) {
    const compressed = await fs.promises.readFile(filePath);
    const text = await decompressMergedBuffer(compressed, { lenient: true });
    const lines = text.split('\n');
    const index = JSON.parse(lines.shift() ?? '');
    if (typeof index?.version === 'number' && index.version > MERGED_VERSION) {
        throw new UnknownMergedVersionError(`Unsupported merged chat backups version: ${index.version}`);
    }
    if (index?.version !== MERGED_VERSION || !Array.isArray(index.backups)) {
        return null;
    }
    const backup = index.backups.find(entry => isValidBackupEntry(entry) && entry.name === name);
    return backup ? getContents(backup, lines) : null;
}

/**
 * Reads a backup from a merged file, falling back to partial salvage if the stream/index is truncated.
 * @param {string} filePath Path to the merged file
 * @param {string} name Name of the backup
 * @returns {Promise<Buffer|null>} Contents, or null if the backup isn't in the file
 */
export async function readMergedBackup(filePath, name) {
    let parsed;
    try {
        parsed = await readMergedFile(filePath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return null;
        }
        if (!isCorruptionError(error)) {
            throw error;
        }
        try {
            const salvaged = await readSingleBackupLenient(filePath, name);
            if (salvaged) {
                return salvaged;
            }
        } catch (lenientError) {
            if (lenientError?.code === 'ENOENT') {
                return null;
            }
            if (!isCorruptionError(lenientError)) {
                throw lenientError;
            }
        }
        throw error;
    }
    const backup = parsed.backups.find(x => x.name === name);
    return backup ? getContents(backup, parsed.lines) : null;
}
