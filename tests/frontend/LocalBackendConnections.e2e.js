import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test.describe('Local backends and Custom connections', () => {
    test.beforeEach(testSetup.awaitST);

    /**
     * Selects the Custom source with llama.cpp as the backend of a URL.
     * @param {import('@playwright/test').Page} page
     */
    async function selectBackend(page) {
        await page.evaluate(async () => {
            const { changeMainAPI } = await import('./script.js');
            $('#main_api').val('openai');
            changeMainAPI();
            $('#chat_completion_source').val('custom').trigger('change');
            $('#custom_api_url_text').val('http://127.0.0.1:9/v1').trigger('input');
            $('#custom_backend').val('llamacpp').trigger('change');
        });
    }

    const isShown = (page) => page.evaluate(() => ['#top_k_openai', '#min_p_openai', '#repetition_penalty_openai', '#local_samplers_block']
        .map(x => $(x).closest('.range-block, #local_samplers_block').css('display') !== 'none'));

    test('samplers are shown for the URL of the backend, also after the connection is rendered again', async ({ page }) => {
        await selectBackend(page);
        expect(await isShown(page)).toEqual([true, true, true, true]);

        await page.evaluate(async () => {
            const { eventSource, event_types } = await import('./script.js');
            await eventSource.emit(event_types.CUSTOM_PROVIDER_REGISTRY_CHANGED);
        });
        expect(await isShown(page)).toEqual([true, true, true, true]);

        await page.evaluate(() => $('#custom_api_url_text').val('http://127.0.0.1:10/v1').trigger('input'));
        expect(await isShown(page)).toEqual([false, false, false, false]);

        await page.evaluate(() => $('#custom_api_url_text').val('http://127.0.0.1:9/v1').trigger('input'));
        expect(await isShown(page)).toEqual([true, true, true, true]);
    });

    test('restoring a connection updates the settings, and its key is used for tokenizing', async ({ page }) => {
        const bodies = [];
        await page.route('**/custom/tokenize', route => {
            bodies.push(route.request().postDataJSON());
            return route.fulfill({ json: { ids: [1], count: 1 } });
        });
        await selectBackend(page);

        const restore = (url, credential, auth) => page.evaluate(async ({ url, credential, auth }) => {
            const { captureCurrentCustomConnection, restoreCustomConnection } = await import('./scripts/openai.js');
            const { getLocalTokensAsync, getLocalTokens } = await import('./scripts/local-backends.js');
            const snapshot = captureCurrentCustomConnection();
            snapshot.settings.custom_url = url;
            restoreCustomConnection({ ...snapshot, auth, credential });
            return [await getLocalTokensAsync('a'), getLocalTokens('a')];
        }, { url, credential, auth });

        expect(await restore('http://127.0.0.1:9/v1', { mode: 'none' }, { mode: 'none' })).toEqual([[1], [1]]);
        expect(bodies).toHaveLength(2);
        for (const body of bodies) {
            expect(body.custom_auth).toEqual({ version: 1, auth: { mode: 'none' }, credential: { mode: 'none' } });
        }

        // No key was chosen: nothing is sent, and it's not an error
        expect(await restore('http://127.0.0.1:9/v1', { mode: 'unbound' }, { mode: 'bearer', required: true })).toEqual([null, null]);
        expect(bodies).toHaveLength(2);

        await restore('http://127.0.0.1:10/v1', { mode: 'none' }, { mode: 'none' });
        expect(await isShown(page)).toEqual([false, false, false, false]);
    });
});
