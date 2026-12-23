import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const MOBILE_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const LONG_NAME = 'a tag with a name that is too long for the screen of a phone';

/**
 * Writes books to the server without going through the page's cache.
 * @param {import('@playwright/test').Page} page
 * @param {Record<string, object>} books Entry of each book, by the name of the book
 */
async function writeBooks(page, books) {
    await page.evaluate(async (books) => {
        const { getRequestHeaders, updateWorldInfoList } = window.SillyTavern.getContext();
        for (const [name, entry] of Object.entries(books)) {
            const data = { entries: { 0: { uid: 0, key: ['a'], keysecondary: [], comment: name, content: 'text', ...entry } } };
            await fetch('/api/worldinfo/edit', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ name, data }) });
        }
        await updateWorldInfoList();
    }, books);
}

/**
 * Reads the first entry of a book as it is stored on the server.
 * @param {import('@playwright/test').Page} page
 * @param {string} name Name of the book
 * @returns {Promise<object|undefined>} The entry
 */
async function readEntry(page, name) {
    return await page.evaluate(async (name) => {
        const { getRequestHeaders } = window.SillyTavern.getContext();
        const response = await fetch('/api/worldinfo/get', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ name }) });
        return (await response.json()).entries?.[0];
    }, name);
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string[]} names Names of the books
 */
async function deleteBooks(page, names) {
    await page.evaluate(async (names) => {
        const { deleteWorldInfo } = await import('/scripts/world-info.js');
        for (const name of names) await deleteWorldInfo(name);
    }, names);
}

test.describe('World Info saving', () => {
    test.beforeEach(testSetup.awaitST);

    test('waiting edits of one book survive saving and loading others', async ({ page }) => {
        const names = ['CF_SAVE_A', 'CF_SAVE_B', 'CF_SAVE_C'];
        const legacyFilter = { isExclude: false, names: ['Alice'], tags: [] };
        await writeBooks(page, { CF_SAVE_A: {}, CF_SAVE_B: {}, CF_SAVE_C: { characterFilter: legacyFilter } });

        const loadedFilter = await page.evaluate(async () => {
            const { loadWorldInfo, saveWorldInfo } = await import('/scripts/world-info.js');
            const [a, b] = [await loadWorldInfo('CF_SAVE_A'), await loadWorldInfo('CF_SAVE_B')];
            a.entries[0].content = 'edited A';
            b.entries[0].content = 'edited B';
            await saveWorldInfo('CF_SAVE_A', a);
            await saveWorldInfo('CF_SAVE_B', b, true);
            return (await loadWorldInfo('CF_SAVE_C')).entries[0].characterFilter;
        });

        expect(loadedFilter).toEqual([{ type: 'character', name: 'Alice', state: 'oneOf' }]);
        await expect.poll(async () => (await readEntry(page, 'CF_SAVE_A')).content).toBe('edited A');
        expect((await readEntry(page, 'CF_SAVE_B')).content).toBe('edited B');
        // Loading an older book does not rewrite its file
        expect((await readEntry(page, 'CF_SAVE_C')).characterFilter).toEqual(legacyFilter);
        await deleteBooks(page, names);
    });

    test('a waiting save does not bring back a deleted book', async ({ page }) => {
        await writeBooks(page, { CF_DELETE_A: {}, CF_DELETE_B: {} });
        await page.evaluate(async () => {
            const { deleteWorldInfo, loadWorldInfo, saveWorldInfo } = await import('/scripts/world-info.js');
            const [a, b] = [await loadWorldInfo('CF_DELETE_A'), await loadWorldInfo('CF_DELETE_B')];
            b.entries[0].content = 'edited B';
            await saveWorldInfo('CF_DELETE_A', a);
            await deleteWorldInfo('CF_DELETE_A');
            // Saved after the time at which the deleted book would have been
            await saveWorldInfo('CF_DELETE_B', b);
        });
        await expect.poll(async () => (await readEntry(page, 'CF_DELETE_B')).content).toBe('edited B');
        expect(await readEntry(page, 'CF_DELETE_A')).toBeUndefined();
        await deleteBooks(page, ['CF_DELETE_B']);
    });
});

test.describe('World Info failed delete', () => {
    test.beforeEach(testSetup.awaitST);
    test.afterEach(async ({ page }) => await deleteBooks(page, ['CF_FAILED_DELETE']));

    test('keeps waiting edits when the request fails', async ({ page }) => {
        await writeBooks(page, { CF_FAILED_DELETE: {} });
        await page.route('**/api/worldinfo/delete', route => route.abort());
        await page.evaluate(async () => {
            const { deleteWorldInfo, loadWorldInfo, saveWorldInfo } = await import('/scripts/world-info.js');
            const data = await loadWorldInfo('CF_FAILED_DELETE');
            data.entries[0].content = 'edited';
            await saveWorldInfo('CF_FAILED_DELETE', data);
            await deleteWorldInfo('CF_FAILED_DELETE').catch(() => {});
        });
        await page.unroute('**/api/worldinfo/delete');
        await expect.poll(async () => (await readEntry(page, 'CF_FAILED_DELETE')).content).toBe('edited');
    });
});

test.describe('World Info legacy filter fields', () => {
    test.beforeEach(testSetup.awaitST);
    test.afterEach(async ({ page }) => await deleteBooks(page, ['CF_COMMANDS']));

    test('/setentryfield keeps exclude, also when it is set before the tags', async ({ page }) => {
        await writeBooks(page, { CF_COMMANDS: {} });
        const result = await page.evaluate(async () => {
            const { executeSlashCommandsWithOptions, tags } = window.SillyTavern.getContext();
            const { loadWorldInfo } = await import('/scripts/world-info.js');
            const run = async (command) => (await executeSlashCommandsWithOptions(command)).pipe;
            const added = [{ id: 'cf-1', name: 'cf one' }, { id: 'cf-2', name: 'cf two' }];
            tags.push(...added);
            try {
                await run('/setentryfield file=CF_COMMANDS uid=0 field=characterFilterExclude true');
                const excludeWhenEmpty = await run('/getentryfield file=CF_COMMANDS field=characterFilterExclude 0');
                await run('/setentryfield file=CF_COMMANDS uid=0 field=characterFilterTags ["cf one"]');
                await run('/setentryfield file=CF_COMMANDS uid=0 field=characterFilterTags ["cf two"]');
                const entry = (await loadWorldInfo('CF_COMMANDS')).entries[0];

                // A new filter replaces a remembered exclude
                await run('/setentryfield file=CF_COMMANDS uid=0 field=characterFilterTags []');
                await run('/setentryfield file=CF_COMMANDS uid=0 field=characterFilter []');
                const excludeAfterReset = await run('/getentryfield file=CF_COMMANDS field=characterFilterExclude 0');
                return { excludeWhenEmpty, excludeAfterReset, entry };
            } finally {
                added.forEach(tag => tags.splice(tags.indexOf(tag), 1));
            }
        });
        expect(result.excludeWhenEmpty).toBe('true');
        expect(result.excludeAfterReset).toBe('false');
        expect(result.entry.characterFilter).toEqual([{ type: 'tag', name: 'cf-2', state: 'excluded' }]);
        expect(result.entry).not.toHaveProperty('characterFilterExclude');
        expect(result.entry).not.toHaveProperty('characterFilterTags');
    });
});

test.describe('World Info character filter on mobile', () => {
    test.use({ userAgent: MOBILE_USER_AGENT, viewport: { width: 412, height: 915 }, hasTouch: true });
    test.beforeEach(testSetup.awaitST);
    test.afterEach(async ({ page }) => await deleteBooks(page, ['CF_MOBILE']));

    test('the state of an item can be changed by touch and keyboard', async ({ page }) => {
        const grouped = { type: 'tag', name: LONG_NAME, state: 'oneOf', group: 'tag' };
        await writeBooks(page, { CF_MOBILE: { characterFilter: [{ type: 'character', name: 'Gone', state: 'oneOf' }, grouped] } });
        await page.evaluate(async () => {
            const { openWorldInfoEditor } = await import('/scripts/world-info.js');
            await openWorldInfoEditor('CF_MOBILE');
        });
        await page.locator('#world_popup_entries_list .world_entry .inline-drawer-toggle').first().tap();

        const buttons = page.locator('.character_filter_state_button');
        await expect(buttons).toHaveCount(2);
        await expect(buttons.first()).toContainText('One of');
        await buttons.last().scrollIntoViewIfNeeded();
        await expect(buttons.last().locator('.cf_state_indicator')).toBeInViewport({ ratio: 1 });

        await buttons.first().tap();
        await expect(buttons.first()).toContainText('Required');
        await buttons.first().focus();
        await page.keyboard.press('Enter');
        await expect(buttons.first()).toContainText('Excluded');
        await expect(buttons.first()).toBeFocused();

        await expect.poll(async () => (await readEntry(page, 'CF_MOBILE')).characterFilter)
            .toEqual([{ type: 'character', name: 'Gone', state: 'excluded' }, grouped]);

        // Deselecting an item in the native select removes its button, and a group without other items ends
        await page.locator('#world_popup_entries_list select[name="characterFilter"]').selectOption([LONG_NAME]);
        await expect(buttons).toHaveCount(1);
        await expect.poll(async () => (await readEntry(page, 'CF_MOBILE')).characterFilter).toEqual([{ type: 'tag', name: LONG_NAME, state: 'oneOf' }]);
    });
});
