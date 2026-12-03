import fetch from 'node-fetch';
import { LOCAL_BACKENDS, getLocalBackendParamNames } from '../public/scripts/local-backends-params.js';
import { trimV1 } from './util.js';

/** @type {Record<string, Set<string>>} Allowed client-set parameters per local backend */
export const LOCAL_BACKEND_PARAMS = {
    [LOCAL_BACKENDS.LLAMACPP]: new Set(getLocalBackendParamNames(LOCAL_BACKENDS.LLAMACPP)),
    [LOCAL_BACKENDS.KOBOLDCPP]: new Set(getLocalBackendParamNames(LOCAL_BACKENDS.KOBOLDCPP)),
};

/** @param {any} backend */
export function isLocalBackend(backend) {
    return Object.hasOwn(LOCAL_BACKEND_PARAMS, String(backend));
}

/**
 * Filters client-supplied parameters to those supported by `backend`.
 * @param {string} backend
 * @param {any} params
 * @returns {Record<string, any>}
 */
export function getLocalBackendParams(backend, params) {
    if (!isLocalBackend(backend) || !params || typeof params !== 'object') {
        return {};
    }
    return Object.fromEntries(Object.entries(params).filter(([key]) => LOCAL_BACKEND_PARAMS[backend].has(key)));
}

/**
 * @typedef {object} LocalBackendConnection
 * @property {string} url
 * @property {Record<string, string>} headers
 * @property {RequestRedirect} [redirect] Redirect policy (blocks forwarding credentials when restricted)
 */

/**
 * Tokenizes `text` using a local backend.
 * @param {string} backend
 * @param {LocalBackendConnection} connection
 * @param {string} text
 * @param {string} [model]
 * @returns {Promise<number[]>}
 */
export async function tokenizeWithLocalBackend(backend, connection, text, model = '') {
    const url = trimV1(String(connection.url).trim());
    const requests = {
        llamacpp: { url: `${url}/tokenize`, body: { model: model || undefined, content: text, add_special: false } },
        // Otherwise the count includes the BOS token
        koboldcpp: { url: `${url}/api/extra/tokencount`, body: { prompt: text, special: false } },
    };

    if (!Object.hasOwn(requests, String(backend))) {
        throw new Error('Unknown local backend');
    }

    const request = requests[backend];
    const response = await fetch(request.url, {
        method: 'POST',
        headers: { ...connection.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(request.body),
        redirect: connection.redirect,
        signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
        throw new Error(`Local backend returned an error: ${response.status} ${response.statusText}`);
    }

    /** @type {any} */
    const data = await response.json();
    const ids = data?.tokens ?? data?.ids;

    if (!Array.isArray(ids) || !ids.every(x => Number.isInteger(x))) {
        throw new Error('Local backend returned an invalid token list');
    }

    return ids;
}

/**
 * @typedef {object} LocalBackendCapabilities
 * @property {boolean} image
 * @property {boolean} audio
 */

/**
 * Queries supported media modalities from a local backend, or null if unreported.
 * @param {string} backend
 * @param {LocalBackendConnection} connection
 * @param {string} [model]
 * @returns {Promise<LocalBackendCapabilities|null>}
 */
export async function getLocalBackendCapabilities(backend, connection, model = '') {
    const url = trimV1(String(connection.url).trim());
    const modelQuery = model ? `?model=${encodeURIComponent(model)}&autoload=false` : '';
    const requests = {
        llamacpp: { url: `${url}/props${modelQuery}`, get: (data) => data?.modalities },
        koboldcpp: { url: `${url}/api/extra/version`, get: (data) => data },
    };

    if (!Object.hasOwn(requests, String(backend))) {
        throw new Error('Unknown local backend');
    }

    const request = requests[backend];
    const response = await fetch(request.url, { headers: connection.headers, redirect: connection.redirect, signal: AbortSignal.timeout(3000) });

    if (!response.ok) {
        throw new Error(`Local backend returned an error: ${response.status} ${response.statusText}`);
    }

    const capabilities = request.get(await response.json());
    if (typeof capabilities?.vision !== 'boolean') {
        return null;
    }

    return { image: capabilities.vision, audio: Boolean(capabilities.audio) };
}

/**
 * Strips echoed assistant prefill from non-streamed llama.cpp responses.
 * @param {string} backend
 * @param {any[]} messages
 * @param {any} json
 */
export function removeLocalBackendPrefill(backend, messages, json) {
    const lastMessage = Array.isArray(messages) ? messages[messages.length - 1] : null;
    if (backend !== 'llamacpp' || lastMessage?.role !== 'assistant' || typeof lastMessage.content !== 'string' || !lastMessage.content.trim()) {
        return;
    }

    for (const choice of Array.isArray(json?.choices) ? json.choices : []) {
        const content = choice?.message?.content;
        if (typeof content !== 'string') {
            continue;
        }
        // Chat templates may trim the message
        const prefill = [lastMessage.content, lastMessage.content.trimEnd(), lastMessage.content.trim()].find(x => content.startsWith(x));
        if (prefill) {
            choice.message.content = content.slice(prefill.length);
        }
    }
}
