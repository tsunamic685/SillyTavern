import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import zlib from 'node:zlib';
import sanitize from 'sanitize-filename';
import { CHAT_BACKUPS_PREFIX, getChatInfo } from './chats.js';
import { deleteChatBackup, listChatBackups, readChatBackupByName } from '../chat-backups.js';
import { formatBytes } from '../util.js';

export const router = express.Router();

/** Number of backup files read at the same time when listing backups */
const LIST_CONCURRENCY = 8;

/** File name extensions of plain and compressed chat backups */
const CHAT_BACKUP_EXTENSION_REGEX = /\.jsonl(\.gz)?$/;

router.post('/chat/get', async (request, response) => {
    try {
        // The newest backups first. With a limit, only that many are read, starting at the offset.
        const allFiles = await listChatBackups(request.user.directories.backups, { includeOtherNames: true });
        const limit = Number(request.body?.limit);
        const hasLimit = Number.isSafeInteger(limit) && limit > 0;
        const offset = hasLimit ? Math.max(0, Number(request.body?.offset) || 0) : 0;
        let cursor = offset;

        /**
         * Reads metadata for a slice of backup files concurrently.
         * @param {import('../chat-backups.js').ChatBackupFile[]} batch Files to read
         * @returns {Promise<import('./chats.js').ChatInfo[]>}
         */
        const readBatch = async (batch) => {
            /** @type {(import('./chats.js').ChatInfo|null)[]} */
            const results = new Array(batch.length).fill(null);
            let nextIndex = 0;
            const readNext = async () => {
                while (nextIndex < batch.length) {
                    const index = nextIndex++;
                    const { name, merged } = batch[index];
                    if (merged) {
                        const { chat_items, mes, last_mes } = merged;
                        results[index] = { file_id: path.parse(name).name, file_name: name, file_size: formatBytes(batch[index].size), chat_items, mes, last_mes };
                        continue;
                    }
                    try {
                        results[index] = await getChatInfo(path.join(request.user.directories.backups, name));
                    } catch (error) {
                        console.warn('Could not read chat backup', name, error.message);
                        // Listed anyway, so that it can be deleted and clients know that there are more backups after this page
                        results[index] = {
                            file_id: path.parse(name).name, file_name: name, file_size: formatBytes(batch[index].size),
                            chat_items: 0, mes: '[The backup could not be read]', last_mes: batch[index].mtimeMs,
                        };
                    }
                }
            };
            await Promise.all(Array.from({ length: Math.min(LIST_CONCURRENCY, batch.length) }, readNext));
            return results.filter(info => info?.file_name);
        };

        if (!hasLimit) {
            return response.json(await readBatch(allFiles));
        }

        // Refill if any standalone file vanished between listing and reading, so pagination doesn't stop early
        /** @type {import('./chats.js').ChatInfo[]} */
        const backupModels = [];
        while (backupModels.length < limit && cursor < allFiles.length) {
            const needed = limit - backupModels.length;
            const batch = allFiles.slice(cursor, cursor + needed);
            cursor += batch.length;
            backupModels.push(...await readBatch(batch));
        }

        return response.json(backupModels);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/chat/delete', async (request, response) => {
    try {
        const { name } = request.body;
        const filePath = path.join(request.user.directories.backups, sanitize(name));

        // Only ever delete a file that is unambiguously a chat backup:
        // `chat_` prefix AND `.jsonl` extension (`.jsonl.gz` if compressed). This makes it impossible to remove
        // settings snapshots or unrelated files that merely start with the prefix.
        const baseName = path.basename(filePath);
        if (!baseName.startsWith(CHAT_BACKUPS_PREFIX) || !CHAT_BACKUP_EXTENSION_REGEX.test(baseName)) {
            console.warn('Attempt to delete non-chat backup file:', name);
            return response.sendStatus(400);
        }

        const isDeleted = await deleteChatBackup(request.user.directories.backups, path.basename(filePath));
        return response.sendStatus(isDeleted ? 200 : 404);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/chat/download', async (request, response) => {
    try {
        const { name } = request.body;
        const filePath = path.join(request.user.directories.backups, sanitize(name));

        const baseName = path.basename(filePath);
        if (!baseName.startsWith(CHAT_BACKUPS_PREFIX) || !CHAT_BACKUP_EXTENSION_REGEX.test(baseName)) {
            console.warn('Attempt to download non-chat backup file:', name);
            return response.sendStatus(400);
        }

        const sendFromMerged = async () => {
            try {
                const contents = await readChatBackupByName(request.user.directories.backups, path.basename(filePath));
                if (!contents) {
                    return response.sendStatus(404);
                }
                response.attachment(path.basename(filePath, '.gz'));
                return response.send(contents);
            } catch (error) {
                console.error(error);
                if (!response.headersSent) {
                    return response.sendStatus(500);
                }
            }
        };

        if (!fs.existsSync(filePath)) {
            return await sendFromMerged();
        }

        // Compressed backups are sent decompressed, so they can be viewed and restored like any other chat file
        if (filePath.endsWith('.gz')) {
            const gunzipStream = zlib.createGunzip();
            let attachmentSet = false;
            const ensureAttachment = () => {
                if (!attachmentSet && !response.headersSent) {
                    attachmentSet = true;
                    response.attachment(path.basename(filePath, '.gz'));
                }
            };
            gunzipStream.once('data', ensureAttachment);
            gunzipStream.once('end', ensureAttachment);
            pipeline(fs.createReadStream(filePath), gunzipStream, (error) => {
                // The file is also closed if the client is gone
                if (!error || response.destroyed) {
                    return;
                }
                // File may have been merged and unlinked between existsSync and opening the stream
                if (error.code === 'ENOENT' && !response.headersSent) {
                    void sendFromMerged();
                    return;
                }
                console.error('Could not read chat backup', name, error);
                if (!response.headersSent) {
                    response.sendStatus(500);
                } else {
                    response.destroy();
                }
            });
            response.on('close', () => gunzipStream.destroy());
            return gunzipStream.pipe(response);
        }

        return response.download(filePath, (error) => {
            if (!error || response.headersSent || response.destroyed) {
                return;
            }
            if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
                void sendFromMerged();
                return;
            }
            console.error('Could not read chat backup', name, error);
            response.sendStatus(500);
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
