import { beforeAll, afterAll, beforeEach, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('../default/config.yaml'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-local-effort-'));
let server;
let backend;
let received = null;

/**
 * Sends a generation request of the Custom source.
 * @param {object} body Request body
 * @returns {Promise<any>} Request body that the backend received
 */
async function generate(body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            chat_completion_source: 'custom',
            custom_url: `http://127.0.0.1:${backend.address().port}/v1`,
            model: 'koboldcpp/model',
            messages: [{ role: 'user', content: 'a' }],
            ...body,
        }),
    });
    expect(response.status).toBe(200);
    return received;
}

beforeAll(async () => {
    const { router } = await import('../src/endpoints/backends/chat-completions.js');
    fs.writeFileSync(path.join(root, 'secrets.json'), '{}');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'test' }, directories: { root } };
        next();
    });
    app.use(router);
    backend = http.createServer(async (request, response) => {
        let text = '';
        for await (const chunk of request) text += chunk;
        received = JSON.parse(text);
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'b' } }] }));
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', () => resolve()));
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
});

beforeEach(() => {
    received = null;
});

afterAll(async () => {
    await Promise.all([server, backend].map(x => new Promise(resolve => x.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
});

describe('reasoning effort of local backends', () => {
    test('no effort is sent if the backend has thinking turned off', async () => {
        const params = { chat_template_kwargs: { enable_thinking: false } };
        for (const model of ['koboldcpp/model', 'gpt-5']) {
            const body = await generate({ model, reasoning_effort: 'xhigh', custom_backend: 'koboldcpp', custom_backend_params: params });
            expect(body).toMatchObject(params);
            expect(body).not.toHaveProperty('reasoning_effort');
        }
    });

    test('the effort of the backend and of the additional parameters is kept', async () => {
        const body = { reasoning_effort: 'xhigh', custom_backend: 'koboldcpp', custom_backend_params: { reasoning_effort: 'low' } };
        expect(await generate(body)).toMatchObject({ reasoning_effort: 'low' });
        expect(await generate({ ...body, custom_include_body: 'reasoning_effort: none' })).toMatchObject({ reasoning_effort: 'none' });
    });

    test('connections without a local backend still send the effort to KoboldCpp', async () => {
        expect(await generate({ reasoning_effort: 'xhigh' })).toMatchObject({ reasoning_effort: 'xhigh' });
        expect(await generate({ reasoning_effort: 'xhigh', custom_backend: 'constructor' })).toMatchObject({ reasoning_effort: 'xhigh' });
    });
});
