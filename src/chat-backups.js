import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

import bytes from 'bytes';
import sanitize from 'sanitize-filename';

import { generateTimestamp, getConfigValue } from './util.js';

export const CHAT_BACKUPS_PREFIX = 'chat_';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** Number of the most recent backups of a chat that are always kept when spacing out old backups */
const SPACED_OUT_RECENT_BACKUPS = 10;

/** Minimum time between checks of the total limits of all backups, since they need to look at every backup */
const TOTAL_LIMITS_CHECK_INTERVAL = 60 * 1000;

/**
 * Builds a stable filename key for a chat's backups.
 * Non-ASCII characters are replaced with underscores, so names such as CJK ones
 * would all collapse to the same key and share one backup quota. A short hash of
 * the raw name keeps those keys distinct while ASCII names stay unchanged (#5780).
 * @param {string} name The name of the chat.
 * @returns {string} Sanitized filename key for the backup files.
 */
export function getBackupKey(name) {
    const sanitized = sanitize(name).replace(/[^a-z0-9]/gi, '_').toLowerCase();
    if (/[^\x20-\x7E]/.test(name)) {
        const hash = crypto.createHash('sha256').update(name).digest('hex').slice(0, 8);
        return `${sanitized}_${hash}`;
    }
    return sanitized;
}

/**
 * Settings of chat backups. Read on first use, so that importing this module doesn't need the config.
 * @typedef {object} ChatBackupSettings
 * @property {number} numberOfBackups - Maximum number of backups per chat
 * @property {number} maxTotalBackups - Maximum number of all chat backups, or a negative number for no limit
 * @property {number} maxTotalSize - Maximum size of all chat backups in bytes, or 0 for no limit
 * @property {boolean} compress - Whether new backups are compressed
 * @property {boolean} spaceOut - Whether older backups are spaced out over time
 */

/** @type {ChatBackupSettings|null} */
let settings = null;
/** @type {boolean|null} */
let isEnabled = null;

/**
 * Checks whether chat backups are enabled.
 * @returns {boolean}
 */
function isBackupEnabled() {
    isEnabled ??= !!getConfigValue('backups.chat.enabled', true, 'boolean');
    return isEnabled;
}

/**
 * Gets the settings of chat backups.
 * @returns {ChatBackupSettings}
 */
function getSettings() {
    settings ??= {
        numberOfBackups: Number(getConfigValue('backups.common.numberOfBackups', 50, 'number')),
        maxTotalBackups: Number(getConfigValue('backups.chat.maxTotalBackups', -1, 'number')),
        maxTotalSize: bytes.parse(String(getConfigValue('backups.chat.maxTotalSize', 0))) ?? 0,
        compress: !!getConfigValue('backups.chat.compress', true, 'boolean'),
        spaceOut: !!getConfigValue('backups.chat.spaceOutOldBackups', false, 'boolean'),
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
 * @property {number} size - File size in bytes
 */

/**
 * Parses the name of a chat backup file.
 * @param {string} fileName File name
 * @param {string} [prefix] File name prefix of the backups
 * @returns {{ key: string, isCompressed: boolean }|null} The backup key and whether it's compressed, or null if it isn't a chat backup
 */
export function parseChatBackupName(fileName, prefix = CHAT_BACKUPS_PREFIX) {
    if (!fileName.startsWith(prefix)) {
        return null;
    }
    const match = /^(.+)_\d{8}-\d{6}\.jsonl(\.gz)?$/.exec(fileName.slice(prefix.length));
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

    const files = await Promise.all(candidates.map(async (candidate) => {
        try {
            const stats = await fs.promises.stat(path.join(directory, candidate.name));
            return { ...candidate, mtimeMs: stats.mtimeMs, size: stats.size };
        } catch {
            // Deleted in the meantime
            return null;
        }
    }));

    return files.filter(file => file !== null).sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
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
 */
async function deleteBackups(directory, files) {
    await Promise.all(files.map(file => fs.promises.unlink(path.join(directory, file.name)).catch((error) => {
        if (error.code !== 'ENOENT') {
            console.warn('Could not delete chat backup', file.name, error);
        }
    })));
}

/**
 * Deletes the backups of a chat that are over its limit.
 * @param {string} directory Backups directory
 * @param {ChatBackupFile[]} files Backups of the chat, newest first
 */
async function pruneChatBackups(directory, files) {
    const { numberOfBackups, spaceOut } = getSettings();
    // Like before, an invalid limit keeps all backups
    if (!Number.isFinite(numberOfBackups)) {
        return;
    }
    let kept = spaceOut ? selectSpacedOutBackups(files, Date.now()) : files;
    kept = kept.slice(0, Math.max(numberOfBackups, 0));
    const keptNames = new Set(kept.map(file => file.name));
    await deleteBackups(directory, files.filter(file => !keptNames.has(file.name)));
}

/** @type {Map<string, number>} When the total limits were last checked, per directory */
const totalLimitsCheckTimes = new Map();

/**
 * Deletes the oldest of all chat backups that are over the total limits of number and size.
 * Checked at most once a minute, as it needs to look at every backup.
 * @param {string} directory Backups directory
 * @param {string} prefix File name prefix of the backups
 */
async function pruneAllBackups(directory, prefix) {
    const { maxTotalBackups, maxTotalSize } = getSettings();
    const hasCountLimit = Number.isFinite(maxTotalBackups) && maxTotalBackups >= 0;
    const hasSizeLimit = maxTotalSize > 0;
    if (!hasCountLimit && !hasSizeLimit) {
        return;
    }
    const lastCheck = totalLimitsCheckTimes.get(directory) ?? 0;
    if (Date.now() - lastCheck < TOTAL_LIMITS_CHECK_INTERVAL) {
        return;
    }
    totalLimitsCheckTimes.set(directory, Date.now());

    const files = await listChatBackups(directory, { prefix });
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
    await deleteBackups(directory, files.slice(keptCount));
}

/**
 * The last backup written for a chat, to skip writing identical backups.
 * @type {Map<string, { name: string, hash: string }>}
 */
const lastBackups = new Map();

/**
 * Gets a hash of backup contents.
 * @param {string|Buffer} data Backup contents
 * @returns {string}
 */
function hashBackup(data) {
    return crypto.createHash('sha1').update(data).digest('hex');
}

/**
 * Checks whether the newest backup of a chat has the given contents.
 * @param {string} directory Backups directory
 * @param {string} key Backup key of the chat
 * @param {ChatBackupFile|undefined} newest Newest backup of the chat
 * @param {string} hash Hash of the contents
 * @returns {Promise<boolean>}
 */
async function isSameAsNewestBackup(directory, key, newest, hash) {
    if (!newest) {
        return false;
    }
    const lastBackupKey = `${directory}\0${key}`;
    let last = lastBackups.get(lastBackupKey);
    if (last?.name !== newest.name) {
        // Not written by this server, or replaced since: read it once
        try {
            last = { name: newest.name, hash: hashBackup(await readChatBackup(path.join(directory, newest.name))) };
            lastBackups.set(lastBackupKey, last);
        } catch {
            return false;
        }
    }
    return last.hash === hash;
}

/**
 * Writes a backup of a chat, skipping it if it's identical to the chat's newest backup,
 * and then deletes the chat's backups that are over the limits.
 * @param {string} directory Backups directory
 * @param {string} key Backup key of the chat
 * @param {string} data Serialized chat
 * @param {string} prefix File name prefix of the backups
 */
async function writeChatBackup(directory, key, data, prefix) {
    const { compress } = getSettings();
    const files = await listChatBackups(directory, { key, prefix });
    const hash = hashBackup(data);
    if (await isSameAsNewestBackup(directory, key, files[0], hash)) {
        return;
    }

    const name = `${prefix}${key}_${generateTimestamp()}.jsonl${compress ? '.gz' : ''}`;
    const filePath = path.join(directory, name);
    const contents = compress ? await gzip(data) : data;
    // Write to a temporary file first, so that a partial backup is never left behind
    const tempPath = `${filePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(tempPath, contents);
    await fs.promises.rename(tempPath, filePath);
    lastBackups.set(`${directory}\0${key}`, { name, hash });

    const stats = await fs.promises.stat(filePath);
    // A backup written in the same second replaces the previous one of the same name
    const otherFiles = files.filter(file => file.name !== name);
    await pruneChatBackups(directory, [{ name, key, isCompressed: compress, mtimeMs: stats.mtimeMs, size: stats.size }, ...otherFiles]);
    await pruneAllBackups(directory, prefix);
}

/**
 * Writes a backup of a chat synchronously, for when the process is exiting.
 * @param {string} directory Backups directory
 * @param {string} key Backup key of the chat
 * @param {string} data Serialized chat
 * @param {string} prefix File name prefix of the backups
 */
function writeChatBackupSync(directory, key, data, prefix) {
    const last = lastBackups.get(`${directory}\0${key}`);
    if (last && last.hash === hashBackup(data)) {
        return;
    }
    const { compress } = getSettings();
    const filePath = path.join(directory, `${prefix}${key}_${generateTimestamp()}.jsonl${compress ? '.gz' : ''}`);
    fs.writeFileSync(filePath, compress ? zlib.gzipSync(data) : data);
}

/** @type {Map<string, Promise<void>>} Backups being written, per chat, so that backups of a chat are written one at a time */
const pendingBackups = new Map();
let isExiting = false;

/**
 * Saves a chat to the backups directory. The backup is written in the background.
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
    const key = getBackupKey(name);

    if (isExiting) {
        try {
            writeChatBackupSync(directory, key, data, prefix);
        } catch (error) {
            console.error(`Could not backup chat for ${name}`, error);
        }
        return;
    }

    const pendingKey = `${directory}\0${key}`;
    const previous = pendingBackups.get(pendingKey) ?? Promise.resolve();
    const backup = previous
        .then(() => writeChatBackup(directory, key, data, prefix))
        .catch(error => console.error(`Could not backup chat for ${name}`, error))
        .finally(() => {
            if (pendingBackups.get(pendingKey) === backup) {
                pendingBackups.delete(pendingKey);
            }
        });
    pendingBackups.set(pendingKey, backup);
    return backup;
}

/**
 * Waits until all backups that are being written are done.
 * @returns {Promise<void>}
 */
export async function waitForChatBackups() {
    while (pendingBackups.size > 0) {
        await Promise.all(pendingBackups.values());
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
    lastBackups.clear();
    totalLimitsCheckTimes.clear();
}
