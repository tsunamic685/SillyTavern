import { morphdom } from '../../lib.js';

/**
 * Check if the current browser supports native segmentation function.
 * @returns {boolean} True if the Segmenter is supported by the current browser.
 */
export function isSegmenterSupported() {
    return typeof Intl.Segmenter === 'function';
}

/**
 * Segment text in the given HTML content using Intl.Segmenter.
 * @param {HTMLElement} htmlElement Target HTML element
 * @param {string} htmlContent HTML content to segment
 * @param {'word'|'grapheme'|'sentence'} [granularity='word'] Text split granularity
 */
export function segmentTextInElement(htmlElement, htmlContent, granularity = 'word') {
    htmlElement.innerHTML = htmlContent;

    if (!isSegmenterSupported()) {
        return;
    }

    // TODO: Support more locales, make granularity configurable.
    const segmenter = new Intl.Segmenter('en-US', { granularity });
    const textNodes = [];
    const walker = document.createTreeWalker(htmlElement, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const textNode = /** @type {Text} */ (walker.currentNode);

        // Skip ancestors of code/pre
        if (textNode.parentElement && textNode.parentElement.closest('pre, code')) {
            continue;
        }

        // Skip text nodes that are empty or only whitespace
        if (/^\s*$/.test(textNode.data)) {
            continue;
        }

        textNodes.push(textNode);
    }

    // Split every text node into segments using spans
    for (const textNode of textNodes) {
        const fragment = document.createDocumentFragment();
        const segments = segmenter.segment(textNode.data);
        for (const segment of segments) {
            // TODO: Apply a different class for different segment length/content?
            // For now, just use a single class for all segments.
            const span = document.createElement('span');
            span.innerText = segment.segment;
            span.className = 'text_segment';
            fragment.appendChild(span);
        }
        textNode.replaceWith(fragment);
    }
}

/**
 * Apply stream fade-in effect to the given message text element by morphing its content.
 * @param {HTMLElement} messageTextElement Message text element
 * @param {string} htmlContent New HTML content to apply
 */
export function applyStreamFadeIn(messageTextElement, htmlContent) {
    const targetElement = /** @type {HTMLElement} */ (messageTextElement.cloneNode());
    segmentTextInElement(targetElement, htmlContent);
    restoreDetailsState(targetElement, getDetailsState(messageTextElement));
    morphdom(messageTextElement, targetElement);
}

/**
 * Gets whether each <details> element inside an element is open, in document order.
 * @param {HTMLElement} element Element to look in
 * @returns {boolean[]} Open state of each <details> element
 */
function getDetailsState(element) {
    return Array.from(element.querySelectorAll('details'), details => details.open);
}

/**
 * Applies saved open states to the <details> elements inside an element, matching them by position.
 * Elements beyond the saved states are new and keep their own state.
 * @param {HTMLElement} element Element to look in
 * @param {boolean[]} states Open state of each <details> element
 */
function restoreDetailsState(element, states) {
    if (states.length === 0) {
        return;
    }
    const detailsElements = element.querySelectorAll('details');
    for (let i = 0; i < detailsElements.length && i < states.length; i++) {
        detailsElements[i].open = states[i];
    }
}

/**
 * Replaces the content of a streaming message element. Every update re-renders the whole message,
 * so <details> blocks keep the open or closed state they had before the update, instead of closing again.
 * @param {HTMLElement} element Message text element
 * @param {string} htmlContent New HTML content
 * @param {boolean} fadeIn Whether to apply the stream fade-in effect
 */
export function updateStreamingContent(element, htmlContent, fadeIn) {
    if (fadeIn) {
        applyStreamFadeIn(element, htmlContent);
        return;
    }
    const states = getDetailsState(element);
    element.innerHTML = htmlContent;
    restoreDetailsState(element, states);
}
