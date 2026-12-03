import { beforeAll, afterAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('../default/config.yaml'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-effort-'));
const send = fetch;
let server;
let sent = null;

/**
 * Sends a generation request.
 * @param {object} body Request body
 * @returns {Promise<any>} Request body that was sent to the provider
 */
async function generate(body) {
    const response = await send(`http://127.0.0.1:${server.address().port}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'a' }], ...body }),
    });
    expect(response.status).toBe(200);
    return sent;
}

beforeAll(async () => {
    const actual = await import('node-fetch');
    jest.unstable_mockModule('node-fetch', () => ({
        ...actual,
        default: async (_url, options) => {
            sent = JSON.parse(options.body);
            return new actual.Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'b' } }] }), { headers: { 'Content-Type': 'application/json' } });
        },
    }));
    const { router } = await import('../src/endpoints/backends/chat-completions.js');
    fs.writeFileSync(path.join(root, 'secrets.json'), JSON.stringify(Object.fromEntries(['api_key_nanogpt', 'api_key_xai']
        .map(key => [key, [{ id: key, value: 'key', label: '', active: true }]]))));
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'test' }, directories: { root } };
        next();
    });
    app.use(router);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
});

beforeEach(() => {
    sent = null;
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});

describe('reasoning effort of requests', () => {
    test('NanoGPT gets the level unchanged', async () => {
        for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
            expect((await generate({ chat_completion_source: 'nanogpt', model: 'm', reasoning_effort: effort })).reasoning).toEqual({ effort });
        }
        expect((await generate({ chat_completion_source: 'nanogpt', model: 'm', reasoning_effort: 'min' })).reasoning).toEqual({ effort: 'none' });
    });

    test('NanoGPT gets no reasoning settings without a level', async () => {
        expect(await generate({ chat_completion_source: 'nanogpt', model: 'm' })).not.toHaveProperty('reasoning');
        expect(await generate({ chat_completion_source: 'nanogpt', model: 'm', reasoning_effort: 'auto' })).not.toHaveProperty('reasoning');
    });

    test('service_tier auto is omitted, and NanoGPT maps priority to fast', async () => {
        expect(await generate({ chat_completion_source: 'nanogpt', model: 'm', service_tier: 'auto' })).not.toHaveProperty('service_tier');
        expect((await generate({ chat_completion_source: 'nanogpt', model: 'm', service_tier: 'priority' })).service_tier).toBe('fast');
        expect((await generate({ chat_completion_source: 'nanogpt', model: 'm', service_tier: 'flex' })).service_tier).toBe('flex');
    });

    test('only grok-3-mini is limited to two levels', async () => {
        const xai = async (model, reasoning_effort) => (await generate({ chat_completion_source: 'xai', model, reasoning_effort })).reasoning_effort;
        expect(await xai('grok-4.7', 'medium')).toBe('medium');
        expect(await xai('grok-4.7', 'xhigh')).toBe('xhigh');
        expect(await xai('grok-3-mini', 'medium')).toBe('low');
        expect(await xai('grok-3-mini', 'high')).toBe('high');
    });
});
