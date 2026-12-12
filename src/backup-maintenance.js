import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';

import { compressBackupFile, isOldBackupCompressionEnabled, recoverBackupCompression } from './backup-compression.js';
import { deleteLeftoverFiles, isChatBackupEnabled, mergeAllOldChatBackups, parseChatBackupName, publishCompressedChatBackup } from './chat-backups.js';
import { normalizeCompressionLevel } from './merged-chat-backups.js';
import { parseSettingsBackupName, publishCompressedSettingsBackup } from './settings-backups.js';
import { getConfigValue } from './util.js';

const START_DELAY = 30_000;
const FILE_INTERVAL = 1000;

/** @typedef {{ directory: string, handle: string }} BackupOwner */

/**
 * Recover interrupted publications before startup retention runs.
 * @param {BackupOwner} owner
 * @param {string[]} names
 * @param {number} [before]
 */
export function recoverOldBackups({ directory, handle }, names, before) {
    return recoverBackupCompression(directory, names, name =>
        Boolean((isChatBackupEnabled() && parseChatBackupName(name)) || parseSettingsBackupName(name, handle)), before);
}

/**
 * One pass per startup. Directory iteration provides backpressure even with tens
 * of thousands of snapshots. No per-file jobs, timers or full-directory rescans.
 * @param {BackupOwner[]} owners
 * @param {AbortSignal} signal
 * @param {number} [before] Server start time in milliseconds
 * @param {number} [interval] Delay between attempts
 */
export async function compressOldBackups(owners, signal, before = performance.timeOrigin, interval = FILE_INTERVAL) {
    if (!isOldBackupCompressionEnabled()) {
        return 0;
    }
    const chats = isChatBackupEnabled();
    const level = normalizeCompressionLevel(getConfigValue('backups.chat.compressionLevel', 6, 'number'), 6);
    let converted = 0;
    let attempted = false;
    const pace = async () => {
        if (attempted && interval > 0) {
            await delay(interval, undefined, { signal, ref: false });
        }
        attempted = true;
    };
    for (const owner of owners) {
        if (signal.aborted) break;
        try {
            const entries = await fs.promises.opendir(owner.directory);
            for await (const entry of entries) {
                if (signal.aborted) break;
                const name = entry.name;
                if (!entry.isFile() || name.endsWith('.gz') || Buffer.byteLength(name) + 3 > 255) continue;
                const chat = chats && parseChatBackupName(name);
                if (!chat && !parseSettingsBackupName(name, owner.handle)) continue;
                const { directory, handle } = owner;
                const commit = publish => chat
                    ? publishCompressedChatBackup(directory, chat.key, name, publish)
                    : publishCompressedSettingsBackup(directory, handle, publish);
                try {
                    const compressionLevel = chat ? level : zlib.constants.Z_DEFAULT_COMPRESSION;
                    if (await compressBackupFile(directory, name, compressionLevel, before, signal, pace, commit)) {
                        converted++;
                        if (converted % 1000 === 0) {
                            console.info(`Compressed ${converted} existing backups so far`);
                        }
                    }
                } catch (error) {
                    if (!signal.aborted && !['ENOENT', 'EEXIST'].includes(error.code)) {
                        console.warn('Could not compress backup', name, error.message);
                    }
                }
            }
        } catch (error) {
            if (!signal.aborted && error.code !== 'ENOENT') {
                console.warn('Could not scan backup directory', owner.directory, error.message);
            }
        }
    }
    return converted;
}

/**
 * Finish cleanup and merging first so we only compress remaining standalone files.
 * @param {BackupOwner[]} owners
 * @param {AbortSignal} signal
 */
export function scheduleBackupMaintenance(owners, signal) {
    setTimeout(async () => {
        if (isChatBackupEnabled()) {
            for (const { directory } of owners) {
                if (signal.aborted) return;
                try {
                    await deleteLeftoverFiles(directory);
                    const merged = await mergeAllOldChatBackups(directory);
                    merged > 0 && console.info(`Merged ${merged} chat backups in ${directory}`);
                } catch (error) {
                    console.error('Could not clean up or merge chat backups in', directory, error);
                }
            }
        }
        const count = await compressOldBackups(owners, signal);
        count > 0 && console.info(`Compressed ${count} existing backups`);
    }, START_DELAY).unref();
}
