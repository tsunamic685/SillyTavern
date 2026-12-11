import { beforeAll, afterAll, describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Use a small search index capacity to test oversized chats and partial capacity behavior
process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';
process.env.SILLYTAVERN_PERFORMANCE_CHATSEARCHINDEXCAPACITY = '10kb';

/** @type {import('../src/endpoints/chats.js')} */
let chats;
let root;

/**
 * Writes a chat file with a single message.
 * @param {string} name Chat name
 * @param {string} mes Message text
 * @returns {string} Path to the file
 */
function writeChat(name, mes) {
    const filePath = path.join(root, `${name}.jsonl`);
    const lines = [
        JSON.stringify({ chat_metadata: {}, user_name: 'User' }),
        JSON.stringify({ name: 'Char', is_user: false, mes, send_date: '2026-01-01T00:00:00.000Z' }),
    ];
    fs.writeFileSync(filePath, lines.join('\n'));
    return filePath;
}

beforeAll(async () => {
    chats = await import('../src/endpoints/chats.js');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-chat-search-index-'));
});

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('Chat search index capacity', () => {
    test('an oversized chat does not disable indexing for smaller chats', async () => {
        const oversized = writeChat('oversized', `alpha ${'x'.repeat(12 * 1024)} omega`);
        const small = writeChat('small', 'hello world from a small chat');
        const query = chats.createSentenceQuery('hello world');
        const missQuery = chats.createSentenceQuery('not present');

        // Prime cached summaries
        await chats.getChatInfo(oversized);
        await chats.getChatInfo(small);

        // Encountering an oversized chat while the index is empty must not mark the index full
        expect((await chats.getChatInfo(oversized, {}, false, query)).match_rank).toBe(0);
        expect((await chats.getChatInfo(small, {}, false, query)).match_rank).toBe(query.maxRank);

        // A non-matching search on `small` should be ruled out by the search index without opening the file
        const openSpy = jest.spyOn(fs.promises, 'open');
        try {
            expect((await chats.getChatInfo(small, {}, false, missQuery)).match_rank).toBe(0);
            expect(openSpy).not.toHaveBeenCalled();
        } finally {
            openSpy.mockRestore();
        }
    });

    test('a medium chat failing to fit still allows smaller chats into remaining free space', async () => {
        const holder = writeChat('holder', `holder ${'a'.repeat(7 * 1024)}`);
        const tooBig = writeChat('too-big', `medium ${'b'.repeat(5 * 1024)}`);
        const tiny = writeChat('tiny', 'tiny needle phrase');
        const searchedFiles = new Set([holder, tooBig, tiny]);
        const query = chats.createSentenceQuery('tiny needle');
        const missQuery = chats.createSentenceQuery('not present');

        await chats.getChatInfo(holder);
        await chats.getChatInfo(tooBig);
        await chats.getChatInfo(tiny);

        // Index `holder` (~7 KB), then fail to fit `tooBig` (~5 KB) into remaining ~3 KB
        await chats.getChatInfo(holder, {}, false, query, { searchedFiles });
        await chats.getChatInfo(tooBig, {}, false, query, { searchedFiles });
        // `tiny` (~200 B) still fits in the remaining ~3 KB free space
        expect((await chats.getChatInfo(tiny, {}, false, query, { searchedFiles })).match_rank).toBe(query.maxRank);

        const openSpy = jest.spyOn(fs.promises, 'open');
        try {
            expect((await chats.getChatInfo(tiny, {}, false, missQuery, { searchedFiles })).match_rank).toBe(0);
            expect(openSpy).not.toHaveBeenCalled();
        } finally {
            openSpy.mockRestore();
        }
    });

    test('minRank rules out lower-ranked indexed chats without opening the file', async () => {
        const noisy = writeChat('noisy', 'She was looking and walking toward the kingdom.');
        const query = chats.createSearchQuery('king');

        await chats.getChatInfo(noisy);
        // Prime index entry (`kingdom` gives rank 2: word start)
        expect((await chats.getChatInfo(noisy, {}, false, query)).match_rank).toBe(2);

        const openSpy = jest.spyOn(fs.promises, 'open');
        try {
            // Once a whole-word match (rank 3) is required, the index rules out `noisy` without disk I/O
            expect((await chats.getChatInfo(noisy, {}, false, query, { minRank: 3 })).match_rank).toBe(0);
            expect(openSpy).not.toHaveBeenCalled();
        } finally {
            openSpy.mockRestore();
        }
    });
});
