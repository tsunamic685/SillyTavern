import { beforeEach, afterAll, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '50';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_COMPRESS = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_COMPRESSIONLEVEL = '6';
process.env.SILLYTAVERN_BACKUPS_CHAT_SPACEOUTOLDBACKUPS = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MERGEOLDBACKUPS = 'true';
process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '50';

const backups = await import('../src/chat-backups.js');
const { trySaveChat } = await import('../src/endpoints/chats.js');

const PREFIX = 'chat_pre_overwrite_';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-overwrite-'));
const directory = path.join(root, 'backups');
const chatFile = path.join(root, 'chat.jsonl');
const files = () => fs.readdirSync(directory).sort();

beforeEach(() => {
    backups.resetChatBackupsForTests();
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
});

afterAll(async () => {
    await backups.waitForChatBackups();
    fs.rmSync(root, { recursive: true, force: true });
});

describe('backups before a chat is overwritten', () => {
    test('are complete when the chat was saved, and separate from others', async () => {
        fs.writeFileSync(chatFile, '{"user_name":"old"}');
        await trySaveChat([{ user_name: 'new' }], chatFile, true, 'user', 'Bob', directory);
        const snapshots = files().filter(x => x.startsWith(PREFIX));
        expect(snapshots).toHaveLength(1);
        expect(zlib.gunzipSync(fs.readFileSync(path.join(directory, snapshots[0]))).toString()).toBe('{"user_name":"old"}');
        expect(fs.readFileSync(chatFile, 'utf8')).toBe('{"user_name":"new"}');
        await new Promise(resolve => setTimeout(resolve, 200));
        await backups.waitForChatBackups();
        expect(await backups.listChatBackups(directory, { key: 'bob' })).toHaveLength(1);
        expect(await backups.listChatBackups(directory)).toHaveLength(2);
    });

    test('are not made for other saves', async () => {
        fs.writeFileSync(chatFile, '{"user_name":"old"}');
        await trySaveChat([{ user_name: 'new' }], chatFile, false, 'user', 'Bob2', directory);
        await new Promise(resolve => setTimeout(resolve, 200));
        await backups.waitForChatBackups();
        expect(files().filter(x => x.startsWith(PREFIX))).toEqual([]);
    });

    test('can be deleted with the default prefix while they are being merged', async () => {
        for (let i = 0; i < 20; i++) {
            const name = `${PREFIX}bob_202601${String(1 + i).padStart(2, '0')}-000000.jsonl.gz`;
            fs.writeFileSync(path.join(directory, name), zlib.gzipSync(`line\n${i}`));
            fs.utimesSync(path.join(directory, name), 1767225600 + i, 1767225600 + i);
        }
        const deleted = (await backups.listChatBackups(directory)).map(x => x.name).slice(-10);
        const backup = backups.backupChat(directory, 'bob', 'new', PREFIX);
        // Wait until the backups to merge were read, but the merged file isn't complete
        while (!files().some(x => x.startsWith('merged-') && x.endsWith('.tmp'))) {
            await new Promise(resolve => setImmediate(resolve));
        }
        await Promise.all([backup, ...deleted.map(name => backups.deleteChatBackup(directory, name))]);
        const remaining = (await backups.listChatBackups(directory)).map(x => x.name);
        expect(remaining.filter(name => deleted.includes(name))).toEqual([]);
        expect(remaining).toHaveLength(11);
        expect(files().some(x => x.startsWith('merged-chat_pre_overwrite_bob'))).toBe(true);
    });
});
