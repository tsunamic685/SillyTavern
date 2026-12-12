import { accountStorage } from './util/AccountStorage.js';

export const CHAT_TAGS_LIBRARY_KEY = 'chat_tags_library';
export const CHAT_TAG_STYLES_KEY = 'chat_tag_styles';
export const CHAT_SAVED_FILTERS_KEY = 'chat_saved_filters';

/**
 * Curated color swatches for quick chat tag coloring.
 * @type {ReadonlyArray<{ name: string, bg: string }>}
 */
export const CHAT_TAG_COLOR_PRESETS = Object.freeze([
    { name: 'Green', bg: '#2e7d32' },
    { name: 'Red', bg: '#b71c1c' },
    { name: 'Gold', bg: '#b28704' },
    { name: 'Blue', bg: '#1565c0' },
    { name: 'Purple', bg: '#6a1b9a' },
    { name: 'Teal', bg: '#00695c' },
    { name: 'Orange', bg: '#d84315' },
    { name: 'Pink', bg: '#ad1457' },
    { name: 'Slate', bg: '#455a64' },
]);

/**
 * @typedef {object} ChatTagStyle
 * @property {string} bg Hex background color (`#rrggbb`)
 * @property {string} fg Hex text color (`#rrggbb`)
 */

/**
 * @typedef {object} SavedChatFilter
 * @property {string} id Unique filter ID
 * @property {string} label Display label
 * @property {string} query Search syntax query
 * @property {boolean} enabled Whether the filter is automatically applied
 * @property {string} scope `'global'` or a character/group scope key (`char:...` / `group:...`)
 */

/**
 * Normalizes a hex color string to `#rrggbb` lowercase, or returns empty string if invalid.
 * @param {any} rawColor Raw color input
 * @returns {string}
 */
export function normalizeHexColor(rawColor) {
    if (typeof rawColor !== 'string') {
        return '';
    }
    const trimmed = rawColor.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(trimmed)) {
        return trimmed;
    }
    if (/^#[0-9a-f]{3}$/.test(trimmed)) {
        return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
    }
    return '';
}

/**
 * Computes a high-contrast text color (`#ffffff` or `#111111`) for a `#rrggbb` background color.
 * @param {string} hexBg Background color
 * @returns {string}
 */
export function getContrastTextColor(hexBg) {
    const normalized = normalizeHexColor(hexBg);
    if (!normalized) {
        return '#ffffff';
    }
    const r = parseInt(normalized.slice(1, 3), 16) / 255;
    const g = parseInt(normalized.slice(3, 5), 16) / 255;
    const b = parseInt(normalized.slice(5, 7), 16) / 255;
    const toLinear = c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const luminance = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    return luminance > 0.42 ? '#111111' : '#ffffff';
}

/**
 * Quotes a filter value if it contains whitespace, quotes, or colons.
 * @param {string} value Raw value
 * @returns {string}
 */
export function quoteFilterValueIfNeeded(value) {
    const cleaned = String(value ?? '').trim();
    if (/[\s"':=]/.test(cleaned)) {
        return `"${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }
    return cleaned;
}

/**
 * Formats a chat tag as an exact search syntax token (`tag:=foo` or `tag:="foo bar"`).
 * @param {string} tag Tag name
 * @returns {string}
 */
export function formatChatTagSearchToken(tag) {
    return `tag:=${quoteFilterValueIfNeeded(tag)}`;
}

/**
 * Parses a comma-separated list of tags into deduplicated trimmed strings.
 * @param {string} rawInput Comma-separated tags
 * @returns {string[]}
 */
export function parseCommaSeparatedTags(rawInput) {
    const parts = String(rawInput ?? '').split(',');
    /** @type {string[]} */
    const result = [];
    const seen = new Set();
    for (const part of parts) {
        const cleaned = part.replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
        if (!cleaned) {
            continue;
        }
        const key = cleaned.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            result.push(cleaned);
        }
    }
    return result;
}

/**
 * Builds a search syntax filter string from the quick filter builder controls.
 * @param {string} type Filter builder type (`tag`, `exclude-tag`, `persona`, `character`, `after`, `before`, `untagged`, `main-only`, `branches-only`, `custom`)
 * @param {string} rawValue User input value
 * @returns {string}
 */
export function buildFilterQueryFromBuilder(type, rawValue) {
    const value = String(rawValue ?? '').trim();
    if (type === 'untagged') {
        return '-has:tag';
    }
    if (type === 'main-only') {
        return '-is:branch';
    }
    if (type === 'branches-only') {
        return 'is:branch';
    }
    if (!value) {
        return '';
    }
    switch (type) {
        case 'tag':
            return formatChatTagSearchToken(value);
        case 'exclude-tag':
            return `-${formatChatTagSearchToken(value)}`;
        case 'persona':
            return `persona:${quoteFilterValueIfNeeded(value)}`;
        case 'character':
            return `char:${quoteFilterValueIfNeeded(value)}`;
        case 'after':
            return `after:${value}`;
        case 'before':
            return `before:${value}`;
        case 'custom':
        default:
            return value;
    }
}

/**
 * Checks whether a query fragment contains boolean expression operators (`AND`, `OR`, `NOT`, `NOR`, `XOR`, `NOR(`).
 * @param {string} query Query fragment
 * @returns {boolean}
 */
function containsBooleanOperators(query) {
    return /\b(?:AND|OR|NOT|NOR|XOR)\b|NOR\(/.test(query);
}

/**
 * Combines active saved filters with the user's live search bar text into a single effective query.
 * Wraps fragments containing boolean operators in parentheses when combining multiple parts so
 * operator precedence (e.g. `OR`) never leaks across filter boundaries.
 * @param {string} userQuery Live search bar text
 * @param {SavedChatFilter[]} activeFilters Active saved filters
 * @returns {string}
 */
export function composeEffectiveChatSearchQuery(userQuery, activeFilters) {
    const parts = [];
    if (Array.isArray(activeFilters)) {
        for (const filter of activeFilters) {
            const q = String(filter?.query ?? '').trim();
            if (q) {
                parts.push(q);
            }
        }
    }
    const trimmedUser = String(userQuery ?? '').trim();
    if (trimmedUser) {
        parts.push(trimmedUser);
    }
    if (parts.length <= 1) {
        return parts[0] ?? '';
    }
    return parts.map(part => (containsBooleanOperators(part) ? `(${part})` : part)).join(' ');
}

/**
 * Extracts the tag name if a filter query is a single `tag:` or `tag:=` filter (used to tint filter pills).
 * @param {string} query Filter query
 * @returns {string|null}
 */
export function extractTagNameFromFilterQuery(query) {
    const trimmed = String(query ?? '').trim();
    const match = /^tags?:=?(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s]+))$/i.exec(trimmed);
    if (!match) {
        return null;
    }
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    return raw.replace(/\\(["'\\])/g, '$1').trim() || null;
}

/**
 * Builds the scope key for character-specific or group-specific saved filters.
 * @param {string|null|undefined} avatarUrl Character avatar filename
 * @param {string|null|undefined} groupId Group ID
 * @returns {string}
 */
export function getChatScopeKey(avatarUrl, groupId) {
    if (groupId) {
        return `group:${groupId}`;
    }
    if (avatarUrl) {
        return `char:${avatarUrl}`;
    }
    return 'global';
}

/**
 * Loads the saved list of user-created / previously used chat tags.
 * @param {{ getItem: (k: string) => any }} [storage=accountStorage] Storage backend
 * @returns {string[]}
 */
export function getChatTagsLibrary(storage = accountStorage) {
    try {
        const raw = storage.getItem(CHAT_TAGS_LIBRARY_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string' && x.trim()) : [];
    } catch {
        return [];
    }
}

/**
 * Merges chat tags into the saved chat tag library (case-insensitive deduplication).
 * @param {string[]} tags Tags to remember
 * @param {{ getItem: (k: string) => any, setItem: (k: string, v: string) => void }} [storage=accountStorage] Storage backend
 * @returns {string[]}
 */
export function rememberChatTags(tags, storage = accountStorage) {
    const existing = getChatTagsLibrary(storage);
    const seen = new Set(existing.map(tag => tag.toLowerCase()));
    let changed = false;

    for (const rawTag of tags) {
        if (typeof rawTag !== 'string') {
            continue;
        }
        const cleaned = rawTag.replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
        if (!cleaned) {
            continue;
        }
        const key = cleaned.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            existing.push(cleaned);
            changed = true;
        }
    }

    if (changed) {
        storage.setItem(CHAT_TAGS_LIBRARY_KEY, JSON.stringify(existing));
    }
    return existing;
}

/**
 * Removes a tag from the saved library and its color style.
 * @param {string} tagName Tag name to remove
 * @param {{ getItem: (k: string) => any, setItem: (k: string, v: string) => void }} [storage=accountStorage] Storage backend
 * @returns {string[]}
 */
export function removeFromChatTagsLibrary(tagName, storage = accountStorage) {
    const targetLower = String(tagName ?? '').trim().toLowerCase();
    const existing = getChatTagsLibrary(storage);
    const next = existing.filter(tag => tag.toLowerCase() !== targetLower);
    if (next.length !== existing.length) {
        storage.setItem(CHAT_TAGS_LIBRARY_KEY, JSON.stringify(next));
    }
    setChatTagStyle(tagName, '', '', storage);
    return next;
}

/**
 * Renames a tag inside the saved library and migrates its color style.
 * @param {string} fromTag Existing tag name
 * @param {string} toTag New tag name
 * @param {{ getItem: (k: string) => any, setItem: (k: string, v: string) => void }} [storage=accountStorage] Storage backend
 * @returns {string[]}
 */
export function renameInChatTagsLibrary(fromTag, toTag, storage = accountStorage) {
    const fromLower = String(fromTag ?? '').trim().toLowerCase();
    const cleanedTo = String(toTag ?? '').replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
    if (!fromLower || !cleanedTo) {
        return getChatTagsLibrary(storage);
    }

    const existing = getChatTagsLibrary(storage);
    /** @type {string[]} */
    const next = [];
    const seen = new Set();
    let replaced = false;

    for (const tag of existing) {
        const candidate = tag.toLowerCase() === fromLower ? (replaced = true, cleanedTo) : tag;
        const key = candidate.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            next.push(candidate);
        }
    }
    if (!replaced && !seen.has(cleanedTo.toLowerCase())) {
        next.push(cleanedTo);
    }
    storage.setItem(CHAT_TAGS_LIBRARY_KEY, JSON.stringify(next));

    const styles = getChatTagStylesMap(storage);
    const oldStyle = styles[fromLower];
    if (oldStyle) {
        delete styles[fromLower];
        styles[cleanedTo.toLowerCase()] = oldStyle;
        storage.setItem(CHAT_TAG_STYLES_KEY, JSON.stringify(styles));
    }

    return next;
}

/**
 * Loads all saved chat tag styles keyed by lowercase tag name.
 * @param {{ getItem: (k: string) => any }} [storage=accountStorage] Storage backend
 * @returns {Record<string, ChatTagStyle>}
 */
export function getChatTagStylesMap(storage = accountStorage) {
    try {
        const raw = storage.getItem(CHAT_TAG_STYLES_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {};
        }
        /** @type {Record<string, ChatTagStyle>} */
        const clean = {};
        for (const [key, value] of Object.entries(parsed)) {
            const bg = normalizeHexColor(value?.bg);
            if (!bg) {
                continue;
            }
            const fg = normalizeHexColor(value?.fg) || getContrastTextColor(bg);
            clean[key.toLowerCase()] = { bg, fg };
        }
        return clean;
    } catch {
        return {};
    }
}

/**
 * Gets the saved color style for a tag, or null if using default theme styling.
 * @param {string} tagName Tag name
 * @param {{ getItem: (k: string) => any }} [storage=accountStorage] Storage backend
 * @returns {ChatTagStyle|null}
 */
export function getChatTagStyle(tagName, storage = accountStorage) {
    const key = String(tagName ?? '').trim().toLowerCase();
    if (!key) {
        return null;
    }
    return getChatTagStylesMap(storage)[key] ?? null;
}

/**
 * Sets or clears (when `bg` is empty) the color style for a chat tag.
 * @param {string} tagName Tag name
 * @param {string} bg Hex background color (empty string to reset)
 * @param {string} [fg=''] Optional hex foreground color (auto-contrasted if omitted)
 * @param {{ getItem: (k: string) => any, setItem: (k: string, v: string) => void }} [storage=accountStorage] Storage backend
 * @returns {Record<string, ChatTagStyle>}
 */
export function setChatTagStyle(tagName, bg, fg = '', storage = accountStorage) {
    const key = String(tagName ?? '').trim().toLowerCase();
    const styles = getChatTagStylesMap(storage);
    if (!key) {
        return styles;
    }
    const normalizedBg = normalizeHexColor(bg);
    if (!normalizedBg) {
        delete styles[key];
    } else {
        const normalizedFg = normalizeHexColor(fg) || getContrastTextColor(normalizedBg);
        styles[key] = { bg: normalizedBg, fg: normalizedFg };
    }
    storage.setItem(CHAT_TAG_STYLES_KEY, JSON.stringify(styles));
    return styles;
}

/**
 * Applies saved tag colors (if any) to a DOM or jQuery element representing a chat tag.
 * @param {JQuery<HTMLElement>|HTMLElement} element Target element
 * @param {string} tagName Tag name
 * @param {{ getItem: (k: string) => any }} [storage=accountStorage] Storage backend
 */
export function applyChatTagStyle(element, tagName, storage = accountStorage) {
    const el = element instanceof HTMLElement ? element : element?.[0];
    if (!el) {
        return;
    }
    const style = getChatTagStyle(tagName, storage);
    if (style) {
        el.style.backgroundColor = style.bg;
        el.style.color = style.fg;
        el.style.borderColor = style.bg;
        el.classList.add('has-custom-color');
    } else {
        el.style.backgroundColor = '';
        el.style.color = '';
        el.style.borderColor = '';
        el.classList.remove('has-custom-color');
    }
}

/**
 * Loads all saved chat filters across scopes.
 * @param {{ getItem: (k: string) => any }} [storage=accountStorage] Storage backend
 * @returns {SavedChatFilter[]}
 */
export function getAllSavedChatFilters(storage = accountStorage) {
    try {
        const raw = storage.getItem(CHAT_SAVED_FILTERS_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed
            .filter(item => item && typeof item.id === 'string' && typeof item.query === 'string' && item.query.trim())
            .map(item => ({
                id: item.id,
                label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : item.query.trim(),
                query: item.query.trim(),
                enabled: Boolean(item.enabled),
                scope: typeof item.scope === 'string' && item.scope ? item.scope : 'global',
            }));
    } catch {
        return [];
    }
}

/**
 * Saves the full list of saved chat filters.
 * @param {SavedChatFilter[]} filters Filters to store
 * @param {{ setItem: (k: string, v: string) => void }} [storage=accountStorage] Storage backend
 */
function writeSavedChatFilters(filters, storage = accountStorage) {
    storage.setItem(CHAT_SAVED_FILTERS_KEY, JSON.stringify(filters));
}

/**
 * Gets all saved chat filters applicable to the current character/group scope.
 * @param {string} scopeKey Current scope key (`char:...`, `group:...`, or `'global'`)
 * @param {{ getItem: (k: string) => any }} [storage=accountStorage] Storage backend
 * @returns {SavedChatFilter[]}
 */
export function getSavedChatFiltersForScope(scopeKey, storage = accountStorage) {
    return getAllSavedChatFilters(storage).filter(f => f.scope === 'global' || f.scope === scopeKey);
}

/**
 * Creates a new saved chat filter (deduplicating identical query+scope).
 * @param {{ label?: string, query: string, enabled?: boolean, scope?: string }} params Filter fields
 * @param {{ getItem: (k: string) => any, setItem: (k: string, v: string) => void }} [storage=accountStorage] Storage backend
 * @returns {SavedChatFilter|null}
 */
export function createSavedChatFilter({ label = '', query, enabled = true, scope = 'global' }, storage = accountStorage) {
    const trimmedQuery = String(query ?? '').trim();
    if (!trimmedQuery) {
        return null;
    }
    const trimmedLabel = String(label ?? '').trim() || trimmedQuery;
    const targetScope = scope || 'global';
    const all = getAllSavedChatFilters(storage);
    const existing = all.find(f => f.scope === targetScope && f.query.toLowerCase() === trimmedQuery.toLowerCase());
    if (existing) {
        existing.label = trimmedLabel;
        existing.enabled = Boolean(enabled);
        writeSavedChatFilters(all, storage);
        return existing;
    }

    const filter = {
        id: `cf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        label: trimmedLabel.slice(0, 64),
        query: trimmedQuery,
        enabled: Boolean(enabled),
        scope: targetScope,
    };
    all.push(filter);
    writeSavedChatFilters(all, storage);
    return filter;
}

/**
 * Toggles a saved chat filter ON or OFF and persists the new state.
 * @param {string} id Filter ID
 * @param {{ getItem: (k: string) => any, setItem: (k: string, v: string) => void }} [storage=accountStorage] Storage backend
 * @returns {SavedChatFilter|null}
 */
export function toggleSavedChatFilter(id, storage = accountStorage) {
    const all = getAllSavedChatFilters(storage);
    const target = all.find(f => f.id === id);
    if (!target) {
        return null;
    }
    target.enabled = !target.enabled;
    writeSavedChatFilters(all, storage);
    return target;
}

/**
 * Deletes a saved chat filter by ID.
 * @param {string} id Filter ID
 * @param {{ getItem: (k: string) => any, setItem: (k: string, v: string) => void }} [storage=accountStorage] Storage backend
 * @returns {boolean}
 */
export function deleteSavedChatFilter(id, storage = accountStorage) {
    const all = getAllSavedChatFilters(storage);
    const next = all.filter(f => f.id !== id);
    if (next.length === all.length) {
        return false;
    }
    writeSavedChatFilters(next, storage);
    return true;
}

/**
 * Disables all currently active saved filters applicable to `scopeKey`.
 * @param {string} scopeKey Scope key
 * @param {{ getItem: (k: string) => any, setItem: (k: string, v: string) => void }} [storage=accountStorage] Storage backend
 * @returns {boolean} True if any filter was turned off
 */
export function disableAllActiveChatFilters(scopeKey, storage = accountStorage) {
    const all = getAllSavedChatFilters(storage);
    let changed = false;
    for (const filter of all) {
        if ((filter.scope === 'global' || filter.scope === scopeKey) && filter.enabled) {
            filter.enabled = false;
            changed = true;
        }
    }
    if (changed) {
        writeSavedChatFilters(all, storage);
    }
    return changed;
}
