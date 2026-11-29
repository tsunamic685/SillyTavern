import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

/**
 * Scans a chat with the given entries.
 * @param {import('@playwright/test').Page} page
 * @param {object} options
 * @param {object[]} options.entries Entries
 * @param {string[]} [options.messages] Chat messages, starting with the last one
 * @param {boolean} [options.recursive] Whether recursive scanning is enabled
 * @param {number} [options.depth] Global scan depth
 * @param {number} [options.minActivations] Minimum number of activations
 * @param {string} [options.injection] Text of an injection that is scanned
 * @param {object} [options.globalScanData] Additional matching sources
 * @returns {Promise<string[]>} Comments of the activated entries
 */
async function scan(page, options) {
    return await page.evaluate(async ({ entries, messages = [], recursive = true, depth = 2, minActivations = 0, injection = '', globalScanData = {} }) => {
        const worldInfo = await import('/scripts/world-info.js');
        const { eventSource, event_types, setExtensionPrompt } = window.SillyTavern.getContext();

        worldInfo.setWorldInfoSettings({
            world_info_recursive: recursive,
            world_info_depth: depth,
            world_info_min_activations: minActivations,
            world_info_max_recursion_steps: 0,
            world_info_match_whole_words: true,
            world_info_case_sensitive: false,
            world_info_budget: 100,
        }, { world_names: [] });

        const listener = (data) => data.globalLore.push(...entries.map((entry, uid) => ({
            ...worldInfo.newWorldInfoEntryTemplate,
            uid,
            world: 'Test',
            keysecondary: [],
            probability: 100,
            characterFilter: { isExclude: false, names: [], tags: [] },
            ...entry,
        })));

        eventSource.on(event_types.WORLDINFO_ENTRIES_LOADED, listener);
        setExtensionPrompt('test_scan_depth', injection, 1, 0, true);
        try {
            const result = await worldInfo.checkWorldInfo(messages, 100000, true, { trigger: 'normal', ...globalScanData });
            return [...result.allActivatedEntries].map(x => x.comment).sort();
        } finally {
            eventSource.removeListener(event_types.WORLDINFO_ENTRIES_LOADED, listener);
            setExtensionPrompt('test_scan_depth', '', 1, 0, false);
        }
    }, options);
}

test.describe('World Info scan depth 0', () => {
    test.beforeEach(testSetup.awaitST);

    const messages = ['A cow named Bessie.', 'And a cat.'];
    const bessie = { comment: 'Bessie', key: ['Bessie'], content: 'Bessie is friends with Rufus.' };
    const rufus = { comment: 'Rufus', key: ['Rufus'], content: 'Rufus is a dog.', scanDepth: 0 };

    test('does not scan chat messages', async ({ page }) => {
        expect(await scan(page, { messages, entries: [{ ...bessie, scanDepth: 0 }] })).toEqual([]);
        expect(await scan(page, { messages, entries: [bessie], depth: 0 })).toEqual([]);
        expect(await scan(page, { messages, entries: [bessie], depth: 1 })).toEqual(['Bessie']);
    });

    test('scans recursed entries', async ({ page }) => {
        expect(await scan(page, { messages, entries: [bessie, rufus] })).toEqual(['Bessie', 'Rufus']);
        expect(await scan(page, { messages, entries: [bessie, rufus], recursive: false })).toEqual(['Bessie']);
        expect(await scan(page, { messages, entries: [bessie, { ...rufus, excludeRecursion: true }] })).toEqual(['Bessie']);
        expect(await scan(page, { messages, entries: [{ ...bessie, preventRecursion: true }, rufus] })).toEqual(['Bessie']);
    });

    test('scans injections', async ({ page }) => {
        expect(await scan(page, { messages, entries: [rufus], injection: 'Remember Rufus.' })).toEqual(['Rufus']);
        expect(await scan(page, { messages, entries: [{ ...rufus, scanDepth: null }], depth: 0, injection: 'Remember Rufus.' })).toEqual(['Rufus']);
        expect(await scan(page, { messages, entries: [rufus], injection: 'Remember the dog.' })).toEqual([]);
    });

    test('scans additional matching sources of the entry', async ({ page }) => {
        const globalScanData = { characterDescription: 'Owner of Rufus.' };
        expect(await scan(page, { messages, entries: [{ ...rufus, matchCharacterDescription: true }], globalScanData })).toEqual(['Rufus']);
        expect(await scan(page, { messages, entries: [rufus], globalScanData })).toEqual([]);
    });

    test('does not match anything without a text to scan', async ({ page }) => {
        const entries = ['/./', '/[^]/', '/\\x01/'].map(key => ({ comment: key, key: [key], content: 'x', scanDepth: 0 }));
        expect(await scan(page, { messages, entries })).toEqual([]);
    });

    test('min activations continue with the last message', async ({ page }) => {
        expect(await scan(page, { messages, entries: [bessie], depth: 0, minActivations: 1 })).toEqual(['Bessie']);
    });
});
