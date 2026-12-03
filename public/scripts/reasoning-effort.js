const NANOGPT_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

// Grok 4.3/4.5/4.6/4.7 (excludes grok-4.20)
const XAI_EFFORT_MODELS = /grok-4\.(?:3|5|6|7)(?!\d)/;

/**
 * Matches Claude 5 / Fable models, including provider-prefixed IDs (e.g. 'anthropic/claude-opus-5').
 * @param {string} model
 */
export function isClaude5Model(model) {
    return /claude-(fable|opus-5|sonnet-5|haiku-5)/.test(model);
}

/** @param {string} model */
export function isXaiEffortModel(model) {
    return model.includes('grok-3-mini') || XAI_EFFORT_MODELS.test(model);
}

/**
 * Maps reasoning effort for xAI models.
 * @see https://docs.x.ai/developers/model-capabilities/text/reasoning
 * @param {string} effort
 * @param {string} model
 * @returns {string|undefined}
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
 * Maps reasoning effort for NanoGPT, snapping to the nearest supported level when known.
 * @see https://docs.nano-gpt.com/api-reference/miscellaneous/extended-thinking
 * @param {string} effort
 * @param {string} model
 * @param {string[]} [modelEfforts]
 * @returns {string|undefined}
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
