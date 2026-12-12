import { beforeAll, describe, test, expect, jest } from '@jest/globals';

jest.unstable_mockModule('../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: () => null,
        setItem: () => {},
    },
}));

/** @type {import('../public/scripts/chat-tags.js')} */
let chatTags;

beforeAll(async () => {
    chatTags = await import('../public/scripts/chat-tags.js');
});

/**
 * Creates an in-memory AccountStorage stub for testing.
 */
function createMemoryStorage() {
    const map = new Map();
    return {
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => map.set(key, String(value)),
    };
}

describe('Chat tags colors, library, and persistent filters', () => {
    test('normalizes hex colors and computes readable contrast text color', () => {
        expect(chatTags.normalizeHexColor('#2E7D32')).toBe('#2e7d32');
        expect(chatTags.normalizeHexColor('#f0a')).toBe('#ff00aa');
        expect(chatTags.normalizeHexColor('red')).toBe('');
        expect(chatTags.getContrastTextColor('#2e7d32')).toBe('#ffffff');
        expect(chatTags.getContrastTextColor('#ffeb3b')).toBe('#111111');
    });

    test('manages tag library, custom tag colors, renames, and deletions', () => {
        const storage = createMemoryStorage();
        chatTags.rememberChatTags(['SFW', 'Forest Arc', 'sfw'], storage);
        expect(chatTags.getChatTagsLibrary(storage)).toEqual(['SFW', 'Forest Arc']);

        chatTags.setChatTagStyle('SFW', '#2e7d32', '', storage);
        expect(chatTags.getChatTagStyle('sfw', storage)).toEqual({ bg: '#2e7d32', fg: '#ffffff' });

        // Renaming migrates both the library entry and its color
        chatTags.renameInChatTagsLibrary('SFW', 'Safe', storage);
        expect(chatTags.getChatTagsLibrary(storage)).toEqual(['Safe', 'Forest Arc']);
        expect(chatTags.getChatTagStyle('SFW', storage)).toBeNull();
        expect(chatTags.getChatTagStyle('Safe', storage)).toEqual({ bg: '#2e7d32', fg: '#ffffff' });

        // Resetting clears color while keeping the library entry
        chatTags.setChatTagStyle('Safe', '', '', storage);
        expect(chatTags.getChatTagStyle('Safe', storage)).toBeNull();

        // Removing deletes from library and clears style
        chatTags.setChatTagStyle('Forest Arc', '#1565c0', '', storage);
        chatTags.removeFromChatTagsLibrary('Forest Arc', storage);
        expect(chatTags.getChatTagsLibrary(storage)).toEqual(['Safe']);
        expect(chatTags.getChatTagStyle('Forest Arc', storage)).toBeNull();
    });

    test('parses comma-separated tags and formats exact tag tokens', () => {
        expect(chatTags.parseCommaSeparatedTags('SFW, Forest Arc, sfw,  , Boss Fight')).toEqual(['SFW', 'Forest Arc', 'Boss Fight']);
        expect(chatTags.formatChatTagSearchToken('SFW')).toBe('tag:=SFW');
        expect(chatTags.formatChatTagSearchToken('Boss Fight')).toBe('tag:="Boss Fight"');
        expect(chatTags.extractTagNameFromFilterQuery('tag:=SFW')).toBe('SFW');
        expect(chatTags.extractTagNameFromFilterQuery('tag:="Boss Fight"')).toBe('Boss Fight');
        expect(chatTags.extractTagNameFromFilterQuery('persona:Arthur')).toBeNull();
    });

    test('builds filter queries and composes persistent filters with live search', () => {
        expect(chatTags.buildFilterQueryFromBuilder('tag', 'SFW')).toBe('tag:=SFW');
        expect(chatTags.buildFilterQueryFromBuilder('exclude-tag', 'NSFW')).toBe('-tag:=NSFW');
        expect(chatTags.buildFilterQueryFromBuilder('persona', 'Sir Arthur')).toBe('persona:"Sir Arthur"');
        expect(chatTags.buildFilterQueryFromBuilder('character', 'Elara Vance')).toBe('char:"Elara Vance"');
        expect(chatTags.buildFilterQueryFromBuilder('after', '2025-01-01')).toBe('after:2025-01-01');
        expect(chatTags.buildFilterQueryFromBuilder('untagged', '')).toBe('-has:tag');
        expect(chatTags.buildFilterQueryFromBuilder('main-only', '')).toBe('-is:branch');
        expect(chatTags.buildFilterQueryFromBuilder('branches-only', '')).toBe('is:branch');

        const storage = createMemoryStorage();
        const charA = chatTags.getChatScopeKey('Seraphina.png', null);
        const charB = chatTags.getChatScopeKey('Alice.png', null);

        const globalSfw = chatTags.createSavedChatFilter({ label: 'SFW only', query: 'tag:=SFW', enabled: true, scope: 'global' }, storage);
        const arthurOnly = chatTags.createSavedChatFilter({ label: 'Arthur', query: 'persona:"Sir Arthur"', enabled: true, scope: charA }, storage);

        expect(chatTags.getSavedChatFiltersForScope(charA, storage)).toHaveLength(2);
        expect(chatTags.getSavedChatFiltersForScope(charB, storage).map(f => f.id)).toEqual([globalSfw.id]);

        const activeA = chatTags.getSavedChatFiltersForScope(charA, storage).filter(f => f.enabled);
        expect(chatTags.composeEffectiveChatSearchQuery('dragon', activeA)).toBe('tag:=SFW persona:"Sir Arthur" dragon');
        expect(chatTags.composeEffectiveChatSearchQuery('dragon OR wyvern', activeA)).toBe('tag:=SFW persona:"Sir Arthur" (dragon OR wyvern)');
        expect(chatTags.composeEffectiveChatSearchQuery('dragon', [{ query: 'tag:=SFW OR tag:=Safe' }])).toBe('(tag:=SFW OR tag:=Safe) dragon');
        expect(chatTags.composeEffectiveChatSearchQuery('dragon OR wyvern', [])).toBe('dragon OR wyvern');

        chatTags.toggleSavedChatFilter(arthurOnly.id, storage);
        expect(chatTags.getSavedChatFiltersForScope(charA, storage).filter(f => f.enabled).map(f => f.id)).toEqual([globalSfw.id]);

        expect(chatTags.disableAllActiveChatFilters(charA, storage)).toBe(true);
        expect(chatTags.getSavedChatFiltersForScope(charA, storage).filter(f => f.enabled)).toEqual([]);

        expect(chatTags.deleteSavedChatFilter(globalSfw.id, storage)).toBe(true);
        expect(chatTags.getSavedChatFiltersForScope(charA, storage).map(f => f.id)).toEqual([arthurOnly.id]);
    });
});
