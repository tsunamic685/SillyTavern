import { event_types, eventSource, getRequestHeaders, main_api, online_status, saveSettingsDebounced, substituteParams } from '../script.js';
import { debounce_timeout } from './constants.js';
import { getCustomAuth } from './custom-providers.js';
import { t } from './i18n.js';
import { createLocalBackendParams, isLocalBackend, LOCAL_BACKENDS, LOCAL_SAMPLERS, normalizeBackendUrl, normalizeLocalSamplers, THINKING_MODES } from './local-backends-params.js';
import { applyCustomProviderControls, chat_completion_sources, oai_settings, updateFeatureSupportFlags } from './openai.js';
import { debounce } from './utils.js';

/** How long to use other tokenizers after the backend failed to tokenize a text, in milliseconds */
const TOKENIZER_RETRY_DELAY = 30 * 1000;

/** Approximate number of tokens that chat templates add to a message */
const TOKENS_PER_MESSAGE = 5;

let tokenizerFailedAt = 0;

/** @type {{ name: string, image: boolean, audio: boolean }?} Media that the current model supports */
let capabilities = null;

/**
 * Gets the local backend of the Custom source. It is saved for each URL, so it can't be used for another server by mistake
 * when the connection is changed by a preset or a connection profile.
 * @param {object} [settings] Chat Completion settings
 * @returns {string} Local backend
 */
export function getLocalBackend(settings = oai_settings) {
    if (settings.chat_completion_source !== chat_completion_sources.CUSTOM) {
        return LOCAL_BACKENDS.GENERIC;
    }

    const url = normalizeBackendUrl(settings.custom_url);
    const backends = settings.custom_backends ?? oai_settings.custom_backends;
    const backend = url && backends && Object.hasOwn(backends, url) ? backends[url] : LOCAL_BACKENDS.GENERIC;
    return isLocalBackend(backend) ? backend : LOCAL_BACKENDS.GENERIC;
}

/**
 * Adds the parameters of the local backend to the generation data.
 * @param {object} generateData Generation data
 * @param {object} settings Chat Completion settings
 * @param {object} [options] Options
 * @param {object} [options.jsonSchema] JSON schema for structured output
 */
export function addLocalBackendParams(generateData, settings, { jsonSchema = null } = {}) {
    const backend = getLocalBackend(settings);
    if (!isLocalBackend(backend)) {
        return;
    }

    generateData.custom_backend = backend;
    generateData.custom_backend_params = createLocalBackendParams(backend, {
        samplers: {
            ...settings.local_samplers,
            grammar: substituteParams(settings.local_samplers?.grammar ?? ''),
            banned_strings: substituteParams(settings.local_samplers?.banned_strings ?? ''),
        },
        topK: settings.top_k_openai,
        minP: settings.min_p_openai,
        repetitionPenalty: settings.repetition_penalty_openai,
        reasoningEffort: settings.reasoning_effort,
        hasGrammarConflict: Boolean(jsonSchema) || (Array.isArray(generateData.tools) && generateData.tools.length > 0),
        isPrefill: settings.custom_prompt_post_processing !== 'single' && generateData.messages?.at(-1)?.role === 'assistant',
    });
}

/**
 * Checks whether texts can be tokenized with the local backend.
 * @param {object} [settings] Chat Completion settings
 * @returns {boolean}
 */
export function isLocalTokenizerAvailable(settings = oai_settings) {
    return main_api === 'openai'
        && isLocalBackend(getLocalBackend(settings))
        && online_status !== 'no_connection'
        && Date.now() - tokenizerFailedAt > TOKENIZER_RETRY_DELAY;
}

/**
 * Gets a name that identifies the tokenizer of the local backend.
 * @param {object} [settings] Chat Completion settings
 * @returns {string} Tokenizer name
 */
export function getLocalTokenizerName(settings = oai_settings) {
    return `${getLocalBackend(settings)}:${normalizeBackendUrl(settings.custom_url)}:${settings.custom_model}`;
}

/**
 * Checks whether the model of the local backend supports a type of media.
 * @param {'image'|'audio'} type Type of media
 * @returns {boolean} True if it's supported or unknown
 */
export function isLocalMediaSupported(type) {
    if (!isLocalBackend(getLocalBackend()) || capabilities?.name !== getLocalTokenizerName()) {
        return true;
    }
    return capabilities[type];
}

/** Monotonic counter to discard stale capability responses */
let capabilitiesRequestId = 0;

/**
 * Asks the local backend which types of media its model supports.
 * @returns {Promise<void>}
 */
export async function refreshLocalCapabilities() {
    if (!isLocalBackend(getLocalBackend()) || !oai_settings.media_inlining || online_status === 'no_connection') {
        capabilitiesRequestId++;
        capabilities = null;
        return;
    }

    const requestId = ++capabilitiesRequestId;
    const name = getLocalTokenizerName();
    try {
        const response = await fetch('/api/backends/chat-completions/custom/capabilities', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                backend: getLocalBackend(),
                custom_url: oai_settings.custom_url,
                model: oai_settings.custom_model,
                custom_include_headers: substituteParams(oai_settings.custom_include_headers),
                custom_auth: getCustomAuth(oai_settings),
            }),
        });
        const data = response.ok ? await response.json() : null;
        if (requestId !== capabilitiesRequestId || name !== getLocalTokenizerName()) {
            return;
        }
        capabilities = data?.capabilities ? { name, ...data.capabilities } : null;
    } catch (error) {
        if (requestId !== capabilitiesRequestId || name !== getLocalTokenizerName()) {
            return;
        }
        console.warn('Could not get the capabilities of the local backend.', error);
        capabilities = null;
    }

    updateFeatureSupportFlags();
}

/**
 * Creates request options for tokenizing a text. Throws an error if no key was chosen for the connection.
 * @param {string} text Text to tokenize
 * @param {object} settings Chat Completion settings
 * @returns {object} Request options
 */
function getTokenizerRequest(text, settings) {
    return {
        type: 'POST',
        url: '/api/backends/chat-completions/custom/tokenize',
        data: JSON.stringify({
            text: text,
            backend: getLocalBackend(settings),
            custom_url: settings.custom_url,
            model: settings.custom_model,
            custom_include_headers: substituteParams(settings.custom_include_headers),
            custom_auth: getCustomAuth(settings),
        }),
        dataType: 'json',
        contentType: 'application/json',
    };
}

/**
 * Remembers that the local backend failed to tokenize a text.
 * @param {any} error Error
 */
function onTokenizerError(error) {
    tokenizerFailedAt = Date.now();
    console.warn('The local backend could not tokenize a text. Using another tokenizer for now.', error);
}

/**
 * Tokenizes a text with the local backend.
 * @param {string} text Text to tokenize
 * @param {object} [settings] Chat Completion settings
 * @returns {Promise<number[]|null>} Token IDs. Null if the backend failed to tokenize the text.
 */
export async function getLocalTokensAsync(text, settings = oai_settings) {
    if (!text) {
        return [];
    }

    try {
        const data = await jQuery.ajax({ ...getTokenizerRequest(text, settings), async: true });
        return data.ids;
    } catch (error) {
        onTokenizerError(error);
        return null;
    }
}

/**
 * Tokenizes a text with the local backend synchronously.
 * @param {string} text Text to tokenize
 * @returns {number[]|null} Token IDs. Null if the backend failed to tokenize the text.
 */
export function getLocalTokens(text) {
    if (!text) {
        return [];
    }

    /** @type {number[]|null} */
    let ids = null;
    try {
        jQuery.ajax({
            ...getTokenizerRequest(text, oai_settings),
            async: false,
            success: (data) => { ids = data.ids; },
            error: onTokenizerError,
        });
    } catch (error) {
        onTokenizerError(error);
    }
    return ids;
}

/**
 * Gets the text of a message that should be tokenized.
 * @param {object} message Message
 * @returns {string} Text
 */
function getMessageText(message) {
    return Object.entries(message)
        .filter(([key]) => key !== 'role')
        .map(([_, value]) => Array.isArray(value) ? value.map(x => x?.text ?? '').join('\n') : value)
        .filter(x => typeof x === 'string' && x)
        .join('\n\n');
}

/**
 * Gets the token count of a message from its tokens.
 * @param {object} message Message
 * @param {number[]|null} tokens Tokens of the message text
 * @returns {number|null} Token count
 */
function getMessageTokenCount(message, tokens) {
    return tokens ? tokens.length + (message.role ? TOKENS_PER_MESSAGE : 0) : null;
}

/**
 * Counts the tokens of a message with the local backend.
 * @param {object} message Message
 * @returns {Promise<number|null>} Token count. Null if the backend failed to tokenize the message.
 */
export async function countLocalTokensAsync(message) {
    return getMessageTokenCount(message, await getLocalTokensAsync(getMessageText(message)));
}

/**
 * Counts the tokens of a message with the local backend synchronously.
 * @param {object} message Message
 * @returns {number|null} Token count. Null if the backend failed to tokenize the message.
 */
export function countLocalTokens(message) {
    return getMessageTokenCount(message, getLocalTokens(getMessageText(message)));
}

/**
 * Calculates the logit bias with the tokenizer of the local backend.
 * @param {{text: string, value: number}[]} entries Logit bias entries
 * @param {object} settings Chat Completion settings
 * @returns {Promise<Record<string, number>|null>} Logit bias. Null if the backend failed to tokenize an entry.
 */
export async function calculateLocalLogitBias(entries, settings) {
    /** @type {Record<string, number>} */
    const result = {};

    for (const entry of entries) {
        if (!entry?.text) {
            continue;
        }

        let tokens = parseTokenIds(entry.text);
        if (!tokens) {
            // Don't make every request wait for a backend that just failed
            if (Date.now() - tokenizerFailedAt <= TOKENIZER_RETRY_DELAY) {
                return null;
            }
            tokens = await getLocalTokensAsync(entry.text, settings);
        }
        if (!tokens) {
            return null;
        }

        for (const token of tokens) {
            result[token] = entry.value;
        }
    }

    return result;
}

/**
 * Parses a JSON array of token IDs.
 * @param {string} text Text
 * @returns {number[]|null} Token IDs. Null if the text is something else.
 */
function parseTokenIds(text) {
    try {
        const ids = JSON.parse(text);
        return Array.isArray(ids) && ids.every(x => Number.isInteger(x) && x >= 0) ? ids : null;
    } catch {
        return null;
    }
}

/**
 * Creates the controls of the sampler settings.
 */
function renderControls() {
    const container = $('#local_samplers_list').empty();

    for (const sampler of LOCAL_SAMPLERS) {
        const block = $('<div class="range-block"></div>').attr('data-local-sampler', sampler.key);
        const title = $('<div class="range-block-title"></div>').attr('data-i18n', sampler.label).text(sampler.label);
        block.append(title);

        const id = `local_sampler_${sampler.key}`;
        if (sampler.type === 'range') {
            const attributes = { min: sampler.min, max: sampler.max, step: sampler.step };
            const range = $('<input type="range">').attr({ ...attributes, id });
            const counter = $('<input type="number">').attr({ ...attributes, 'data-for': id, id: `${id}_counter` });
            block.append($('<div class="range-block-range-and-counter"></div>').append(
                $('<div class="range-block-range"></div>').append(range),
                $('<div class="range-block-counter"></div>').append(counter),
            ));
            range.on('input', () => setSampler(sampler.key, Number(range.val())));
        } else if (sampler.type === 'select') {
            const select = $('<select class="text_pole"></select>').attr('id', id);
            sampler.options.forEach((label, index) => select.append($('<option></option>').val(index).attr('data-i18n', label).text(label)));
            block.append($('<div class="wide100p"></div>').append(select));
            select.on('change', () => setSampler(sampler.key, Number(select.val())));
        } else {
            const textarea = $('<textarea class="text_pole textarea_compact" rows="2"></textarea>').attr('id', id);
            block.append($('<div class="wide100p"></div>').append(textarea));
            textarea.on('input', () => setSampler(sampler.key, String(textarea.val())));
        }

        if (sampler.hint) {
            block.append($('<div class="toggle-description justifyLeft"></div>').attr('data-i18n', sampler.hint).text(sampler.hint));
        }
        container.append(block);
    }
}

/**
 * Changes a sampler setting.
 * @param {string} key Setting name
 * @param {any} value Value
 */
function setSampler(key, value) {
    oai_settings.local_samplers[key] = value;
    $(`#local_sampler_${key}_counter`).val(value);
    saveSettingsDebounced();
}

/**
 * Updates the controls of the local backend settings.
 */
export function updateLocalBackendControls() {
    const backend = getLocalBackend();
    const isLocal = isLocalBackend(backend);

    // Also replaces the object, as it may belong to a preset
    oai_settings.local_samplers = normalizeLocalSamplers(oai_settings.local_samplers);

    $('#custom_backend').val(backend);
    $('#local_samplers_block').toggle(isLocal);
    $('#local_thinking').val(oai_settings.local_samplers.thinking);

    for (const sampler of LOCAL_SAMPLERS) {
        $(`[data-local-sampler="${sampler.key}"]`).toggle(Boolean(sampler.params[backend]));
        $(`#local_sampler_${sampler.key}, #local_sampler_${sampler.key}_counter`).val(oai_settings.local_samplers[sampler.key]);
    }

    applyCustomProviderControls();
}

/**
 * Initializes the local backend settings.
 */
export function initLocalBackends() {
    renderControls();

    $('#custom_backend').on('change', function () {
        const url = normalizeBackendUrl(oai_settings.custom_url);
        const backend = String($(this).val());

        if (!oai_settings.custom_backends || typeof oai_settings.custom_backends !== 'object' || Array.isArray(oai_settings.custom_backends)) {
            oai_settings.custom_backends = {};
        }

        if (!url) {
            toastr.warning(t`Enter the endpoint URL first.`);
        } else if (isLocalBackend(backend)) {
            oai_settings.custom_backends[url] = backend;
        } else {
            delete oai_settings.custom_backends[url];
        }

        tokenizerFailedAt = 0;
        updateLocalBackendControls();
        updateFeatureSupportFlags();
        refreshLocalCapabilities();
        saveSettingsDebounced();
    });

    $('#custom_model_id').on('input', debounce(() => refreshLocalCapabilities(), debounce_timeout.relaxed));

    $('#local_thinking').on('change', function () {
        const value = String($(this).val());
        oai_settings.local_samplers.thinking = Object.values(THINKING_MODES).includes(value) ? value : THINKING_MODES.AUTO;
        saveSettingsDebounced();
    });

    $('#local_samplers_reset').on('click', () => {
        oai_settings.local_samplers = { thinking: oai_settings.local_samplers.thinking };
        updateLocalBackendControls();
        saveSettingsDebounced();
    });

    eventSource.on(event_types.OAI_PRESET_CHANGED_AFTER, () => updateLocalBackendControls());
    eventSource.on(event_types.CUSTOM_CONNECTION_CHANGED, () => {
        tokenizerFailedAt = 0;
        updateLocalBackendControls();
    });
    eventSource.on(event_types.ONLINE_STATUS_CHANGED, () => {
        tokenizerFailedAt = 0;
        if (online_status === 'no_connection') {
            capabilitiesRequestId++;
            capabilities = null;
            updateFeatureSupportFlags();
            return;
        }
        // Not returned, so that nothing waits for the backend
        void refreshLocalCapabilities();
    });
}
