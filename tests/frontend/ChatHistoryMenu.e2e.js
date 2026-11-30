import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const CHAT_COUNT = 150;

test.describe('Chat history', () => {
    test('the options menu closes when the chat history opens, while other chats are still loading', async ({ page }) => {
        /** @type {() => void} */
        let finishLoading;
        const loading = new Promise(resolve => { finishLoading = () => resolve(); });

        // Don't change the settings of the user
        await page.route('**/api/settings/save', route => route.fulfill({ json: { result: 'ok' } }));
        // Otherwise a new user is greeted by a dialog that covers the menu
        await page.route('**/api/settings/get', async (route) => {
            const response = await route.fetch();
            const data = await response.json();
            await route.fulfill({ response, json: { ...data, settings: JSON.stringify({ ...JSON.parse(data.settings), firstRun: false }) } });
        });
        await page.route('**/api/chats/search', async (route) => {
            const { limit } = route.request().postDataJSON();
            if (!limit) {
                await loading;
            }
            const chats = Array.from({ length: CHAT_COUNT }, (_, i) => ({
                file_name: `Chat ${i}`, file_size: '1 KB', message_count: 1, last_mes: new Date(2026, 0, 1, 0, CHAT_COUNT - i).toISOString(), preview_message: '',
            }));
            await route.fulfill({ json: chats.slice(0, limit ?? CHAT_COUNT) });
        });
        await testSetup.awaitST({ page });
        await page.evaluate(async () => {
            const script = await import('/script.js');
            const { accountStorage } = await import('/scripts/util/AccountStorage.js');
            accountStorage.setItem('ChatHistoryLimit', '0');
            script.characters.push({ name: 'Test', avatar: 'Test.png', chat: 'Chat 0', data: { name: 'Test' } });
            script.setCharacterId(script.characters.length - 1);
        });

        await page.locator('#options_button').click();
        await expect(page.locator('#options')).toBeVisible();
        await page.locator('#option_select_chat').click();

        await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();
        await expect(page.locator('#select_chat_div .select_chat_loading')).toBeAttached();
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(100);
        await expect(page.locator('#options')).toBeHidden();

        finishLoading();
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(CHAT_COUNT);
        await expect(page.locator('#options')).toBeHidden();

        // The menu can be opened again
        await page.locator('#select_chat_cross').click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeHidden();
        await page.locator('#options_button').click();
        await expect(page.locator('#options')).toBeVisible();
    });
});
