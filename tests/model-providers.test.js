import { beforeAll, afterAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('../default/config.yaml'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-providers-'));
const send = fetch;
let server;
let captured = null;

/**
 * Sends a chat-completion generation request and returns the captured upstream fetch call.
 * @param {object} body Request body
 * @returns {Promise<{ body: any, headers: Record<string, string> }>}
 */
async function generate(body) {
    const response = await send(`http://127.0.0.1:${server.address().port}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'a' }], ...body }),
    });
    expect(response.status).toBe(200);
    return captured;
}

beforeAll(async () => {
    const actual = await import('node-fetch');
    jest.unstable_mockModule('node-fetch', () => ({
        ...actual,
        default: async (_url, options) => {
            if (!options?.body) {
                return new actual.Response(JSON.stringify({ data: [] }), { headers: { 'Content-Type': 'application/json' } });
            }
            captured = {
                body: JSON.parse(options.body),
                headers: options.headers,
            };
            return new actual.Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'b' } }] }), { headers: { 'Content-Type': 'application/json' } });
        },
    }));
    const { router } = await import('../src/endpoints/backends/chat-completions.js');
    fs.writeFileSync(path.join(root, 'secrets.json'), JSON.stringify(Object.fromEntries(['api_key_nanogpt', 'api_key_openrouter']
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
    captured = null;
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});

describe('Google Vertex and Google AI Studio provider routing', () => {
    test('NanoGPT sends distinct X-Provider headers for Google Vertex and Google AI Studio', async () => {
        const vertex = await generate({ chat_completion_source: 'nanogpt', model: 'google/gemini-3.8-flash', nanogpt_provider: 'google' });
        expect(vertex.headers['X-Provider']).toBe('google');

        const aiStudio = await generate({ chat_completion_source: 'nanogpt', model: 'google/gemini-3.8-flash', nanogpt_provider: 'googlenative' });
        expect(aiStudio.headers['X-Provider']).toBe('googlenative');
    });

    test('OpenRouter sends distinct provider order entries for Google Vertex and Google AI Studio', async () => {
        const vertex = await generate({ chat_completion_source: 'openrouter', model: 'google/gemini-3.8-flash', provider: ['Google'], allow_fallbacks: false });
        expect(vertex.body.provider).toEqual({ allow_fallbacks: false, order: ['Google'] });

        const aiStudio = await generate({ chat_completion_source: 'openrouter', model: 'google/gemini-3.8-flash', provider: ['Google AI Studio'], allow_fallbacks: false });
        expect(aiStudio.body.provider).toEqual({ allow_fallbacks: false, order: ['Google AI Studio'] });

        const both = await generate({ chat_completion_source: 'openrouter', model: 'google/gemini-3.8-flash', provider: ['Google AI Studio', 'Google'], allow_fallbacks: true });
        expect(both.body.provider).toEqual({ allow_fallbacks: true, order: ['Google AI Studio', 'Google'] });
    });
});
