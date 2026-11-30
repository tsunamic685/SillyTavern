import { beforeAll, afterAll, beforeEach, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('../default/config.yaml'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-local-auth-'));
const auth = { mode: 'bearer', required: false };
let app;
let server;
let backend;
let backendUrl;
/** @type {http.IncomingHttpHeaders[]} */
let received = [];
let isRedirecting = false;

/**
 * Sends a request to both endpoints of local backends.
 * @param {object} body Request body
 * @returns {Promise<number[]>} Status codes
 */
async function post(body) {
    const statuses = [];
    for (const endpoint of ['tokenize', 'capabilities']) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/custom/${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'a', backend: 'llamacpp', custom_url: backendUrl, ...body }),
        });
        statuses.push(response.status);
    }
    return statuses;
}

beforeAll(async () => {
    const { router } = await import('../src/endpoints/backends/chat-completions.js');
    fs.writeFileSync(path.join(root, 'secrets.json'), JSON.stringify({
        api_key_custom: [{ id: 'custom', value: 'custom-key', label: '', active: true }],
        api_key_openai: [{ id: 'openai', value: 'openai-key', label: '', active: true }],
    }));
    app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'test' }, directories: { root } };
        next();
    });
    app.use(router);
    backend = http.createServer((request, response) => {
        received.push(request.headers);
        if (isRedirecting && !request.url.startsWith('/redirected')) {
            response.writeHead(307, { location: '/redirected' }).end();
            return;
        }
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ tokens: [1], modalities: { vision: true, audio: false } }));
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', () => resolve()));
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
    backendUrl = `http://127.0.0.1:${backend.address().port}/v1`;
});

beforeEach(() => {
    received = [];
    isRedirecting = false;
});

afterAll(async () => {
    await Promise.all([server, backend].map(x => new Promise(resolve => x.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
});

const authorization = () => received.map(x => x.authorization);

describe('keys of requests to local backends', () => {
    test('connections without a credential use the Custom key', async () => {
        expect(await post({})).toEqual([200, 200]);
        expect(authorization()).toEqual(['Bearer custom-key', 'Bearer custom-key']);
    });

    test('connections that don\'t accept a key don\'t get one', async () => {
        expect(await post({ custom_auth: { version: 1, auth: { mode: 'none' }, credential: { mode: 'none' } } })).toEqual([200, 200]);
        expect(authorization()).toEqual([undefined, undefined]);
    });

    test('connections use the key that was chosen for them', async () => {
        const credential = { mode: 'reference', key: 'api_key_openai', id: 'openai', endpoint: backendUrl };
        expect(await post({ custom_auth: { version: 1, auth, credential } })).toEqual([200, 200]);
        expect(authorization()).toEqual(['Bearer openai-key', 'Bearer openai-key']);
    });

    test('keys are not sent to another server, or if none was chosen', async () => {
        const credential = { mode: 'reference', key: 'api_key_openai', id: 'openai', endpoint: 'https://example.com/v1' };
        expect(await post({ custom_auth: { version: 1, auth, credential } })).toEqual([400, 400]);
        expect(await post({ custom_auth: { version: 1, auth, credential: { mode: 'unbound' } } })).toEqual([400, 400]);
        expect(received).toEqual([]);
    });

    test('keys that were chosen don\'t follow redirects', async () => {
        isRedirecting = true;
        const credential = { mode: 'reference', key: 'api_key_openai', id: 'openai', endpoint: backendUrl };
        expect(await post({ custom_auth: { version: 1, auth, credential } })).toEqual([502, 502]);
        expect(received).toHaveLength(2);
    });
});
