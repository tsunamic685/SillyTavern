import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

import bytes from 'bytes';
import sanitize from 'sanitize-filename';

import { MERGED_PREFIX, addMergedBackups, clearMergedIndexCacheForTests, deleteMergedFile, getMergedBackupsPath, isSafeFileName, normalizeCompressionLevel, parseMergedBackupsName, readMergedBackup, readMergedIndex, removeMergedBackups, syncDirectoryBestEffort, syncDirectorySync, syncFile } from './merged-chat-backups.js';
import { generateTimestamp, getConfigValue } from './util.js';

export const CHAT_BACKUPS_PREFIX = 'chat_';
export const PRE_OVERWRITE_PREFIX = 'chat_pre_overwrite_';
export const PRE_TRUNCATE_PREFIX = 'chat_pre_truncate_';

const PROTECTED_PREFIXES = [PRE_OVERWRITE_PREFIX, PRE_TRUNCATE_PREFIX];

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

const SPACED_OUT_RECENT_BACKUPS = 10;
const TOTAL_LIMITS_CHECK_INTERVAL = 60 * 1000;
const MAINTENANCE_START_DELAY = 30 * 1000;
const UNMERGED_RECENT_BACKUPS = 5;
const MERGE_BATCH_SIZE = 5;
const MAX_FILE_NAME_LENGTH = 255;
const TIMESTAMP_AND_EXT_LENGTH = '_YYYYMMDD-HHMMSS.jsonl'.length;
const TRUNCATED_KEY_HASH_LENGTH = 12;
const MIN_TRUNCATION_GUARD_LINES = 10;
const TRUNCATION_DROP_RATIO = 0.5;
const RECENT_DEDUP_WINDOW = 5;
const DEFAULT_COMPRESSION_LEVEL = 6;
const MAX_EXIT_COMPRESSION_LEVEL = 6;

/**
 * Checks whether a backup prefix denotes a protected safety snapshot.
 * @param {string} prefix
 * @returns {boolean}
 */
function isProtectedPrefix(prefix) {
    return PROTECTED_PREFIXES.includes(prefix);
}

/**
 * Checks whether a backup filename denotes a protected safety snapshot.
 * @param {string} fileName
 * @returns {boolean}
 */
export function isProtectedBackupName(fileName) {
    return PROTECTED_PREFIXES.some(prefix => fileName.startsWith(prefix));
}

/**
 * Compares two backup filenames newest-first in a locale-independent way,
 * ordering numeric collision suffixes (`_01`, `_02`, `_100`) numerically after the base name.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareBackupNamesDesc(a, b) {
    const strip = (name) => name.replace(/\.jsonl(\.gz)?$/, '');
    const splitSuffix = (stem) => {
        const match = /^(.+_\d{8}-\d{6})_(\d+)$/.exec(stem);
        return match ? { base: match[1], seq: Number(match[2]) } : { base: stem, seq: 0 };
    };
    const pa = splitSuffix(strip(a));
    const pb = splitSuffix(strip(b));
    if (pa.base !== pb.base) {
        return pb.base < pa.base ? -1 : 1;
    }
    if (pa.seq !== pb.seq) {
        return pb.seq - pa.seq;
    }
    return b < a ? -1 : b > a ? 1 : 0;
}

/**
 * Builds a stable filename key for a chat's backups.
 * Non-ASCII characters are replaced with underscores, so names such as CJK ones
 * would all collapse to the same key and share one backup quota. A short hash of
 * the raw name keeps those keys distinct while ASCII names stay unchanged (#5780).
 * Keys that would exceed the maximum filename length for the given prefix are
 * deterministically hash-truncated so writes and merges never fail with ENAMETOOLONG.
 * @param {string} name The name of the chat.
 * @param {string} [prefix] File name prefix of the backups.
 * @returns {string} Sanitized filename key for the backup files.
 */
export function getBackupKey(name, prefix = CHAT_BACKUPS_PREFIX) {
    const sanitized = sanitize(name).replace(/[^a-z0-9]/gi, '_').toLowerCase();
    let key = sanitized;
    if (/[^\x20-\x7E]/.test(name)) {
        const hash = crypto.createHash('sha256').update(name).digest('hex').slice(0, 8);
        key = `${sanitized}_${hash}`;
    }
    const maxKeyLength = Math.max(TRUNCATED_KEY_HASH_LENGTH + 2, MAX_FILE_NAME_LENGTH - prefix.length - TIMESTAMP_AND_EXT_LENGTH);
    if (key.length > maxKeyLength) {
        // Leave room for `.gz` and a same-second `_01` collision suffix when truncating.
        // Domain-separate non-default prefixes so a truncated protected snapshot key can never collide with a truncated `chat_` key.
        const targetLength = Math.max(TRUNCATED_KEY_HASH_LENGTH + 2, maxKeyLength - '.gz'.length - '_01'.length);
        const hashInput = prefix === CHAT_BACKUPS_PREFIX ? name : `${prefix}\0${name}`;
        const hash = crypto.createHash('sha256').update(hashInput).digest('hex').slice(0, TRUNCATED_KEY_HASH_LENGTH);
        key = `${key.slice(0, targetLength - TRUNCATED_KEY_HASH_LENGTH - 1)}_${hash}`;
    }
    return key;
}

/**
 * Builds a chat lock ID. Prefixes like `chat_pre_overwrite_` + `bob` intentionally share an ID
 * with `chat_` + `pre_overwrite_bob` since they refer to the same files.
 * @param {string} directory
 * @param {string} key
 * @param {string} prefix
 */
function getChatId(directory, key, prefix) {
    return `${path.resolve(directory)}\0${prefix}${key}`;
}

/**
 * Lazy-loaded backup settings (avoids reading config at import time).
 * @typedef {object} ChatBackupSettings
 * @property {number} numberOfBackups
 * @property {number} maxTotalBackups
 * @property {number} maxTotalSize
 * @property {boolean} compress
 * @property {number} compressionLevel
 * @property {boolean} spaceOut
 * @property {boolean} mergeOld
 */

/** @type {ChatBackupSettings|null} */
let settings = null;
/** @type {boolean|null} */
let isEnabled = null;

function isBackupEnabled() {
    isEnabled ??= !!getConfigValue('backups.chat.enabled', true, 'boolean');
    return isEnabled;
}

/** @returns {ChatBackupSettings} */
function getSettings() {
    settings ??= {
        numberOfBackups: Number(getConfigValue('backups.common.numberOfBackups', 50, 'number')),
        maxTotalBackups: Number(getConfigValue('backups.chat.maxTotalBackups', -1, 'number')),
        maxTotalSize: bytes.parse(String(getConfigValue('backups.chat.maxTotalSize', 0))) ?? 0,
        compress: !!getConfigValue('backups.chat.compress', true, 'boolean'),
        compressionLevel: normalizeCompressionLevel(
            getConfigValue('backups.chat.compressionLevel', DEFAULT_COMPRESSION_LEVEL, 'number'),
            DEFAULT_COMPRESSION_LEVEL,
        ),
        spaceOut: !!getConfigValue('backups.chat.spaceOutOldBackups', false, 'boolean'),
        mergeOld: !!getConfigValue('backups.chat.mergeOldBackups', false, 'boolean'),
    };
    return settings;
}

/**
 * A chat backup file.
 * @typedef {object} ChatBackupFile
 * @property {string} name - File name
 * @property {string} key - Backup key of the chat
 * @property {boolean} isCompressed - Whether the backup is compressed with gzip
 * @property {number} mtimeMs - Modification time
 * @property {number} size - File size in bytes. For merged backups, their share of the merged file.
 * @property {import('./merged-chat-backups.js').MergedBackup} [merged] - Merged backup, if it isn't a file
 */

/**
 * Parses the name of a chat backup file.
 * @param {string} fileName File name
 * @param {string} [prefix] File name prefix of the backups
 * @returns {{ key: string, isCompressed: boolean }|null} The backup key and whether it's compressed, or null if it isn't a chat backup
 */
export function parseChatBackupName(fileName, prefix = CHAT_BACKUPS_PREFIX) {
    if (!isSafeFileName(fileName) || !fileName.startsWith(prefix)) {
        return null;
    }
    const match = /^(.+)_\d{8}-\d{6}(?:_\d+)?\.jsonl(\.gz)?$/.exec(fileName.slice(prefix.length));
    return match ? { key: match[1], isCompressed: !!match[2] } : null;
}

/**
 * Lists chat backup files, newest first.
 * @param {string} directory Backups directory
 * @param {object} [options] Options
 * @param {string} [options.key] Only list the backups of the chat with this backup key
 * @param {string} [options.prefix] File name prefix of the backups
 * @param {boolean} [options.includeOtherNames] Also list chat files with the prefix whose names aren't in the current format, such as ones from older versions. Their key is empty.
 * @returns {Promise<ChatBackupFile[]>}
 */
export async function listChatBackups(directory, { key, prefix = CHAT_BACKUPS_PREFIX, includeOtherNames = false } = {}) {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    const candidates = [];
    for (const entry of entries) {
        if (!entry.isFile()) {
            continue;
        }
        const parsed = parseChatBackupName(entry.name, prefix);
        // Backups are matched by their whole key, so that a chat named like the start of another chat's name doesn't share its backups
        if (parsed && (key === undefined || parsed.key === key)) {
            candidates.push({ name: entry.name, ...parsed });
        } else if (!parsed && includeOtherNames && key === undefined && entry.name.startsWith(prefix) && /\.jsonl(\.gz)?$/.test(entry.name)) {
            candidates.push({ name: entry.name, key: '', isCompressed: entry.name.endsWith('.gz') });
        }
    }

    const existingFiles = (await Promise.all(candidates.map(async (candidate) => {
        try {
            const stats = await fs.promises.stat(path.join(directory, candidate.name));
            return { ...candidate, mtimeMs: stats.mtimeMs, size: stats.size };
        } catch {
            // Deleted in the meantime
            return null;
        }
    }))).filter(file => file !== null);

    // Only exclude files that still exist, so a backup unlinked after merging isn't dropped
    const names = new Set(existingFiles.map(file => file.name));
    const mergedEntries = entries
        .map(entry => ({ entry, mergedKey: entry.isFile() ? parseMergedBackupsName(entry.name, prefix) : null }))
        .filter(({ mergedKey }) => mergedKey !== null && (key === undefined || mergedKey === key));
    const merged = (await Promise.all(mergedEntries.map(async ({ entry, mergedKey }) => {
        try {
            const index = await readMergedIndex(path.join(directory, entry.name));
            const size = Math.ceil(index.size / Math.max(index.backups.length, 1));
            // If merging was interrupted, a backup may still exist as a file too
            return index.backups.filter(backup => !names.has(backup.name)).map(backup => ({
                name: backup.name, key: mergedKey, isCompressed: true, mtimeMs: backup.mtimeMs, size, merged: backup,
            }));
        } catch (error) {
            console.warn('Could not read merged chat backups', entry.name, error.message);
            return [];
        }
    }))).flat();

    return [...existingFiles, ...merged].sort((a, b) => b.mtimeMs - a.mtimeMs || compareBackupNamesDesc(a.name, b.name));
}

/**
 * Reads the contents of a chat backup, decompressing it if needed.
 * @param {string} filePath Path to the backup file
 * @returns {Promise<Buffer>}
 */
export async function readChatBackup(filePath) {
    const contents = await fs.promises.readFile(filePath);
    return filePath.endsWith('.gz') ? await gunzip(contents) : contents;
}

/**
 * Reads the contents of a chat backup from its file, or from the merged backups of its chat.
 * @param {string} directory Backups directory
 * @param {string} name Name of the backup
 * @param {string} [prefix] File name prefix of the backups
 * @returns {Promise<Buffer|null>} Contents, or null if the backup doesn't exist
 */
export async function readChatBackupByName(directory, name, prefix = CHAT_BACKUPS_PREFIX) {
    if (!isSafeFileName(name)) {
        return null;
    }
    const filePath = path.join(directory, name);
    try {
        return await readChatBackup(filePath);
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            throw error;
        }
    }
    const parsed = parseChatBackupName(name, prefix);
    return parsed ? await readMergedBackup(getMergedBackupsPath(directory, parsed.key, prefix), name) : null;
}

/**
 * Deletes a file if it exists.
 * @param {string} filePath Path to the file
 * @returns {Promise<boolean>} Whether the file existed
 */
async function unlinkIfExists(filePath) {
    try {
        await fs.promises.unlink(filePath);
        return true;
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
}

/**
 * Deletes a chat backup, wherever it's stored.
 * @param {string} directory Backups directory
 * @param {string} name Name of the backup
 * @param {string} [prefix] File name prefix of the backups
 * @returns {Promise<boolean>} Whether the backup existed
 */
export async function deleteChatBackup(directory, name, prefix = CHAT_BACKUPS_PREFIX) {
    if (!isSafeFileName(name)) {
        return false;
    }
    const filePath = path.join(directory, name);
    const parsed = parseChatBackupName(name, prefix);
    if (!parsed) {
        return await unlinkIfExists(filePath);
    }

    // Not while the backups are being merged, or it would be merged after it was deleted
    return await runForChat(directory, parsed.key, prefix, async () => {
        const deletedFile = await unlinkIfExists(filePath);
        let deletedMerged = false;
        try {
            // If merging was interrupted, it may be there too
            deletedMerged = await deleteMergedChatBackup(directory, name, prefix);
        } catch (error) {
            // The file was deleted, so a damaged merged file doesn't matter
            if (!deletedFile) {
                throw error;
            }
        }
        const isDeleted = deletedFile || deletedMerged;
        if (isDeleted) {
            forgetBackupNames(getChatId(directory, parsed.key, prefix), new Set([name]));
        }
        return isDeleted;
    });
}

/**
 * Deletes an entire merged chat backup file while synchronized with per-chat locks and cache state.
 * @param {string} directory Backups directory
 * @param {string} fileName Name of the merged backup file
 * @param {string} [prefix] File name prefix of the backups
 * @returns {Promise<boolean>} Whether the file existed
 */
export async function deleteMergedChatBackupFile(directory, fileName, prefix = CHAT_BACKUPS_PREFIX) {
    if (!isSafeFileName(fileName)) {
        return false;
    }
    const mergedKey = parseMergedBackupsName(fileName, prefix);
    if (!mergedKey) {
        return false;
    }
    return await runForChat(directory, mergedKey, prefix, async () => {
        const deleted = await deleteMergedFile(path.join(directory, fileName));
        if (deleted) {
            chatBackupStates.delete(getChatId(directory, mergedKey, prefix));
        }
        return deleted;
    });
}

/**
 * Deletes a chat backup from the merged backups of its chat.
 * @param {string} directory Backups directory
 * @param {string} name Name of the backup
 * @param {string} [prefix] File name prefix of the backups
 * @returns {Promise<boolean>} Whether the backup existed
 */
export async function deleteMergedChatBackup(directory, name, prefix = CHAT_BACKUPS_PREFIX) {
    const parsed = parseChatBackupName(name, prefix);
    if (!parsed) {
        return false;
    }
    const mergedPath = getMergedBackupsPath(directory, parsed.key, prefix);
    const deleted = fs.existsSync(mergedPath)
        && await removeMergedBackups(mergedPath, [name], { compressionLevel: getSettings().compressionLevel });
    if (deleted) {
        forgetBackupNames(getChatId(directory, parsed.key, prefix), new Set([name]));
    }
    return deleted;
}

/**
 * Selects the backups of a chat to keep when spacing out old backups: the most recent ones, then the
 * newest backup of each hour for a day, of each day for a month, and of each week before that.
 * @param {ChatBackupFile[]} files Backups of a chat, newest first
 * @param {number} now Current time
 * @returns {ChatBackupFile[]} Backups to keep, newest first
 */
export function selectSpacedOutBackups(files, now) {
    const kept = [];
    const periods = new Set();
    for (const [index, file] of files.entries()) {
        if (index < SPACED_OUT_RECENT_BACKUPS) {
            kept.push(file);
            continue;
        }
        const age = now - file.mtimeMs;
        const period = age < DAY ? `h${Math.floor(file.mtimeMs / HOUR)}`
            : age < 30 * DAY ? `d${Math.floor(file.mtimeMs / DAY)}`
                : `w${Math.floor(file.mtimeMs / WEEK)}`;
        if (!periods.has(period)) {
            periods.add(period);
            kept.push(file);
        }
    }
    return kept;
}

/**
 * Deletes backup files, ignoring ones that are already gone.
 * @param {string} directory Backups directory
 * @param {ChatBackupFile[]} files Backups to delete
 * @param {string} prefix File name prefix of the backups
 */
async function deleteBackups(directory, files, prefix) {
    const compressionLevel = getSettings().compressionLevel;
    const mergedKeys = new Set(files.filter(file => file.merged).map(file => file.key));
    for (const key of mergedKeys) {
        const names = files.filter(file => file.merged && file.key === key).map(file => file.name);
        await removeMergedBackups(getMergedBackupsPath(directory, key, prefix), names, { compressionLevel })
            .catch(error => console.warn('Could not delete merged chat backups', key, error.message));
    }

    await Promise.all(files.filter(file => !file.merged).map(file => fs.promises.unlink(path.join(directory, file.name)).catch((error) => {
        if (error.code !== 'ENOENT') {
            console.warn('Could not delete chat backup', file.name, error);
        }
    })));
}

/**
 * Deletes the backups of a chat that are over its limit.
 * @param {string} directory Backups directory
 * @param {ChatBackupFile[]} files Backups of the chat, newest first
 * @param {string} prefix File name prefix of the backups
 */
async function pruneChatBackups(directory, files, prefix) {
    const { numberOfBackups, spaceOut } = getSettings();
    // Like before, an invalid limit keeps all backups
    if (!Number.isFinite(numberOfBackups)) {
        return;
    }
    let kept = (spaceOut && !isProtectedPrefix(prefix)) ? selectSpacedOutBackups(files, Date.now()) : files;
    kept = kept.slice(0, Math.max(numberOfBackups, 0));
    const keptNames = new Set(kept.map(file => file.name));
    const deleted = files.filter(file => !keptNames.has(file.name));
    // Deleting merged backups rewrites the whole merged file, which takes too long to do it for every new backup
    const deletesMerged = kept.length === 0 || deleted.filter(file => file.merged).length >= MERGE_BATCH_SIZE;
    const toDelete = deletesMerged ? deleted : deleted.filter(file => !file.merged);
    await deleteBackups(directory, toDelete, prefix);
    if (toDelete.length > 0 && files[0]?.key) {
        forgetBackupNames(getChatId(directory, files[0].key, prefix), new Set(toDelete.map(file => file.name)));
    }
}

/** @type {Map<string, number>} When the total limits were last checked, per directory and prefix */
const totalLimitsCheckTimes = new Map();

/**
 * Deletes the oldest of all chat backups that are over the total limits of number and size.
 * Checked at most once a minute, as it needs to look at every backup.
 * @param {string} directory Backups directory
 * @param {string} prefix File name prefix of the backups
 */
async function pruneAllBackups(directory, prefix) {
    // Protected safety snapshots (pre-overwrite / pre-truncate) are bounded per-chat by numberOfBackups
    // and must not be evicted by routine total backup limits.
    if (isProtectedPrefix(prefix)) {
        return;
    }
    const { maxTotalBackups, maxTotalSize } = getSettings();
    const hasCountLimit = Number.isFinite(maxTotalBackups) && maxTotalBackups >= 0;
    const hasSizeLimit = maxTotalSize > 0;
    if (!hasCountLimit && !hasSizeLimit) {
        return;
    }
    const checkKey = getChatId(directory, '', prefix);
    const lastCheck = totalLimitsCheckTimes.get(checkKey) ?? 0;
    if (Date.now() - lastCheck < TOTAL_LIMITS_CHECK_INTERVAL) {
        return;
    }
    totalLimitsCheckTimes.set(checkKey, Date.now());

    const files = (await listChatBackups(directory, { prefix })).filter(file => !isProtectedBackupName(file.name));
    // Keep the newest backups until a limit is reached, and delete all older ones
    let totalSize = 0;
    let keptCount = 0;
    for (const file of files) {
        const fitsCount = !hasCountLimit || keptCount < maxTotalBackups;
        // The newest backup is kept even if it's over the size limit by itself
        const fitsSize = !hasSizeLimit || keptCount === 0 || totalSize + file.size <= maxTotalSize;
        if (!fitsCount || !fitsSize) {
            break;
        }
        keptCount++;
        totalSize += file.size;
    }
    const toDelete = files.slice(keptCount);
    /** @type {Map<string, ChatBackupFile[]>} */
    const byKey = new Map();
    for (const file of toDelete) {
        const group = byKey.get(file.key) ?? [];
        group.push(file);
        byKey.set(file.key, group);
    }
    for (const [chatKey, chatFiles] of byKey) {
        const deleteChatFiles = async () => {
            await deleteBackups(directory, chatFiles, prefix);
            const chatId = getChatId(directory, chatKey, prefix);
            forgetBackupNames(chatId, new Set(chatFiles.map(file => file.name)));
        };
        // Synchronize per chat so pruning doesn't race with merging or deleting that chat's backups
        if (chatKey) {
            await runForChat(directory, chatKey, prefix, deleteChatFiles)
                .catch(error => console.warn('Could not prune chat backups', chatKey, error.message));
        } else {
            await deleteChatFiles();
        }
    }
}

/**
 * @typedef {object} BackupSnapshotState
 * @property {string} name
 * @property {string} hash
 * @property {string|null} identity
 * @property {number} lineCount
 */

/**
 * Recent backups written or observed per chat, to skip duplicate snapshots (including toggling
 * between recent states) and detect sudden truncation accurately.
 * @type {Map<string, { recent: BackupSnapshotState[], active: BackupSnapshotState|null }>}
 */
const chatBackupStates = new Map();

/**
 * Records a written or observed backup snapshot into a chat's recent hash window.
 * @param {string} chatId
 * @param {BackupSnapshotState} entry
 * @param {object} [options]
 * @param {boolean} [options.setActive] Whether to mark this entry as the currently active state
 */
function recordBackupState(chatId, entry, { setActive = true } = {}) {
    const state = chatBackupStates.get(chatId) ?? { recent: [], active: null };
    state.recent = [entry, ...state.recent.filter(item => item.name !== entry.name)].slice(0, RECENT_DEDUP_WINDOW);
    if (setActive || !state.active) {
        state.active = entry;
    }
    chatBackupStates.set(chatId, state);
}

/**
 * Removes deleted backup filenames from a chat's cached deduplication state.
 * @param {string} chatId
 * @param {Set<string>} names
 */
function forgetBackupNames(chatId, names) {
    const state = chatBackupStates.get(chatId);
    if (!state) {
        return;
    }
    state.recent = state.recent.filter(item => !names.has(item.name));
    if (state.active && names.has(state.active.name)) {
        state.active = null;
    }
    if (state.recent.length === 0 && !state.active) {
        chatBackupStates.delete(chatId);
    }
}

/**
 * Computes how many of the newest backups may participate in duplicate suppression.
 * Keeps small retention limits safe from premature eviction while blocking rapid state-toggle duplicates.
 * @param {number} numberOfBackups
 * @returns {number}
 */
function getEffectiveDedupWindow(numberOfBackups) {
    if (!Number.isFinite(numberOfBackups)) {
        return RECENT_DEDUP_WINDOW;
    }
    if (numberOfBackups <= 0) {
        return 1;
    }
    return Math.min(RECENT_DEDUP_WINDOW, Math.max(1, Math.floor(numberOfBackups / 2)));
}

/** @param {string|Buffer} data */
function hashBackup(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Extracts a chat identity token (header integrity slug or create_date) and line count
 * so sudden truncation of the same chat can be distinguished from switching to another chat.
 * @param {string|Buffer} data
 * @returns {{ identity: string|null, lineCount: number }}
 */
function extractChatIdentityAndLines(data) {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : data;
    if (!text) {
        return { identity: null, lineCount: 0 };
    }
    const firstNewline = text.indexOf('\n');
    const firstLine = (firstNewline === -1 ? text : text.slice(0, firstNewline)).replace(/^\uFEFF/, '').replace(/\r$/, '');
    let identity = null;
    if (firstLine) {
        try {
            const header = JSON.parse(firstLine);
            if (typeof header?.chat_metadata?.integrity === 'string' && header.chat_metadata.integrity) {
                identity = `integrity:${header.chat_metadata.integrity}`;
            } else if (header?.create_date !== undefined && header.create_date !== null && String(header.create_date)) {
                identity = `created:${header.create_date}`;
            }
        } catch {
            // Non-JSON or malformed header: skip truncation identity matching
        }
    }
    const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
    if (!trimmed) {
        return { identity, lineCount: 0 };
    }
    let lineCount = 1;
    for (let i = 0; i < trimmed.length; i++) {
        if (trimmed.charCodeAt(i) === 10) {
            lineCount++;
        }
    }
    return { identity, lineCount };
}

/**
 * Loads or retrieves cached metadata for the newest backup of a chat.
 * @param {string} directory
 * @param {string} key
 * @param {ChatBackupFile|undefined} newest
 * @param {string} prefix
 * @returns {Promise<(BackupSnapshotState & { contents?: Buffer })|null>}
 */
async function getNewestBackupState(directory, key, newest, prefix) {
    if (!newest) {
        return null;
    }
    const chatId = getChatId(directory, key, prefix);
    const cached = chatBackupStates.get(chatId)?.recent.find(entry => entry.name === newest.name);
    if (cached) {
        return cached;
    }
    // Not written by this server, or replaced since: read it once
    try {
        // Newest backups are only merged if the newer ones were deleted
        const contents = newest.merged
            ? await readChatBackupByName(directory, newest.name, prefix)
            : await readChatBackup(path.join(directory, newest.name));
        if (!contents) {
            return null;
        }
        const info = extractChatIdentityAndLines(contents);
        const state = { name: newest.name, hash: hashBackup(contents), ...info };
        recordBackupState(chatId, state, { setActive: false });
        return { ...state, contents };
    } catch {
        return null;
    }
}

/**
 * Builds a backup filename, appending a collision suffix (`_01`, `_02`, ...) only when
 * another backup with the same second-resolution timestamp already exists.
 * @param {string} key
 * @param {string} prefix
 * @param {Set<string>|null} [existingNames]
 * @param {(name: string) => boolean} [existsCheck]
 * @returns {string}
 */
function createBackupName(key, prefix, existingNames = null, existsCheck = null) {
    const baseStem = `${prefix}${key}_${generateTimestamp()}`;
    const formatStem = (stem) => {
        const name = `${stem}.jsonl`;
        // Drop .gz if it would exceed MAX_FILE_NAME_LENGTH
        return getSettings().compress && name.length + '.gz'.length <= MAX_FILE_NAME_LENGTH ? `${name}.gz` : name;
    };
    const hasConflict = (stem) => {
        const uncompressed = `${stem}.jsonl`;
        const compressed = `${uncompressed}.gz`;
        if (existingNames && (existingNames.has(uncompressed) || existingNames.has(compressed))) {
            return true;
        }
        if (existsCheck && (existsCheck(uncompressed) || existsCheck(compressed))) {
            return true;
        }
        return false;
    };

    if (!hasConflict(baseStem)) {
        return formatStem(baseStem);
    }
    for (let counter = 1; counter < 1000; counter++) {
        const stem = `${baseStem}_${String(counter).padStart(2, '0')}`;
        if (stem.length + '.jsonl'.length > MAX_FILE_NAME_LENGTH) {
            break;
        }
        if (!hasConflict(stem)) {
            return formatStem(stem);
        }
    }
    return formatStem(baseStem);
}

/**
 * Preserves the previous backup as a protected pre-truncate snapshot if the same chat
 * suddenly loses >=50% of its lines or is wiped completely to 0 lines.
 * @param {object} params
 * @param {string} params.directory
 * @param {string} params.key
 * @param {string} params.prefix
 * @param {string|undefined} params.rawName
 * @param {BackupSnapshotState|null} params.previousState
 * @param {ChatBackupFile|undefined} params.previousFile
 * @param {Buffer|undefined} params.previousContents
 * @param {{ identity: string|null, lineCount: number }} params.newInfo
 */
async function maybeSavePreTruncateBackup({ directory, key, prefix, rawName, previousState, previousFile, previousContents, newInfo }) {
    const isSameChatDrop = Boolean(previousState?.identity && previousState.identity === newInfo.identity
        && newInfo.lineCount <= Math.floor(previousState.lineCount * TRUNCATION_DROP_RATIO));
    const isCompleteWipe = newInfo.lineCount === 0;
    if (prefix !== CHAT_BACKUPS_PREFIX || !previousFile || !previousState
        || previousState.lineCount < MIN_TRUNCATION_GUARD_LINES
        || (!isSameChatDrop && !isCompleteWipe)) {
        return;
    }
    try {
        const prevContents = previousContents ?? (previousFile.merged
            ? await readChatBackupByName(directory, previousFile.name, prefix)
            : await readChatBackup(path.join(directory, previousFile.name)));
        if (prevContents) {
            const truncKey = getBackupKey(rawName ?? key, PRE_TRUNCATE_PREFIX);
            if (getChatId(directory, truncKey, PRE_TRUNCATE_PREFIX) !== getChatId(directory, key, prefix)) {
                await runForChat(directory, truncKey, PRE_TRUNCATE_PREFIX, () => writeChatBackup(directory, truncKey, prevContents, PRE_TRUNCATE_PREFIX));
            }
        }
    } catch (error) {
        console.warn('Could not save pre-truncate chat backup', key, error.message);
    }
}

/**
 * Writes a backup of a chat, skipping it if it's identical to a recent backup in the dedup window,
 * and then deletes the chat's backups that are over the limits.
 * @param {string} directory Backups directory
 * @param {string} key Backup key of the chat
 * @param {string|Buffer} data Serialized chat
 * @param {string} prefix File name prefix of the backups
 * @param {string} [rawName] Original chat name, used to derive a length-safe key for pre-truncate snapshots
 * @returns {Promise<boolean>} Whether a new backup was written
 */
async function writeChatBackup(directory, key, data, prefix, rawName) {
    const files = await listChatBackups(directory, { key, prefix });
    const dataBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const hash = hashBackup(dataBuffer);
    const chatId = getChatId(directory, key, prefix);
    const newestState = await getNewestBackupState(directory, key, files[0], prefix);
    const chatState = chatBackupStates.get(chatId);

    const activeState = chatState?.active ?? null;
    const activeFile = activeState ? files.find(file => file.name === activeState.name) : undefined;
    const previousState = activeState && activeFile ? activeState : newestState;
    const previousFile = activeState && activeFile ? activeFile : files[0];
    const previousContents = previousFile && previousFile.name === newestState?.name ? newestState.contents : undefined;

    /** @type {BackupSnapshotState|null} */
    let matchedDuplicate = null;
    if (newestState?.hash === hash) {
        matchedDuplicate = {
            name: newestState.name,
            hash: newestState.hash,
            identity: newestState.identity,
            lineCount: newestState.lineCount,
        };
    } else {
        const dedupWindow = getEffectiveDedupWindow(getSettings().numberOfBackups);
        if (dedupWindow > 1 && chatState) {
            const recentWindowNames = new Set(files.slice(0, dedupWindow).map(file => file.name));
            matchedDuplicate = chatState.recent.find(entry => entry.hash === hash && recentWindowNames.has(entry.name)) ?? null;
        }
    }

    if (matchedDuplicate) {
        // Fast path: identical consecutive save of the currently active state cannot be a truncation or wipe.
        if (previousState?.hash !== hash) {
            const newInfo = extractChatIdentityAndLines(dataBuffer);
            await maybeSavePreTruncateBackup({
                directory, key, prefix, rawName, previousState, previousFile, previousContents, newInfo,
            });
        }
        if (chatState) {
            chatState.active = matchedDuplicate;
        }
        return false;
    }

    const newInfo = extractChatIdentityAndLines(dataBuffer);
    await maybeSavePreTruncateBackup({
        directory, key, prefix, rawName, previousState, previousFile, previousContents, newInfo,
    });

    const existingNames = new Set(files.map(file => file.name));
    let name = createBackupName(key, prefix, existingNames);
    const isCompressed = name.endsWith('.gz');
    let filePath = path.join(directory, name);
    const contents = isCompressed ? await gzip(dataBuffer, { level: getSettings().compressionLevel }) : dataBuffer;
    // Write to a random temporary file first, flush and verify before renaming so a partial or corrupt backup never replaces history.
    const tempName = crypto.randomBytes(20).toString('hex');
    const tempPrefix = prefix.startsWith(CHAT_BACKUPS_PREFIX) ? CHAT_BACKUPS_PREFIX : prefix;
    const tempPath = path.join(directory, `${tempPrefix}${tempName}.${process.pid}.tmp`);
    try {
        await fs.promises.writeFile(tempPath, contents, { flush: true });
        await syncFile(tempPath);
        const written = await fs.promises.readFile(tempPath);
        const verified = isCompressed ? await gunzip(written) : written;
        if (!verified.equals(dataBuffer)) {
            throw new Error(`Chat backup verification failed: ${name}`);
        }
        // If another writer (e.g. shutdown sync flush) created the same filename while we wrote, avoid clobbering it
        if (!existingNames.has(name) && fs.existsSync(filePath)) {
            const fallback = createBackupName(key, prefix, existingNames, candidate => fs.existsSync(path.join(directory, candidate)));
            if (fallback.endsWith('.gz') === isCompressed) {
                name = fallback;
                filePath = path.join(directory, name);
            }
        }
        await fs.promises.rename(tempPath, filePath);
    } catch (error) {
        await fs.promises.rm(tempPath, { force: true }).catch(() => { });
        throw error;
    }
    await syncDirectoryBestEffort(directory);
    recordBackupState(chatId, { name, hash, ...newInfo });

    const stats = await fs.promises.stat(filePath);
    // A backup written with the same name (only possible on ultra-long legacy keys in the same second) replaces the previous one
    const otherFiles = files.filter(file => file.name !== name);
    await pruneChatBackups(directory, [{ name, key, isCompressed, mtimeMs: stats.mtimeMs, size: stats.size }, ...otherFiles], prefix);

    if (getSettings().mergeOld) {
        await mergeOldChatBackups(directory, key, prefix);
    }
    return true;
}

/**
 * Merges the older backups of a chat into one file. Backups are only deleted after the merged file was verified.
 * @param {string} directory Backups directory
 * @param {string} key Backup key of the chat
 * @param {string} [prefix] File name prefix of the backups
 * @returns {Promise<number>} Number of merged backups
 */
export async function mergeOldChatBackups(directory, key, prefix = CHAT_BACKUPS_PREFIX) {
    const files = (await listChatBackups(directory, { key, prefix })).filter(file => !file.merged).slice(UNMERGED_RECENT_BACKUPS);
    if (files.length < MERGE_BATCH_SIZE) {
        return 0;
    }

    try {
        const contents = [];
        for (const file of files) {
            try {
                contents.push({ name: file.name, mtimeMs: file.mtimeMs, data: await readChatBackup(path.join(directory, file.name)) });
            } catch (error) {
                console.warn('Chat backup can\'t be merged', file.name, error.message);
            }
        }
        if (contents.length === 0) {
            return 0;
        }
        const names = new Set(await addMergedBackups(getMergedBackupsPath(directory, key, prefix), contents, {
            compressionLevel: getSettings().compressionLevel,
        }));
        await deleteBackups(directory, files.filter(file => names.has(file.name)), prefix);
        return names.size;
    } catch (error) {
        // The files are kept
        console.warn('Could not merge chat backups', key, error.message);
        return 0;
    }
}

/**
 * Deletes temporary files that were left behind when the server was killed.
 * @param {string} directory Backups directory
 * @param {string} [prefix] File name prefix of the backups
 */
export async function deleteLeftoverFiles(directory, prefix = CHAT_BACKUPS_PREFIX) {
    if (!fs.existsSync(directory)) {
        return;
    }

    // Newer files may still be in use. Process IDs can't tell, as they are often the same in containers.
    const processStart = Date.now() - process.uptime() * 1000;
    for (const name of await fs.promises.readdir(directory)) {
        const baseName = /^(.+)\.\d+\.tmp$/.exec(name)?.[1];
        if (!baseName) {
            continue;
        }
        const isBackup = parseChatBackupName(baseName, prefix) || parseMergedBackupsName(baseName, prefix) !== null
            || [prefix, MERGED_PREFIX].some(start => baseName.startsWith(start) && /^(?:pre_(?:overwrite|truncate)_)?[\da-f]{40}$/.test(baseName.slice(start.length)));
        const filePath = path.join(directory, name);
        const stats = isBackup ? await fs.promises.stat(filePath).catch(() => null) : null;
        if (stats?.isFile() && stats.mtimeMs < processStart) {
            await fs.promises.rm(filePath, { force: true });
        }
    }
}

/**
 * Merges the older backups of all chats, if it's enabled.
 * @param {string} directory Backups directory
 * @param {string} [prefix] File name prefix of the backups
 * @returns {Promise<number>} Number of merged backups
 */
export async function mergeAllOldChatBackups(directory, prefix = CHAT_BACKUPS_PREFIX) {
    if (!isBackupEnabled() || !getSettings().mergeOld || !fs.existsSync(directory)) {
        return 0;
    }

    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const name of await fs.promises.readdir(directory)) {
        const parsed = parseChatBackupName(name, prefix);
        if (parsed) {
            counts.set(parsed.key, (counts.get(parsed.key) ?? 0) + 1);
        }
    }

    let merged = 0;
    for (const [key, count] of counts) {
        if (isExiting) {
            break;
        }
        if (count >= UNMERGED_RECENT_BACKUPS + MERGE_BATCH_SIZE) {
            merged += await runForChat(directory, key, prefix, () => mergeOldChatBackups(directory, key, prefix)) ?? 0;
        }
    }
    return merged;
}

/**
 * Writes a backup of a chat synchronously, for when the process is exiting.
 * @param {string} directory Backups directory
 * @param {string} key Backup key of the chat
 * @param {string|Buffer} data Serialized chat
 * @param {string} prefix File name prefix of the backups
 */
function writeChatBackupSync(directory, key, data, prefix) {
    const dataBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const hash = hashBackup(dataBuffer);
    const chatId = getChatId(directory, key, prefix);
    const chatState = chatBackupStates.get(chatId);
    if (chatState) {
        const dedupWindow = getEffectiveDedupWindow(getSettings().numberOfBackups);
        const recentCandidates = chatState.recent.slice(0, dedupWindow);
        const candidates = dedupWindow > 1 && chatState.active ? [chatState.active, ...recentCandidates] : recentCandidates;
        const matched = candidates.find(entry => entry.hash === hash && fs.existsSync(path.join(directory, entry.name)));
        if (matched) {
            chatState.active = matched;
            return;
        }
    }
    const name = createBackupName(key, prefix, null, candidate => fs.existsSync(path.join(directory, candidate)));
    const filePath = path.join(directory, name);
    const configuredLevel = getSettings().compressionLevel === zlib.constants.Z_DEFAULT_COMPRESSION
        ? DEFAULT_COMPRESSION_LEVEL
        : getSettings().compressionLevel;
    const exitLevel = Math.min(configuredLevel, MAX_EXIT_COMPRESSION_LEVEL);
    const contents = name.endsWith('.gz') ? zlib.gzipSync(dataBuffer, { level: exitLevel }) : dataBuffer;
    const tempName = crypto.randomBytes(20).toString('hex');
    const tempPrefix = prefix.startsWith(CHAT_BACKUPS_PREFIX) ? CHAT_BACKUPS_PREFIX : prefix;
    const tempPath = path.join(directory, `${tempPrefix}${tempName}.${process.pid}.tmp`);
    let fd = null;
    try {
        fd = fs.openSync(tempPath, 'w');
        fs.writeFileSync(fd, contents);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
        fs.renameSync(tempPath, filePath);
    } catch (error) {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {
                // ignore
            }
        }
        try {
            fs.rmSync(tempPath, { force: true });
        } catch {
            // ignore
        }
        throw error;
    }
    try {
        syncDirectorySync(directory);
    } catch (error) {
        console.warn('Could not sync backup directory', directory, error?.message ?? error);
    }
    recordBackupState(chatId, { name, hash, ...extractChatIdentityAndLines(dataBuffer) });
}

/** @type {Map<string, Promise<any>>} Backups being written, per chat, so that backups of a chat are written one at a time */
const pendingBackups = new Map();
/**
 * Pending coalesced backup writes waiting behind an active per-chat operation.
 * Protected safety snapshots (pre-overwrite / pre-truncate) are never coalesced.
 * @type {Map<string, { name: string, data: string|Buffer, syncGen: number, promise: Promise<void> }>}
 */
const queuedBackups = new Map();
/**
 * Monotonic counter per `(chatId, name)` incremented on synchronous exit writes so even
 * already-detached coalesced entries in `pendingBackups` skip writing stale payloads after a newer sync write.
 * @type {Map<string, number>}
 */
const syncWriteGenerations = new Map();
/** @type {Set<Promise<any>>} Total-limit prune runs in progress */
const pendingPrunes = new Set();
let isExiting = false;

/**
 * Saves a chat to the backups directory. The backup is written in the background.
 * Rapid overlapping non-protected backups for the same chat are coalesced while an
 * earlier write or merge is in flight so only the latest payload is written.
 * @param {string} directory The user's backup directory.
 * @param {string} name The name of the chat.
 * @param {string} data The serialized chat to save.
 * @param {string} [prefix] The file prefix. Typically CHAT_BACKUPS_PREFIX.
 * @returns {Promise<void>|undefined} Resolves when the backup was written
 */
export function backupChat(directory, name, data, prefix = CHAT_BACKUPS_PREFIX) {
    if (!isBackupEnabled()) {
        return;
    }
    if (!fs.existsSync(directory)) {
        console.error(`The chat couldn't be backed up because no directory exists at ${directory}!`);
        return;
    }
    const key = getBackupKey(name, prefix);
    const chatId = getChatId(directory, key, prefix);
    const syncKey = `${chatId}\0${name}`;

    if (isExiting) {
        try {
            writeChatBackupSync(directory, key, data, prefix);
            syncWriteGenerations.set(syncKey, (syncWriteGenerations.get(syncKey) ?? 0) + 1);
            const queued = queuedBackups.get(chatId);
            if (queued && queued.name === name) {
                queued.data = '';
                queuedBackups.delete(chatId);
            }
        } catch (error) {
            console.error(`Could not backup chat for ${name}`, error);
        }
        return;
    }

    const canCoalesce = !isProtectedPrefix(prefix);
    if (canCoalesce) {
        const existingQueued = queuedBackups.get(chatId);
        if (existingQueued && existingQueued.name === name) {
            existingQueued.data = data;
            return existingQueued.promise;
        }
        if (pendingBackups.has(chatId)) {
            const syncGen = syncWriteGenerations.get(syncKey) ?? 0;
            /** @type {{ name: string, data: string|Buffer, syncGen: number, promise: Promise<void> }} */
            const entry = { name, data, syncGen, promise: Promise.resolve() };
            queuedBackups.set(chatId, entry);
            const writePromise = runForChat(directory, key, prefix, () => {
                if (queuedBackups.get(chatId) === entry) {
                    queuedBackups.delete(chatId);
                }
                if ((syncWriteGenerations.get(syncKey) ?? 0) !== entry.syncGen) {
                    entry.data = '';
                    return Promise.resolve(false);
                }
                const latestName = entry.name;
                const latestData = entry.data;
                entry.data = '';
                return writeChatBackup(directory, key, latestData, prefix, latestName)
                    .catch(error => {
                        console.error(`Could not backup chat for ${latestName}`, error);
                        return false;
                    });
            }, { preserveQueued: true });
            const prunePromise = writePromise.then(wroteBackup => wroteBackup ? pruneAllBackups(directory, prefix) : undefined)
                .catch(error => console.error(`Could not prune chat backups in ${directory}`, error))
                .finally(() => pendingPrunes.delete(prunePromise));
            pendingPrunes.add(prunePromise);
            entry.promise = prunePromise;
            return prunePromise;
        }
    }

    const writePromise = runForChat(directory, key, prefix, () => writeChatBackup(directory, key, data, prefix, name)
        .catch(error => {
            console.error(`Could not backup chat for ${name}`, error);
            return false;
        }));
    // Run total-limit pruning after releasing this chat's lock, so it can safely lock each pruned chat
    const prunePromise = writePromise.then(wroteBackup => wroteBackup ? pruneAllBackups(directory, prefix) : undefined)
        .catch(error => console.error(`Could not prune chat backups in ${directory}`, error))
        .finally(() => pendingPrunes.delete(prunePromise));
    pendingPrunes.add(prunePromise);
    return prunePromise;
}

/**
 * Runs a function when no other one is changing the backups of a chat.
 * @template T
 * @param {string} directory Backups directory
 * @param {string} key Backup key of the chat
 * @param {string} prefix File name prefix of the backups
 * @param {() => Promise<T>} run Function that changes the backups
 * @param {object} [options]
 * @param {boolean} [options.preserveQueued] Keep an active coalesced backup slot attached (internal use only)
 * @returns {Promise<T>}
 */
function runForChat(directory, key, prefix, run, { preserveQueued = false } = {}) {
    const pendingKey = getChatId(directory, key, prefix);
    if (!preserveQueued) {
        // Detach any queued coalesced backup so writes requested after a delete/merge/protected op stay ordered after it.
        queuedBackups.delete(pendingKey);
    }
    const previous = pendingBackups.get(pendingKey) ?? Promise.resolve();
    const current = previous
        .catch(() => { })
        .then(run);
    const tracked = current.finally(() => {
        if (pendingBackups.get(pendingKey) === tracked) {
            pendingBackups.delete(pendingKey);
        }
    });
    // Prevent unhandled rejections on the cleanup wrapper while callers observe `current`
    tracked.catch(() => { });
    pendingBackups.set(pendingKey, tracked);
    return current;
}

/**
 * Deletes temporary files that were left behind a while after the server started, and merges the older backups of all
 * chats, if it's enabled.
 * @param {string[]} directories Backups directories
 */
export function scheduleChatBackupMaintenance(directories) {
    if (!isBackupEnabled()) {
        return;
    }
    setTimeout(async () => {
        for (const directory of directories) {
            if (isExiting) {
                break;
            }
            try {
                await deleteLeftoverFiles(directory);
                const merged = await mergeAllOldChatBackups(directory);
                merged > 0 && console.info(`Merged ${merged} chat backups in ${directory}`);
            } catch (error) {
                console.error('Could not clean up or merge chat backups in', directory, error);
            }
        }
    }, MAINTENANCE_START_DELAY).unref();
}

/**
 * Waits until all backups that are being written are done.
 * @returns {Promise<void>}
 */
export async function waitForChatBackups() {
    while (pendingBackups.size > 0 || pendingPrunes.size > 0) {
        await Promise.allSettled([...pendingBackups.values(), ...pendingPrunes]);
    }
}

/**
 * Makes backups that are requested from now on write synchronously, since the process is exiting.
 */
export function setChatBackupsExiting() {
    isExiting = true;
}

/**
 * Resets the cached settings and state. Only for tests.
 */
export function resetChatBackupsForTests() {
    settings = null;
    isEnabled = null;
    isExiting = false;
    chatBackupStates.clear();
    queuedBackups.clear();
    syncWriteGenerations.clear();
    totalLimitsCheckTimes.clear();
    clearMergedIndexCacheForTests();
}
