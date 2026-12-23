import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test.describe('Clearing the chat while its last message is edited', () => {
    test.beforeEach(testSetup.awaitST);

    test('closes the editor, so that the chat can be continued', async ({ page }) => {
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));

        const warnings = await page.evaluate(async () => {
            const { addOneMessage, chat, clearChat, Generate, messageEdit, newAssistantChat } = await import('/script.js');
            const addMessage = async () => {
                const message = { name: 'Assistant', is_user: false, is_system: false, mes: 'Hello', extra: {}, swipe_id: 0, swipes: ['Hello'] };
                chat.push(message);
                await addOneMessage(message);
            };
            await newAssistantChat({ temporary: true });
            await addMessage();
            await messageEdit(chat.length - 1);
            if (!document.querySelector('#chat .edit_textarea')) throw new Error('The editor did not open');

            const messages = [...chat];
            await clearChat({ clearData: true });
            chat.push(...messages.slice(0, -1));
            await addMessage();
            // Not connected, so this only gets as far as the checks before a generation
            await Generate('continue').catch(() => {});
            return [...document.querySelectorAll('.toast-message')].map(toast => toast.textContent).filter(text => text.includes('Finish the edit'));
        });

        expect(warnings).toEqual([]);
        expect(errors).toEqual([]);
    });
});
