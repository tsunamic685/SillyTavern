import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

/**
 * Loads SillyTavern with stubbed settings and secrets endpoints.
 * @param {import('@playwright/test').Page} page
 * @param {Record<string, any>} [overrides]
 */
async function openWithSettings(page, overrides = {}) {
    const settings = JSON.parse(readFileSync(new URL('../../default/content/settings.json', import.meta.url), 'utf8'));
    settings.firstRun = false;
    settings.main_api = 'openai';
    Object.assign(settings, overrides);
    await page.route('**/api/settings/get', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), settings: JSON.stringify(settings) } });
    });
    await page.route('**/api/settings/save', route => route.fulfill({ json: {} }));
    await testSetup.awaitST({ page });
}

test('OpenRouter exposes Google AI Studio and Google Vertex separately and syncs them per model', async ({ page }) => {
    await page.route('**/api/secrets/read', route => route.fulfill({
        json: { api_key_openrouter: [{ id: 'test', label: 'Test key', active: true }] },
    }));
    await page.route('**/api/backends/chat-completions/status', route => route.fulfill({
        json: {
            data: [
                { id: 'google/gemini-test', name: 'Gemini Test' },
                { id: 'anthropic/claude-test', name: 'Claude Test' },
            ],
        },
    }));
    await page.route('**/api/openrouter/models/providers', async route => {
        const { model } = route.request().postDataJSON();
        if (model === 'google/gemini-test') {
            await route.fulfill({ json: ['Google AI Studio', 'Google'] });
            return;
        }
        await route.fulfill({ json: ['Anthropic', 'Google'] });
    });

    await openWithSettings(page);
    await page.locator('#API-status-top').click();

    for (const selector of ['#openrouter_providers_chat', '#openrouter_providers_text']) {
        await expect(page.locator(`${selector} option[value="Google"]`)).toHaveText('Google Vertex');
        await expect(page.locator(`${selector} option[value="Google AI Studio"]`)).toHaveText('Google AI Studio');
    }

    await page.locator('#chat_completion_source').selectOption('openrouter');
    await expect(page.locator('#model_openrouter_select option[value="google/gemini-test"]')).toBeAttached();

    await page.locator('#model_openrouter_select').selectOption('google/gemini-test');
    await expect(page.locator('#openrouter_providers_chat option[value="Google"]')).toBeEnabled();
    await expect(page.locator('#openrouter_providers_chat option[value="Google AI Studio"]')).toBeEnabled();

    await page.locator('#model_openrouter_select').selectOption('anthropic/claude-test');
    await expect(page.locator('#openrouter_providers_chat option[value="Google"]')).toBeEnabled();
    await expect(page.locator('#openrouter_providers_chat option[value="Google AI Studio"]')).toBeDisabled();
});

test('NanoGPT exposes Google AI Studio and Google Vertex separately and syncs both ID styles', async ({ page }) => {
    await page.route('**/api/secrets/read', route => route.fulfill({
        json: { api_key_nanogpt: [{ id: 'test', label: 'Test key', active: true }] },
    }));
    await page.route('**/api/backends/chat-completions/status', route => route.fulfill({
        json: {
            data: [
                { id: 'google/gemini-both', name: 'Gemini Both' },
                { id: 'google/gemini-vertex-only', name: 'Gemini Vertex Only' },
                { id: 'google/gemini-slugs', name: 'Gemini Slugs' },
            ],
        },
    }));
    await page.route('**/api/nanogpt/models/providers', async route => {
        const { model } = route.request().postDataJSON();
        if (model === 'google/gemini-both') {
            await route.fulfill({ json: { supportsProviderSelection: true, providers: ['google', 'googlenative'] } });
            return;
        }
        if (model === 'google/gemini-slugs') {
            await route.fulfill({ json: { supportsProviderSelection: true, providers: ['google-vertex', 'google-ai-studio'] } });
            return;
        }
        await route.fulfill({ json: { supportsProviderSelection: true, providers: ['google'] } });
    });

    await openWithSettings(page);
    await page.locator('#API-status-top').click();

    await expect(page.locator('#nanogpt_provider option[value="google"]')).toHaveText('Google Vertex');
    await expect(page.locator('#nanogpt_provider option[value="googlenative"]')).toHaveText('Google AI Studio');

    await page.locator('#chat_completion_source').selectOption('nanogpt');
    await expect(page.locator('#model_nanogpt_select option[value="google/gemini-both"]')).toBeAttached();

    await page.locator('#model_nanogpt_select').selectOption('google/gemini-both');
    await expect(page.locator('#nanogpt_provider option[value="google"]')).toBeEnabled();
    await expect(page.locator('#nanogpt_provider option[value="googlenative"]')).toBeEnabled();

    await page.locator('#model_nanogpt_select').selectOption('google/gemini-vertex-only');
    await expect(page.locator('#nanogpt_provider option[value="google"]')).toBeEnabled();
    await expect(page.locator('#nanogpt_provider option[value="googlenative"]')).toBeDisabled();

    await page.locator('#model_nanogpt_select').selectOption('google/gemini-slugs');
    await expect(page.locator('#nanogpt_provider option[value="google"]')).toBeEnabled();
    await expect(page.locator('#nanogpt_provider option[value="googlenative"]')).toBeEnabled();
});
