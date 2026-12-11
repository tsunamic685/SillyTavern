import { beforeAll, afterAll, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

// The endpoints read these config values at module load. Environment variables take
// precedence over config.yaml, so the modules import without a config file.
process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';
// Without the index, the start of a large chat is searched before the rest is read
process.env.SILLYTAVERN_PERFORMANCE_CHATSEARCHINDEXCAPACITY = '0';

/** @type {import('../src/endpoints/chats.js')} */
let chats;
let root;

/** Long message without any words of the query, so that a chat is larger than the start that is searched first */
const FILLER = 'Lorem ipsum dolor sit amet. '.repeat(40);

/**
 * Serializes a chat.
 * @param {string[]} messages Message texts
 * @returns {string}
 */
function serialize(messages) {
    return [
        { chat_metadata: {}, user_name: 'User', mes: 'She walked in the header' },
        ...messages.map(mes => ({ name: 'Char', is_user: false, mes, send_date: '2026-01-01T00:00:00.000Z' })),
    ].map(x => JSON.stringify(x)).join('\n');
}

beforeAll(async () => {
    chats = await import('../src/endpoints/chats.js');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-chat-search-large-'));
});

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('Ranks of large and compressed chats', () => {
    const fillers = Array.from({ length: 600 }, () => FILLER);

    /**
     * Writes a chat, plain and compressed, and reads its rank in every way.
     * @param {string} name Chat name
     * @param {string[]} messages Message texts
     * @returns {Promise<{ size: number, ranks: number[], matches: boolean[] }>} File size, and the ranks and matches found
     */
    async function readRanks(name, messages) {
        const contents = serialize(messages);
        const filePath = path.join(root, `${name}.jsonl`);
        const compressedPath = path.join(root, `${name}.jsonl.gz`);
        fs.writeFileSync(filePath, contents);
        fs.writeFileSync(compressedPath, zlib.gzipSync(contents));
        const query = chats.createSentenceQuery('she walked');

        // The first read creates the summary, later ones search the start of the file first.
        // With the metadata, and for compressed files, the chat is read line by line.
        const ranks = [];
        const matches = [];
        for (const [file, withMetadata] of [[filePath, false], [filePath, false], [filePath, true], [compressedPath, false], [compressedPath, false]]) {
            const info = await chats.getChatInfo(file, {}, withMetadata, query);
            ranks.push(info.match_rank);
            matches.push(info.match);
        }
        return { size: contents.length, ranks, matches };
    }

    test('the sentence after the start that is searched first', async () => {
        // A message with all words comes first
        const { size, ranks, matches } = await readRanks('after', ['Walked, she did.', ...fillers, 'Then she walked away.']);
        expect(size).toBeGreaterThan(512 * 1024);
        expect(ranks).toEqual([5, 5, 5, 5, 5]);
        expect(matches).toEqual([true, true, true, true, true]);
    });

    test('the sentence at the start', async () => {
        const { ranks } = await readRanks('start', ['Then she walked away.', ...fillers]);
        expect(ranks).toEqual([5, 5, 5, 5, 5]);
    });

    test('whole-word sentence after a prefix-end sentence', async () => {
        const { ranks, matches } = await readRanks('prefix-then-whole', ['She walkedout early.', ...fillers, 'Then she walked away.']);
        expect(ranks).toEqual([5, 5, 5, 5, 5]);
        expect(matches).toEqual([true, true, true, true, true]);
    });

    test('only all whole words', async () => {
        const { ranks, matches } = await readRanks('words', ['Walked, she did.', ...fillers, 'Walked, she did again.']);
        expect(ranks).toEqual([3, 3, 3, 3, 3]);
        expect(matches).toEqual([true, true, true, true, true]);
    });

    test('only substrings', async () => {
        const { ranks, matches } = await readRanks('substrings', ['Ashes sleepwalked.', ...fillers]);
        expect(ranks).toEqual([1, 1, 1, 1, 1]);
        expect(matches).toEqual([true, true, true, true, true]);
    });

    test('no match', async () => {
        const { ranks, matches } = await readRanks('none', ['She did.', ...fillers, 'Walked.']);
        expect(ranks).toEqual([0, 0, 0, 0, 0]);
        expect(matches).toEqual([false, false, false, false, false]);
    });

    test('a text query needs a maximum rank', async () => {
        const filePath = path.join(root, 'small.jsonl');
        fs.writeFileSync(filePath, serialize(['Hello']));
        await expect(chats.getChatInfo(filePath, {}, false, { fragments: ['hello'] })).rejects.toThrow(TypeError);
        expect((await chats.getChatInfo(filePath, {}, false, { fragments: ['hello'], maxRank: 1 })).match_rank).toBe(1);
    });
});
