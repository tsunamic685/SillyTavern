import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

import { readRecentlyCompressed } from './backup-compression.js';
import { SETTINGS_FILE } from './constants.js';
import { ZLIB_CORRUPTION_CODES, isSafeFileName, syncDirectoryBestEffort, syncDirectorySync } from './merged-chat-backups.js';
import { generateTimestamp, getConfigValue } from './util.js';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const MAX_FILE_NAME_LENGTH = 255;
const STAT_CONCURRENCY = 16;
const SETTINGS_TEMP_PREFIX = 'settings_';
const PRE_RESTORE_SEGMENT = 'pre_restore_';
const TRUNCATED_HANDLE_HASH_LENGTH = 12;
// Reserve bytes for `settings_` (9) + `_` (1) + `pre_restore_` (12) + `YYYYMMDD-HHMMSS` (15) + `_999` (4) + `.json.gz` (8) = 49 bytes.
const MAX_HANDLE_BYTES = MAX_FILE_NAME_LENGTH - 49;
const STANDARD_SETTINGS_BACKUP_REGEX = /^settings_.+_(?:pre_restore_)?\d{8}-\d{6}(?:_\d+)?\.json(?:\.gz)?$/;
const STANDARD_SUFFIX_REGEX = /^(pre_restore_)?(\d{8}-\d{6})(?:_(\d+))?\.json(\.gz)?$/;

export class SettingsBackupNotFoundError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'SettingsBackupNotFoundError';
    }
}

export class SettingsBackupInvalidError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'SettingsBackupInvalidError';
    }
}

/**
 * Lazy-loaded settings backup configuration (avoids reading config at import time).
 * @typedef {object} SettingsBackupConfig
 * @property {number} numberOfBackups
 * @property {boolean} compress
 */

/** @type {SettingsBackupConfig|null} */
let configCache = null;

/** Whether the process is exiting (switches new backup requests to synchronous I/O). */
let isExiting = false;

/** @returns {SettingsBackupConfig} */
function getSettingsBackupConfig() {
    configCache ??= {
        numberOfBackups: Number(getConfigValue('backups.common.numberOfBackups', 50, 'number')),
        compress: !!getConfigValue('backups.settings.compress', true, 'boolean'),
    };
    return configCache;
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting Unicode code points.
 * @param {string} value
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8(value, maxBytes) {
    let used = 0;
    let result = '';
    for (const char of value) {
        const charBytes = Buffer.byteLength(char, 'utf8');
        if (used + charBytes > maxBytes) {
            break;
        }
        result += char;
        used += charBytes;
    }
    return result;
}

/**
 * Gets the filename prefix for a user's settings backups.
 * Long handles that would cause `pre_restore_` or same-second collision filenames to exceed
 * the 255-byte filesystem limit are deterministically hash-truncated.
 * @param {string} handle User handle
 * @returns {string} File prefix
 */
export function getSettingsBackupFilePrefix(handle) {
    if (Buffer.byteLength(handle, 'utf8') <= MAX_HANDLE_BYTES) {
        return `settings_${handle}_`;
    }
    const hash = crypto.createHash('sha256').update(handle).digest('hex').slice(0, TRUNCATED_HANDLE_HASH_LENGTH);
    const truncated = truncateUtf8(handle, MAX_HANDLE_BYTES - TRUNCATED_HANDLE_HASH_LENGTH - 1);
    return `settings_${truncated}_${hash}_`;
}

/**
 * Returns candidate prefixes for matching existing settings backups of `handle`
 * (includes the raw `settings_<handle>_` prefix for pre-existing backups if the handle was hash-truncated).
 * @param {string} handle
 * @returns {string[]}
 */
function getCandidatePrefixes(handle) {
    const primary = getSettingsBackupFilePrefix(handle);
    const raw = `settings_${handle}_`;
    return primary === raw ? [primary] : [primary, raw];
}

/**
 * Parses a standard settings backup filename for a specific user handle.
 * Matches `settings_<handle>_[pre_restore_]YYYYMMDD-HHMMSS[_NN].json[.gz]`.
 * @param {string} fileName
 * @param {string} handle
 * @returns {{ isPreRestore: boolean, isCompressed: boolean }|null}
 */
export function parseSettingsBackupName(fileName, handle) {
    if (!isSafeFileName(fileName)) {
        return null;
    }
    for (const prefix of getCandidatePrefixes(handle)) {
        if (!fileName.startsWith(prefix)) {
            continue;
        }
        const match = STANDARD_SUFFIX_REGEX.exec(fileName.slice(prefix.length));
        if (match) {
            return { isPreRestore: Boolean(match[1]), isCompressed: Boolean(match[4]) };
        }
    }
    return null;
}

/**
 * Checks whether a filename is a valid settings snapshot belonging to `handle`
 * (includes standard timestamped snapshots and legacy `.json` / `.json.gz` files with a non-empty stem,
 * while excluding other handles' standard backups, `.tmp` files, and traversal attempts).
 * @param {string} fileName
 * @param {string} handle
 * @returns {boolean}
 */
export function isSettingsSnapshotName(fileName, handle) {
    if (!isSafeFileName(fileName)) {
        return false;
    }
    if (parseSettingsBackupName(fileName, handle) !== null) {
        return true;
    }
    // Reject standard timestamped backups that belong to a different handle (e.g. `bob_alt` when handle is `bob`)
    if (STANDARD_SETTINGS_BACKUP_REGEX.test(fileName)) {
        return false;
    }
    for (const prefix of getCandidatePrefixes(handle)) {
        if (fileName.startsWith(prefix) && /^.+\.json(\.gz)?$/.test(fileName.slice(prefix.length))) {
            return true;
        }
    }
    return false;
}

/**
 * Compares two settings backup filenames newest-first in a locale-independent way,
 * ordering by timestamp first, then numeric collision suffix (`_01`, `_02`, `_100`),
 * then snapshot class and full filename as final tie-breaker.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareSettingsBackupNamesDesc(a, b) {
    const parseForSort = (name) => {
        const stem = name.replace(/\.json(\.gz)?$/, '');
        const match = /^(.+?)_(pre_restore_)?(\d{8}-\d{6})(?:_(\d+))?$/.exec(stem);
        if (!match) {
            return null;
        }
        return {
            timestamp: match[3],
            seq: match[4] ? Number(match[4]) : 0,
            isPreRestore: Boolean(match[2]),
        };
    };
    const pa = parseForSort(a);
    const pb = parseForSort(b);
    if (pa && !pb) {
        return -1;
    }
    if (!pa && pb) {
        return 1;
    }
    if (pa && pb) {
        if (pa.timestamp !== pb.timestamp) {
            return pb.timestamp < pa.timestamp ? -1 : 1;
        }
        if (pa.seq !== pb.seq) {
            return pb.seq - pa.seq;
        }
        if (pa.isPreRestore !== pb.isPreRestore) {
            return pa.isPreRestore ? -1 : 1;
        }
    }
    return b < a ? -1 : b > a ? 1 : 0;
}

/**
 * @param {string} directory
 * @param {string} handle
 * @returns {string}
 */
function getUserLockKey(directory, handle) {
    return `${path.resolve(directory)}\0${handle}`;
}

/** @param {Buffer|string} data */
function hashBuffer(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * @typedef {object} SettingsBackupFile
 * @property {string} name
 * @property {number} mtimeMs
 * @property {number} size
 * @property {boolean} isCompressed
 * @property {boolean} isPreRestore
 * @property {boolean} isStandardFormat
 */

/** @type {Map<string, Promise<any>>} Per-user lock chains for settings mutations and backups */
const pendingSettingsBackups = new Map();

/** @type {Map<string, { name: string, hash: string, mtimeMs: number, size: number }>} Cached newest regular settings backup hash per user */
const lastSettingsBackups = new Map();

/**
 * Serializes settings operations (saves, backups, restores, deletes) per user and backup directory.
 * @template T
 * @param {string} directory
 * @param {string} handle
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function runForUser(directory, handle, fn) {
    const key = getUserLockKey(directory, handle);
    const previous = pendingSettingsBackups.get(key) ?? Promise.resolve();
    const current = previous.catch(() => { }).then(fn);
    const tracked = current.finally(() => {
        if (pendingSettingsBackups.get(key) === tracked) {
            pendingSettingsBackups.delete(key);
        }
    });
    tracked.catch(() => { });
    pendingSettingsBackups.set(key, tracked);
    return current;
}

/**
 * Builds candidate backup descriptors from directory entries.
 * @param {fs.Dirent[]} entries
 * @param {string} handle
 * @returns {{ name: string, isCompressed: boolean, isPreRestore: boolean, isStandardFormat: boolean }[]}
 */
function collectBackupCandidates(entries, handle) {
    /** @type {{ name: string, isCompressed: boolean, isPreRestore: boolean, isStandardFormat: boolean }[]} */
    const candidates = [];
    for (const entry of entries) {
        if (!entry.isFile()) {
            continue;
        }
        const parsed = parseSettingsBackupName(entry.name, handle);
        if (parsed) {
            candidates.push({
                name: entry.name,
                isCompressed: parsed.isCompressed,
                isPreRestore: parsed.isPreRestore,
                isStandardFormat: true,
            });
        } else if (isSettingsSnapshotName(entry.name, handle)) {
            candidates.push({
                name: entry.name,
                isCompressed: entry.name.endsWith('.gz'),
                isPreRestore: false,
                isStandardFormat: false,
            });
        }
    }
    return candidates;
}

/**
 * Lists settings backup snapshots for a user, newest first (by mtimeMs, with deterministic name tie-breaker).
 * Uses bounded stat concurrency and skips vanished or temporary files.
 * @param {string} backupsDir
 * @param {string} handle
 * @returns {Promise<SettingsBackupFile[]>}
 */
export async function listSettingsBackups(backupsDir, handle) {
    let entries;
    try {
        entries = await fs.promises.readdir(backupsDir, { withFileTypes: true });
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return [];
        }
        throw error;
    }

    const candidates = collectBackupCandidates(entries, handle);

    /** @type {(SettingsBackupFile|null)[]} */
    const results = new Array(candidates.length).fill(null);
    let nextIndex = 0;
    const worker = async () => {
        while (nextIndex < candidates.length) {
            const index = nextIndex++;
            const candidate = candidates[index];
            try {
                const stats = await fs.promises.stat(path.join(backupsDir, candidate.name));
                if (stats.isFile()) {
                    results[index] = { ...candidate, mtimeMs: stats.mtimeMs, size: stats.size };
                }
            } catch {
                // Vanished concurrently
            }
        }
    };
    const concurrency = Math.min(STAT_CONCURRENCY, candidates.length);
    if (concurrency > 0) {
        await Promise.all(Array.from({ length: concurrency }, worker));
    }

    return results
        .filter(/** @returns {item is SettingsBackupFile} */ item => item !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs || compareSettingsBackupNamesDesc(a.name, b.name));
}

/**
 * Synchronous variant of `listSettingsBackups` used during process exit.
 * @param {string} backupsDir
 * @param {string} handle
 * @returns {SettingsBackupFile[]}
 */
function listSettingsBackupsSync(backupsDir, handle) {
    let entries;
    try {
        entries = fs.readdirSync(backupsDir, { withFileTypes: true });
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return [];
        }
        throw error;
    }

    const candidates = collectBackupCandidates(entries, handle);
    /** @type {SettingsBackupFile[]} */
    const results = [];
    for (const candidate of candidates) {
        try {
            const stats = fs.statSync(path.join(backupsDir, candidate.name));
            if (stats.isFile()) {
                results.push({ ...candidate, mtimeMs: stats.mtimeMs, size: stats.size });
            }
        } catch {
            // Vanished concurrently
        }
    }
    return results.sort((a, b) => b.mtimeMs - a.mtimeMs || compareSettingsBackupNamesDesc(a.name, b.name));
}

/**
 * Reads a settings backup file, decompressing `.json.gz` transparently.
 * @param {string} filePath
 * @returns {Promise<Buffer>}
 */
export async function readSettingsBackupFile(filePath) {
    const raw = await fs.promises.readFile(filePath);
    return filePath.endsWith('.gz') ? await gunzip(raw) : raw;
}

/**
 * Reads a user's settings snapshot by name, validating ownership and path safety.
 * @param {string} backupsDir
 * @param {string} handle
 * @param {string} snapshotName
 * @returns {Promise<Buffer>}
 */
export async function readSettingsSnapshot(backupsDir, handle, snapshotName) {
    if (!isSettingsSnapshotName(snapshotName, handle)) {
        throw new SettingsBackupInvalidError('Invalid snapshot name');
    }
    const snapshotPath = path.join(backupsDir, snapshotName);
    try {
        return await readSettingsBackupFile(snapshotPath).catch(async error => {
            if (error?.code === 'ENOENT' && !snapshotName.endsWith('.gz')) {
                const converted = await readRecentlyCompressed(snapshotPath, () => readSettingsBackupFile(snapshotPath + '.gz'));
                if (converted) return converted;
            }
            throw error;
        });
    } catch (error) {
        if (error?.code === 'ENOENT') {
            throw new SettingsBackupNotFoundError(`Snapshot not found: ${snapshotName}`);
        }
        if (ZLIB_CORRUPTION_CODES.has(error?.code)) {
            throw new SettingsBackupInvalidError(`Snapshot is corrupted: ${error.message}`);
        }
        throw error;
    }
}

/**
 * Builds a collision-free settings backup filename within the 255-byte filesystem limit.
 * @param {string} handle
 * @param {Set<string>} existingNames
 * @param {boolean} isPreRestore
 * @returns {string}
 */
function createSettingsBackupName(handle, existingNames, isPreRestore) {
    const prefix = getSettingsBackupFilePrefix(handle);
    const segment = isPreRestore ? PRE_RESTORE_SEGMENT : '';
    const baseStem = `${prefix}${segment}${generateTimestamp()}`;
    const { compress } = getSettingsBackupConfig();

    const formatStem = (stem) => {
        const uncompressed = `${stem}.json`;
        return compress && Buffer.byteLength(`${uncompressed}.gz`, 'utf8') <= MAX_FILE_NAME_LENGTH
            ? `${uncompressed}.gz`
            : uncompressed;
    };
    const hasConflict = (stem) => existingNames.has(`${stem}.json`) || existingNames.has(`${stem}.json.gz`);

    if (!hasConflict(baseStem)) {
        return formatStem(baseStem);
    }
    for (let counter = 1; counter < 1000; counter++) {
        const stem = `${baseStem}_${String(counter).padStart(2, '0')}`;
        if (Buffer.byteLength(`${stem}.json`, 'utf8') > MAX_FILE_NAME_LENGTH) {
            break;
        }
        if (!hasConflict(stem)) {
            return formatStem(stem);
        }
    }
    throw new Error(`Too many settings backup collisions in the same second for ${handle}`);
}

/**
 * Atomically writes data to `targetPath` via a random temporary file in the same directory,
 * fsyncing once and verifying read-back bytes before renaming.
 * @param {string} targetPath
 * @param {Buffer} plainData
 * @param {object} [options]
 * @param {boolean} [options.compress]
 * @param {string} [options.tempPrefix]
 * @param {boolean} [options.preserveMode]
 */
async function writeVerifiedAtomicFile(targetPath, plainData, { compress = false, tempPrefix = SETTINGS_TEMP_PREFIX, preserveMode = false } = {}) {
    const directory = path.dirname(targetPath);
    const payload = compress ? await gzip(plainData) : plainData;
    const tempName = crypto.randomBytes(20).toString('hex');
    const tempPath = path.join(directory, `${tempPrefix}${tempName}.${process.pid}.tmp`);

    let existingMode;
    if (preserveMode) {
        const existingStats = await fs.promises.stat(targetPath).catch(() => null);
        if (existingStats) {
            existingMode = existingStats.mode & 0o777;
        }
    }

    let fileHandle;
    try {
        fileHandle = await fs.promises.open(tempPath, 'w', existingMode);
        await fileHandle.writeFile(payload);
        if (existingMode !== undefined) {
            await fileHandle.chmod(existingMode).catch(() => { });
        }
        await fileHandle.sync();
        await fileHandle.close();
        fileHandle = undefined;

        const written = await fs.promises.readFile(tempPath);
        const verified = compress ? await gunzip(written) : written;
        if (!verified.equals(plainData)) {
            throw new Error(`Settings file verification failed: ${path.basename(targetPath)}`);
        }
        await fs.promises.rename(tempPath, targetPath);
    } catch (error) {
        await fileHandle?.close().catch(() => { });
        await fs.promises.rm(tempPath, { force: true }).catch(() => { });
        throw error;
    }
    await syncDirectoryBestEffort(directory);
}

/**
 * Best-effort synchronous directory sync after a rename/unlink during process exit.
 * @param {string} directory
 */
function syncDirectorySyncBestEffort(directory) {
    try {
        syncDirectorySync(directory);
    } catch (error) {
        console.warn('Could not sync backup directory', directory, error?.message ?? error);
    }
}

/**
 * Synchronous atomic write with single fsync and read-back verification (used on process exit).
 * @param {string} targetPath
 * @param {Buffer} plainData
 * @param {object} [options]
 * @param {boolean} [options.compress]
 * @param {string} [options.tempPrefix]
 */
function writeVerifiedAtomicFileSync(targetPath, plainData, { compress = false, tempPrefix = SETTINGS_TEMP_PREFIX } = {}) {
    const directory = path.dirname(targetPath);
    const payload = compress ? zlib.gzipSync(plainData) : plainData;
    const tempName = crypto.randomBytes(20).toString('hex');
    const tempPath = path.join(directory, `${tempPrefix}${tempName}.${process.pid}.tmp`);
    let fd;
    try {
        fd = fs.openSync(tempPath, 'w');
        fs.writeFileSync(fd, payload);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;

        const written = fs.readFileSync(tempPath);
        const verified = compress ? zlib.gunzipSync(written) : written;
        if (!verified.equals(plainData)) {
            throw new Error(`Settings file verification failed: ${path.basename(targetPath)}`);
        }
        fs.renameSync(tempPath, targetPath);
    } catch (error) {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
        }
        try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
        throw error;
    }
    syncDirectorySyncBestEffort(directory);
}

/**
 * Checks whether `dataHash` matches the newest regular backup for `handle`,
 * validating cached mtime and size so external modification invalidates the cache.
 * @param {string} backupsDir
 * @param {string} handle
 * @param {SettingsBackupFile|undefined} newest
 * @param {string} dataHash
 * @returns {Promise<boolean>}
 */
async function isDuplicateOfNewest(backupsDir, handle, newest, dataHash) {
    if (!newest) {
        return false;
    }
    const cacheKey = getUserLockKey(backupsDir, handle);
    let cached = lastSettingsBackups.get(cacheKey);
    if (!cached || cached.name !== newest.name || cached.mtimeMs !== newest.mtimeMs || cached.size !== newest.size) {
        try {
            const contents = await readSettingsBackupFile(path.join(backupsDir, newest.name));
            cached = { name: newest.name, hash: hashBuffer(contents), mtimeMs: newest.mtimeMs, size: newest.size };
            lastSettingsBackups.set(cacheKey, cached);
        } catch {
            lastSettingsBackups.delete(cacheKey);
            return false;
        }
    }
    return cached.hash === dataHash;
}

/**
 * Synchronous variant of `isDuplicateOfNewest` used during process exit.
 * @param {string} backupsDir
 * @param {string} handle
 * @param {SettingsBackupFile|undefined} newest
 * @param {string} dataHash
 * @returns {boolean}
 */
function isDuplicateOfNewestSync(backupsDir, handle, newest, dataHash) {
    if (!newest) {
        return false;
    }
    const cacheKey = getUserLockKey(backupsDir, handle);
    let cached = lastSettingsBackups.get(cacheKey);
    if (!cached || cached.name !== newest.name || cached.mtimeMs !== newest.mtimeMs || cached.size !== newest.size) {
        try {
            const filePath = path.join(backupsDir, newest.name);
            const raw = fs.readFileSync(filePath);
            const contents = filePath.endsWith('.gz') ? zlib.gunzipSync(raw) : raw;
            cached = { name: newest.name, hash: hashBuffer(contents), mtimeMs: newest.mtimeMs, size: newest.size };
            lastSettingsBackups.set(cacheKey, cached);
        } catch {
            lastSettingsBackups.delete(cacheKey);
            return false;
        }
    }
    return cached.hash === dataHash;
}

/**
 * Computes the effective retention limit for a backup class.
 * @param {number} minKeep Minimum number of files to retain (e.g. 1 for pre-restore/manual snapshots)
 * @returns {number}
 */
function getEffectiveBackupLimit(minKeep = 0) {
    const { numberOfBackups } = getSettingsBackupConfig();
    if (!Number.isFinite(numberOfBackups)) {
        return numberOfBackups < 0 ? minKeep : Infinity;
    }
    return Math.max(minKeep, Math.floor(numberOfBackups));
}

/**
 * Prunes standard-format settings backups of a specific class (regular or pre-restore)
 * beyond the effective retention limit, newest first.
 * @param {string} backupsDir
 * @param {string} handle
 * @param {SettingsBackupFile[]} files Sorted newest-first
 * @param {number} [minKeep=0]
 */
async function pruneSettingsBackups(backupsDir, handle, files, minKeep = 0) {
    const limit = getEffectiveBackupLimit(minKeep);
    if (!Number.isFinite(limit)) {
        return;
    }
    const toDelete = files.slice(limit);
    if (toDelete.length === 0) {
        return;
    }
    const cacheKey = getUserLockKey(backupsDir, handle);
    const cachedName = lastSettingsBackups.get(cacheKey)?.name;
    await Promise.all(toDelete.map(file => fs.promises.unlink(path.join(backupsDir, file.name)).catch(error => {
        if (error?.code !== 'ENOENT') {
            console.warn('Could not delete old settings backup', file.name, error.message);
        }
    })));
    if (cachedName && toDelete.some(file => file.name === cachedName)) {
        lastSettingsBackups.delete(cacheKey);
    }
    await syncDirectoryBestEffort(backupsDir);
}

/**
 * Synchronous variant of `pruneSettingsBackups` used during process exit.
 * @param {string} backupsDir
 * @param {string} handle
 * @param {SettingsBackupFile[]} files Sorted newest-first
 * @param {number} [minKeep=0]
 */
function pruneSettingsBackupsSync(backupsDir, handle, files, minKeep = 0) {
    const limit = getEffectiveBackupLimit(minKeep);
    if (!Number.isFinite(limit)) {
        return;
    }
    const toDelete = files.slice(limit);
    if (toDelete.length === 0) {
        return;
    }
    const cacheKey = getUserLockKey(backupsDir, handle);
    const cachedName = lastSettingsBackups.get(cacheKey)?.name;
    for (const file of toDelete) {
        try {
            fs.unlinkSync(path.join(backupsDir, file.name));
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                console.warn('Could not delete old settings backup', file.name, error.message);
            }
        }
    }
    if (cachedName && toDelete.some(file => file.name === cachedName)) {
        lastSettingsBackups.delete(cacheKey);
    }
    syncDirectorySyncBestEffort(backupsDir);
}

/**
 * Internal unlocked implementation of settings backup creation (must be called inside `runForUser`).
 * @param {string} userRoot
 * @param {string} backupsDir
 * @param {string} handle
 * @param {object} [options]
 * @param {boolean} [options.preventDuplicates]
 * @param {boolean} [options.isPreRestore]
 * @returns {Promise<string|null>} Name of created backup file, or null if skipped
 */
async function backupSettingsUnlocked(userRoot, backupsDir, handle, { preventDuplicates = true, isPreRestore = false } = {}) {
    const sourceFile = path.join(userRoot, SETTINGS_FILE);
    let sourceData;
    try {
        sourceData = await fs.promises.readFile(sourceFile);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return null;
        }
        throw error;
    }

    await fs.promises.mkdir(backupsDir, { recursive: true });
    const existing = await listSettingsBackups(backupsDir, handle);
    const sameClass = existing.filter(f => f.isStandardFormat && f.isPreRestore === isPreRestore);
    const minKeep = (isPreRestore || !preventDuplicates) ? 1 : 0;

    // For routine automatic backups when retention is <= 0, prune existing regular backups instead of writing and deleting.
    if (getEffectiveBackupLimit(minKeep) === 0) {
        await pruneSettingsBackups(backupsDir, handle, sameClass, 0);
        lastSettingsBackups.delete(getUserLockKey(backupsDir, handle));
        return null;
    }

    const dataHash = hashBuffer(sourceData);

    if (preventDuplicates && !isPreRestore && await isDuplicateOfNewest(backupsDir, handle, sameClass[0], dataHash)) {
        return null;
    }

    const existingNames = new Set(existing.map(f => f.name));
    const backupName = createSettingsBackupName(handle, existingNames, isPreRestore);
    const backupPath = path.join(backupsDir, backupName);
    const isCompressed = backupName.endsWith('.gz');

    await writeVerifiedAtomicFile(backupPath, sourceData, { compress: isCompressed });

    const stats = await fs.promises.stat(backupPath).catch(() => null);
    if (!isPreRestore) {
        const cacheKey = getUserLockKey(backupsDir, handle);
        if (stats) {
            lastSettingsBackups.set(cacheKey, { name: backupName, hash: dataHash, mtimeMs: stats.mtimeMs, size: stats.size });
        } else {
            lastSettingsBackups.delete(cacheKey);
        }
    }

    const updatedClass = [
        {
            name: backupName,
            mtimeMs: stats?.mtimeMs ?? Date.now(),
            size: stats?.size ?? sourceData.length,
            isCompressed,
            isPreRestore,
            isStandardFormat: true,
        },
        ...sameClass.filter(f => f.name !== backupName),
    ];
    await pruneSettingsBackups(backupsDir, handle, updatedClass, minKeep);
    return backupName;
}

/**
 * Synchronous backup implementation used when the process is exiting (`isExiting === true`).
 * @param {string} userRoot
 * @param {string} backupsDir
 * @param {string} handle
 * @param {object} [options]
 * @param {boolean} [options.preventDuplicates]
 * @returns {string|null}
 */
function backupSettingsSync(userRoot, backupsDir, handle, { preventDuplicates = true } = {}) {
    const sourceFile = path.join(userRoot, SETTINGS_FILE);
    let sourceData;
    try {
        sourceData = fs.readFileSync(sourceFile);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return null;
        }
        throw error;
    }

    fs.mkdirSync(backupsDir, { recursive: true });
    const existing = listSettingsBackupsSync(backupsDir, handle);
    const sameClass = existing.filter(f => f.isStandardFormat && !f.isPreRestore);
    const minKeep = preventDuplicates ? 0 : 1;

    if (getEffectiveBackupLimit(minKeep) === 0) {
        pruneSettingsBackupsSync(backupsDir, handle, sameClass, 0);
        lastSettingsBackups.delete(getUserLockKey(backupsDir, handle));
        return null;
    }

    const dataHash = hashBuffer(sourceData);
    if (preventDuplicates && isDuplicateOfNewestSync(backupsDir, handle, sameClass[0], dataHash)) {
        return null;
    }

    const existingNames = new Set(existing.map(f => f.name));
    const backupName = createSettingsBackupName(handle, existingNames, false);
    const backupPath = path.join(backupsDir, backupName);
    const isCompressed = backupName.endsWith('.gz');

    writeVerifiedAtomicFileSync(backupPath, sourceData, { compress: isCompressed });

    let stats = null;
    try {
        stats = fs.statSync(backupPath);
    } catch {
        // Vanished concurrently
    }
    const cacheKey = getUserLockKey(backupsDir, handle);
    if (stats) {
        lastSettingsBackups.set(cacheKey, { name: backupName, hash: dataHash, mtimeMs: stats.mtimeMs, size: stats.size });
    } else {
        lastSettingsBackups.delete(cacheKey);
    }

    const updatedClass = [
        {
            name: backupName,
            mtimeMs: stats?.mtimeMs ?? Date.now(),
            size: stats?.size ?? sourceData.length,
            isCompressed,
            isPreRestore: false,
            isStandardFormat: true,
        },
        ...sameClass.filter(f => f.name !== backupName),
    ];
    pruneSettingsBackupsSync(backupsDir, handle, updatedClass, minKeep);
    return backupName;
}

/**
 * Atomically writes serialized settings JSON to a user's `settings.json`,
 * serialized with per-user backup and restore operations.
 * @param {string} userRoot User root directory containing `settings.json`
 * @param {string} backupsDir User backups directory (used as lock scope)
 * @param {string} handle User handle
 * @param {string} serializedSettings UTF-8 JSON string to write
 * @returns {Promise<void>}
 */
export function writeUserSettingsFile(userRoot, backupsDir, handle, serializedSettings) {
    return runForUser(backupsDir, handle, async () => {
        const settingsPath = path.join(userRoot, SETTINGS_FILE);
        await writeVerifiedAtomicFile(settingsPath, Buffer.from(serializedSettings, 'utf8'), {
            compress: false,
            tempPrefix: `${SETTINGS_FILE}.`,
            preserveMode: true,
        });
    });
}

/**
 * Asynchronously creates a durable, optionally gzip-compressed backup of a user's `settings.json`.
 * Falls back to synchronous atomic I/O once `setSettingsBackupsExiting()` has been called.
 * @param {string} userRoot User root directory containing `settings.json`
 * @param {string} backupsDir User backups directory
 * @param {string} handle User handle
 * @param {object} [options]
 * @param {boolean} [options.preventDuplicates=true] Skip if identical to the latest regular backup
 * @returns {Promise<string|null>} Created backup filename, or null if skipped
 */
export function backupUserSettingsFile(userRoot, backupsDir, handle, { preventDuplicates = true } = {}) {
    if (!fs.existsSync(userRoot)) {
        return Promise.resolve(null);
    }
    if (isExiting) {
        try {
            return Promise.resolve(backupSettingsSync(userRoot, backupsDir, handle, { preventDuplicates }));
        } catch (error) {
            console.error(`Could not backup settings file for ${handle} during exit`, error);
            return Promise.resolve(null);
        }
    }
    return runForUser(backupsDir, handle, () => backupSettingsUnlocked(userRoot, backupsDir, handle, { preventDuplicates, isPreRestore: false }));
}

/**
 * Validates and atomically restores a settings snapshot to `settings.json`.
 * - Verifies the snapshot decompresses (if `.gz`) and parses as a valid JSON object before touching live settings.
 * - Strips any leading UTF-8 BOM so downstream `JSON.parse` calls succeed.
 * - Captures a protected `pre_restore_` snapshot of the current `settings.json` (if present) before replacing it.
 * - Writes `settings.json` atomically with `fsync`, mode preservation, and read-back verification.
 * @param {string} userRoot
 * @param {string} backupsDir
 * @param {string} handle
 * @param {string} snapshotName
 * @returns {Promise<{ preRestoreName: string|null }>}
 */
export async function restoreSettingsSnapshot(userRoot, backupsDir, handle, snapshotName) {
    return await runForUser(backupsDir, handle, async () => {
        const restoredBytes = await readSettingsSnapshot(backupsDir, handle, snapshotName);
        const text = restoredBytes.toString('utf8');
        if (!Buffer.from(text, 'utf8').equals(restoredBytes)) {
            throw new SettingsBackupInvalidError('Snapshot is not valid UTF-8');
        }
        const normalizedText = text.replace(/^\uFEFF/, '');
        let parsed;
        try {
            parsed = JSON.parse(normalizedText);
        } catch (error) {
            throw new SettingsBackupInvalidError(`Snapshot is not valid JSON: ${error.message}`);
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new SettingsBackupInvalidError('Snapshot must contain a JSON object');
        }

        const bytesToWrite = normalizedText.length === text.length
            ? restoredBytes
            : Buffer.from(normalizedText, 'utf8');

        const preRestoreName = await backupSettingsUnlocked(userRoot, backupsDir, handle, {
            preventDuplicates: false,
            isPreRestore: true,
        });

        const settingsPath = path.join(userRoot, SETTINGS_FILE);
        await writeVerifiedAtomicFile(settingsPath, bytesToWrite, {
            compress: false,
            tempPrefix: `${SETTINGS_FILE}.`,
            preserveMode: true,
        });

        // Clear cached hash so the next autosave checks against the restored state accurately
        lastSettingsBackups.delete(getUserLockKey(backupsDir, handle));
        return { preRestoreName };
    });
}

/**
 * Deletes a settings backup file while synchronized with per-user backup locks and invalidates the dedup cache.
 * @param {string} backupsDir
 * @param {string} handle
 * @param {string} snapshotName
 * @returns {Promise<boolean>} Whether the file existed
 */
export async function deleteSettingsBackup(backupsDir, handle, snapshotName) {
    if (!isSettingsSnapshotName(snapshotName, handle)) {
        return false;
    }
    return await runForUser(backupsDir, handle, async () => {
        const targetPath = path.join(backupsDir, snapshotName);
        try {
            await fs.promises.unlink(targetPath);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return false;
            }
            throw error;
        }
        const cacheKey = getUserLockKey(backupsDir, handle);
        if (lastSettingsBackups.get(cacheKey)?.name === snapshotName) {
            lastSettingsBackups.delete(cacheKey);
        }
        await syncDirectoryBestEffort(backupsDir);
        return true;
    });
}

/**
 * Serialize publication with saves, restores, retention and deletion for this user.
 * @param {string} directory
 * @param {string} handle
 * @param {() => Promise<boolean>} publish
 */
export function publishCompressedSettingsBackup(directory, handle, publish) {
    return runForUser(directory, handle, async () => !isExiting && await publish());
}

/**
 * Deletes leftover temporary files created by settings backups or restores from a previous crashed process.
 * @param {string} directory Directory to scan (backups dir or user root dir)
 * @param {string[]} [names] Existing startup listing
 */
export async function deleteLeftoverSettingsTempFiles(directory, names) {
    if (!fs.existsSync(directory)) {
        return;
    }
    const processStart = Date.now() - process.uptime() * 1000;
    for (const name of names ?? await fs.promises.readdir(directory)) {
        const isSettingsTemp = /^(?:settings_|settings\.json\.)[\da-f]{40}\.\d+\.tmp$/.test(name);
        if (!isSettingsTemp) {
            continue;
        }
        const filePath = path.join(directory, name);
        const stats = await fs.promises.stat(filePath).catch(() => null);
        if (stats?.isFile() && stats.mtimeMs < processStart) {
            await fs.promises.rm(filePath, { force: true }).catch(() => { });
        }
    }
}

/**
 * Waits for all in-flight background settings backup operations to finish.
 * @returns {Promise<void>}
 */
export async function waitForSettingsBackups() {
    while (pendingSettingsBackups.size > 0) {
        await Promise.allSettled([...pendingSettingsBackups.values()]);
    }
}

/**
 * Makes settings backups requested from now on write synchronously, since the process is exiting.
 */
export function setSettingsBackupsExiting() {
    isExiting = true;
}

/**
 * Resets cached config and in-memory state. Only for tests.
 */
export function resetSettingsBackupsForTests() {
    configCache = null;
    isExiting = false;
    lastSettingsBackups.clear();
}
