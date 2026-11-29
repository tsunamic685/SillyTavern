import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

/**
 * Searches characters that are in two folders, one search after another.
 * @param {import('@playwright/test').Page} page
 * @param {string[]} searches Search terms
 * @returns {Promise<{ list: string[], folders: Record<string, string[]> }[]>} Names in the list and in its folders, for each search
 */
async function search(page, searches) {
    return await page.evaluate(async (searches) => {
        const script = await import('/script.js');
        const { tags, tag_map } = await import('/scripts/tags.js');
        const { power_user } = await import('/scripts/power-user.js');
        const { FILTER_TYPES } = await import('/scripts/filters.js');

        Object.assign(power_user, { fuzzy_search: true, bogus_folders: true });
        const names = ['Annabelle', 'Gwendolyn'];
        const folders = ['Qxfirst', 'Qxsecond'];
        tags.push(...folders.map(name => ({ id: name, name, folder_type: 'OPEN' })));
        for (const name of names) {
            script.characters.push({ name, avatar: `${name}.png`, data: { name } });
            tag_map[`${name}.png`] = [...folders];
        }

        const getNames = (entities) => entities.filter(x => names.includes(x.item.name)).map(x => x.item.name).sort();
        return searches.map(term => {
            script.entitiesFilter.setFilterData(FILTER_TYPES.SEARCH, term, true);
            const entities = script.getEntitiesList({ doFilter: true });
            const foundFolders = entities.filter(x => x.type === 'tag' && folders.includes(x.id));
            return { list: getNames(entities), folders: Object.fromEntries(foundFolders.map(x => [x.id, getNames(x.entities)])) };
        });
    }, searches);
}

test.describe('Fuzzy search with folders', () => {
    test.beforeEach(testSetup.awaitST);

    test('folders do not contain results of previous searches', async ({ page }) => {
        // The exact search finds the folder, but not its characters, because they have another tag
        const results = await search(page, ['Annabelle', '=Qxfirst', 'Gwendolyn', '=Qxsecond']);
        expect(results).toEqual([
            { list: ['Annabelle'], folders: {} },
            { list: [], folders: { Qxfirst: [] } },
            { list: ['Gwendolyn'], folders: {} },
            { list: [], folders: { Qxsecond: [] } },
        ]);
    });

    test('all folders contain the results of the search', async ({ page }) => {
        const all = ['Annabelle', 'Gwendolyn'];
        const [result] = await search(page, ['Qx']);
        expect(result).toEqual({ list: all, folders: { Qxfirst: all, Qxsecond: all } });
    });
});
