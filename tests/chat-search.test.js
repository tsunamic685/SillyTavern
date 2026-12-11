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

    test('symbols of a sentence have to match', async () => {
        writeChat('cpp', ['I write C++ code.']);
        writeChat('csharp', ['I write C# code.']);
        writeChat('c', ['I write C code.']);
        writeChat('heart', ['I ❤️ you']);
        writeChat('comma', ['I, you']);
        writeChat('dollars', ['It costs $100, a fair price.']);
        writeChat('number', ['Room 100 price list']);
        expect(await search('c++ code')).toEqual(['cpp']);
        expect(await search('C# code')).toEqual(['csharp']);
        expect(await search('i ❤️ you')).toEqual(['heart']);
        // Symbols in a message are skipped like markup when the query doesn't have them
        expect(await search('i you')).toEqual(['comma', 'heart']);
        expect(await search('costs $100 a fair')).toEqual(['dollars']);
        expect(await search('100 price')).toEqual(['number']);
    });

    test('a sentence starts at the start of a word', async () => {
        writeChat('she', ['She walked home.']);
        writeChat('he', ['He walked home.']);
        expect(await search('he walked')).toEqual(['he']);
        expect(await search('"he walk')).toEqual(['he']);
        expect(await search('she walked')).toEqual(['she']);
    });

    test('whether a sentence is found does not depend on the limit', async () => {
        // Newest first. The names have the sentence, but only one message has it.
        const chatTimes = { 'she walked 1': 4000, 'reordered': 3000, 'she walked 2': 2000, 'sentence': 1000 };
        writeChat('she walked 1', ['Nothing']);
        writeChat('reordered', ['Walked, she did.']);
        writeChat('she walked 2', ['Nothing']);
        writeChat('sentence', ['She walked away.']);
        for (const [name, time] of Object.entries(chatTimes)) {
            fs.utimesSync(path.join(root, 'chats', 'Test', `${name}.jsonl`), time, time);
        }
        expect(await search('she walked', { limit: 2 })).toEqual(['she walked 1', 'she walked 2']);
        expect(await search('she walked', { limit: 3 })).toEqual(['sentence', 'she walked 1', 'she walked 2']);
        expect(await search('she walked', { limit: 10 })).toEqual(['sentence', 'she walked 1', 'she walked 2']);
        expect(await search('she walked')).toEqual(['sentence', 'she walked 1', 'she walked 2']);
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

    test('single words prefer whole words, then word starts, then substrings', async () => {
        writeChat('whole', ['The dragon slept.']);
        writeChat('prefix', ['Dragonfly']);
        writeChat('sub', ['Pendragon arrived.']);
        writeChat('none', ['Nothing']);
        expect(await search('dragon')).toEqual(['whole']);
        expect(await search(' DRAGON ')).toEqual(['whole']);
        // While typing a word, word starts beat mid-word substrings
        expect(await search('drago')).toEqual(['prefix', 'whole']);
        // Mid-word substrings still match when no whole word or word start exists
        expect(await search('ragon')).toEqual(['prefix', 'sub', 'whole']);
        expect(await search('slept.')).toEqual(['whole']);
        expect(await search('')).toEqual(['none', 'prefix', 'sub', 'whole']);
    });

    test('single short words do not drown in common substrings', async () => {
        writeChat('king', ['The king sat on the throne.']);
        writeChat('kingdom', ['The kingdom fell.']);
        writeChat('looking', ['She was looking, walking, and talking.']);
        expect(await search('king')).toEqual(['king']);
        // Without a whole-word match, falls back to word start, then substring
        expect(await search('kingd')).toEqual(['kingdom']);
        expect(await search('alking')).toEqual(['looking']);
    });

    test('sentences prefer a whole last word over a prefix, and unordered words prefer whole words', async () => {
        writeChat('cat', ['She saw the cat sitting there.']);
        writeChat('cathedral', ['She saw the cathedral in the distance.']);
        writeChat('unordered-whole', ['The cat saw that she was there.']);
        writeChat('unordered-sub', ['The location made her see ashes.']);
        expect(await search('she saw the cat')).toEqual(['cat']);
        // While typing the last word, prefix-end sentences still beat unordered whole words
        expect(await search('she saw the ca')).toEqual(['cat', 'cathedral']);
        // A message with a prefix sentence earlier and a whole-word sentence later still reaches the top rank
        const query = chats.createSentenceQuery('he saw a car');
        expect(query.rankMessage('he saw a carriage, then he saw a car.')).toBe(5);
        expect(query.rankMessage('he saw a carriage.')).toBe(4);
    });

    test('unordered multi-word searches prefer whole words over substrings', async () => {
        writeChat('whole', ['The car was bright red.']);
        writeChat('prefix', ['The redder cars arrived.']);
        writeChat('sub', ['She stared at the cartoon.']);
        writeChat('other', ['He whispered carefully.']);
        expect(await search('red car')).toEqual(['whole']);
        // While typing the second word, word starts beat mid-word substrings
        expect(await search('red ca')).toEqual(['prefix', 'whole']);
        // Without whole words or word starts, substrings still match
        expect(await search('tared toon')).toEqual(['sub']);
    });

    test('single-word contractions and hyphenated terms match typographic punctuation', async () => {
        writeChat('curly', ['“Don’t go,” O’Brien said, a well–known warning.']);
        writeChat('ascii', ['Don\'t look back.']);
        writeChat('prefix', ['Don\'ts and do\'s.']);
        writeChat('midword', ['An unwell–known outcome.']);
        writeChat('noise', ['London to Paris. Don took it.']);
        expect(await search('don\'t')).toEqual(['ascii', 'curly']);
        expect(await search('O\'Brien')).toEqual(['curly']);
        // While typing a contraction or name with an apostrophe
        expect(await search('O\'Brie')).toEqual(['curly']);
        expect(await search('well-known')).toEqual(['curly']);
        // Mid-word substrings still match typographic apostrophes/dashes when no stronger match exists
        expect(await search('on\'t')).toEqual(['ascii', 'curly', 'prefix']);
        expect(await search('l-known')).toEqual(['curly', 'midword']);
        // A chat with a mid-word match followed by a whole-word match still reaches the top rank
        const tight = chats.createSearchQuery('don\'t');
        expect(tight.rankMessage('london’t, then don’t!')).toBe(3);
        expect(tight.rankMessage('london’t')).toBe(1);
    });

    test('non-spaced scripts match anywhere without spurious word boundaries', async () => {
        writeChat('punct', ['東京。']);
        writeChat('inline', ['私は東京に行きました']);
        writeChat('other', ['大阪に行きました']);
        expect(await search('東京')).toEqual(['inline', 'punct']);

        // Katakana prolonged sound mark (ー, U+30FC) is Script=Common / Script_Extensions=Hiragana,Katakana
        writeChat('coffee-punct', ['コーヒー。']);
        writeChat('coffee-inline', ['コーヒーを飲みました']);
        expect(await search('コーヒー')).toEqual(['coffee-inline', 'coffee-punct']);

        // Latin words, numbers, and contractions embedded in non-spaced scripts keep whole-word boundaries
        writeChat('mixed-jp', ['彼はkingです。2025年にdon’tと言った。']);
        writeChat('mixed-thai', ['ที่king arrived']);
        writeChat('spaced-en', ['The king spoke in 2025.']);
        writeChat('noise-en', ['She was looking at the kingdom.']);
        expect(await search('king')).toEqual(['mixed-jp', 'mixed-thai', 'spaced-en']);
        expect(await search('2025')).toEqual(['mixed-jp', 'spaced-en']);
        expect(await search('don\'t')).toEqual(['mixed-jp']);
    });

    test('symbols and variation selectors respect word boundaries', async () => {
        writeChat('plain', ['I write C++ and spend $100.']);
        writeChat('longer', ['It costs $1000 and abc++.']);
        expect(await search('$100')).toEqual(['plain']);
        expect(await search('c++')).toEqual(['plain']);

        writeChat('bare-heart', ['a \u2764 b']);
        writeChat('emoji-heart', ['a \u2764\uFE0F b']);
        expect(await search('\u2764')).toEqual(['bare-heart']);
        expect(await search('\u2764\uFE0F')).toEqual(['emoji-heart']);

        // Variation selectors attached to preceding symbols don't turn the following word into a mid-word match
        writeChat('emoji-prefix', ['\u2764\uFE0Fking sat and \u26A0\uFE0Fwell\u2013known']);
        writeChat('decomposed-midword', ['cafe\u0301king sat']);
        expect(await search('king')).toEqual(['emoji-prefix']);
        expect(await search('king sat')).toEqual(['emoji-prefix']);
        expect(await search('well-known')).toEqual(['emoji-prefix']);
    });

    test('limit applies consistently across intermediate whole-word ranks', async () => {
        const chatTimes = { 'sub1': 4000, 'sub2': 3000, 'whole1': 2000, 'whole2': 1000 };
        writeChat('sub1', ['She stared at the cartoon.']);
        writeChat('sub2', ['He whispered carefully.']);
        writeChat('whole1', ['The car was bright red.']);
        writeChat('whole2', ['A bright red, shiny car.']);
        for (const [name, time] of Object.entries(chatTimes)) {
            fs.utimesSync(path.join(root, 'chats', 'Test', `${name}.jsonl`), time, time);
        }
        expect(await search('red car', { limit: 1 })).toEqual(['whole1']);
        expect(await search('red car', { limit: 2 })).toEqual(['whole1', 'whole2']);
        expect(await search('red car')).toEqual(['whole1', 'whole2']);

        // Even after `limit` fills with lower-ranked chats, both an older whole-word message and a
        // whole-word chat name still appear once a whole-word message raises the rank.
        const kingTimes = { 'noise1': 4000, 'noise2': 3000, 'My king story': 2000, 'oldest-king': 1000 };
        writeChat('noise1', ['She was looking away.']);
        writeChat('noise2', ['He was walking home.']);
        writeChat('My king story', ['They kept talking.']);
        writeChat('oldest-king', ['The king spoke clearly.']);
        for (const [name, time] of Object.entries(kingTimes)) {
            fs.utimesSync(path.join(root, 'chats', 'Test', `${name}.jsonl`), time, time);
        }
        expect(await search('king', { limit: 1 })).toEqual(['My king story']);
        expect(await search('king', { limit: 2 })).toEqual(['My king story', 'oldest-king']);
        expect(await search('king')).toEqual(['My king story', 'oldest-king']);
    });

    test('names of chats are found too', async () => {
        writeChat('My dragon story', ['Nothing']);
        writeChat('text', ['This is my dragon story.']);
        expect(await search('my dragon story')).toEqual(['My dragon story', 'text']);
        expect(await search('story dragon')).toEqual(['My dragon story', 'text']);
    });

    test('names of chats are matched like messages', async () => {
        writeChat('She walked', ['Nothing']);
        writeChat('the old door', ['Nothing']);
        expect(await search('*She* walked')).toEqual(['She walked']);
        expect(await search('"the old door;"')).toEqual(['the old door']);
        // A name with the words in another order is only found if no message has the sentence
        writeChat('walked she', ['Nothing']);
        expect(await search('she walked')).toEqual(['She walked', 'walked she']);
        writeChat('message', ['Then she walked away.']);
        expect(await search('she walked')).toEqual(['She walked', 'message']);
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
        const words = ['the', 'a', 'she', 'door', 'old', 'café', 'ΣΊΣΥΦΟΣ', 'don’t', 'İstanbul', '"quoted"', 'line\nbreak', 'back\\slash', '😀', 'c++', 'c#', '$5', '100%', 'at&t', '❤️', 'he'];
        let seed = 1;
        const random = (/** @type {number} */ max) => {
            seed = (seed * 48271) % 2147483647;
            return seed % max;
        };
        const pickWords = (/** @type {number} */ count) => Array.from({ length: count }, () => words[random(words.length)]);
        const joinWords = (/** @type {string[]} */ list) => list.join([' ', ', ', ' *'][random(3)]);
        /** @type {number[]} How many chats had each rank */
        const found = [0, 0, 0, 0, 0, 0];

        for (let i = 0; i < 300; i++) {
            const messageWords = Array.from({ length: 1 + random(4) }, () => pickWords(1 + random(8)));
            const messages = messageWords.map(joinWords);
            const escapeLines = random(3) === 0;
            // A new file each time, as cached data is only renewed when the size or the modification time changes
            const filePath = path.join(root, `chat ${i}.jsonl`);
            fs.writeFileSync(filePath, serialize(messages, text => escapeLines ? text.replace(/[^\x20-\x7E]/g, x => `\\u${x.charCodeAt(0).toString(16).padStart(4, '0')}`) : text));

            // Mix multi-word sentence queries, single-word queries, and contractions
            const source = messageWords[random(messageWords.length)];
            const start = random(source.length);
            const length = 2 + random(2);
            const fromMessage = [...source.slice(start, start + length), ...pickWords(length)].slice(0, length);
            const queryString = i % 5 === 0
                ? pickWords(1)[0]
                : [fromMessage, pickWords(length)][i % 2].join(' ');
            const matcher = chats.createSearchQuery(queryString);
            expect(matcher).not.toBeNull();
            const expected = Math.max(0, ...messages.map(x => matcher.rankMessage(x.toLowerCase())));
            found[expected]++;
            const minRank = i % 4 === 0 ? Math.min(matcher.maxRank, 1 + random(matcher.maxRank)) : 1;
            const expectedWithMin = expected >= minRank ? expected : 0;
            // With the metadata, the file is read line by line
            for (const withMetadata of [false, false, true]) {
                const info = await chats.getChatInfo(filePath, {}, withMetadata, matcher, { minRank });
                expect(info.match_rank).toBe(expectedWithMin);
                expect(info.match).toBe(expectedWithMin > 0);
            }
        }
        expect(found[0]).toBeGreaterThan(10);
        expect(found[3]).toBeGreaterThan(10);
        expect(found[5]).toBeGreaterThan(10);
    });

    test('repeated symbols do not cause catastrophic backtracking', () => {
        const query = chats.createSentenceQuery(`${'= '.repeat(25)}x`);
        expect(query).not.toBeNull();
        const divider = `${'='.repeat(20_000)} y x`;
        const start = performance.now();
        expect(query.rankMessage(divider)).toBe(3);
        expect(performance.now() - start).toBeLessThan(100);
        expect(query.rankMessage(`${'='.repeat(50)} x`)).toBe(5);
        expect(query.rankMessage(`${'='.repeat(50)} xy`)).toBe(4);

        const heartQuery = chats.createSentenceQuery('a \u2764 b');
        expect(heartQuery.rankMessage('a \u2764\uFE0F\u2764 b')).toBe(5);
        expect(heartQuery.rankMessage('a \u2764\uFE0F b')).toBe(2);
    });

    test('whitespace-only queries use cached summaries without streaming files', async () => {
        writeChat('one', ['Hello world']);
        writeChat('two', ['Another message']);
        expect(await search('')).toEqual(['one', 'two']);

        const streamSpy = jest.spyOn(fs, 'createReadStream');
        try {
            expect(await search('   ')).toEqual(['one', 'two']);
            expect(streamSpy).not.toHaveBeenCalled();
        } finally {
            streamSpy.mockRestore();
        }
    });

    test('saving a chat with the same size invalidates cached summary and search index', async () => {
        const filePath = path.join(root, 'chats', 'Test', 'same-size.jsonl');
        await chats.trySaveChat(
            [{ chat_metadata: {}, user_name: 'User' }, { name: 'Char', mes: 'alpha beta' }],
            filePath,
            true,
            'test',
            'Test',
            path.join(root, 'backups'),
        );
        expect(await search('alpha beta')).toEqual(['same-size']);

        // Overwrite with identical byte length via trySaveChat within the same timestamp tick
        await chats.trySaveChat(
            [{ chat_metadata: {}, user_name: 'User' }, { name: 'Char', mes: 'gamma delt' }],
            filePath,
            true,
            'test',
            'Test',
            path.join(root, 'backups'),
        );
        expect(await search('alpha beta')).toEqual([]);
        expect(await search('gamma delt')).toEqual(['same-size']);
    });
});
