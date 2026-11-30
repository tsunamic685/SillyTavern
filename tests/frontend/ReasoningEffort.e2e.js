import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const SETTINGS = ['auto', 'min', 'low', 'medium', 'high', 'max'];

test.describe('Reasoning effort', () => {
    test.beforeEach(testSetup.awaitST);

    /**
     * Gets the reasoning effort of requests for each setting.
     * @param {import('@playwright/test').Page} page Page
     * @param {string} source Chat Completion source
     * @param {string} model Model
     * @param {object} [options] Options
     * @param {object[]} [options.models] Model list
     * @param {boolean} [options.thoughts] Whether reasoning is requested
     * @returns {Promise<string[]>} Reasoning efforts, with an empty string if there is none
     */
    const getEfforts = (page, source, model, { models = [], thoughts = true } = {}) => page.evaluate(async ({ source, model, models, thoughts, efforts }) => {
        const { createGenerationParameters, model_list, oai_settings } = await import('./scripts/openai.js');
        model_list.splice(0, model_list.length, ...models);
        const result = [];
        for (const effort of efforts) {
            const settings = { ...structuredClone(oai_settings), chat_completion_source: source, reasoning_effort: effort, show_thoughts: thoughts };
            const { generate_data } = await createGenerationParameters(settings, model, 'quiet', [{ role: 'user', content: 'a' }]);
            result.push(generate_data.reasoning_effort ?? '');
        }
        return result;
    }, { source, model, models, thoughts, efforts: SETTINGS });

    test('NanoGPT uses the levels of the model list', async ({ page }) => {
        const models = [{ id: 'a', reasoning_efforts: ['low', 'high', 'max'] }, { id: 'anthropic/claude-opus-5.5', reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }];
        expect(await getEfforts(page, 'nanogpt', 'a', { models })).toEqual(['', 'low', 'low', 'low', 'high', 'max']);
        expect(await getEfforts(page, 'nanogpt', 'b', { models })).toEqual(['', 'none', 'low', 'medium', 'high', 'high']);
        expect(await getEfforts(page, 'nanogpt', 'anthropic/claude-opus-5.5', { models })).toEqual(['', 'low', 'low', 'medium', 'high', 'max']);
        expect(await getEfforts(page, 'nanogpt', 'anthropic/claude-opus-5.5')).toEqual(['', '', '', '', '', '']);
    });

    test('OpenRouter gets the effort for Claude 5 models, but not for other proxies', async ({ page }) => {
        const model = 'anthropic/claude-opus-5.5';
        const models = [{ id: model, reasoning: { supported_efforts: ['high', 'low'] } }, { id: 'anthropic/claude-opus-5', reasoning: { supported_efforts: ['low', 'none'] } }];
        expect(await getEfforts(page, 'openrouter', model, { models })).toEqual(['', 'low', 'low', 'medium', 'high', 'high']);
        expect((await getEfforts(page, 'openrouter', model, { models, thoughts: false }))[1]).toBe('low');
        expect((await getEfforts(page, 'openrouter', model, { thoughts: false }))[1]).toBe('low');
        expect((await getEfforts(page, 'openrouter', 'anthropic/claude-opus-5', { models, thoughts: false }))[1]).toBe('none');
        expect((await getEfforts(page, 'openrouter', 'openai/gpt-5.5', { thoughts: false }))[1]).toBe('none');
        expect(await getEfforts(page, 'aimlapi', model)).toEqual(['', '', '', '', '', '']);
    });

    test('xAI gets the effort for models that support it', async ({ page }) => {
        expect(await getEfforts(page, 'xai', 'grok-4.7')).toEqual(['', 'low', 'low', 'medium', 'high', 'xhigh']);
        expect(await getEfforts(page, 'xai', 'grok-4.20')).toEqual(['', '', '', '', '', '']);
    });

    test('OpenAI gets a minimum that the model supports', async ({ page }) => {
        for (const [model, effort] of [['gpt-5', 'min'], ['gpt-5.1', 'none'], ['gpt-5.2-2025-12-11', 'none'], ['gpt-5.2-chat-latest', 'min'], ['gpt-5.4', 'none'], ['gpt-6-astra', 'low']]) {
            expect((await getEfforts(page, 'openai', model))[1]).toBe(effort);
        }
    });
});
