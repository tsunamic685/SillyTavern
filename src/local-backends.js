import fetch from 'node-fetch';
import { trimV1 } from './util.js';

/**
 * Request parameters that clients can set for a local backend.
 * @type {Record<string, Set<string>>}
 */
export const LOCAL_BACKEND_PARAMS = {
    llamacpp: new Set([
        'top_k', 'min_p', 'repeat_penalty', 'repeat_last_n', 'typical_p', 'top_n_sigma', 'xtc_probability', 'xtc_threshold',
        'dry_multiplier', 'dry_base', 'dry_allowed_length', 'dry_penalty_last_n', 'dry_sequence_breakers', 'dynatemp_range',
        'dynatemp_exponent', 'adaptive_target', 'adaptive_decay', 'mirostat', 'mirostat_tau', 'mirostat_eta', 'grammar',
        'chat_template_kwargs', 'reasoning_effort',
    ]),
    koboldcpp: new Set([
        'top_k', 'min_p', 'rep_pen', 'rep_pen_range', 'rep_pen_slope', 'typical', 'top_a', 'tfs', 'nsigma', 'xtc_probability',
        'xtc_threshold', 'dry_multiplier', 'dry_base', 'dry_allowed_length', 'dry_penalty_last_n', 'dry_sequence_breakers',
        'dynatemp_range', 'dynatemp_exponent', 'smoothing_factor', 'smoothing_curve', 'adaptive_target', 'adaptive_decay',
        'mirostat_mode', 'mirostat_tau', 'mirostat_eta', 'banned_strings', 'grammar', 'chat_template_kwargs', 'reasoning_effort',
    ]),
};

/**
 * Checks whether a backend is a local backend.
 * @param {any} backend Backend
 * @returns {boolean}
 */
export function isLocalBackend(backend) {
    return Object.hasOwn(LOCAL_BACKEND_PARAMS, String(backend));
}

/**
 * Gets the parameters of a local backend from a request.
 * @param {string} backend Backend
 * @param {any} params Parameters sent by the client
 * @returns {Record<string, any>} Parameters that the backend supports
 */
export function getLocalBackendParams(backend, params) {
    if (!isLocalBackend(backend) || !params || typeof params !== 'object') {
        return {};
    }
    return Object.fromEntries(Object.entries(params).filter(([key]) => LOCAL_BACKEND_PARAMS[backend].has(key)));
}

/**
 * @typedef {object} LocalBackendConnection
 * @property {string} url Server URL
 * @property {Record<string, string>} headers Request headers
 * @property {RequestRedirect} [redirect] How to handle redirects, which must not receive the key of some connections
 */

/**
 * Tokenizes a text with a local backend.
 * @param {string} backend Backend
 * @param {LocalBackendConnection} connection Connection
 * @param {string} text Text to tokenize
 * @param {string} [model] Model, for servers with multiple models
 * @returns {Promise<number[]>} Token IDs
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
 * @property {boolean} image Whether images are supported
 * @property {boolean} audio Whether audio is supported
 */

/**
 * Gets the types of media that the current model of a local backend supports.
 * @param {string} backend Backend
 * @param {LocalBackendConnection} connection Connection
 * @param {string} [model] Model, for servers with multiple models
 * @returns {Promise<LocalBackendCapabilities|null>} Capabilities. Null if the backend doesn't report them.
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
 * Removes the prefill from the start of a response. llama.cpp includes it in responses that are not streamed.
 * @param {string} backend Backend
 * @param {any[]} messages Messages of the request
 * @param {any} json Response
 */
export function removeLocalBackendPrefill(backend, messages, json) {
    const lastMessage = Array.isArray(messages) ? messages[messages.length - 1] : null;
    if (backend !== 'llamacpp' || lastMessage?.role !== 'assistant' || typeof lastMessage.content !== 'string' || !lastMessage.content.trim()) {
        return;
    }

    for (const choice of json?.choices ?? []) {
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
