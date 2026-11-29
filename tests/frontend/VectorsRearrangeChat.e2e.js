import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

/**
 * Lets Vector Storage move messages out of a chat.
 * @param {import('@playwright/test').Page} page
 * @param {string[]} messages Chat messages
 * @param {string[]} found Messages found by the query, most relevant first
 * @returns {Promise<{ chat: string[], prompt: string }>} The remaining messages and the inserted prompt
 */
async function rearrange(page, messages, found) {
    await page.route('**/api/vector/query', async (route) => {
        const hashes = await page.evaluate(async (found) => {
            const { getStringHash } = await import('/scripts/utils.js');
            return found.map(x => getStringHash(x));
        }, found);
        await route.fulfill({ json: { hashes, metadata: [] } });
    });

    // Don't change the settings of the user
    await page.route('**/api/settings/save', route => route.fulfill({ json: { result: 'ok' } }));

    return await page.evaluate(async (messages) => {
        const script = await import('/script.js');

        // The settings of the extension can only be changed with its inputs
        $('#vectors_source').val('transformers').trigger('change');
        $('#vectors_enabled_chats').prop('checked', true).trigger('input');
        $('#vectors_enabled_files').prop('checked', false).trigger('input');
        $('#vectors_enabled_world_info').prop('checked', false).trigger('input');
        $('#vectors_protect').val(1).trigger('input');
        $('#vectors_template').val('{{text}}').trigger('input');

        script.characters.push({ name: 'Test', avatar: 'Test.png', chat: 'Test chat', data: { name: 'Test' } });
        script.setCharacterId(script.characters.length - 1);

        const chat = messages.map(mes => ({ name: 'A', mes }));
        await globalThis.vectors_rearrangeChat(chat, 0, () => { }, 'normal');
        return { chat: chat.map(x => x.mes), prompt: script.extension_prompts['3_vectors'].value };
    }, messages);
}

test.describe('Vector Storage for chat messages', () => {
    test.beforeEach(testSetup.awaitST);

    test('moves neighboring messages', async ({ page }) => {
        expect(await rearrange(page, ['one', 'two', 'three', 'four', 'five'], ['three', 'two', 'one'])).toEqual({
            chat: ['four', 'five'],
            prompt: 'A: one\n\nA: two\n\nA: three',
        });
    });

    test('moves separate messages and keeps protected ones', async ({ page }) => {
        expect(await rearrange(page, ['one', 'two', 'three', 'four'], ['one', 'four', 'three'])).toEqual({
            chat: ['two', 'four'],
            prompt: 'A: three\n\nA: one',
        });
    });

    test('keeps the chat if nothing was found', async ({ page }) => {
        expect(await rearrange(page, ['one', 'two', 'three'], [])).toEqual({ chat: ['one', 'two', 'three'], prompt: '' });
    });
});
