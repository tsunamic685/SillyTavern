import express from 'express';
import fs, { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import sanitize from 'sanitize-filename';
import { CHAT_BACKUPS_PREFIX, getChatInfo } from './chats.js';
import { deleteMergedChatBackup, listChatBackups, readChatBackupByName } from '../chat-backups.js';
import { formatBytes } from '../util.js';

export const router = express.Router();

/** Number of backup files read at the same time when listing backups */
const LIST_CONCURRENCY = 8;

router.post('/chat/get', async (request, response) => {
    try {
        // The newest backups first. With a limit, only that many are read, starting at the offset.
        let files = await listChatBackups(request.user.directories.backups, { includeOtherNames: true });
        const limit = Number(request.body?.limit);
        if (Number.isSafeInteger(limit) && limit > 0) {
            const offset = Math.max(0, Number(request.body?.offset) || 0);
            files = files.slice(offset, offset + limit);
        }

        /** @type {(import('./chats.js').ChatInfo|null)[]} */
        const backupModels = new Array(files.length).fill(null);
        let nextIndex = 0;
        const readNext = async () => {
            while (nextIndex < files.length) {
                const index = nextIndex++;
                const { name, merged } = files[index];
                if (merged) {
                    const { chat_items, mes, last_mes } = merged;
                    backupModels[index] = { file_id: path.parse(name).name, file_name: name, file_size: formatBytes(files[index].size), chat_items, mes, last_mes };
                    continue;
                }
                try {
                    backupModels[index] = await getChatInfo(path.join(request.user.directories.backups, files[index].name));
                } catch (error) {
                    console.warn('Could not read chat backup', files[index].name, error);
                }
            }
        };
        await Promise.all(Array.from({ length: LIST_CONCURRENCY }, readNext));

        return response.json(backupModels.filter(info => info?.file_name));
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/chat/delete', async (request, response) => {
    try {
        const { name } = request.body;
        const filePath = path.join(request.user.directories.backups, sanitize(name));

        if (!path.parse(filePath).base.startsWith(CHAT_BACKUPS_PREFIX)) {
            console.warn('Attempt to delete non-chat backup file:', name);
            return response.sendStatus(400);
        }

        if (!fs.existsSync(filePath)) {
            const isDeleted = await deleteMergedChatBackup(request.user.directories.backups, path.basename(filePath));
            return response.sendStatus(isDeleted ? 200 : 404);
        }

        await fsPromises.unlink(filePath);
        // If merging was interrupted, it may be there too
        await deleteMergedChatBackup(request.user.directories.backups, path.basename(filePath));
        return response.sendStatus(200);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/chat/download', async (request, response) => {
    try {
        const { name } = request.body;
        const filePath = path.join(request.user.directories.backups, sanitize(name));

        if (!path.parse(filePath).base.startsWith(CHAT_BACKUPS_PREFIX)) {
            console.warn('Attempt to download non-chat backup file:', name);
            return response.sendStatus(400);
        }

        if (!fs.existsSync(filePath)) {
            const contents = await readChatBackupByName(request.user.directories.backups, path.basename(filePath));
            if (!contents) {
                return response.sendStatus(404);
            }
            response.attachment(path.basename(filePath, '.gz'));
            return response.send(contents);
        }

        // Compressed backups are sent decompressed, so they can be viewed and restored like any other chat file
        if (filePath.endsWith('.gz')) {
            response.attachment(path.basename(filePath, '.gz'));
            const fileStream = fs.createReadStream(filePath);
            const gunzipStream = zlib.createGunzip();
            const onError = (/** @type {Error} */ error) => {
                console.error('Could not read chat backup', name, error);
                fileStream.destroy();
                gunzipStream.destroy();
                if (!response.headersSent) {
                    response.sendStatus(500);
                } else {
                    response.destroy();
                }
            };
            fileStream.on('error', onError);
            gunzipStream.on('error', onError);
            return fileStream.pipe(gunzipStream).pipe(response);
        }

        return response.download(filePath);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
