/* eslint-disable playwright/no-standalone-expect -- Jest test.each is not recognized by the shared Playwright rule. */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { createLocalBackendParams, getLocalBackendParamNames, isLocalBackend, LOCAL_SAMPLERS, normalizeBackendUrl, normalizeLocalSamplers } from '../public/scripts/local-backends-params.js';
import { getLocalBackendCapabilities, getLocalBackendParams, LOCAL_BACKEND_PARAMS, removeLocalBackendPrefill, tokenizeWithLocalBackend } from '../src/local-backends.js';

describe('local backend parameters', () => {
    test.each(['llamacpp', 'koboldcpp'])('the server allows exactly the parameters the client creates (%s)', (backend) => {
        expect([...LOCAL_BACKEND_PARAMS[backend]].sort()).toEqual(getLocalBackendParamNames(backend).sort());
    });

    test('other backends have no parameters', () => {
        expect(isLocalBackend('generic')).toBe(false);
        expect(isLocalBackend('constructor')).toBe(false);
        expect(createLocalBackendParams('generic', { topK: 5 })).toEqual({});
        expect(getLocalBackendParams('generic', { top_k: 5 })).toEqual({});
        expect(getLocalBackendParams('constructor', { top_k: 5 })).toEqual({});
        expect(getLocalBackendParams('llamacpp', null)).toEqual({});
    });

    test('the server drops parameters that could replace other parts of the request', () => {
        expect(getLocalBackendParams('llamacpp', { top_k: 5, messages: [], model: 'x', stream: true, rep_pen: 2 })).toEqual({ top_k: 5 });
    });

    test('parameter names depend on the backend', () => {
        const options = { topK: 40, minP: 0.05, repetitionPenalty: 1.1, samplers: { nsigma: 2, typical_p: 0.9, mirostat_mode: 2 } };
        expect(createLocalBackendParams('llamacpp', options)).toMatchObject({ top_k: 40, min_p: 0.05, repeat_penalty: 1.1, repeat_last_n: 320, top_n_sigma: 2, typical_p: 0.9, mirostat: 2 });
        expect(createLocalBackendParams('koboldcpp', options)).toMatchObject({ top_k: 40, min_p: 0.05, rep_pen: 1.1, rep_pen_range: 320, nsigma: 2, typical: 0.9, mirostat_mode: 2 });
    });

    test('dependent samplers are only sent with the sampler they depend on', () => {
        for (const sampler of LOCAL_SAMPLERS.filter(x => x.requires)) {
            for (const backend of Object.keys(sampler.params)) {
                expect(createLocalBackendParams(backend)).not.toHaveProperty(sampler.params[backend]);
            }
        }
        expect(createLocalBackendParams('llamacpp', { samplers: { dry_multiplier: 0.8, adaptive_target: 0 } }))
            .toMatchObject({ dry_base: 1.75, dry_sequence_breakers: ['\n', ':', '"', '*'], adaptive_decay: 0.9 });
    });

    test('lists are parsed and invalid lists are not sent', () => {
        expect(createLocalBackendParams('koboldcpp', { samplers: { banned_strings: 'a\n\nb' } }).banned_strings).toEqual(['a', 'b']);
        expect(createLocalBackendParams('koboldcpp', { samplers: { banned_strings: '\n' } })).not.toHaveProperty('banned_strings');
        expect(createLocalBackendParams('llamacpp', { samplers: { dry_multiplier: 1, dry_sequence_breakers: '[oops' } })).not.toHaveProperty('dry_sequence_breakers');
        expect(createLocalBackendParams('llamacpp', { samplers: { banned_strings: 'a' } })).not.toHaveProperty('banned_strings');
    });

    test('a grammar is not sent together with tools or a JSON schema', () => {
        const samplers = { grammar: 'root ::= "a"' };
        expect(createLocalBackendParams('llamacpp', { samplers }).grammar).toBe('root ::= "a"');
        expect(createLocalBackendParams('llamacpp', { samplers, hasGrammarConflict: true })).not.toHaveProperty('grammar');
        expect(createLocalBackendParams('llamacpp', { samplers: { grammar: ' ' } })).not.toHaveProperty('grammar');
    });

    test('thinking and reasoning effort', () => {
        expect(createLocalBackendParams('llamacpp')).not.toHaveProperty('chat_template_kwargs');
        expect(createLocalBackendParams('llamacpp', { samplers: { thinking: 'off' }, reasoningEffort: 'high' })).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
        expect(createLocalBackendParams('llamacpp', { samplers: { thinking: 'off' }, reasoningEffort: 'high' })).not.toHaveProperty('reasoning_effort');
        expect(createLocalBackendParams('llamacpp', { samplers: { thinking: 'on' }, reasoningEffort: 'max' })).toMatchObject({ chat_template_kwargs: { enable_thinking: true }, reasoning_effort: 'high' });
        expect(createLocalBackendParams('koboldcpp', { reasoningEffort: 'min' })).toMatchObject({ reasoning_effort: 'minimal' });
        expect(createLocalBackendParams('koboldcpp', { reasoningEffort: 'high' })).toMatchObject({ reasoning_effort: 'high' });
        expect(createLocalBackendParams('koboldcpp', { reasoningEffort: 'max' })).toMatchObject({ reasoning_effort: 'xhigh' });
        expect(createLocalBackendParams('koboldcpp', { reasoningEffort: 'auto' })).not.toHaveProperty('reasoning_effort');
        expect(createLocalBackendParams('koboldcpp', { isPrefill: true })).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
        expect(createLocalBackendParams('koboldcpp', { isPrefill: true, samplers: { thinking: 'on' } })).toMatchObject({ chat_template_kwargs: { enable_thinking: true } });
    });

    test('invalid settings are replaced with defaults in a new object', () => {
        const settings = { thinking: 'x', typical_p: '0.5', xtc_probability: NaN, nsigma: 2 };
        expect(normalizeLocalSamplers(settings)).toMatchObject({ thinking: 'auto', typical_p: 1, xtc_probability: 0, nsigma: 2 });
        expect(normalizeLocalSamplers(settings)).not.toBe(settings);
        expect(normalizeLocalSamplers(undefined).tfs).toBe(1);
    });

    test('URLs of the same server are equal', () => {
        for (const url of ['http://a:1', 'http://a:1/', ' http://a:1/v1', 'http://a:1/v1/']) {
            expect(normalizeBackendUrl(url)).toBe('http://a:1');
        }
        expect(normalizeBackendUrl(undefined)).toBe('');
    });
});

describe('local backend prefill', () => {
    const reply = (content) => ({ choices: [{ message: { content } }] });
    const remove = (backend, messages, json) => { removeLocalBackendPrefill(backend, messages, json); return json.choices?.[0]?.message?.content; };
    const prefill = [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'It is bl ' }];

    test('is removed from llama.cpp responses', () => {
        expect(remove('llamacpp', prefill, reply('It is bl ue'))).toBe('ue');
        expect(remove('llamacpp', prefill, reply('It is blue'))).toBe('ue');
    });

    test('is kept if there is none, or for other backends', () => {
        expect(remove('llamacpp', prefill, reply('ue'))).toBe('ue');
        expect(remove('llamacpp', [{ role: 'user', content: 'It' }], reply('It is'))).toBe('It is');
        expect(remove('llamacpp', [{ role: 'assistant', content: ' ' }], reply(' a'))).toBe(' a');
        expect(remove('koboldcpp', prefill, reply('It is blue'))).toBe('It is blue');
        expect(remove(undefined, prefill, reply('It is blue'))).toBe('It is blue');
        expect(() => removeLocalBackendPrefill('llamacpp', undefined, {})).not.toThrow();
        expect(() => removeLocalBackendPrefill('llamacpp', prefill, { error: {} })).not.toThrow();
    });
});

describe('local backend requests', () => {
    /** @type {http.Server} */
    let server;
    let url = '';
    let reply = { status: 200, body: {} };
    let received = {};

    beforeAll(async () => {
        server = http.createServer((request, response) => {
            let body = '';
            request.on('data', (chunk) => { body += chunk; });
            request.on('end', () => {
                received = { url: request.url, body: body ? JSON.parse(body) : null, authorization: request.headers.authorization };
                response.writeHead(reply.status, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify(reply.body));
            });
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/v1`;
    });

    afterAll(() => new Promise(resolve => server.close(() => resolve())));

    test('capabilities', async () => {
        reply = { status: 200, body: { modalities: { vision: true, audio: false } } };
        expect(await getLocalBackendCapabilities('llamacpp', { url, headers: { 'Authorization': 'Bearer x' } }, 'a/b')).toEqual({ image: true, audio: false });
        expect(received).toMatchObject({ url: '/props?model=a%2Fb&autoload=false', authorization: 'Bearer x' });

        reply = { status: 200, body: { vision: false, audio: true } };
        expect(await getLocalBackendCapabilities('koboldcpp', { url, headers: {} })).toEqual({ image: false, audio: true });
        expect(received.url).toBe('/api/extra/version');
    });

    test('capabilities of old or failing servers are unknown', async () => {
        reply = { status: 200, body: {} };
        expect(await getLocalBackendCapabilities('llamacpp', { url, headers: {} })).toBeNull();
        expect(await getLocalBackendCapabilities('koboldcpp', { url, headers: {} })).toBeNull();
        reply = { status: 500, body: {} };
        await expect(getLocalBackendCapabilities('llamacpp', { url, headers: {} })).rejects.toThrow();
        await expect(getLocalBackendCapabilities('generic', { url, headers: {} })).rejects.toThrow();
    });

    test('tokens', async () => {
        reply = { status: 200, body: { tokens: [1, 2] } };
        expect(await tokenizeWithLocalBackend('llamacpp', { url, headers: {} }, 'a', 'm')).toEqual([1, 2]);
        expect(received).toMatchObject({ url: '/tokenize', body: { model: 'm', content: 'a', add_special: false } });
        expect(await tokenizeWithLocalBackend('llamacpp', { url: `${url}//`, headers: {} }, 'a', 'm')).toEqual([1, 2]);
        expect(received.url).toBe('/tokenize');

        reply = { status: 200, body: { value: 2, ids: [3, 4] } };
        expect(await tokenizeWithLocalBackend('koboldcpp', { url, headers: {} }, 'a')).toEqual([3, 4]);
        expect(received).toMatchObject({ url: '/api/extra/tokencount', body: { prompt: 'a', special: false } });

        reply = { status: 200, body: { tokens: ['x'] } };
        await expect(tokenizeWithLocalBackend('llamacpp', { url, headers: {} }, 'a')).rejects.toThrow();
        await expect(tokenizeWithLocalBackend('constructor', { url, headers: {} }, 'a')).rejects.toThrow();
    });
});
