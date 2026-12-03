/**
 * Definitions of the local backends that can be used with the Custom (OpenAI-compatible) source, and the conversion of
 * sampler settings to their request parameters. Has no dependencies, so that it can be used in unit tests.
 */

/** @enum {string} Local backends */
export const LOCAL_BACKENDS = Object.freeze({
    GENERIC: 'generic',
    LLAMACPP: 'llamacpp',
    KOBOLDCPP: 'koboldcpp',
});

/** @enum {string} Whether the model should think */
export const THINKING_MODES = Object.freeze({
    AUTO: 'auto',
    ON: 'on',
    OFF: 'off',
});

const { LLAMACPP, KOBOLDCPP } = LOCAL_BACKENDS;

/**
 * @typedef {object} LocalSampler
 * @property {string} key Setting name
 * @property {string} label Label
 * @property {'range'|'select'|'list'|'json_list'|'text'} type Type of the control
 * @property {any} default Default value, which is neutral unless the sampler depends on another one
 * @property {number} [min] Minimum value
 * @property {number} [max] Maximum value
 * @property {number} [step] Step of the value
 * @property {string[]} [options] Labels of the select options. Values are their indexes.
 * @property {string} [requires] Only sent if the sampler with this key is active
 * @property {string} [hint] Description
 * @property {Record<string, string>} params Parameter name for each backend that supports the sampler
 */

/** @type {LocalSampler[]} */
export const LOCAL_SAMPLERS = [
    { key: 'rep_pen_range', label: 'Repetition Penalty Range', type: 'range', min: 0, max: 8192, step: 1, default: 320, params: { [LLAMACPP]: 'repeat_last_n', [KOBOLDCPP]: 'rep_pen_range' } },
    { key: 'rep_pen_slope', label: 'Repetition Penalty Slope', type: 'range', min: 0, max: 10, step: 0.01, default: 1, params: { [KOBOLDCPP]: 'rep_pen_slope' } },
    { key: 'typical_p', label: 'Typical P', type: 'range', min: 0, max: 1, step: 0.01, default: 1, params: { [LLAMACPP]: 'typical_p', [KOBOLDCPP]: 'typical' } },
    { key: 'top_a', label: 'Top A', type: 'range', min: 0, max: 1, step: 0.01, default: 0, params: { [KOBOLDCPP]: 'top_a' } },
    { key: 'tfs', label: 'Tail Free Sampling', type: 'range', min: 0, max: 1, step: 0.01, default: 1, params: { [KOBOLDCPP]: 'tfs' } },
    { key: 'nsigma', label: 'Top nsigma', type: 'range', min: 0, max: 5, step: 0.01, default: 0, params: { [LLAMACPP]: 'top_n_sigma', [KOBOLDCPP]: 'nsigma' } },
    { key: 'xtc_probability', label: 'XTC Probability', type: 'range', min: 0, max: 1, step: 0.01, default: 0, params: { [LLAMACPP]: 'xtc_probability', [KOBOLDCPP]: 'xtc_probability' } },
    { key: 'xtc_threshold', label: 'XTC Threshold', type: 'range', min: 0, max: 0.5, step: 0.01, default: 0.1, requires: 'xtc_probability', params: { [LLAMACPP]: 'xtc_threshold', [KOBOLDCPP]: 'xtc_threshold' } },
    { key: 'dry_multiplier', label: 'DRY Multiplier', type: 'range', min: 0, max: 5, step: 0.01, default: 0, params: { [LLAMACPP]: 'dry_multiplier', [KOBOLDCPP]: 'dry_multiplier' } },
    { key: 'dry_base', label: 'DRY Base', type: 'range', min: 1, max: 4, step: 0.01, default: 1.75, requires: 'dry_multiplier', params: { [LLAMACPP]: 'dry_base', [KOBOLDCPP]: 'dry_base' } },
    { key: 'dry_allowed_length', label: 'DRY Allowed Length', type: 'range', min: 1, max: 20, step: 1, default: 2, requires: 'dry_multiplier', params: { [LLAMACPP]: 'dry_allowed_length', [KOBOLDCPP]: 'dry_allowed_length' } },
    { key: 'dry_penalty_last_n', label: 'DRY Penalty Range', type: 'range', min: 1, max: 8192, step: 1, default: 320, requires: 'dry_multiplier', params: { [LLAMACPP]: 'dry_penalty_last_n', [KOBOLDCPP]: 'dry_penalty_last_n' } },
    { key: 'dry_sequence_breakers', label: 'DRY Sequence Breakers', type: 'json_list', default: '["\\n", ":", "\\"", "*"]', requires: 'dry_multiplier', hint: 'JSON array of strings', params: { [LLAMACPP]: 'dry_sequence_breakers', [KOBOLDCPP]: 'dry_sequence_breakers' } },
    { key: 'dynatemp_range', label: 'Dynamic Temperature Range', type: 'range', min: 0, max: 5, step: 0.01, default: 0, hint: 'Temperature varies by this much in both directions', params: { [LLAMACPP]: 'dynatemp_range', [KOBOLDCPP]: 'dynatemp_range' } },
    { key: 'dynatemp_exponent', label: 'Dynamic Temperature Exponent', type: 'range', min: 0.01, max: 10, step: 0.01, default: 1, requires: 'dynatemp_range', params: { [LLAMACPP]: 'dynatemp_exponent', [KOBOLDCPP]: 'dynatemp_exponent' } },
    { key: 'smoothing_factor', label: 'Smoothing Factor', type: 'range', min: 0, max: 10, step: 0.01, default: 0, params: { [KOBOLDCPP]: 'smoothing_factor' } },
    { key: 'smoothing_curve', label: 'Smoothing Curve', type: 'range', min: 1, max: 10, step: 0.01, default: 1, requires: 'smoothing_factor', params: { [KOBOLDCPP]: 'smoothing_curve' } },
    { key: 'adaptive_target', label: 'Adaptive-P Target', type: 'range', min: -0.01, max: 1, step: 0.01, default: -0.01, hint: 'Negative values disable it', params: { [LLAMACPP]: 'adaptive_target', [KOBOLDCPP]: 'adaptive_target' } },
    { key: 'adaptive_decay', label: 'Adaptive-P Decay', type: 'range', min: 0, max: 0.99, step: 0.01, default: 0.9, requires: 'adaptive_target', params: { [LLAMACPP]: 'adaptive_decay', [KOBOLDCPP]: 'adaptive_decay' } },
    { key: 'mirostat_mode', label: 'Mirostat', type: 'select', options: ['Off', 'Mirostat', 'Mirostat 2.0'], default: 0, params: { [LLAMACPP]: 'mirostat', [KOBOLDCPP]: 'mirostat_mode' } },
    { key: 'mirostat_tau', label: 'Mirostat Tau', type: 'range', min: 0, max: 20, step: 0.01, default: 5, requires: 'mirostat_mode', params: { [LLAMACPP]: 'mirostat_tau', [KOBOLDCPP]: 'mirostat_tau' } },
    { key: 'mirostat_eta', label: 'Mirostat Eta', type: 'range', min: 0, max: 1, step: 0.01, default: 0.1, requires: 'mirostat_mode', params: { [LLAMACPP]: 'mirostat_eta', [KOBOLDCPP]: 'mirostat_eta' } },
    { key: 'banned_strings', label: 'Banned Strings', type: 'list', default: '', hint: 'One per line', params: { [KOBOLDCPP]: 'banned_strings' } },
    { key: 'grammar', label: 'Grammar (GBNF)', type: 'text', default: '', hint: 'Not used with function calling or structured output', params: { [LLAMACPP]: 'grammar', [KOBOLDCPP]: 'grammar' } },
];

/** Parameter names of settings that other Chat Completion sources use too */
const SHARED_PARAMS = {
    top_k: { [LLAMACPP]: 'top_k', [KOBOLDCPP]: 'top_k' },
    min_p: { [LLAMACPP]: 'min_p', [KOBOLDCPP]: 'min_p' },
    repetition_penalty: { [LLAMACPP]: 'repeat_penalty', [KOBOLDCPP]: 'rep_pen' },
};

/**
 * Checks whether a value is a local backend with its own parameters.
 * @param {any} backend Value to check
 * @returns {boolean}
 */
export function isLocalBackend(backend) {
    return backend === LLAMACPP || backend === KOBOLDCPP;
}

/**
 * Gets a comparable form of a server URL.
 * @param {string} url Server URL
 * @returns {string} Server URL without a trailing slash and the /v1 suffix
 */
export function normalizeBackendUrl(url) {
    return String(url ?? '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
}

/**
 * Gets sampler settings with defaults for missing or invalid values.
 * @param {any} settings Saved settings
 * @returns {Record<string, any>} A new object with all settings
 */
export function normalizeLocalSamplers(settings) {
    const thinking = Object.values(THINKING_MODES).includes(settings?.thinking) ? settings.thinking : THINKING_MODES.AUTO;
    /** @type {Record<string, any>} */
    const result = { thinking };
    for (const sampler of LOCAL_SAMPLERS) {
        const value = settings?.[sampler.key];
        const isValid = typeof value === typeof sampler.default && (typeof value !== 'number' || Number.isFinite(value));
        result[sampler.key] = isValid ? value : sampler.default;
    }
    return result;
}

/**
 * Parses a list of strings.
 * @param {LocalSampler} sampler Sampler
 * @param {string} value Setting value
 * @returns {string[]|undefined} Strings. Undefined if the list is empty or invalid.
 */
function parseList(sampler, value) {
    let list = [];
    if (sampler.type === 'json_list') {
        try {
            list = JSON.parse(value);
        } catch {
            return undefined;
        }
    } else {
        list = value.split('\n');
    }
    if (!Array.isArray(list)) {
        return undefined;
    }
    list = list.filter(x => typeof x === 'string' && x.length > 0);
    return list.length > 0 ? list : undefined;
}

/**
 * Checks whether a sampler has any effect.
 * @param {string} key Sampler key
 * @param {Record<string, any>} samplers Sampler settings
 * @returns {boolean}
 */
function isActive(key, samplers) {
    return key === 'adaptive_target' ? samplers[key] >= 0 : samplers[key] > 0;
}

/**
 * Efforts that have another name in the requests of a backend.
 * KoboldCpp limits the thinking to a part of the response length unless the effort is 'xhigh'.
 * @type {Record<string, Record<string, string>>}
 */
const REASONING_EFFORTS = {
    [LLAMACPP]: { min: 'low', max: 'high' },
    [KOBOLDCPP]: { min: 'minimal', max: 'xhigh' },
};

/**
 * @typedef {object} LocalBackendOptions
 * @property {any} [samplers] Sampler settings
 * @property {number} [topK] Top K
 * @property {number} [minP] Min P
 * @property {number} [repetitionPenalty] Repetition penalty
 * @property {string} [reasoningEffort] Reasoning effort setting
 * @property {boolean} [hasGrammarConflict] Whether the request has tools or a JSON schema
 * @property {boolean} [isPrefill] Whether the last message is the start of the response
 */

/**
 * Creates the request parameters of a local backend.
 * @param {string} backend Backend
 * @param {LocalBackendOptions} options Options
 * @returns {Record<string, any>} Request parameters
 */
export function createLocalBackendParams(backend, { samplers, topK = 0, minP = 0, repetitionPenalty = 1, reasoningEffort = 'auto', hasGrammarConflict = false, isPrefill = false } = {}) {
    if (!isLocalBackend(backend)) {
        return {};
    }

    const settings = normalizeLocalSamplers(samplers);
    /** @type {Record<string, any>} */
    const params = {
        [SHARED_PARAMS.top_k[backend]]: Number(topK),
        [SHARED_PARAMS.min_p[backend]]: Number(minP),
        [SHARED_PARAMS.repetition_penalty[backend]]: Number(repetitionPenalty),
    };

    for (const sampler of LOCAL_SAMPLERS) {
        const name = sampler.params[backend];
        if (!name || (sampler.requires && !isActive(sampler.requires, settings))) {
            continue;
        }

        let value = settings[sampler.key];
        if (sampler.type === 'list' || sampler.type === 'json_list') {
            value = parseList(sampler, value);
        }
        if (sampler.type === 'text') {
            // Backends reject a grammar together with the grammar they create for tools and JSON schemas
            value = value.trim() && !hasGrammarConflict ? value : undefined;
        }
        if (value !== undefined) {
            params[name] = value;
        }
    }

    // A model that starts with thinking can't continue the response
    const thinking = isPrefill && settings.thinking === THINKING_MODES.AUTO ? THINKING_MODES.OFF : settings.thinking;
    if (thinking !== THINKING_MODES.AUTO) {
        params.chat_template_kwargs = { enable_thinking: thinking === THINKING_MODES.ON };
    }

    if (thinking !== THINKING_MODES.OFF && reasoningEffort && reasoningEffort !== 'auto') {
        const mapped = REASONING_EFFORTS[backend];
        params.reasoning_effort = Object.hasOwn(mapped, reasoningEffort) ? mapped[reasoningEffort] : reasoningEffort;
    }

    return params;
}

/**
 * Gets the names of all request parameters that are used for a backend.
 * @param {string} backend Backend
 * @returns {string[]} Parameter names
 */
export function getLocalBackendParamNames(backend) {
    return [
        ...Object.values(SHARED_PARAMS).map(x => x[backend]),
        ...LOCAL_SAMPLERS.map(x => x.params[backend]),
        'chat_template_kwargs',
        'reasoning_effort',
    ].filter(x => x);
}
