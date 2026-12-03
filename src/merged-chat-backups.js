import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

/**
 * Merged chat backups: several backups of a chat in one file, where lines that are the same are only stored once.
 *
 * The file is compressed with gzip. Its first line is a JSON object that lists the backups, and the other lines are the
 * lines of the chats. The contents of a backup are the lines of its ranges, joined with line breaks.
 *
 * The files don't start with the prefix of other chat backups, as the original SillyTavern deletes old files by their prefix.
 */

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

export const MERGED_PREFIX = 'merged-';
const MERGED_EXTENSION = '.jsonl.gz';
const MERGED_VERSION = 1;

/** Maximum number of characters in a merged file. Strings can't be much longer. */
const MAX_MERGED_LENGTH = 256 * 1024 * 1024;

/** Maximum length of the message previews in the list of backups */
const MAX_PREVIEW_LENGTH = 400;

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
 * Gets the path of the merged backups of a chat.
 * @param {string} directory Backups directory
 * @param {string} key Backup key of the chat
 * @param {string} prefix File name prefix of the backups
 * @returns {string}
 */
export function getMergedBackupsPath(directory, key, prefix) {
    return path.join(directory, `${MERGED_PREFIX}${prefix}${key}${MERGED_EXTENSION}`);
}

/**
 * Gets the backup key of a merged file.
 * @param {string} fileName File name
 * @param {string} prefix File name prefix of the backups
 * @returns {string|null} Backup key, or null if it isn't a merged file
 */
export function parseMergedBackupsName(fileName, prefix) {
    const start = `${MERGED_PREFIX}${prefix}`;
    return fileName.startsWith(start) && fileName.endsWith(MERGED_EXTENSION) && fileName.length > start.length + MERGED_EXTENSION.length
        ? fileName.slice(start.length, -MERGED_EXTENSION.length)
        : null;
}

/**
 * Gets a hash of backup contents.
 * @param {Buffer} data Contents
 * @returns {string}
 */
function getHash(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Parses the first line of a merged file.
 * @param {string} line First line
 * @returns {MergedBackup[]} Backups
 */
function parseIndex(line) {
    const index = JSON.parse(line);
    if (index?.version !== MERGED_VERSION || !Array.isArray(index.backups)) {
        throw new Error('Unknown format of merged chat backups');
    }
    const isValid = index.backups.every(backup => typeof backup?.name === 'string'
        && path.basename(backup.name) === backup.name
        && typeof backup.sha256 === 'string'
        && Number.isFinite(backup.mtimeMs)
        && Array.isArray(backup.ranges)
        && backup.ranges.every(range => Array.isArray(range) && range.length === 2 && range.every(x => Number.isSafeInteger(x) && x >= 0)));
    if (!isValid) {
        throw new Error('Invalid list of merged chat backups');
    }
    return index.backups;
}

/**
 * Cached lists of the backups in merged files, valid for as long as the files are unchanged.
 * @type {Map<string, { size: number, mtimeMs: number, backups: MergedBackup[] }>}
 */
const indexCache = new Map();

/**
 * Reads the list of the backups in a merged file. Only decompresses the start of the file.
 * @param {string} filePath Path to the merged file
 * @returns {Promise<{ backups: MergedBackup[], size: number }>} Backups and the size of the file
 */
export async function readMergedIndex(filePath) {
    let stats;
    try {
        stats = await fs.promises.stat(filePath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            indexCache.delete(filePath);
        }
        throw error;
    }
    const cached = indexCache.get(filePath);
    if (cached && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs) {
        return { backups: cached.backups, size: stats.size };
    }

    const line = await new Promise((resolve, reject) => {
        /** @type {Buffer[]} */
        const chunks = [];
        const file = fs.createReadStream(filePath);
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
        stream.on('end', () => fail(new Error('Merged chat backups have no contents')));
        file.pipe(stream);
    });

    const backups = parseIndex(line);
    indexCache.set(filePath, { size: stats.size, mtimeMs: stats.mtimeMs, backups });
    return { backups, size: stats.size };
}

/**
 * Reads a merged file.
 * @param {string} filePath Path to the merged file
 * @returns {Promise<{ backups: MergedBackup[], lines: string[] }>} Backups and chat lines
 */
async function readMergedFile(filePath) {
    const text = (await gunzip(await fs.promises.readFile(filePath))).toString('utf8');
    const lines = text.split('\n');
    const backups = parseIndex(lines.shift() ?? '');
    return { backups, lines };
}

/**
 * Gets the contents of a backup, and checks that they are what was merged.
 * @param {MergedBackup} backup Backup
 * @param {string[]} lines Chat lines of the merged file
 * @returns {Buffer} Contents
 */
function getContents(backup, lines) {
    const result = [];
    for (const [first, last] of backup.ranges) {
        for (let i = first; i <= last; i++) {
            if (i >= lines.length) {
                throw new Error(`Merged chat backup is incomplete: ${backup.name}`);
            }
            result.push(lines[i]);
        }
    }
    const data = Buffer.from(result.join('\n'), 'utf8');
    if (getHash(data) !== backup.sha256) {
        throw new Error(`Merged chat backup is damaged: ${backup.name}`);
    }
    return data;
}

/**
 * Gets information about the chat in a backup, like for chats that are not merged.
 * @param {string[]} lines Lines of the chat
 * @param {number} mtimeMs Modification time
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
 * Creates the contents of a merged file.
 * @param {BackupContents[]} contents Contents of the backups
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
 */
async function writeMergedFile(filePath, contents) {
    // The name of the merged file can be too long for another extension
    const tempName = crypto.createHash('sha1').update(path.basename(filePath)).digest('hex');
    const tempPath = path.join(path.dirname(filePath), `${MERGED_PREFIX}${tempName}.${process.pid}.tmp`);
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

        await fs.promises.rename(tempPath, filePath);
        indexCache.delete(filePath);
    } catch (error) {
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
    const previous = pendingChanges.get(filePath) ?? Promise.resolve();
    const current = previous.catch(() => { }).then(change);
    pendingChanges.set(filePath, current);
    try {
        return await current;
    } finally {
        if (pendingChanges.get(filePath) === current) {
            pendingChanges.delete(filePath);
        }
    }
}

/**
 * Reads all backups of a merged file.
 * @param {string} filePath Path to the merged file
 * @returns {Promise<BackupContents[]>} Backups, or an empty array if the file doesn't exist
 */
async function readAllMerged(filePath) {
    if (!fs.existsSync(filePath)) {
        return [];
    }
    const { backups, lines } = await readMergedFile(filePath);
    return backups.map(backup => ({ name: backup.name, mtimeMs: backup.mtimeMs, data: getContents(backup, lines) }));
}

/**
 * Adds backups to a merged file.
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
        const merged = await readAllMerged(filePath);
        const mergedByName = new Map(merged.map(x => [x.name, x]));
        const added = valid.filter(x => !mergedByName.has(x.name));
        if (added.length > 0) {
            await writeMergedFile(filePath, [...merged, ...added]);
        }
        return valid.filter(x => mergedByName.get(x.name)?.data.equals(x.data) ?? true).map(x => x.name);
    });
}

/**
 * Removes backups from a merged file. Deletes the file if there are none left.
 * @param {string} filePath Path to the merged file
 * @param {string[]} names Names of the backups
 * @returns {Promise<boolean>} Whether any backups were removed
 */
export async function removeMergedBackups(filePath, names) {
    return await runChange(filePath, async () => {
        if (!fs.existsSync(filePath)) {
            return false;
        }
        // Reading the other contents takes longer, and fails if they are damaged
        const { backups } = await readMergedIndex(filePath);
        if (!backups.some(x => names.includes(x.name))) {
            return false;
        }
        const merged = await readAllMerged(filePath);
        const kept = merged.filter(x => !names.includes(x.name));
        if (kept.length > 0) {
            await writeMergedFile(filePath, kept);
        } else {
            await fs.promises.rm(filePath, { force: true });
            indexCache.delete(filePath);
        }
        return true;
    });
}

/**
 * Reads a backup from a merged file.
 * @param {string} filePath Path to the merged file
 * @param {string} name Name of the backup
 * @returns {Promise<Buffer|null>} Contents, or null if the backup isn't in the file
 */
export async function readMergedBackup(filePath, name) {
    if (!fs.existsSync(filePath)) {
        return null;
    }
    const { backups, lines } = await readMergedFile(filePath);
    const backup = backups.find(x => x.name === name);
    return backup ? getContents(backup, lines) : null;
}
