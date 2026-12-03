/** Effort levels of NanoGPT, from the lowest to the highest */
const NANOGPT_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** xAI models that support the reasoning effort in addition to grok-3-mini. Doesn't match grok-4.20. */
const XAI_EFFORT_MODELS = /grok-4\.(?:3|5|6|7)(?!\d)/;

/**
 * Checks whether a model is a Claude 5 or Fable model. Unanchored to also match prefixed IDs like 'anthropic/claude-opus-5'.
 * @param {string} model Model ID
 * @returns {boolean}
 */
export function isClaude5Model(model) {
    return /claude-(fable|opus-5|sonnet-5|haiku-5)/.test(model);
}

/**
 * Checks whether a xAI model supports the reasoning effort.
 * @param {string} model Model ID
 * @returns {boolean}
 */
export function isXaiEffortModel(model) {
    return model.includes('grok-3-mini') || XAI_EFFORT_MODELS.test(model);
}

/**
 * Gets the reasoning effort for xAI.
 * @see https://docs.x.ai/developers/model-capabilities/text/reasoning
 * @param {string} effort Reasoning effort setting
 * @param {string} model Model ID
 * @returns {string|undefined} Reasoning effort, if any
 */
export function getXaiEffort(effort, model) {
    if (effort === 'auto') {
        return undefined;
    }
    if (effort === 'min') {
        return 'low';
    }
    if (/grok-4\.3(?!\d)/.test(model) && ['high', 'max'].includes(effort)) {
        return 'medium';
    }
    if (effort === 'max') {
        return /grok-4\.(?:6|7)(?!\d)/.test(model) ? 'xhigh' : 'high';
    }
    return effort;
}

/**
 * Gets the reasoning effort for NanoGPT. Uses the nearest level if the model is known to not support the selected one.
 * @see https://docs.nano-gpt.com/api-reference/miscellaneous/extended-thinking
 * @param {string} effort Reasoning effort setting
 * @param {string} model Model ID
 * @param {string[]} [modelEfforts] Levels that the model supports, if known
 * @returns {string|undefined} Reasoning effort, if any
 */
export function getNanoGptEffort(effort, model, modelEfforts) {
    if (!effort || effort === 'auto') {
        return undefined;
    }

    const supported = NANOGPT_EFFORTS.filter(x => Array.isArray(modelEfforts) && modelEfforts.includes(x));
    if (supported.length === 0) {
        // Some of these models always think and reject other values
        if (isClaude5Model(model)) {
            return undefined;
        }
        const fallback = { min: 'none', max: 'high' };
        return Object.hasOwn(fallback, effort) ? fallback[effort] : effort;
    }

    if (effort === 'min') {
        return supported[0];
    }

    const targetIndex = NANOGPT_EFFORTS.indexOf(effort);
    if (targetIndex === -1) {
        return undefined;
    }

    // Other levels request reasoning, so they never turn it off
    const levels = supported.filter(x => x !== 'none');
    const getDistance = (level) => Math.abs(NANOGPT_EFFORTS.indexOf(level) - targetIndex);
    // The lower level is preferred if two are equally near
    return levels.length > 0 ? levels.reduce((a, b) => getDistance(b) < getDistance(a) ? b : a) : undefined;
}
