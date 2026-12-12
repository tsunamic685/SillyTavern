import { beforeAll, afterAll, beforeEach, afterEach, describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';
process.env.SILLYTAVERN_PERFORMANCE_CHATSEARCHINDEXCAPACITY = '10mb';

/** @type {import('../src/chat-search-syntax.js')} */
let syntax;
/** @type {import('../src/endpoints/chats.js')} */
let chats;
let root;
let server;

/**
 * Serializes a chat file from a header object and message objects.
 * @param {object} header Chat header object
 * @param {object[]} messages Message objects
 * @returns {string}
 */
function serializeChat(header, messages) {
    return [header, ...messages].map(x => JSON.stringify(x)).join('\n');
}

/**
 * Writes a character chat file for the test character `Test`.
 * @param {string} name Chat file name without `.jsonl`
 * @param {object[]} messages Message objects
 * @param {object} [header] Optional header overrides
 * @returns {string} Full file path
 */
function writeCharChat(name, messages, header = {}) {
    const filePath = path.join(root, 'chats', 'Test', `${name}.jsonl`);
    const fullHeader = { chat_metadata: {}, user_name: 'unused', character_name: 'unused', ...header };
    fs.writeFileSync(filePath, serializeChat(fullHeader, messages));
    return filePath;
}

/**
 * Writes a group and its chat files.
 * @param {string} groupId Group ID
 * @param {Record<string, { header?: object, messages: object[] }>} chatMap Map of chat ID to chat data
 */
function writeGroup(groupId, chatMap) {
    const chatIds = Object.keys(chatMap);
    fs.writeFileSync(path.join(root, 'groups', `${groupId}.json`), JSON.stringify({ id: groupId, name: 'Party', chats: chatIds }));
    for (const [chatId, { header = {}, messages }] of Object.entries(chatMap)) {
        const fullHeader = { chat_metadata: {}, user_name: 'unused', character_name: 'unused', ...header };
        fs.writeFileSync(path.join(root, 'groupChats', `${chatId}.jsonl`), serializeChat(fullHeader, messages));
    }
}

/**
 * Writes `settings.json` in the test user root directory.
 * @param {Record<string, string>} personas Map of avatar filename to persona name
 * @param {Record<string, { title?: string, description?: string }>} [descriptions] Optional persona descriptions
 */
function writeSettings(personas, descriptions = {}) {
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({
        power_user: {
            personas,
            persona_descriptions: descriptions,
        },
    }));
}

/**
 * Searches chats twice (cold cache then warm cache) and asserts both return the same sorted chat names.
 * @param {string} query Search query
 * @param {object} [options] Additional request body options
 * @returns {Promise<string[]>}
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
    syntax = await import('../src/chat-search-syntax.js');
    chats = await import('../src/endpoints/chats.js');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = {
            profile: { handle: 'test' },
            directories: {
                root,
                chats: path.join(root, 'chats'),
                groups: path.join(root, 'groups'),
                groupChats: path.join(root, 'groupChats'),
            },
        };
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
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-chat-search-syntax-'));
    for (const directory of ['chats/Test', 'groups', 'groupChats']) {
        fs.mkdirSync(path.join(root, directory), { recursive: true });
    }
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('Chat search syntax parser', () => {
    test('leaves plain text queries untouched when no syntax is present', () => {
        for (const plain of [
            'hello world',
            '12:30 meeting',
            'https://example.com/path',
            'unknown:value',
            'well-known - something --flag',
            'the old door; "Don\'t," he said',
            '"char:Alice"',
            '"after:2025-01-01"',
        ]) {
            const parsed = syntax.parseChatSearchQuery(plain);
            expect(parsed.hasSyntax).toBe(false);
            expect(parsed.invalid).toBe(false);
            expect(parsed.text).toBe(plain);
        }
    });

    test('parses quoted values, aliases, negations, and incomplete filters', () => {
        const parsed = syntax.parseChatSearchQuery('char:"Elara Vance" -persona:\'Sir Arthur\' from:Narrator name:"Act \\"1\\"" after: -dragon -"bad ending" castle');
        expect(parsed.hasSyntax).toBe(true);
        expect(parsed.invalid).toBe(false);
        expect(parsed.characters).toEqual([{ value: 'elara vance', negated: false }]);
        expect(parsed.personas).toEqual([{ value: 'sir arthur', negated: true }]);
        expect(parsed.speakers).toEqual([{ value: 'narrator', negated: false }]);
        expect(parsed.names).toEqual([{ value: 'act "1"', negated: false }]);
        expect(parsed.created).toEqual([]);
        expect(parsed.excludedTexts).toEqual(['dragon', 'bad ending']);
        expect(parsed.text).toBe('castle');
    });

    test('marks invalid dates and message counts as invalid', () => {
        for (const bad of ['after:notadate', 'before:2025-02-30', 'created:2025-13-01', 'created:..', 'messages:abc', 'messages:-3', 'messages:..']) {
            const parsed = syntax.parseChatSearchQuery(bad);
            expect(parsed.hasSyntax).toBe(true);
            expect(parsed.invalid).toBe(true);
        }
    });

    test('parses calendar dates, ranges, relative durations, and timezone offsets', () => {
        const now = Date.UTC(2026, 2, 31, 12, 0, 0); // 2026-03-31T12:00:00Z

        const afterDay = syntax.parseChatSearchQuery('after:2025-05-10', { now, tzOffsetMinutes: 0 });
        expect(afterDay.created[0]).toMatchObject({ min: Date.UTC(2025, 4, 11), minInclusive: true, max: null, negated: false });

        const sinceDay = syntax.parseChatSearchQuery('since:2025-05-10', { now, tzOffsetMinutes: 0 });
        expect(sinceDay.created[0]).toMatchObject({ min: Date.UTC(2025, 4, 10), minInclusive: true, max: null });

        const beforeDay = syntax.parseChatSearchQuery('before:2025-05-10', { now, tzOffsetMinutes: 0 });
        expect(beforeDay.created[0]).toMatchObject({ min: null, max: Date.UTC(2025, 4, 10), maxInclusive: false });

        // UTC+11 (tzOffsetMinutes = -660): local 2025-05-10 00:00 is 2025-05-09T13:00:00Z
        const onSydney = syntax.parseChatSearchQuery('on:2025-05-10', { now, tzOffsetMinutes: -660 });
        expect(onSydney.created[0]).toMatchObject({
            min: Date.UTC(2025, 4, 9, 13, 0, 0),
            max: Date.UTC(2025, 4, 10, 13, 0, 0),
        });

        // Relative 1m from March 31 clamps cleanly to Feb 28
        const oneMonth = syntax.parseChatSearchQuery('after:1m', { now, tzOffsetMinutes: 0 });
        expect(oneMonth.created[0].min).toBe(Date.UTC(2026, 1, 28, 12, 0, 0));

        // Explicit range
        const range = syntax.parseChatSearchQuery('created:2025-01..2025-03', { now, tzOffsetMinutes: 0 });
        expect(range.created[0]).toMatchObject({
            min: Date.UTC(2025, 0, 1),
            minInclusive: true,
            max: Date.UTC(2025, 3, 1),
            maxInclusive: false,
        });
    });

    test('parses SillyTavern timestamp formats accurately', () => {
        expect(syntax.parseChatTimestampMs(1700000000000)).toBe(1700000000000);
        expect(syntax.parseChatTimestampMs('1700000000000')).toBe(1700000000000);
        expect(syntax.parseChatTimestampMs('2025-05-10T14:30:00.000Z')).toBe(Date.UTC(2025, 4, 10, 14, 30, 0));
        expect(syntax.parseChatTimestampMs('2024-07-12@01h31m37s123ms')).toBe(Date.UTC(2024, 6, 12, 1, 31, 37, 123));
        expect(syntax.parseChatTimestampMs('2024-6-5 @14h 56m 50s 682ms')).toBe(Date.UTC(2024, 5, 5, 14, 56, 50, 682));
        expect(syntax.parseChatTimestampMs('June 19, 2023 2:20pm')).toBe(Date.UTC(2023, 5, 19, 14, 20, 0));
        expect(syntax.parseChatTimestampMs('June 19, 2023 2:20 pm')).toBe(Date.UTC(2023, 5, 19, 14, 20, 0));
        expect(syntax.parseChatTimestampMs('January 1, 2024 12:05am')).toBe(Date.UTC(2024, 0, 1, 0, 5, 0));
        expect(syntax.parseChatTimestampMs('December 31, 2024 12:30pm')).toBe(Date.UTC(2024, 11, 31, 12, 30, 0));
        expect(syntax.parseChatTimestampMs('invalid')).toBeNull();
        expect(syntax.parseChatTimestampMs('hello 5')).toBeNull();
    });
});

describe('Chat syntax search endpoint', () => {
    test('filters group chats and character chats by char: / character:', async () => {
        writeGroup('party-1', {
            'tavern': {
                messages: [
                    { name: 'Alice', is_user: false, original_avatar: 'alice_card.png', mes: 'Welcome to the tavern.', send_date: '2025-03-01T10:00:00Z' },
                    { name: 'Bob', is_user: false, force_avatar: '/thumbnail?type=avatar&file=bob_warrior.png', mes: 'I brought the map.', send_date: '2025-03-01T10:05:00Z' },
                ],
            },
            'forest': {
                messages: [
                    { name: 'Alice', is_user: false, original_avatar: 'alice_card.png', mes: 'The dragon sleeps ahead.', send_date: '2025-03-02T10:00:00Z' },
                    { name: 'Charlie', is_user: false, is_system: true, mes: 'Hidden scouting report.', send_date: '2025-03-02T10:02:00Z' },
                    { name: 'System', is_user: false, is_system: true, extra: { type: 'generic' }, force_avatar: 'img/five.png', mes: 'Scene changed.', send_date: '2025-03-02T10:03:00Z' },
                ],
            },
            'solo-bob': {
                messages: [
                    { name: 'Bob', is_user: false, mes: 'Just patrolling the castle.', send_date: '2025-03-03T10:00:00Z' },
                ],
            },
        });

        expect(await search('char:Alice', { group_id: 'party-1', avatar_url: null })).toEqual(['forest', 'tavern']);
        expect(await search('character:Alice char:Bob', { group_id: 'party-1', avatar_url: null })).toEqual(['tavern']);
        expect(await search('char:Alice -char:Bob', { group_id: 'party-1', avatar_url: null })).toEqual(['forest']);
        // Avatar stem and exact filename matching without false `.png` hits
        expect(await search('char:bob_warrior', { group_id: 'party-1', avatar_url: null })).toEqual(['tavern']);
        expect(await search('char:alice_card.png', { group_id: 'party-1', avatar_url: null })).toEqual(['forest', 'tavern']);
        expect(await search('char:png', { group_id: 'party-1', avatar_url: null })).toEqual([]);
        // Hidden character message matches char:, while pure system note matches from: but not char:
        expect(await search('char:Charlie', { group_id: 'party-1', avatar_url: null })).toEqual(['forest']);
        expect(await search('char:System', { group_id: 'party-1', avatar_url: null })).toEqual([]);
        expect(await search('from:System', { group_id: 'party-1', avatar_url: null })).toEqual(['forest']);
        // Combining char: with text matches across messages in the chat
        expect(await search('char:Bob tavern', { group_id: 'party-1', avatar_url: null })).toEqual(['tavern']);
    });

    test('filters chats by persona: across locked metadata, user messages, and settings.json', async () => {
        writeSettings(
            { 'knight.png': 'Sir Arthur', 'mage.png': 'Lyra' },
            { 'knight.png': { title: 'Paladin of Dawn' } },
        );

        // Chat with locked persona in header only (no user messages yet)
        writeCharChat('locked-only', [
            { name: 'Seraphina', is_user: false, mes: 'Greetings, traveler! Beware the dragon.', send_date: '2025-04-01T10:00:00Z' },
        ], { chat_metadata: { persona: 'knight.png' } });

        // Chat without locked persona, using user messages with persona name & force_avatar
        writeCharChat('user-messages', [
            { name: 'Seraphina', is_user: false, mes: 'Hello there.', send_date: '2025-04-02T10:00:00Z' },
            { name: 'Lyra', is_user: true, force_avatar: '/thumbnail?type=persona&file=mage.png', mes: 'I cast a spell.', send_date: '2025-04-02T10:05:00Z' },
        ]);

        // Legacy chat with user_name in header and chat name matching "dragon"
        writeCharChat('dragon legacy', [
            { name: 'Seraphina', is_user: false, mes: 'An old memory.', send_date: '2025-04-03T10:00:00Z' },
        ], { user_name: 'Marcus' });

        // Match locked persona by resolved name, title, and avatar stem
        expect(await search('persona:"Sir Arthur"')).toEqual(['locked-only']);
        expect(await search('persona:Paladin')).toEqual(['locked-only']);
        expect(await search('persona:knight')).toEqual(['locked-only']);

        // Match user message persona and legacy header user_name
        expect(await search('persona:Lyra')).toEqual(['user-messages']);
        expect(await search('persona:Marcus')).toEqual(['dragon legacy']);

        // Negation
        expect(await search('-persona:Lyra')).toEqual(['dragon legacy', 'locked-only']);

        // Combining persona: with text finds character messages in that persona's chat and rejects non-matching chat names
        expect(await search('persona:"Sir Arthur" dragon')).toEqual(['locked-only']);
        expect(await search('persona:Marcus dragon')).toEqual(['dragon legacy']);

        // Renaming a persona in settings.json immediately reflects in persona: searches
        const renamedPath = path.join(root, 'settings.json');
        writeSettings({ 'knight.png': 'King Arthur', 'mage.png': 'Lyra' });
        // Bump mtime to guarantee stat change even within the same millisecond
        const future = Date.now() / 1000 + 5;
        fs.utimesSync(renamedPath, future, future);
        expect(await search('persona:"King Arthur"')).toEqual(['locked-only']);
        expect(await search('persona:"Sir Arthur"')).toEqual([]);
    });

    test('scopes text search to specific speakers with from: / speaker:', async () => {
        writeCharChat('dragon', [
            { name: 'Seraphina', is_user: false, mes: 'A peaceful afternoon.', send_date: '2025-05-01T10:00:00Z' },
            { name: 'Arthur', is_user: true, mes: 'I spotted a red dragon.', send_date: '2025-05-01T10:05:00Z' },
        ]);
        writeCharChat('char-said-it', [
            { name: 'Seraphina', is_user: false, mes: 'The dragon flew over the kingdom.', send_date: '2025-05-02T10:00:00Z' },
            { name: 'Arthur', is_user: true, mes: 'Let us follow it.', send_date: '2025-05-02T10:05:00Z' },
        ]);
        writeCharChat('king-whole', [
            { name: 'Seraphina', is_user: false, mes: 'The king spoke clearly.', send_date: '2025-05-03T10:00:00Z' },
        ]);
        writeCharChat('king-prefix', [
            { name: 'Seraphina', is_user: false, mes: 'The kingdom waited.', send_date: '2025-05-04T10:00:00Z' },
        ]);

        // Chat named "dragon" does NOT match from:Seraphina dragon because Arthur said it, not Seraphina
        expect(await search('from:Seraphina dragon')).toEqual(['char-said-it']);
        expect(await search('speaker:Arthur dragon')).toEqual(['dragon']);
        expect(await search('-from:Arthur')).toEqual(['king-prefix', 'king-whole']);
        // Whole-word ranking still works with from:
        expect(await search('from:Seraphina king')).toEqual(['king-whole']);
    });

    test('filters chats by creation and updated date ranges and timezone offsets', async () => {
        // Created via header create_date (humanized format), updated much later
        writeCharChat('jan-chat', [
            { name: 'Seraphina', is_user: false, mes: 'Started in January.', send_date: '2025-01-15T12:00:00.000Z' },
            { name: 'Arthur', is_user: true, mes: 'Continued in June.', send_date: '2025-06-20T12:00:00.000Z' },
        ], { create_date: '2025-01-10@09h00m00s000ms' });

        // Created via first message send_date (ISO)
        writeCharChat('mar-chat', [
            { name: 'Seraphina', is_user: false, mes: 'March 10 afternoon UTC.', send_date: '2025-03-10T15:00:00.000Z' },
        ]);

        // Created via legacy meridiem format
        writeCharChat('may-chat', [
            { name: 'Seraphina', is_user: false, mes: 'May flowers.', send_date: '2025-05-20T08:00:00.000Z' },
        ], { create_date: 'May 18, 2025 4:30pm' });

        // Date range queries
        expect(await search('after:2025-01-10 before:2025-05-18')).toEqual(['mar-chat']);
        expect(await search('since:2025-01-10 before:2025-05-18')).toEqual(['jan-chat', 'mar-chat']);
        expect(await search('created:2025-01-10..2025-03-10')).toEqual(['jan-chat', 'mar-chat']);
        expect(await search('created:2025-03')).toEqual(['mar-chat']);
        expect(await search('on:2025-05-18')).toEqual(['may-chat']);
        expect(await search('-before:2025-03-01')).toEqual(['mar-chat', 'may-chat']);
        expect(await search('created:2025')).toEqual(['jan-chat', 'mar-chat', 'may-chat']);
        expect(await search('after:2025')).toEqual([]);

        // Updated date filters use last message timestamp, not creation date
        expect(await search('updated:2025-06')).toEqual(['jan-chat']);
        expect(await search('updated-after:2025-05-20')).toEqual(['jan-chat']);
        expect(await search('updated-before:2025-04-01')).toEqual(['mar-chat']);

        // Timezone offset: mar-chat is 2025-03-10T15:00:00Z -> in UTC+11 (-660), that's 2025-03-11 02:00 local!
        expect(await search('on:2025-03-10', { tz_offset: 0 })).toEqual(['mar-chat']);
        expect(await search('on:2025-03-10', { tz_offset: -660 })).toEqual([]);
        expect(await search('on:2025-03-11', { tz_offset: -660 })).toEqual(['mar-chat']);

        // Warm metadata-only date search should not reopen chat files
        const openSpy = jest.spyOn(fs.promises, 'open');
        try {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/chats/search`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: 'after:2025-02-01 before:2025-06-01', avatar_url: 'Test.png' }),
            });
            expect(response.status).toBe(200);
            expect((await response.json()).map(x => x.file_name).sort()).toEqual(['mar-chat', 'may-chat']);
            expect(openSpy).not.toHaveBeenCalled();
        } finally {
            openSpy.mockRestore();
        }
    });

    test('filters by chat name:, message count messages:, and -exclusions', async () => {
        writeCharChat('Forest Arc 1', [
            { name: 'Seraphina', is_user: false, mes: 'The king entered the forest.', send_date: '2025-02-01T00:00:00Z' },
        ]);
        writeCharChat('Forest Arc 2', [
            { name: 'Seraphina', is_user: false, mes: 'She was looking around the kingdom.', send_date: '2025-02-02T00:00:00Z' },
            { name: 'Arthur', is_user: true, mes: 'It was a bad, terrible ending.', send_date: '2025-02-02T01:00:00Z' },
            { name: 'Seraphina', is_user: false, mes: 'We will try again.', send_date: '2025-02-02T02:00:00Z' },
        ]);
        writeCharChat('Castle Draft', [
            { name: 'Seraphina', is_user: false, mes: 'A bad ending for the castle.', send_date: '2025-02-03T00:00:00Z' },
            { name: 'Arthur', is_user: true, mes: 'Indeed.', send_date: '2025-02-03T01:00:00Z' },
        ]);
        // Empty 0-byte file
        fs.writeFileSync(path.join(root, 'chats', 'Test', 'Empty Chat.jsonl'), '');

        // name: / title:
        expect(await search('name:forest')).toEqual(['Forest Arc 1', 'Forest Arc 2']);
        expect(await search('title:"Forest Arc 2"')).toEqual(['Forest Arc 2']);
        expect(await search('-name:draft -name:empty')).toEqual(['Forest Arc 1', 'Forest Arc 2']);

        // messages: / msgs:
        expect(await search('messages:0')).toEqual(['Empty Chat']);
        expect(await search('messages:>=2')).toEqual(['Castle Draft', 'Forest Arc 2']);
        expect(await search('msgs:1..2')).toEqual(['Castle Draft', 'Forest Arc 1']);
        expect(await search('messages:>2')).toEqual(['Forest Arc 2']);
        expect(await search('-messages:0')).toEqual(['Castle Draft', 'Forest Arc 1', 'Forest Arc 2']);

        // -word uses whole-word boundaries (excludes "king", keeps "looking" and "kingdom")
        expect(await search('name:forest -king')).toEqual(['Forest Arc 2']);
        // -"phrase" excludes the phrase ("bad ending") without excluding "bad, terrible ending"
        expect(await search('-messages:0 -"bad ending"')).toEqual(['Forest Arc 1', 'Forest Arc 2']);
        // -word also excludes chats matching by filename
        expect(await search('-draft -empty')).toEqual(['Forest Arc 1', 'Forest Arc 2']);
        // Invalid syntax returns empty list cleanly
        expect(await search('after:invalid-date')).toEqual([]);
    });

    test('applies limit and ranking accurately with syntax filters', async () => {
        const files = {
            'newest-other-persona': {
                mtime: 4000,
                persona: 'Bob',
                mes: 'The king sat on the throne.',
            },
            'arthur-prefix': {
                mtime: 3000,
                persona: 'Arthur',
                mes: 'The kingdom awaited.',
            },
            'arthur-whole-1': {
                mtime: 2000,
                persona: 'Arthur',
                mes: 'The king returned.',
            },
            'arthur-whole-2': {
                mtime: 1000,
                persona: 'Arthur',
                mes: 'Hail the king!',
            },
        };

        for (const [name, { mtime, persona, mes }] of Object.entries(files)) {
            const filePath = writeCharChat(name, [
                { name: persona, is_user: true, mes: 'Ready.', send_date: '2025-05-01T00:00:00Z' },
                { name: 'Seraphina', is_user: false, mes, send_date: '2025-05-01T01:00:00Z' },
            ]);
            fs.utimesSync(filePath, mtime, mtime);
        }

        // Bob's whole-word match must not suppress Arthur's results or consume limit
        expect(await search('persona:Arthur king', { limit: 1 })).toEqual(['arthur-whole-1']);
        expect(await search('persona:Arthur king', { limit: 2 })).toEqual(['arthur-whole-1', 'arthur-whole-2']);
        expect(await search('persona:Arthur king')).toEqual(['arthur-whole-1', 'arthur-whole-2']);
    });

    test('produces identical syntax results across plain, large, compressed, and metadata reads', async () => {
        const filler = { name: 'Seraphina', is_user: false, mes: 'Lorem ipsum dolor sit amet. '.repeat(40), send_date: '2025-06-02T00:00:00Z' };
        const messages = [
            { name: 'Seraphina', is_user: false, mes: 'Opening greeting.', send_date: '2025-06-01T00:00:00Z' },
            ...Array.from({ length: 300 }, () => filler),
            { name: 'Arthur', is_user: true, mes: 'I found the hidden sword in the ruins.', send_date: '2025-06-03T00:00:00Z' },
        ];
        const contents = serializeChat({ chat_metadata: {}, user_name: 'unused', character_name: 'unused' }, messages);
        const plainPath = path.join(root, 'large-syntax.jsonl');
        const gzPath = path.join(root, 'large-syntax.jsonl.gz');
        fs.writeFileSync(plainPath, contents);
        fs.writeFileSync(gzPath, zlib.gzipSync(contents));
        expect(contents.length).toBeGreaterThan(256 * 1024);

        const queries = [
            { q: 'persona:Arthur after:2025-05-01 before:2025-07-01 hidden sword', expectedRank: 5, expectedMatch: true },
            { q: 'from:Arthur hidden sword', expectedRank: 5, expectedMatch: true },
            { q: 'from:Seraphina hidden sword', expectedRank: 0, expectedMatch: false },
            { q: 'persona:Arthur -ruins', expectedRank: 0, expectedMatch: false },
            { q: 'persona:Arthur -dragon', expectedRank: 1, expectedMatch: true },
            { q: 'after:2025-06-05', expectedRank: 0, expectedMatch: false },
        ];

        for (const { q, expectedRank, expectedMatch } of queries) {
            const matcher = chats.createChatSearchMatcher(q);
            for (const [file, withMetadata] of [[plainPath, false], [plainPath, false], [plainPath, true], [gzPath, false], [gzPath, false]]) {
                const info = await chats.getChatInfo(file, {}, withMetadata, matcher);
                expect(info.match_rank).toBe(expectedRank);
                expect(info.match).toBe(expectedMatch);
            }
        }
    });

    test('invalidates participant cache when a chat file is saved with the same size', async () => {
        const filePath = writeCharChat('same-size', [
            { name: 'Alice', is_user: true, mes: 'Hello there.', send_date: '2025-05-01T00:00:00Z' },
        ]);
        expect(await search('persona:Alice')).toEqual(['same-size']);
        expect(await search('persona:Clara')).toEqual([]);

        // Overwrite with same byte length ("Alice" -> "Clara") via trySaveChat
        await chats.trySaveChat(
            [
                { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
                { name: 'Clara', is_user: true, mes: 'Hello there.', send_date: '2025-05-01T00:00:00Z' },
            ],
            filePath,
            false,
            'test',
            'Test',
            path.join(root, 'backups'),
        );

        expect(await search('persona:Clara')).toEqual(['same-size']);
        expect(await search('persona:Alice')).toEqual([]);
    });

    test('normalizes chat tags and parses tag: / has:tag syntax', () => {
        expect(syntax.normalizeChatTags(['  Favorite  ', 'favorite', 'Boss\nFight', '', 42, 'Act   1'])).toEqual([
            'Favorite',
            'Boss Fight',
            'Act 1',
        ]);
        expect(syntax.normalizeChatTags(['a'.repeat(100)])).toEqual(['a'.repeat(64)]);

        const parsed = syntax.parseChatSearchQuery('tag:fav -tag:"bad arc" tag:="Act 1" has:tag');
        expect(parsed.hasSyntax).toBe(true);
        expect(parsed.invalid).toBe(false);
        expect(parsed.tags).toEqual([
            { value: 'fav', negated: false, exact: false },
            { value: 'bad arc', negated: true, exact: false },
            { value: 'act 1', negated: false, exact: true },
        ]);
        expect(parsed.has).toEqual([{ value: 'tag', negated: false }]);

        const invalidHas = syntax.parseChatSearchQuery('has:unknown');
        expect(invalidHas.hasSyntax).toBe(true);
        expect(invalidHas.invalid).toBe(true);
    });

    test('creates, updates, clears, and searches chat tags on character and group chats', async () => {
        const arc1Path = writeCharChat('arc-1', [
            { name: 'Seraphina', is_user: false, mes: 'Welcome to the forest.', send_date: '2025-05-01T10:00:00Z' },
        ], { chat_metadata: { integrity: 'keep-me', persona: 'knight.png' }, create_date: '2025-05-01T09:00:00Z' });
        writeCharChat('arc-10', [
            { name: 'Seraphina', is_user: false, mes: 'The final battle.', send_date: '2025-05-02T10:00:00Z' },
        ]);
        writeCharChat('untagged', [
            { name: 'Seraphina', is_user: false, mes: 'Just chatting.', send_date: '2025-05-03T10:00:00Z' },
        ]);

        const setTags = async (body) => fetch(`http://127.0.0.1:${server.address().port}/chats/tags`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });

        // Add tags to arc-1 and arc-10
        const res1 = await setTags({ avatar_url: 'Test.png', file_name: 'arc-1', tags: ['Favorite', 'Act 1', 'favorite'] });
        expect(res1.status).toBe(200);
        expect(await res1.json()).toEqual({ ok: true, tags: ['Favorite', 'Act 1'] });

        const res2 = await setTags({ avatar_url: 'Test.png', file_name: 'arc-10', tags: ['Act 10', 'Boss Fight'] });
        expect(res2.status).toBe(200);
        expect(await res2.json()).toEqual({ ok: true, tags: ['Act 10', 'Boss Fight'] });

        // Existing header metadata and message lines are preserved untouched
        const arc1Lines = fs.readFileSync(arc1Path, 'utf8').split('\n');
        expect(JSON.parse(arc1Lines[0])).toEqual({
            chat_metadata: { integrity: 'keep-me', persona: 'knight.png', tags: ['Favorite', 'Act 1'] },
            user_name: 'unused',
            character_name: 'unused',
            create_date: '2025-05-01T09:00:00Z',
        });
        expect(JSON.parse(arc1Lines[1]).mes).toBe('Welcome to the forest.');

        // Search returns tags on results and filters by tag:, exact tag:=, -tag:, has:tag, -has:tag
        expect(await search('tag:fav')).toEqual(['arc-1']);
        expect(await search('tag:"Boss Fight"')).toEqual(['arc-10']);
        expect(await search('tag:"Act 1"')).toEqual(['arc-1', 'arc-10']);
        expect(await search('tag:="Act 1"')).toEqual(['arc-1']);
        expect(await search('-tag:boss')).toEqual(['arc-1', 'untagged']);
        expect(await search('has:tag')).toEqual(['arc-1', 'arc-10']);
        expect(await search('-has:tag')).toEqual(['untagged']);
        expect(await search('tag:favorite forest')).toEqual(['arc-1']);

        const fullSearch = await fetch(`http://127.0.0.1:${server.address().port}/chats/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: 'tag:favorite', avatar_url: 'Test.png' }),
        });
        expect(await fullSearch.json()).toEqual([
            expect.objectContaining({ file_name: 'arc-1', tags: ['Favorite', 'Act 1'] }),
        ]);

        // Warm cache tag search does not reopen chat files
        const openSpy = jest.spyOn(fs.promises, 'open');
        try {
            const warmRes = await fetch(`http://127.0.0.1:${server.address().port}/chats/search`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: 'has:tag -tag:boss', avatar_url: 'Test.png' }),
            });
            expect((await warmRes.json()).map(x => x.file_name)).toEqual(['arc-1']);
            expect(openSpy).not.toHaveBeenCalled();
        } finally {
            openSpy.mockRestore();
        }

        // Clearing tags removes chat_metadata.tags and immediately updates search results
        const clearRes = await setTags({ avatar_url: 'Test.png', file_name: 'arc-1', tags: [] });
        expect(clearRes.status).toBe(200);
        expect(await clearRes.json()).toEqual({ ok: true, tags: [] });
        expect(JSON.parse(fs.readFileSync(arc1Path, 'utf8').split('\n')[0]).chat_metadata.tags).toBeUndefined();
        expect(await search('tag:fav')).toEqual([]);
        expect(await search('has:tag')).toEqual(['arc-10']);

        // Group chat tags work too
        writeGroup('party-tags', {
            'quest-1': {
                messages: [{ name: 'Alice', is_user: false, mes: 'Quest started.', send_date: '2025-05-01T10:00:00Z' }],
            },
            'quest-2': {
                messages: [{ name: 'Bob', is_user: false, mes: 'Side quest.', send_date: '2025-05-02T10:00:00Z' }],
            },
        });
        const groupTagRes = await setTags({ group_id: 'party-tags', is_group: true, file_name: 'quest-1', tags: ['Main Quest'] });
        expect(groupTagRes.status).toBe(200);
        expect(await search('tag:"Main Quest"', { group_id: 'party-tags', avatar_url: null })).toEqual(['quest-1']);

        // Validation & error cases
        expect((await setTags({ avatar_url: 'Test.png', file_name: 'missing', tags: ['x'] })).status).toBe(404);
        expect((await setTags({ avatar_url: 'Test.png', file_name: 'arc-1', tags: 'not-array' })).status).toBe(400);
        expect((await setTags({ avatar_url: '../escape.png', file_name: 'arc-1', tags: ['x'] })).status).toBe(400);
        expect((await setTags({ avatar_url: 'Test.png', file_name: '.jsonl', tags: ['x'] })).status).toBe(400);
        expect((await setTags({ avatar_url: 'Test.png', file_name: '/', tags: ['x'] })).status).toBe(400);
    });

    test('avoids mid-word false positives for tag:, char:, persona:, and from:', async () => {
        writeCharChat('nsfw-serena', [
            { name: 'Serena', is_user: false, mes: 'Hello.', send_date: '2025-05-01T10:00:00Z' },
            { name: 'Paladin', is_user: true, mes: 'Greetings.', send_date: '2025-05-01T10:01:00Z' },
        ], { chat_metadata: { tags: ['NSFW', '新東京'] } });
        writeCharChat('sfw-ren', [
            { name: 'Ren Takahashi', is_user: false, mes: 'Hello.', send_date: '2025-05-02T10:00:00Z' },
            { name: 'Al Vance', is_user: true, mes: 'Greetings.', send_date: '2025-05-02T10:01:00Z' },
        ], { chat_metadata: { tags: ['SFW'] } });

        expect(await search('tag:sfw')).toEqual(['sfw-ren']);
        expect(await search('-tag:sfw')).toEqual(['nsfw-serena']);
        expect(await search('tag:東京')).toEqual(['nsfw-serena']);
        expect(await search('char:Ren')).toEqual(['sfw-ren']);
        expect(await search('char:Takahashi')).toEqual(['sfw-ren']);
        expect(await search('persona:Al')).toEqual(['sfw-ren']);
        expect(await search('persona:Vance')).toEqual(['sfw-ren']);
        expect(await search('from:Ren')).toEqual(['sfw-ren']);
    });

    test('bulk tags chats by selection, title/syntax query, rename, remove, clear, and dry_run', async () => {
        writeCharChat('Forest Arc 1', [
            { name: 'Seraphina', is_user: false, mes: 'In the woods.', send_date: '2025-01-10T10:00:00Z' },
            { name: 'Sir Arthur', is_user: true, mes: 'Onward!', send_date: '2025-01-10T10:05:00Z' },
        ]);
        writeCharChat('Forest Arc 2', [
            { name: 'Seraphina', is_user: false, mes: 'Deeper in the woods.', send_date: '2025-02-10T10:00:00Z' },
            { name: 'Lyra', is_user: true, mes: 'Watch out.', send_date: '2025-02-10T10:05:00Z' },
        ], { chat_metadata: { tags: ['sfw'] } });
        writeCharChat('Castle Epilogue', [
            { name: 'Seraphina', is_user: false, mes: 'Back at the castle.', send_date: '2025-06-10T10:00:00Z' },
            { name: 'Sir Arthur', is_user: true, mes: 'Home at last.', send_date: '2025-06-10T10:05:00Z' },
        ], { chat_metadata: { tags: ['SFW', 'Favorite'] } });

        const bulk = async (body) => fetch(`http://127.0.0.1:${server.address().port}/chats/tags/bulk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });

        // Dry run by title query (`name:forest`) does not write to disk
        const dryRes = await bulk({ avatar_url: 'Test.png', action: 'add', tags: ['Forest'], query: 'name:forest', dry_run: true });
        expect(dryRes.status).toBe(200);
        expect(await dryRes.json()).toEqual({
            ok: true,
            matched: 2,
            updated: 2,
            dry_run: true,
            updated_files: expect.arrayContaining([
                { file_name: 'Forest Arc 1', tags: ['Forest'] },
                { file_name: 'Forest Arc 2', tags: ['sfw', 'Forest'] },
            ]),
        });
        expect(await search('tag:Forest')).toEqual([]);

        // Actual add by title query tags ALL chats with "Forest" in the title
        const addByTitle = await bulk({ avatar_url: 'Test.png', action: 'add', tags: ['Forest'], query: 'name:forest' });
        expect(addByTitle.status).toBe(200);
        expect((await addByTitle.json()).updated).toBe(2);
        expect(await search('tag:=Forest')).toEqual(['Forest Arc 1', 'Forest Arc 2']);

        // Add by explicit file_names (selected chats) skips already-present tags
        const addSelected = await bulk({ avatar_url: 'Test.png', action: 'add', tags: ['Favorite', 'Arthur'], file_names: ['Forest Arc 1', 'Castle Epilogue'] });
        expect(addSelected.status).toBe(200);
        const addSelectedData = await addSelected.json();
        expect(addSelectedData.matched).toBe(2);
        expect(addSelectedData.updated).toBe(2);
        expect(await search('tag:=Arthur')).toEqual(['Castle Epilogue', 'Forest Arc 1']);

        // Rename tag globally (case-only + dedup when target already exists)
        const renameRes = await bulk({ avatar_url: 'Test.png', action: 'rename', from_tag: 'sfw', to_tag: 'SFW', query: '' });
        expect(renameRes.status).toBe(200);
        const renameData = await renameRes.json();
        expect(renameData.updated).toBe(1); // Only Forest Arc 2 changed (`sfw` -> `SFW`); Castle Epilogue was already `SFW`
        expect(renameData.updated_files).toEqual([{ file_name: 'Forest Arc 2', tags: ['SFW', 'Forest'] }]);

        // Remove tag by persona query
        const removeRes = await bulk({ avatar_url: 'Test.png', action: 'remove', tags: ['Arthur'], query: 'persona:"Sir Arthur"' });
        expect(removeRes.status).toBe(200);
        expect((await removeRes.json()).updated).toBe(2);
        expect(await search('tag:=Arthur')).toEqual([]);

        // Clear all tags on selected chat
        const clearRes = await bulk({ avatar_url: 'Test.png', action: 'clear', file_names: ['Forest Arc 1'] });
        expect(clearRes.status).toBe(200);
        expect((await clearRes.json()).updated).toBe(1);
        expect(await search('-has:tag')).toEqual(['Forest Arc 1']);

        // Group chat bulk tagging stays scoped strictly to that group
        writeGroup('party-bulk', {
            'g-1': { messages: [{ name: 'Alice', is_user: false, mes: 'First.', send_date: '2025-05-01T00:00:00Z' }] },
            'g-2': { messages: [{ name: 'Bob', is_user: false, mes: 'Second.', send_date: '2025-05-02T00:00:00Z' }] },
        });
        const groupBulk = await bulk({ group_id: 'party-bulk', is_group: true, action: 'add', tags: ['Party'], query: 'char:Alice' });
        expect(groupBulk.status).toBe(200);
        expect((await groupBulk.json()).updated).toBe(1);
        expect(await search('tag:=Party', { group_id: 'party-bulk', avatar_url: null })).toEqual(['g-1']);

        // Error & invalid query guards
        expect((await bulk({ avatar_url: 'Test.png', action: 'bogus', tags: ['x'] })).status).toBe(400);
        expect((await bulk({ avatar_url: 'Test.png', action: 'add', tags: [] })).status).toBe(400);
        expect((await bulk({ avatar_url: 'Test.png', action: 'rename', from_tag: 'a' })).status).toBe(400);
        const invalidQueryRes = await bulk({ avatar_url: 'Test.png', action: 'add', tags: ['Nope'], query: 'after:notadate' });
        expect(invalidQueryRes.status).toBe(200);
        expect((await invalidQueryRes.json()).updated).toBe(0);
    });

    test('parses and filters branches and checkpoints via is:, has:parent, branch:, checkpoint:, and parent:', async () => {
        const parsed = syntax.parseChatSearchQuery('is:branch -is:main has:parent branch:"Forest Arc" -parent:="Other Arc"');
        expect(parsed.hasSyntax).toBe(true);
        expect(parsed.invalid).toBe(false);
        expect(parsed.is).toEqual([
            { value: 'branch', negated: false },
            { value: 'branch', negated: false },
        ]);
        expect(parsed.has).toEqual([{ value: 'parent', negated: false }]);
        expect(parsed.branches).toEqual([
            { value: 'forest arc', negated: false, exact: false },
            { value: 'other arc', negated: true, exact: true },
        ]);

        const boolParsed = syntax.parseChatSearchQuery('branch:true checkpoint:false -is:checkpoint is:root');
        expect(boolParsed.invalid).toBe(false);
        expect(boolParsed.is).toEqual([
            { value: 'branch', negated: false },
            { value: 'branch', negated: true },
            { value: 'branch', negated: true },
            { value: 'branch', negated: true },
        ]);

        const invalidIs = syntax.parseChatSearchQuery('is:unknown');
        expect(invalidIs.hasSyntax).toBe(true);
        expect(invalidIs.invalid).toBe(true);

        writeCharChat('Main Story', [
            { name: 'Elara', is_user: false, mes: 'The dragon slept.', send_date: '2025-05-01T10:00:00Z' },
        ]);
        writeCharChat('Main Story - Branch #1', [
            { name: 'Elara', is_user: false, mes: 'The dragon woke up.', send_date: '2025-05-02T10:00:00Z' },
        ], { chat_metadata: { main_chat: 'Main Story' } });
        writeCharChat('Before Boss Fight', [
            { name: 'Elara', is_user: false, mes: 'The dragon roared.', send_date: '2025-05-03T10:00:00Z' },
        ], { chat_metadata: { main_chat: 'Main Story' } });
        writeCharChat('Side Quest', [
            { name: 'Elara', is_user: false, mes: 'A tavern.', send_date: '2025-05-04T10:00:00Z' },
        ]);
        writeCharChat('Side Quest - Checkpoint #1', [
            { name: 'Elara', is_user: false, mes: 'The dragon appeared in town.', send_date: '2025-05-05T10:00:00Z' },
        ], { chat_metadata: { main_chat: 'Side Quest' } });

        // Positive & negative branch/checkpoint membership
        expect(await search('is:branch')).toEqual(['Before Boss Fight', 'Main Story - Branch #1', 'Side Quest - Checkpoint #1']);
        expect(await search('is:checkpoint')).toEqual(['Before Boss Fight', 'Main Story - Branch #1', 'Side Quest - Checkpoint #1']);
        expect(await search('has:parent')).toEqual(['Before Boss Fight', 'Main Story - Branch #1', 'Side Quest - Checkpoint #1']);
        expect(await search('branch:true')).toEqual(['Before Boss Fight', 'Main Story - Branch #1', 'Side Quest - Checkpoint #1']);
        expect(await search('-is:branch')).toEqual(['Main Story', 'Side Quest']);
        expect(await search('-is:checkpoint')).toEqual(['Main Story', 'Side Quest']);
        expect(await search('is:main')).toEqual(['Main Story', 'Side Quest']);
        expect(await search('is:root')).toEqual(['Main Story', 'Side Quest']);
        expect(await search('-has:parent')).toEqual(['Main Story', 'Side Quest']);
        expect(await search('branch:false')).toEqual(['Main Story', 'Side Quest']);

        // Filtering by parent chat name (word-start, exact, and negated)
        expect(await search('branch:"Main Story"')).toEqual(['Before Boss Fight', 'Main Story - Branch #1']);
        expect(await search('parent:side')).toEqual(['Side Quest - Checkpoint #1']);
        expect(await search('checkpoint:="Main Story"')).toEqual(['Before Boss Fight', 'Main Story - Branch #1']);
        expect(await search('branch:=Main')).toEqual([]);
        expect(await search('-branch:"Main Story"')).toEqual(['Main Story', 'Side Quest', 'Side Quest - Checkpoint #1']);

        // Combining with text search and bulk tagging
        expect(await search('-is:branch dragon')).toEqual(['Main Story']);
        expect(await search('is:branch dragon')).toEqual(['Before Boss Fight', 'Main Story - Branch #1', 'Side Quest - Checkpoint #1']);
        expect(await search('is:bogus')).toEqual([]);

        // Search results include main_chat parent metadata for tree grouping
        const rawRes = await fetch(`http://127.0.0.1:${server.address().port}/chats/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: '', avatar_url: 'Test.png' }),
        });
        expect(rawRes.status).toBe(200);
        const byName = new Map((await rawRes.json()).map(item => [item.file_name, item]));
        expect(byName.get('Main Story')?.main_chat).toBe('');
        expect(byName.get('Main Story - Branch #1')?.main_chat).toBe('Main Story');
        expect(byName.get('Before Boss Fight')?.main_chat).toBe('Main Story');
        expect(byName.get('Side Quest - Checkpoint #1')?.main_chat).toBe('Side Quest');
    });

    test('parses boolean expressions with precedence, grouping, NOR, XOR, and natural-language safety', () => {
        // Lowercase English words and casual parentheticals stay verbatim plain text
        for (const plain of [
            'the king and queen',
            'to be or not to be',
            'neither here nor there',
            'Alice (laughing)',
            'hello :)',
            '"char:Alice OR char:Bob"',
            '"NOT dragon"',
        ]) {
            const parsed = syntax.parseChatSearchQuery(plain);
            expect(parsed.hasSyntax).toBe(false);
            expect(parsed.hasExpressions).toBe(false);
            expect(parsed.invalid).toBe(false);
            expect(parsed.text).toBe(plain);
        }

        // Valid boolean expressions
        const complex = syntax.parseChatSearchQuery('(char:Alice OR char:Bob) AND NOT tag:Archive');
        expect(complex.hasSyntax).toBe(true);
        expect(complex.hasExpressions).toBe(true);
        expect(complex.invalid).toBe(false);
        expect(complex.expression).toMatchObject({
            type: 'and',
            children: [
                {
                    type: 'or',
                    children: [
                        { type: 'filter', kind: 'character', filter: { value: 'alice', negated: false } },
                        { type: 'filter', kind: 'character', filter: { value: 'bob', negated: false } },
                    ],
                },
                {
                    type: 'not',
                    child: { type: 'filter', kind: 'tag', filter: { value: 'archive', negated: false } },
                },
            ],
        });

        // Precedence: NOT > AND (implicit or explicit) > XOR > OR / NOR
        const prec = syntax.parseChatSearchQuery('tag:A OR tag:B AND NOT tag:C');
        expect(prec.invalid).toBe(false);
        expect(prec.expression?.type).toBe('or');
        expect(prec.expression?.children[1]?.type).toBe('and');
        expect(prec.expression?.children[1]?.children[1]?.type).toBe('not');

        // Function-style NOR(...) and infix NOR flatten N-ary children cleanly
        const norFunc = syntax.parseChatSearchQuery('NOR(tag:Draft, tag:Archive, tag:NSFW)');
        expect(norFunc.invalid).toBe(false);
        expect(norFunc.expression).toMatchObject({
            type: 'nor',
            children: [
                { type: 'filter', kind: 'tag', filter: { value: 'draft' } },
                { type: 'filter', kind: 'tag', filter: { value: 'archive' } },
                { type: 'filter', kind: 'tag', filter: { value: 'nsfw' } },
            ],
        });

        const norInfix = syntax.parseChatSearchQuery('tag:Draft NOR tag:Archive NOR tag:NSFW');
        expect(norInfix.invalid).toBe(false);
        expect(norInfix.expression?.type).toBe('nor');
        expect(norInfix.expression?.children).toHaveLength(3);

        // Shorthand `-(...)` and implicit AND before `NOR(...)`
        const negGroup = syntax.parseChatSearchQuery('persona:Arthur -(tag:Draft OR tag:Archive)');
        expect(negGroup.invalid).toBe(false);
        expect(negGroup.needsPersonaRegistry).toBe(true);
        expect(negGroup.expression?.type).toBe('and');
        expect(negGroup.expression?.children[1]?.type).toBe('not');

        const implicitNor = syntax.parseChatSearchQuery('persona:Arthur NOR(tag:Draft, tag:Archive)');
        expect(implicitNor.invalid).toBe(false);
        expect(implicitNor.expression?.type).toBe('and');
        expect(implicitNor.expression?.children[1]?.type).toBe('nor');

        // Infix NOR with parenthesized RHS must parse as NOR(lhs, rhs), not lhs AND NOT(rhs)
        const infixNorGrouped = syntax.parseChatSearchQuery('tag:Draft NOR (tag:Archive OR tag:SFW)');
        expect(infixNorGrouped.invalid).toBe(false);
        expect(infixNorGrouped.expression).toMatchObject({
            type: 'nor',
            children: [
                { type: 'filter', kind: 'tag', filter: { value: 'draft' } },
                {
                    type: 'or',
                    children: [
                        { type: 'filter', kind: 'tag', filter: { value: 'archive' } },
                        { type: 'filter', kind: 'tag', filter: { value: 'sfw' } },
                    ],
                },
            ],
        });

        // Explicitly grouped `(A NOR B) NOR C` and `NOR(A, B) NOR C` preserve non-associativity
        const groupedNorChain = syntax.parseChatSearchQuery('(tag:A NOR tag:B) NOR tag:C');
        expect(groupedNorChain.invalid).toBe(false);
        expect(groupedNorChain.expression).toMatchObject({
            type: 'nor',
            children: [
                {
                    type: 'nor',
                    children: [
                        { type: 'filter', kind: 'tag', filter: { value: 'a' } },
                        { type: 'filter', kind: 'tag', filter: { value: 'b' } },
                    ],
                },
                { type: 'filter', kind: 'tag', filter: { value: 'c' } },
            ],
        });
        const funcNorThenInfix = syntax.parseChatSearchQuery('NOR(tag:A, tag:B) NOR tag:C');
        expect(funcNorThenInfix.invalid).toBe(false);
        expect(funcNorThenInfix.expression).toEqual(groupedNorChain.expression);

        // Unquoted filter values with balanced parentheses work inside grouped expressions
        const parenInFilter = syntax.parseChatSearchQuery('(name:Alice(1) OR name:Bob)');
        expect(parenInFilter.invalid).toBe(false);
        expect(parenInFilter.expression).toMatchObject({
            type: 'or',
            children: [
                { type: 'filter', kind: 'name', filter: { value: 'alice(1)' } },
                { type: 'filter', kind: 'name', filter: { value: 'bob' } },
            ],
        });

        // Parenthesized single text atoms stay separate clauses instead of merging into a same-message phrase
        const groupedTextClauses = syntax.parseChatSearchQuery('tag:Favorite (dragon) (castle)');
        expect(groupedTextClauses.invalid).toBe(false);
        expect(groupedTextClauses.expression).toMatchObject({
            type: 'and',
            children: [
                { type: 'filter', kind: 'tag', filter: { value: 'favorite' } },
                { type: 'text', text: 'dragon', grouped: true },
                { type: 'text', text: 'castle', grouped: true },
            ],
        });

        // Emoticons stay valid alongside filters in flat mode
        const emoticonWithFilter = syntax.parseChatSearchQuery('tag:SFW hello :)');
        expect(emoticonWithFilter.invalid).toBe(false);
        expect(emoticonWithFilter.hasExpressions).toBe(false);
        expect(emoticonWithFilter.text).toBe('hello :)');

        // Malformed boolean expressions mark `invalid: true` (safe 0 matches)
        for (const bad of [
            '(tag:SFW',
            'tag:SFW)',
            'tag:SFW AND dragon)',
            '((tag:SFW)',
            'tag:SFW AND ()',
            'OR tag:SFW',
            'tag:SFW OR',
            'AND tag:SFW',
            'tag:SFW AND',
            'NOT',
            'tag:SFW NOT',
            'NOT tag: tag:Favorite',
            'NOR()',
            'NOR(tag:SFW,)',
            'NOR(, tag:SFW)',
            'tag:SFW OR after:notadate',
            '('.repeat(70) + 'tag:SFW' + ')'.repeat(70),
        ]) {
            const parsed = syntax.parseChatSearchQuery(bad);
            expect(parsed.hasSyntax).toBe(true);
            expect(parsed.invalid).toBe(true);
        }
    });

    test('evaluates AND, OR, NOT, NOR, XOR, and grouped expressions across metadata, participants, and messages', async () => {
        writeSettings(
            {
                'arthur.png': 'Sir Arthur',
                'lyra.png': 'Lyra',
            },
            {
                'arthur.png': { title: 'Paladin' },
            },
        );

        writeGroup('party-expr', {
            'alice-fav': {
                header: { create_date: '2025-02-10T10:00:00Z', chat_metadata: { persona: 'arthur.png', tags: ['Favorite', 'SFW'] } },
                messages: [
                    { name: 'Alice', is_user: false, mes: 'The dragon slept in the mountains.', send_date: '2025-02-10T10:01:00Z' },
                    { name: 'Sir Arthur', is_user: true, original_avatar: 'arthur.png', mes: 'We march to the castle at dawn.', send_date: '2025-02-10T10:05:00Z' },
                ],
            },
            'bob-draft': {
                header: { create_date: '2025-02-20T10:00:00Z', chat_metadata: { persona: 'arthur.png', tags: ['Draft'] } },
                messages: [
                    { name: 'Bob', is_user: false, mes: 'A wyvern circled overhead.', send_date: '2025-02-20T10:01:00Z' },
                ],
            },
            'alice-bob-archive': {
                header: { create_date: '2025-06-01T10:00:00Z', chat_metadata: { persona: 'lyra.png', tags: ['Archive'] } },
                messages: [
                    { name: 'Alice', is_user: false, mes: 'The king sat upon the throne.', send_date: '2025-06-01T10:01:00Z' },
                    { name: 'Bob', is_user: false, mes: 'He ruled the forest.', send_date: '2025-06-01T10:02:00Z' },
                ],
            },
            'charlie-kingdom': {
                header: { create_date: '2025-07-01T10:00:00Z', chat_metadata: { persona: 'lyra.png', tags: ['SFW'] } },
                messages: [
                    { name: 'Charlie', is_user: false, mes: 'The kingdom looked peaceful while looking west.', send_date: '2025-07-01T10:01:00Z' },
                ],
            },
            'prefix-dragons': {
                header: { create_date: '2025-08-01T10:00:00Z', chat_metadata: { persona: 'arthur.png', tags: [] } },
                messages: [
                    { name: 'Charlie', is_user: false, mes: 'Many dragons flew overhead.', send_date: '2025-08-01T10:01:00Z' },
                ],
            },
        });

        const opts = { group_id: 'party-expr', avatar_url: null };

        // Grouped OR + AND NOT
        expect(await search('(char:Alice OR char:Bob) AND NOT tag:Archive', opts)).toEqual(['alice-fav', 'bob-draft']);

        // Persona AND grouped text OR (exact "dragon" / "wyvern" outrank prefix "dragons")
        expect(await search('persona:"Sir Arthur" AND (dragon OR wyvern)', opts)).toEqual(['alice-fav', 'bob-draft']);

        // NOR(...) function, infix NOR, NOT (...), and -(...)
        expect(await search('NOR(tag:Draft, tag:Archive)', opts)).toEqual(['alice-fav', 'charlie-kingdom', 'prefix-dragons']);
        expect(await search('tag:Draft NOR tag:Archive', opts)).toEqual(['alice-fav', 'charlie-kingdom', 'prefix-dragons']);
        expect(await search('NOT (tag:Draft OR tag:Archive)', opts)).toEqual(['alice-fav', 'charlie-kingdom', 'prefix-dragons']);
        expect(await search('-(tag:Draft OR tag:Archive)', opts)).toEqual(['alice-fav', 'charlie-kingdom', 'prefix-dragons']);
        expect(await search('NOR(tag:Draft, tag:Archive, tag:SFW)', opts)).toEqual(['prefix-dragons']);
        expect(await search('tag:Draft NOR tag:Archive NOR tag:SFW', opts)).toEqual(['prefix-dragons']);
        // Infix NOR with parenthesized RHS excludes BOTH sides
        expect(await search('tag:Draft NOR (tag:Archive OR tag:SFW)', opts)).toEqual(['prefix-dragons']);
        // Explicitly grouped `(A NOR B) NOR C` evaluates as `!(!(A || B) || C)` = `(A || B) && !C`
        expect(await search('(tag:Draft NOR tag:Archive) NOR tag:SFW', opts)).toEqual(['alice-bob-archive', 'bob-draft']);
        expect(await search('NOR(tag:Draft, tag:Archive) NOR tag:SFW', opts)).toEqual(['alice-bob-archive', 'bob-draft']);

        // Date range AND group OR metadata tag
        expect(await search('(after:2025-02-01 before:2025-03-01) OR tag:Archive', opts)).toEqual(['alice-bob-archive', 'alice-fav', 'bob-draft']);

        // XOR: Alice or Bob, but NOT both
        expect(await search('char:Alice XOR char:Bob', opts)).toEqual(['alice-fav', 'bob-draft']);

        // Explicit AND and separately grouped atoms match terms across different messages in the same chat
        expect(await search('dragon AND castle', opts)).toEqual(['alice-fav']);
        expect(await search('tag:Favorite (dragon) (castle)', opts)).toEqual(['alice-fav']);
        // Plain adjacency without AND still requires same message
        expect(await search('dragon castle', opts)).toEqual([]);

        // Negated text inside NOT / NOR uses strict whole-word matching (doesn't exclude "kingdom" or "looking")
        expect(await search('NOT king', opts)).toEqual(['alice-fav', 'bob-draft', 'charlie-kingdom', 'prefix-dragons']);
        expect(await search('NOR(king, wyvern)', opts)).toEqual(['alice-fav', 'charlie-kingdom', 'prefix-dragons']);

        // Double negation restores positive matching
        expect(await search('NOT NOT tag:Favorite', opts)).toEqual(['alice-fav']);

        // Mixed metadata OR text keeps metadata matches at top tier alongside whole-word text matches
        expect(await search('tag:Favorite OR wyvern', opts)).toEqual(['alice-fav', 'bob-draft']);
        expect(await search('tag:Archive OR dragon', opts)).toEqual(['alice-bob-archive', 'alice-fav']);
        // Non-adjacent multi-word whole matches (rank 3) are NOT dropped by metadata or single-word OR siblings
        expect(await search('tag:Draft OR dragon mountains', opts)).toEqual(['alice-fav', 'bob-draft']);
        expect(await search('wyvern OR dragon mountains', opts)).toEqual(['alice-fav', 'bob-draft']);
        // Metadata OR text does not suppress prefix-only matches when no whole-word text match exists
        expect(await search('tag:Draft OR kingd', opts)).toEqual(['bob-draft', 'charlie-kingdom']);

        // Speaker scoping (`from:`) inside boolean expressions
        expect(await search('from:Alice AND (dragon OR king)', opts)).toEqual(['alice-bob-archive', 'alice-fav']);
        expect(await search('(from:Alice dragon) OR (from:Bob wyvern)', opts)).toEqual(['alice-fav', 'bob-draft']);
        expect(await search('(from:Alice OR from:Bob) AND forest', opts)).toEqual(['alice-bob-archive']);
        expect(await search('(from:Alice OR from:Charlie) AND wyvern', opts)).toEqual([]);
        // Nested AND (e.g. from persistent saved filters) preserves `from:` speaker scoping
        expect(await search('(from:Alice AND tag:Archive) AND forest', opts)).toEqual([]);
        expect(await search('(from:Alice AND tag:Archive) AND king', opts)).toEqual(['alice-bob-archive']);
        // Negated `from:Alice AND term` scopes `term` to Alice so excluded middle holds
        expect(await search('from:Alice AND forest', opts)).toEqual([]);
        expect(await search('NOT (from:Alice AND forest)', opts)).toEqual(['alice-bob-archive', 'alice-fav', 'bob-draft', 'charlie-kingdom', 'prefix-dragons']);
        expect(await search('NOR(from:Alice AND forest, tag:Draft)', opts)).toEqual(['alice-bob-archive', 'alice-fav', 'charlie-kingdom', 'prefix-dragons']);
        expect(await search('NOT (from:Alice AND king)', opts)).toEqual(['alice-fav', 'bob-draft', 'charlie-kingdom', 'prefix-dragons']);
        // `from:` inside OR does NOT scope unrelated text siblings
        expect(await search('from:Alice OR wyvern', opts)).toEqual(['alice-bob-archive', 'alice-fav', 'bob-draft']);

        // Malformed expressions safely return empty results
        expect(await search('(char:Alice OR', opts)).toEqual([]);
        expect(await search('NOR()', opts)).toEqual([]);
    });

    test('evaluates boolean expressions consistently across large, compressed, metadata, limit, and bulk-tag paths', async () => {
        const filler = 'x'.repeat(3000);
        const bigMessages = Array.from({ length: 400 }, (_, i) => ({
            name: i % 2 === 0 ? 'Alice' : 'User',
            is_user: i % 2 === 1,
            mes: i === 395 ? `Found a hidden wyvern ${filler}` : `Message ${i} ${filler}`,
            send_date: '2025-04-01T10:00:00Z',
        }));

        const plainPath = writeCharChat('plain-fav', [
            { name: 'Alice', is_user: false, mes: 'The dragon slept.', send_date: '2025-04-01T10:00:00Z' },
        ], { chat_metadata: { tags: ['Favorite'] } });
        const draftPath = writeCharChat('plain-draft', [
            { name: 'Alice', is_user: false, mes: 'The dragon slept.', send_date: '2025-04-02T10:00:00Z' },
        ], { chat_metadata: { tags: ['Draft'] } });
        const largePath = writeCharChat('large-wyvern', bigMessages, { chat_metadata: { tags: ['SFW'] } });

        const gzPath = path.join(root, 'chats', 'Test', 'compressed-wyvern.jsonl.gz');
        fs.writeFileSync(gzPath, zlib.gzipSync(fs.readFileSync(largePath)));

        // Streaming (large, compressed, and withMetadata) paths match identical boolean expressions
        const exprMatcher = chats.createChatSearchMatcher('(tag:Favorite OR wyvern) AND NOT tag:Draft');
        for (const [filePath, withMetadata, expected] of [
            [plainPath, false, true],
            [plainPath, true, true],
            [draftPath, false, false],
            [draftPath, true, false],
            [largePath, false, true],
            [largePath, true, true],
            [gzPath, false, true],
        ]) {
            const info = await chats.getChatInfo(filePath, {}, withMetadata, exprMatcher);
            expect(info.filters_matched).toBe(expected);
            expect(info.match).toBe(expected);
        }

        // Limit pagination with pure-boolean expressions
        expect(await search('NOR(tag:Draft, tag:Missing)', { limit: 1 })).toHaveLength(1);
        expect(await search('NOR(tag:Draft, tag:Missing)')).toEqual(['large-wyvern', 'plain-fav']);

        // Bulk tag editing accepts boolean expressions as query
        const bulkResponse = await fetch(`http://127.0.0.1:${server.address().port}/chats/tags/bulk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar_url: 'Test.png',
                action: 'add',
                tags: ['Reviewed'],
                query: '(tag:Favorite OR wyvern) AND NOT tag:Draft',
            }),
        });
        expect(bulkResponse.status).toBe(200);
        const bulkBody = await bulkResponse.json();
        expect(bulkBody.matched).toBe(2);
        expect(bulkBody.updated).toBe(2);
        expect(await search('tag:=Reviewed')).toEqual(['large-wyvern', 'plain-fav']);

        // Bulk tag query with metadata OR non-adjacent multi-word phrase keeps both branches
        const bulkMixedResponse = await fetch(`http://127.0.0.1:${server.address().port}/chats/tags/bulk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar_url: 'Test.png',
                action: 'add',
                tags: ['DryCheck'],
                dry_run: true,
                query: 'tag:Favorite OR Found wyvern',
            }),
        });
        expect(bulkMixedResponse.status).toBe(200);
        const bulkMixedBody = await bulkMixedResponse.json();
        expect(bulkMixedBody.matched).toBe(2);
    });
});
