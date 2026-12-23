import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test.describe('Renaming the open chat while it is being saved', () => {
    test.beforeEach(testSetup.awaitST);

    test('keeps a save that is still waiting', async ({ page }) => {
        const saves = [];
        const firstSave = Promise.withResolvers();
        let isHolding = false;
        await page.route('**/api/chats/save', async route => {
            const { file_name, chat } = route.request().postDataJSON();
            saves.push({ file_name, last: chat.at(-1).mes });
            if (isHolding) {
                isHolding = false;
                await firstSave.promise;
            }
            await route.fulfill({ json: { ok: true } });
        });
        await page.route('**/api/chats/rename', route => route.fulfill({ json: { ok: true, sanitizedFileName: 'Renamed chat' } }));
        await page.route(/\/api\/characters\/(edit|merge-attributes)/, route => route.fulfill({ json: {} }));

        await page.evaluate(async () => {
            const { characters, selectCharacterById } = SillyTavern.getContext();
            await selectCharacterById(characters.findIndex(x => x.avatar === 'default_Seraphina.png'));
        });
        await expect(page.locator('#chat .mes')).not.toHaveCount(0);
        await page.evaluate(async () => {
            const { cancelDebouncedChatSave, isChatSaving } = await import('./script.js');
            const { waitUntilCondition } = await import('./scripts/utils.js');
            cancelDebouncedChatSave();
            await waitUntilCondition(() => !isChatSaving);
        });
        saves.length = 0;
        isHolding = true;

        await page.evaluate(() => {
            const { chat, saveChat } = SillyTavern.getContext();
            chat.at(-1).mes = 'First edit';
            window.runningSave = saveChat();
        });
        await expect.poll(() => saves.length).toBe(1);

        await page.evaluate(async () => {
            const { chat, saveChat, getCurrentChatId } = SillyTavern.getContext();
            const { renameGroupOrCharacterChat, this_chid } = await import('./script.js');
            chat.at(-1).mes = 'Second edit';
            window.waitingSave = saveChat();
            await renameGroupOrCharacterChat({ characterId: this_chid, oldFileName: getCurrentChatId(), newFileName: 'Renamed chat', loader: false });
        });
        firstSave.resolve();
        await page.evaluate(() => Promise.all([window.runningSave, window.waitingSave]));

        expect(saves.at(-1)).toEqual({ file_name: 'Renamed chat', last: 'Second edit' });
    });
});
