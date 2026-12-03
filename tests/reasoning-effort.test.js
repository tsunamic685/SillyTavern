import { describe, expect, test } from '@jest/globals';
import { getNanoGptEffort, getXaiEffort, isClaude5Model, isXaiEffortModel } from '../public/scripts/reasoning-effort.js';

const SETTINGS = ['auto', 'min', 'low', 'medium', 'high', 'max'];

describe('reasoning effort', () => {
    const nano = (efforts, model = 'model') => SETTINGS.map(x => getNanoGptEffort(x, model, efforts));

    test('NanoGPT gets the selected level', () => {
        expect(nano(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])).toEqual([undefined, 'none', 'low', 'medium', 'high', 'max']);
        expect(nano(undefined)).toEqual([undefined, 'none', 'low', 'medium', 'high', 'high']);
        expect(nano([])).toEqual(nano(undefined));
    });

    test('NanoGPT gets the nearest level that the model supports', () => {
        expect(nano(['low', 'high', 'max'])).toEqual([undefined, 'low', 'low', 'low', 'high', 'max']);
        expect(nano(['none', 'low', 'medium', 'high', 'xhigh'])).toEqual([undefined, 'none', 'low', 'medium', 'high', 'xhigh']);
        expect(nano(['minimal', 'low', 'medium', 'high'])).toEqual([undefined, 'minimal', 'low', 'medium', 'high', 'high']);
        expect(nano(['max'])).toEqual([undefined, 'max', 'max', 'max', 'max', 'max']);
    });

    test('NanoGPT models only stop thinking with the minimum', () => {
        expect(nano(['none', 'high'])).toEqual([undefined, 'none', 'high', 'high', 'high', 'high']);
        expect(nano(['none'])).toEqual([undefined, 'none', undefined, undefined, undefined, undefined]);
    });

    test('Claude 5 models only get levels that NanoGPT lists', () => {
        expect(nano(undefined, 'anthropic/claude-sonnet-5')).toEqual(SETTINGS.map(() => undefined));
        expect(nano(['low', 'medium', 'high', 'xhigh', 'max'], 'anthropic/claude-opus-5.5')).toEqual([undefined, 'low', 'low', 'medium', 'high', 'max']);
    });

    test('NanoGPT ignores empty or unrecognized effort values', () => {
        for (const effort of [undefined, '', 'unknown', 'toString']) {
            expect(getNanoGptEffort(effort, 'model', ['low', 'medium', 'high'])).toBeUndefined();
        }
        expect(getNanoGptEffort('', 'model', undefined)).toBeUndefined();
        expect(getNanoGptEffort(undefined, 'model', undefined)).toBeUndefined();
    });

    test('xAI gets the levels of the model', () => {
        const xai = (model) => SETTINGS.map(x => getXaiEffort(x, model));
        expect(xai('grok-4.7')).toEqual([undefined, 'low', 'low', 'medium', 'high', 'xhigh']);
        expect(xai('grok-4.6-latest')).toEqual([undefined, 'low', 'low', 'medium', 'high', 'xhigh']);
        expect(xai('grok-4.5')).toEqual([undefined, 'low', 'low', 'medium', 'high', 'high']);
        expect(xai('grok-4.3')).toEqual([undefined, 'low', 'low', 'medium', 'medium', 'medium']);
        expect(xai('grok-3-mini')).toEqual([undefined, 'low', 'low', 'medium', 'high', 'high']);
    });

    test('models', () => {
        expect(['grok-3-mini', 'grok-4.3', 'grok-4.5', 'grok-4.6', 'grok-4.7-latest'].every(isXaiEffortModel)).toBe(true);
        expect(['grok-3', 'grok-4', 'grok-4-fast-reasoning', 'grok-4.20', 'grok-4.20-multi-agent', 'grok-4.35'].some(isXaiEffortModel)).toBe(false);
        expect(['claude-fable-5-1', 'anthropic/claude-opus-5.5', 'claude-haiku-5-5'].every(isClaude5Model)).toBe(true);
        expect(['claude-opus-4-8', 'anthropic/claude-sonnet-4.5'].some(isClaude5Model)).toBe(false);
    });
});
