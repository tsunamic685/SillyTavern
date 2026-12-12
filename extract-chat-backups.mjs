#!/usr/bin/env node
/**
 * Extracts compressed and merged chat backups, so that the original SillyTavern can read them.
 * Only needs Node.js, so it can be copied and used without the rest of SillyTavern.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const USAGE = `Extracts compressed and merged chat backups, so that the original SillyTavern can read them.
Stop SillyTavern before running it.

Usage: extract-chat-backups [options] [data directory]

Options:
  --dry-run   Only show what would be done
  --verify    Verify all compressed and merged chat backups without extracting or modifying files
  --keep      Keep the compressed files after extracting them. The original SillyTavern counts
              both files when it deletes old backups, so it would keep fewer of them.
  --yes       Don't ask before extracting
  --help      Show this text

The data directory is "data" in the SillyTavern directory by default.`;

/**
 * @typedef {object} Extracted
 * @property {string} name File name
 * @property {number} mtimeMs Modification time
 * @property {Buffer} data Contents
 */

/**
 * Finds the backups directories of all users.
 * @param {string} dataRoot Data directory, or the directory of a user
 * @returns {string[]}
 */
function findBackupsDirectories(dataRoot) {
    const candidates = [dataRoot, ...fs.readdirSync(dataRoot, { withFileTypes: true }).filter(x => x.isDirectory()).map(x => path.join(dataRoot, x.name))];
    return candidates.map(x => path.join(x, 'backups')).filter(x => fs.existsSync(x) && fs.statSync(x).isDirectory());
}

/**
 * Finds the files that can be extracted or verified.
 * @param {string} directory Backups directory
 * @returns {{ single: string[], merged: string[], corrupt: string[] }}
 */
function findFiles(directory) {
    const files = fs.readdirSync(directory, { withFileTypes: true }).filter(x => x.isFile()).map(x => x.name).sort();
    return {
        single: files.filter(x => /^chat_.+\.jsonl\.gz$/.test(x)),
        merged: files.filter(x => /^merged-chat_.+\.jsonl\.gz$/.test(x)),
        corrupt: files.filter(x => /^corrupt-merged-chat_.+\.jsonl\.gz$/.test(x)),
    };
}

/**
 * Reads the backups in a file. Damaged backups of merged files are skipped.
 * @param {string} filePath Path to the file
 * @param {boolean} isMerged Whether it's a merged file
 * @returns {{ backups: Extracted[], errors: string[] }}
 */
function readBackups(filePath, isMerged) {
    const compressed = fs.readFileSync(filePath);
    if (!isMerged) {
        return { backups: [{ name: path.basename(filePath, '.gz'), mtimeMs: fs.statSync(filePath).mtimeMs, data: zlib.gunzipSync(compressed) }], errors: [] };
    }

    let text;
    /** @type {string[]} */
    const errors = [];
    try {
        text = zlib.gunzipSync(compressed).toString('utf8');
    } catch {
        // Each backup is checked below, so those at the start of an incomplete file can still be extracted
        text = zlib.gunzipSync(compressed, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8');
        errors.push('Gzip stream is truncated or has a damaged trailer');
    }

    const lines = text.split('\n');
    const index = JSON.parse(lines.shift());
    if (index?.version !== 1 || !Array.isArray(index.backups)) {
        throw new Error('Unknown format of merged chat backups');
    }

    /** @type {Extracted[]} */
    const backups = [];
    for (const backup of index.backups) {
        const name = String(backup?.name).replace(/\.gz$/, '');
        if (name.includes('\0') || name.includes('/') || name.includes('\\') || path.basename(name) !== name || !/^chat_.+\.jsonl$/.test(name)) {
            errors.push(`Invalid file name: ${name}`);
            continue;
        }
        if (!Array.isArray(backup?.ranges) || !backup.ranges.every(r => Array.isArray(r) && r.length === 2 && Number.isInteger(r[0]) && Number.isInteger(r[1]) && r[0] >= 0 && r[1] >= r[0])) {
            errors.push(`Backup has invalid ranges: ${name}`);
            continue;
        }
        const chatLines = [];
        for (const [first, last] of backup.ranges) {
            for (let i = first; i <= last && i < lines.length; i++) {
                chatLines.push(lines[i]);
            }
        }
        const data = Buffer.from(chatLines.join('\n'), 'utf8');
        if (crypto.createHash('sha256').update(data).digest('hex') === backup.sha256) {
            backups.push({ name, mtimeMs: Number(backup.mtimeMs), data });
        } else {
            errors.push(`Backup is damaged: ${name}`);
        }
    }
    return { backups, errors };
}

/**
 * Writes a backup. Never replaces another file.
 * @param {string} directory Backups directory
 * @param {Extracted} backup Backup
 * @returns {boolean} Whether a file was written. False if there already was an identical one.
 */
function writeBackup(directory, { name, mtimeMs, data }) {
    const filePath = path.join(directory, name);
    if (fs.existsSync(filePath)) {
        if (fs.readFileSync(filePath).equals(data)) {
            return false;
        }
        throw new Error(`Another file already exists: ${name}`);
    }

    // The name of the backup can be too long for another extension
    const tempName = crypto.createHash('sha1').update(name).digest('hex');
    const tempPath = path.join(directory, `chat_${tempName}.${process.pid}.tmp`);
    try {
        fs.writeFileSync(tempPath, data, { flush: true });
        if (!fs.readFileSync(tempPath).equals(data)) {
            throw new Error(`File was not written correctly: ${name}`);
        }
        if (Number.isFinite(mtimeMs)) {
            fs.utimesSync(tempPath, mtimeMs / 1000, mtimeMs / 1000);
        }
        fs.renameSync(tempPath, filePath);
    } finally {
        fs.rmSync(tempPath, { force: true });
    }
    return true;
}

/**
 * Formats a size.
 * @param {number} bytes Size in bytes
 * @returns {string}
 */
function formatSize(bytes) {
    return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Runs the script.
 * @param {string[]} args Arguments
 * @returns {Promise<number>} Exit code
 */
async function main(args) {
    const options = new Set(args.filter(x => x.startsWith('-')));
    const unknown = [...options].filter(x => !['--dry-run', '--verify', '--keep', '--yes', '--help'].includes(x));
    const paths = args.filter(x => !x.startsWith('-'));
    if (options.has('--help') || unknown.length > 0 || paths.length > 1) {
        unknown.length > 0 && console.error(`Unknown option: ${unknown.join(', ')}\n`);
        console.log(USAGE);
        return options.has('--help') ? 0 : 1;
    }

    const dataRoot = path.resolve(paths[0] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'data'));
    if (!fs.existsSync(dataRoot) || !fs.statSync(dataRoot).isDirectory()) {
        console.error(`Directory not found: ${dataRoot}`);
        return 1;
    }

    const directories = findBackupsDirectories(dataRoot).map(directory => ({ directory, ...findFiles(directory) }));
    const fileCount = directories.reduce((sum, x) => sum + x.single.length + x.merged.length, 0);
    const corruptCount = directories.reduce((sum, x) => sum + x.corrupt.length, 0);
    if (fileCount === 0) {
        console.log(`There are no compressed chat backups in ${dataRoot}`);
        if (options.has('--verify') && corruptCount > 0) {
            for (const { directory, corrupt } of directories) {
                for (const name of corrupt) {
                    console.error(`Quarantined corrupt merged backup: ${path.join(directory, name)}`);
                }
            }
            console.error(`Found ${corruptCount} quarantined corrupt merged backup file(s).`);
            return 1;
        }
        return 0;
    }

    // Check everything before changing anything
    let backupCount = 0;
    let totalSize = 0;
    let unreadable = 0;
    let damaged = 0;
    for (const { directory, single, merged, corrupt } of directories) {
        if (options.has('--verify')) {
            for (const name of corrupt) {
                console.error(`Quarantined corrupt merged backup: ${path.join(directory, name)}`);
            }
        }
        const seenNames = new Set();
        const files = [
            ...single.map(name => ({ name, isMerged: false })),
            ...merged.map(name => ({ name, isMerged: true })),
        ];
        for (const { name, isMerged } of files) {
            try {
                const { backups, errors } = readBackups(path.join(directory, name), isMerged);
                errors.forEach(error => console.error(`Can't be extracted: ${path.join(directory, name)}: ${error}`));
                if (errors.length > 0) {
                    damaged++;
                }
                for (const backup of backups) {
                    if (seenNames.has(backup.name)) {
                        continue;
                    }
                    seenNames.add(backup.name);
                    backupCount++;
                    if (!fs.existsSync(path.join(directory, backup.name))) {
                        totalSize += backup.data.length;
                    }
                }
            } catch (error) {
                unreadable++;
                console.error(`Can't be extracted: ${path.join(directory, name)}: ${error.message}`);
            }
        }
    }

    if (options.has('--verify')) {
        console.log(`Verified ${backupCount} chat backups across ${fileCount - unreadable} readable compressed files in ${dataRoot}.`);
        if (unreadable > 0 || damaged > 0 || corruptCount > 0) {
            console.error(`Issues found: ${unreadable} unreadable file(s), ${damaged} partially damaged merged file(s), ${corruptCount} quarantined corrupt file(s).`);
            return 1;
        }
        return 0;
    }

    const freeSpace = fs.statfsSync(dataRoot);
    const freeBytes = freeSpace.bavail * freeSpace.bsize;
    console.log(`Found ${backupCount} chat backups in ${fileCount - unreadable} compressed files in ${dataRoot}`);
    console.log(`Extracting them needs ${formatSize(totalSize)} (${formatSize(freeBytes)} free).`);
    console.log(options.has('--keep') ? 'The compressed files are kept.' : 'The compressed files are deleted after they were extracted.');
    if (options.has('--dry-run')) {
        return unreadable > 0 || damaged > 0 ? 1 : 0;
    }
    if (totalSize > freeBytes) {
        console.error('There is not enough free space.');
        return 1;
    }
    if (!options.has('--yes')) {
        if (!process.stdin.isTTY) {
            console.error('Use --yes to extract the backups without being asked.');
            return 1;
        }
        const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await prompt.question('Is SillyTavern stopped, and should the backups be extracted? [y/N] ');
        prompt.close();
        if (!/^y(es)?$/i.test(answer.trim())) {
            return 1;
        }
    }

    let written = 0;
    let existing = 0;
    let failures = 0;
    for (const { directory, single, merged } of directories) {
        const files = [
            ...single.map(name => ({ name, isMerged: false })),
            ...merged.map(name => ({ name, isMerged: true })),
        ];
        for (const { name, isMerged } of files) {
            const filePath = path.join(directory, name);
            let hasErrors = true;
            try {
                const { backups, errors } = readBackups(filePath, isMerged);
                for (const backup of backups) {
                    writeBackup(directory, backup) ? written++ : existing++;
                }
                hasErrors = errors.length > 0;
                if (!options.has('--keep') && !hasErrors) {
                    fs.unlinkSync(filePath);
                }
            } catch (error) {
                console.error(`Not extracted completely, and kept: ${filePath}: ${error.message}`);
            }
            if (hasErrors) {
                failures++;
            }
        }
    }

    console.log(`Extracted ${written} chat backups.${existing > 0 ? ` ${existing} were already extracted.` : ''}`);
    failures > 0 && console.error(`${failures} compressed files could not be extracted completely, and were kept.`);
    return failures > 0 ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
