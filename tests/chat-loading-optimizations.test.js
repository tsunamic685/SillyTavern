import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'false';

let server;
let baseUrl;
let rootDir;
let directories;
/** @type {import('../src/endpoints/chats.js')} */
let chatsModule;

beforeAll(async () => {
    chatsModule = await import('../src/endpoints/chats.js');
    const { router: chatsRouter } = chatsModule;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: 'test-user' }, directories };
        next();
    });
    app.use('/api/chats', chatsRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
    if (server) {
        await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
});

beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-chat-opt-'));
    directories = {
        root: rootDir,
        chats: path.join(rootDir, 'chats'),
        groupChats: path.join(rootDir, 'groupChats'),
        groups: path.join(rootDir, 'groups'),
        backups: path.join(rootDir, 'backups'),
    };
    for (const dir of Object.values(directories)) {
        fs.mkdirSync(dir, { recursive: true });
    }
});

afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(rootDir, { recursive: true, force: true });
});

function writeChatFile(filePath, messages, mtimeMs = null) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const header = JSON.stringify({
        user_name: 'User',
        character_name: 'Alice',
        chat_metadata: { note: 'ok' },
    });
    const lines = [header, ...messages.map((mes, idx) => JSON.stringify({
        name: idx % 2 === 0 ? 'Alice' : 'User',
        is_user: idx % 2 === 1,
        mes,
        send_date: new Date(1_700_000_000_000 + idx * 1000).toISOString(),
    }))];
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
    if (mtimeMs !== null) {
        const date = new Date(mtimeMs);
        fs.utimesSync(filePath, date, date);
    }
}

describe('chat loading backend optimizations', () => {
    test('/api/chats/get and /api/chats/group/get stream valid JSON arrays asynchronously, skip blank lines and refuse corrupted ones', async () => {
        const charChatPath = path.join(directories.chats, 'Alice', 'GoodChat.jsonl');
        fs.mkdirSync(path.dirname(charChatPath), { recursive: true });
        fs.writeFileSync(charChatPath, [
            JSON.stringify({ user_name: 'User', character_name: 'Alice', chat_metadata: {} }),
            '',
            JSON.stringify({ name: 'Alice', is_user: false, mes: 'Hello there!' }),
            '   ',
            JSON.stringify({ name: 'User', is_user: true, mes: 'Hi!' }),
        ].join('\n'), 'utf8');

        const charRes = await fetch(`${baseUrl}/api/chats/get`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar_url: 'Alice.png', file_name: 'GoodChat' }),
        });
        expect(charRes.status).toBe(200);
        const charData = await charRes.json();
        expect(charData).toHaveLength(3);
        expect(charData[1].mes).toBe('Hello there!');
        expect(charData[2].mes).toBe('Hi!');

        // Leaving out the line would lose it at the next save
        const corruptedChatPath = path.join(directories.chats, 'Alice', 'CorruptedChat.jsonl');
        fs.writeFileSync(corruptedChatPath, `${fs.readFileSync(charChatPath, 'utf8')}\n{not valid json`, 'utf8');
        const corruptedRes = await fetch(`${baseUrl}/api/chats/get`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar_url: 'Alice.png', file_name: 'CorruptedChat' }),
        });
        expect(corruptedRes.status).toBe(500);

        const missingRes = await fetch(`${baseUrl}/api/chats/get`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar_url: 'Alice.png', file_name: 'MissingChat' }),
        });
        expect(missingRes.status).toBe(200);
        expect(await missingRes.json()).toEqual([]);

        const groupChatPath = path.join(directories.groupChats, 'GroupChat1.jsonl');
        writeChatFile(groupChatPath, ['Group hello']);
        const groupRes = await fetch(`${baseUrl}/api/chats/group/get`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'GroupChat1' }),
        });
        expect(groupRes.status).toBe(200);
        const groupData = await groupRes.json();
        expect(groupData).toHaveLength(2);
        expect(groupData[1].mes).toBe('Group hello');
    });

    test('/api/chats/rename uses atomic rename and preserves cached summary so next search does not re-read the file', async () => {
        const oldPath = path.join(directories.chats, 'Alice', 'Before.jsonl');
        const newPath = path.join(directories.chats, 'Alice', 'After.jsonl');
        writeChatFile(oldPath, ['UniqueCachedMessage']);

        // Prime chatInfoCache via search
        const firstSearch = await fetch(`${baseUrl}/api/chats/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: '', avatar_url: 'Alice.png' }),
        });
        expect(firstSearch.status).toBe(200);
        expect((await firstSearch.json())[0].file_name).toBe('Before');

        const renameSpy = jest.spyOn(fs.promises, 'rename');
        const renameRes = await fetch(`${baseUrl}/api/chats/rename`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                is_group: false,
                avatar_url: 'Alice.png',
                original_file: 'Before.jsonl',
                renamed_file: 'After.jsonl',
            }),
        });
        expect(renameRes.status).toBe(200);
        expect(await renameRes.json()).toEqual({ ok: true, sanitizedFileName: 'After' });
        expect(renameSpy).toHaveBeenCalledWith(oldPath, newPath);
        expect(fs.existsSync(oldPath)).toBe(false);
        expect(fs.existsSync(newPath)).toBe(true);

        // Next unfiltered search must hit the moved cache entry without opening the renamed file
        const openSpy = jest.spyOn(fs.promises, 'open');
        const secondSearch = await fetch(`${baseUrl}/api/chats/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: '', avatar_url: 'Alice.png' }),
        });
        expect(secondSearch.status).toBe(200);
        const secondResults = await secondSearch.json();
        expect(secondResults).toHaveLength(1);
        expect(secondResults[0].file_name).toBe('After');
        expect(secondResults[0].preview_message).toBe('UniqueCachedMessage');
        expect(openSpy).not.toHaveBeenCalled();
    });

    test('/api/chats/search supports offset pagination, X-Chat-Total-Count, and avoids duplicate stat calls', async () => {
        const baseTime = 1_700_000_000_000;
        for (let i = 0; i < 6; i++) {
            const p = path.join(directories.chats, 'Alice', `Chat-${i}.jsonl`);
            writeChatFile(p, [`Message ${i}`], baseTime + i * 10_000);
        }

        const statSpy = jest.spyOn(fs.promises, 'stat');
        const page1Res = await fetch(`${baseUrl}/api/chats/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: '', avatar_url: 'Alice.png', limit: 3 }),
        });
        expect(page1Res.status).toBe(200);
        expect(page1Res.headers.get('X-Chat-Total-Count')).toBe('6');
        const page1 = await page1Res.json();
        expect(page1.map(c => c.file_name)).toEqual(['Chat-5', 'Chat-4', 'Chat-3']);
        // 6 files statted once each during the initial sweep — NOT twice (6 + 3)
        expect(statSpy).toHaveBeenCalledTimes(6);

        const page2Res = await fetch(`${baseUrl}/api/chats/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: '', avatar_url: 'Alice.png', offset: 3, limit: 3 }),
        });
        expect(page2Res.status).toBe(200);
        expect(page2Res.headers.get('X-Chat-Total-Count')).toBe('6');
        const page2 = await page2Res.json();
        expect(page2.map(c => c.file_name)).toEqual(['Chat-2', 'Chat-1', 'Chat-0']);
    });
});

describe('persistent chatInfoCache on disk', () => {
    const originalDataRoot = global.DATA_ROOT;
    const originalEnvUseDiskCache = process.env.SILLYTAVERN_PERFORMANCE_USEDISKCACHE;

    beforeEach(() => {
        global.DATA_ROOT = rootDir;
        process.env.SILLYTAVERN_PERFORMANCE_USEDISKCACHE = 'true';
        chatsModule.resetChatInfoCacheForTesting();
    });

    afterEach(() => {
        chatsModule.resetChatInfoCacheForTesting();
        global.DATA_ROOT = originalDataRoot;
        if (originalEnvUseDiskCache === undefined) {
            delete process.env.SILLYTAVERN_PERFORMANCE_USEDISKCACHE;
        } else {
            process.env.SILLYTAVERN_PERFORMANCE_USEDISKCACHE = originalEnvUseDiskCache;
        }
    });

    test('persists chat summaries across simulated server restarts without re-reading chat files', async () => {
        const chatPath = path.join(directories.chats, 'Alice', 'Persisted.jsonl');
        fs.mkdirSync(path.dirname(chatPath), { recursive: true });
        fs.writeFileSync(chatPath, [
            JSON.stringify({ user_name: 'User', character_name: 'Alice', chat_metadata: { tags: ['Arc1'], main_chat: 'RootChat' } }),
            JSON.stringify({ name: 'Alice', is_user: false, mes: 'First line', send_date: '2026-01-01T00:00:00.000Z' }),
            JSON.stringify({ name: 'User', is_user: true, mes: 'Persisted last message', send_date: '2026-01-02T00:00:00.000Z' }),
        ].join('\n'), 'utf8');

        // Cold read populates memory + marks disk cache dirty
        const firstInfo = await chatsModule.getChatInfo(chatPath);
        expect(firstInfo.chat_items).toBe(2);
        expect(firstInfo.mes).toBe('Persisted last message');
        expect(firstInfo.tags).toEqual(['Arc1']);
        expect(firstInfo.main_chat).toBe('RootChat');

        await chatsModule.flushChatInfoDiskCache();
        const cacheFile = path.join(rootDir, '_cache', 'chats', 'chat-info-cache.json');
        expect(fs.existsSync(cacheFile)).toBe(true);

        // Simulate a cold server restart (empty memory, unloaded disk cache)
        chatsModule.resetChatInfoCacheForTesting();
        const openSpy = jest.spyOn(fs.promises, 'open');

        const secondInfo = await chatsModule.getChatInfo(chatPath);
        expect(secondInfo.chat_items).toBe(2);
        expect(secondInfo.mes).toBe('Persisted last message');
        expect(secondInfo.tags).toEqual(['Arc1']);
        expect(secondInfo.main_chat).toBe('RootChat');
        expect(openSpy).not.toHaveBeenCalled();
    });

    test('rejects stale persisted summaries if the chat file changed while the server was stopped', async () => {
        const chatPath = path.join(directories.chats, 'Alice', 'EditedOffline.jsonl');
        writeChatFile(chatPath, ['Original message']);

        await chatsModule.getChatInfo(chatPath);
        await chatsModule.flushChatInfoDiskCache();

        // Simulate offline edit + server restart
        writeChatFile(chatPath, ['Original message', 'Edited while offline']);
        chatsModule.resetChatInfoCacheForTesting();

        const refreshed = await chatsModule.getChatInfo(chatPath);
        expect(refreshed.chat_items).toBe(2);
        expect(refreshed.mes).toBe('Edited while offline');
    });

    test('does not let disk hydration resurrect a path invalidated before hydration completes', async () => {
        const chatPath = path.join(directories.chats, 'Alice', 'InvalidatedEarly.jsonl');
        writeChatFile(chatPath, ['Old text']);

        await chatsModule.getChatInfo(chatPath);
        await chatsModule.flushChatInfoDiskCache();

        // Restart, invalidate before first getChatInfo, then verify it re-reads from disk
        chatsModule.resetChatInfoCacheForTesting();
        chatsModule.invalidateChatCache(chatPath);
        const openSpy = jest.spyOn(fs.promises, 'open');

        const info = await chatsModule.getChatInfo(chatPath);
        expect(info.mes).toBe('Old text');
        expect(openSpy).toHaveBeenCalled();
    });

    test('recovers cleanly from a corrupted or wrong-version disk cache file', async () => {
        const cacheFile = path.join(rootDir, '_cache', 'chats', 'chat-info-cache.json');
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, '{broken json', 'utf8');
        jest.spyOn(console, 'warn').mockImplementation(() => {});

        const chatPath = path.join(directories.chats, 'Alice', 'Recover.jsonl');
        writeChatFile(chatPath, ['Recovered fine']);

        const info = await chatsModule.getChatInfo(chatPath);
        expect(info.mes).toBe('Recovered fine');
    });

    test('does not write a disk cache file when performance.useDiskCache is false', async () => {
        process.env.SILLYTAVERN_PERFORMANCE_USEDISKCACHE = 'false';
        chatsModule.resetChatInfoCacheForTesting();

        const chatPath = path.join(directories.chats, 'Alice', 'NoDiskCache.jsonl');
        writeChatFile(chatPath, ['Memory only']);

        await chatsModule.getChatInfo(chatPath);
        await chatsModule.flushChatInfoDiskCache();

        const cacheFile = path.join(rootDir, '_cache', 'chats', 'chat-info-cache.json');
        expect(fs.existsSync(cacheFile)).toBe(false);
    });
});
