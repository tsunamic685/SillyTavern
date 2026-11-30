import { beforeAll, afterAll, beforeEach, afterEach, describe, test, expect } from '@jest/globals';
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
process.env.SILLYTAVERN_PERFORMANCE_CHATSEARCHINDEXCAPACITY = '10mb';

/** @type {import('../src/endpoints/chats.js')} */
let chats;
let root;
let server;

/**
 * Serializes a chat.
 * @param {string[]} messages Message texts
 * @param {(text: string) => string} [convert] Converts the serialized lines
 * @returns {string}
 */
function serialize(messages, convert = x => x) {
    return [
        { chat_metadata: {}, user_name: 'User', mes: 'Header of the chat with a secret sentence' },
        ...messages.map(mes => ({ name: 'Char', is_user: false, mes, swipes: ['Other swipe with hidden words', mes], extra: { memory: 'Hidden words in a memory' }, send_date: '2026-01-01T00:00:00.000Z' })),
    ].map(x => convert(JSON.stringify(x))).join('\n');
}

/**
 * Writes a chat of the test character.
 * @param {string} name Chat name
 * @param {string[]} messages Message texts
 * @param {(text: string) => string} [convert] Converts the serialized lines
 */
function writeChat(name, messages, convert) {
    fs.writeFileSync(path.join(root, 'chats', 'Test', `${name}.jsonl`), serialize(messages, convert));
}

/**
 * Searches the chats of the test character twice, as the second search uses the index.
 * @param {string} query Search query
 * @param {object} [options] Other request options
 * @returns {Promise<string[]>} Names of the found chats
 */
async function search(query, options = {}) {
    const results = [];
    for (let i = 0; i < 2; i++) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/chats/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query, avatar_url: 'Test.png', ...options }),
        });
        expect(response.status).toBe(200);
        results.push((await response.json()).map(x => x.file_name).sort());
    }
    expect(results[1]).toEqual(results[0]);
    return results[0];
}

beforeAll(async () => {
    chats = await import('../src/endpoints/chats.js');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'test' }, directories: { chats: path.join(root, 'chats'), groups: path.join(root, 'groups'), groupChats: path.join(root, 'groupChats') } };
        next();
    });
    app.use('/chats', chats.router);
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', () => resolve());
    });
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-chat-search-'));
    for (const directory of ['chats/Test', 'groups', 'groupChats']) {
        fs.mkdirSync(path.join(root, directory), { recursive: true });
    }
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('Chat search', () => {
    // Has all words of the sentence, but in different messages
    const scattered = ['She went to the old house.', 'He looked at the lake, and smiled.', 'A door was open. They walked through it.'];

    test('a sentence only finds the chats that have it', async () => {
        writeChat('sentence', ['Hello.', 'It rained. She walked through the old door and smiled at him.', 'Bye.']);
        writeChat('reordered', ['The old door smiled and she walked through.']);
        writeChat('scattered', scattered);
        expect(await search('She walked through the old door and smiled')).toEqual(['sentence']);
        expect(await search('she   WALKED through the old door')).toEqual(['sentence']);
        // While typing
        expect(await search('she walked through the old do')).toEqual(['sentence']);
    });

    test('markup, punctuation and line breaks of a sentence are ignored', async () => {
        writeChat('markup', ['*She* walked **through**\n\nthe _old_ door; “Don’t,” he said…']);
        writeChat('scattered', scattered);
        expect(await search('She walked through the old door')).toEqual(['markup']);
        expect(await search('the old door; "Don\'t," he said')).toEqual(['markup']);
        expect(await search('*She* walked **through**')).toEqual(['markup']);
    });

    test('words in another order have to be in the same message', async () => {
        writeChat('same', ['Hello.', 'The dragon slept under a castle.']);
        writeChat('different', ['The dragon slept.', 'They saw a castle.']);
        expect(await search('castle dragon')).toEqual(['same']);
        expect(await search('castle unicorn')).toEqual([]);
        expect(await search('dragon slept under the castle')).toEqual(['same']);
    });

    test('a sentence does not continue in the next message', async () => {
        writeChat('chat', ['The end of one', 'is the start of another']);
        expect(await search('of one is the start')).toEqual([]);
        expect(await search('is the start')).toEqual(['chat']);
    });

    test('single words and parts of words are found anywhere', async () => {
        writeChat('a', ['The dragon slept.']);
        writeChat('b', ['Dragonfly']);
        writeChat('c', ['Nothing']);
        expect(await search('dragon')).toEqual(['a', 'b']);
        expect(await search(' DRAGON ')).toEqual(['a', 'b']);
        expect(await search('slept.')).toEqual(['a']);
        expect(await search('')).toEqual(['a', 'b', 'c']);
    });

    test('names of chats are found too', async () => {
        writeChat('My dragon story', ['Nothing']);
        writeChat('text', ['This is my dragon story.']);
        expect(await search('my dragon story')).toEqual(['My dragon story', 'text']);
        expect(await search('story dragon')).toEqual(['My dragon story', 'text']);
    });

    test('only messages are searched', async () => {
        writeChat('chat', ['Text']);
        expect(await search('secret sentence')).toEqual([]);
        expect(await search('hidden words')).toEqual([]);
    });

    test('works with other scripts and escaped text', async () => {
        const escape = (/** @type {string} */ text) => text.replace(/[^\x20-\x7E]/g, x => `\\u${x.charCodeAt(0).toString(16).padStart(4, '0')}`);
        writeChat('plain', ['Das Mädchen öffnete die Tür. Привет, мир и все!']);
        writeChat('escaped', ['Das Mädchen öffnete die Tür. Привет, мир и все!'], escape);
        writeChat('other', ['Das Tür Mädchen. Мир, привет.', 'öffnete die все и']);
        expect(await search('mädchen öffnete DIE tür')).toEqual(['escaped', 'plain']);
        expect(await search('привет мир и все')).toEqual(['escaped', 'plain']);
    });

    test('a limit applies to the sentence, with older chats found', async () => {
        for (let i = 0; i < 20; i++) {
            writeChat(`scattered ${i}`, scattered);
        }
        writeChat('oldest', ['She walked through the old door.']);
        fs.utimesSync(path.join(root, 'chats', 'Test', 'oldest.jsonl'), 1000, 1000);
        expect(await search('she walked through the old door', { limit: 5, current_chat: 'scattered 3' })).toEqual(['oldest']);
    });

    test('every way of reading a chat finds the same messages', async () => {
        const words = ['the', 'a', 'she', 'door', 'old', 'café', 'ΣΊΣΥΦΟΣ', 'don’t', 'İstanbul', '"quoted"', 'line\nbreak', 'back\\slash', '😀'];
        let seed = 1;
        const random = (/** @type {number} */ max) => {
            seed = (seed * 48271) % 2147483647;
            return seed % max;
        };
        const makeText = (/** @type {number} */ count) => Array.from({ length: count }, () => words[random(words.length)]).join([' ', ', ', ' *'][random(3)]);
        const filePath = path.join(root, 'chat.jsonl');
        let found = 0;

        for (let i = 0; i < 150; i++) {
            const messages = Array.from({ length: 1 + random(4) }, () => makeText(1 + random(8)));
            const escapeLines = random(3) === 0;
            fs.writeFileSync(filePath, serialize(messages, text => escapeLines ? text.replace(/[^\x20-\x7E]/g, x => `\\u${x.charCodeAt(0).toString(16).padStart(4, '0')}`) : text));

            for (const matcher of chats.createSentenceQueries(makeText(2 + random(2)))) {
                const expected = messages.some(x => matcher.matchMessage(x.toLowerCase()));
                found += Number(expected);
                // With the metadata, the file is read line by line
                for (const withMetadata of [false, false, true]) {
                    expect((await chats.getChatInfo(filePath, {}, withMetadata, matcher)).match).toBe(expected);
                }
            }
        }
        expect(found).toBeGreaterThan(20);
    });
});
