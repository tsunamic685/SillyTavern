import { beforeAll, afterAll, beforeEach, afterEach, describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// The endpoints read these config values at module load. Environment variables take
// precedence over config.yaml, so the modules import without a config file.
process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';

let directories;
let root;
let server;

/**
 * Sends a request to the endpoints.
 * @param {string} url Endpoint
 * @param {object} body Request body
 * @returns {Promise<any>} Response data
 */
async function post(url, body = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return await response.json();
}

/**
 * Writes a chat file.
 * @param {string} filePath Path of the file
 * @param {number} time Modification time in seconds
 */
function writeChat(filePath, time) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, [
        JSON.stringify({ user_name: 'User', character_name: 'Char', chat_metadata: { time } }),
        JSON.stringify({ name: 'Char', is_user: false, mes: `Message ${time}`, send_date: '2026-01-01T00:00:00.000Z' }),
    ].join('\n'));
    fs.utimesSync(filePath, time, time);
}

beforeAll(async () => {
    const chats = await import('../src/endpoints/chats.js');
    const groups = await import('../src/endpoints/groups.js');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'test' }, directories };
        next();
    });
    app.use('/chats', chats.router);
    app.use('/groups', groups.router);
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', () => resolve());
    });
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-recent-chats-'));
    directories = Object.fromEntries(['characters', 'chats', 'groups', 'groupChats'].map(x => [x, path.join(root, x)]));
    Object.values(directories).forEach(x => fs.mkdirSync(x));

    for (const name of ['Alice', 'Bob', 'No chats', 'Not a directory']) {
        fs.writeFileSync(path.join(directories.characters, `${name}.png`), '');
    }
    fs.writeFileSync(path.join(directories.chats, 'Not a directory'), '');
    writeChat(path.join(directories.chats, 'Alice', 'old.jsonl'), 1000);
    writeChat(path.join(directories.chats, 'Alice', 'same.jsonl'), 5000);
    writeChat(path.join(directories.chats, 'Bob', 'same.jsonl'), 4000);
    fs.writeFileSync(path.join(directories.chats, 'Bob', 'note.txt'), '');
    // The character of these chats doesn't exist
    writeChat(path.join(directories.chats, 'Deleted', 'lost.jsonl'), 9000);
    writeChat(path.join(directories.chats, 'temp.jsonl'), 3000);
    writeChat(path.join(directories.groupChats, 'g1.jsonl'), 2000);
    writeChat(path.join(directories.groupChats, 'g2.jsonl'), 6000);
    writeChat(path.join(directories.groupChats, 'other.jsonl'), 9000);
    fs.writeFileSync(path.join(directories.groups, 'group.json'), JSON.stringify({ id: 'group', chats: ['g1', 'missing', 'g2', 'g2x'] }));
    fs.writeFileSync(path.join(directories.groups, 'empty.json'), JSON.stringify({ id: 'empty' }));
    fs.writeFileSync(path.join(directories.groups, 'broken.json'), '{');
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('/chats/recent', () => {
    const summarize = (chats) => chats.map(x => [x.avatar ?? x.group ?? null, x.file_name]);

    test('lists chats of characters, groups and the root by modification time', async () => {
        expect(summarize(await post('/chats/recent'))).toEqual([
            ['group', 'g2.jsonl'],
            ['Alice.png', 'same.jsonl'],
            ['Bob.png', 'same.jsonl'],
            [null, 'temp.jsonl'],
            ['group', 'g1.jsonl'],
            ['Alice.png', 'old.jsonl'],
        ]);
    });

    test('lists pinned chats first, in addition to the maximum', async () => {
        const pinned = [{ file_name: 'old.jsonl', avatar: 'Alice.png' }, { file_name: 'g1.jsonl', group: 'group' }];
        expect(summarize(await post('/chats/recent', { max: 1, pinned }))).toEqual([
            ['group', 'g1.jsonl'],
            ['Alice.png', 'old.jsonl'],
            ['group', 'g2.jsonl'],
        ]);
    });

    test('does not treat chats of other characters with the same name as pinned', async () => {
        const pinned = [{ file_name: 'same.jsonl', avatar: 'Bob.png' }];
        expect(summarize(await post('/chats/recent', { max: 2, pinned }))).toEqual([
            ['Bob.png', 'same.jsonl'],
            ['group', 'g2.jsonl'],
            ['Alice.png', 'same.jsonl'],
        ]);
        // Chats without a character
        expect(summarize(await post('/chats/recent', { max: 1, pinned: [{ file_name: 'temp.jsonl', avatar: '' }] }))).toEqual([
            [null, 'temp.jsonl'],
            ['group', 'g2.jsonl'],
        ]);
    });

    test('includes metadata if requested', async () => {
        const [chat] = await post('/chats/recent', { max: 1, metadata: true });
        expect(chat.chat_metadata).toEqual({ time: 6000 });
        expect(chat.mes).toBe('Message 6000');
    });

    test('lists all of many chats', async () => {
        for (let i = 0; i < 100; i++) {
            writeChat(path.join(directories.chats, 'Bob', `many ${i}.jsonl`), 10_000 + i);
        }
        const chats = await post('/chats/recent');
        expect(chats).toHaveLength(106);
        expect(chats.slice(0, 100).map(x => x.file_name)).toEqual(Array.from({ length: 100 }, (_, i) => `many ${99 - i}.jsonl`));
    });

    test('lists other chats if a directory is missing', async () => {
        fs.rmSync(directories.groups, { recursive: true });
        expect(await post('/chats/recent')).toHaveLength(4);
    });
});

describe('/groups/all', () => {
    test('sums up the chats of each group', async () => {
        const groups = await post('/groups/all');
        const size = (name) => fs.statSync(path.join(directories.groupChats, name)).size;
        const group = groups.find(x => x.id === 'group');
        expect(group.chat_size).toBe(size('g1.jsonl') + size('g2.jsonl'));
        expect(group.date_last_chat).toBe(6000 * 1000);
        expect(groups.find(x => x.id === 'empty')).toMatchObject({ chat_size: 0, date_last_chat: 0 });
        expect(groups).toHaveLength(2);
    });

    test('keeps a group if one of its chats vanishes before stat', async () => {
        const vanishedPath = path.join(directories.groupChats, 'g1.jsonl');
        const origStatSync = fs.statSync;
        const statSpy = jest.spyOn(fs, 'statSync').mockImplementation((target, ...args) => {
            if (target === vanishedPath) {
                const error = new Error('ENOENT');
                /** @type {any} */ (error).code = 'ENOENT';
                throw error;
            }
            return origStatSync(target, ...args);
        });
        try {
            const groups = await post('/groups/all');
            const group = groups.find(x => x.id === 'group');
            expect(group).toBeDefined();
            expect(group.chat_size).toBe(origStatSync(path.join(directories.groupChats, 'g2.jsonl')).size);
        } finally {
            statSpy.mockRestore();
        }
    });
});
