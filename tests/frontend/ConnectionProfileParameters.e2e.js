import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test.describe('Connection Profile additional parameters', () => {
    test.beforeEach(testSetup.awaitST);

    test('expands macros in background requests', async ({ page }) => {
        let requestBody;
        await page.route('**/api/backends/chat-completions/generate', async route => {
            requestBody = route.request().postDataJSON();
            await route.fulfill({ json: { choices: [{ message: { content: 'ok' } }] } });
        });

        const userName = await page.evaluate(async () => {
            const { ConnectionManagerRequestService, extensionSettings, name1 } = window.SillyTavern.getContext();
            const profile = {
                id: 'macro-test', name: 'macro-test', mode: 'cc', api: 'openai', model: 'gpt-4o', preset: 'Default',
                'additional-parameters': JSON.stringify({ include_body: 'user: "{{user}}"', exclude_body: '', include_headers: '' }),
            };
            extensionSettings.connectionManager.profiles.push(profile);
            try {
                await ConnectionManagerRequestService.sendRequest(profile.id, 'Hi', 10);
            } finally {
                extensionSettings.connectionManager.profiles.splice(extensionSettings.connectionManager.profiles.indexOf(profile), 1);
            }
            return name1;
        });

        expect(requestBody.additional_parameters.include_body).toBe(`user: "${userName}"`);
    });
});
