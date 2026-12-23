/**
 * Data model of the World Info character filter: which characters, tags and personas an entry applies to.
 * This module has no imports, so the migration and the matching rules can be tested on their own.
 * The editor and the scan loop that use it live in world-info.js.
 */

/**
 * @enum {string} Types for character filter items
 */
export const CHARACTER_FILTER_TYPES = {
    CHARACTER: 'character',
    TAG: 'tag',
    PERSONA: 'persona',
};

/**
 * @enum {string} Filter states for individual character filter items.
 * - ONE_OF: At least one item with this state must match (OR logic). This is the default.
 * - REQUIRED: This specific item must match (AND logic).
 * - EXCLUDED: If this item matches, the entry is filtered out (NOT logic).
 */
export const CHARACTER_FILTER_STATES = {
    ONE_OF: 'oneOf',
    REQUIRED: 'required',
    EXCLUDED: 'excluded',
};

/**
 * Types of which only one item can be active at a time. A required item makes the "one of" items of its type redundant.
 */
export const CHARACTER_FILTER_SINGLETON_TYPES = [CHARACTER_FILTER_TYPES.CHARACTER, CHARACTER_FILTER_TYPES.PERSONA];

/**
 * One item of an entry's character filter.
 * @typedef {object} CharacterFilterItem
 * @property {string} type One of CHARACTER_FILTER_TYPES
 * @property {string} name Character file name without extension, tag ID, or persona avatar ID
 * @property {string} state One of CHARACTER_FILTER_STATES
 * @property {string} [group] Items in the ONE_OF state are matched per group: at least one item of every group must match.
 * Items without a group form a group of their own.
 */

/**
 * Group of the tags in filters that need one of several characters and also one of several tags.
 */
const TAG_GROUP = 'tag';

/**
 * Splits off the tags of the "one of" state, so that they have to match in addition to the characters.
 * The legacy filter format and the slash command fields for names and tags work this way.
 * @param {CharacterFilterItem[]} filter Character filter to change
 */
function separateTagsFromCharacters(filter) {
    const oneOf = filter.filter(item => item.state === CHARACTER_FILTER_STATES.ONE_OF);
    if (oneOf.some(item => item.type === CHARACTER_FILTER_TYPES.CHARACTER)) {
        oneOf.filter(item => item.type === CHARACTER_FILTER_TYPES.TAG).forEach(item => { item.group = TAG_GROUP; });
    }
}

/**
 * Whether tags and other items are alternatives of each other: one match among all of them is enough.
 * Only the current format can express this, so the legacy fields must not change it.
 * @param {CharacterFilterItem[]} filter Character filter
 * @returns {boolean} Whether tags share a group with other items
 */
function hasTagsAsAlternatives(filter) {
    const ungrouped = filter.filter(item => item.state === CHARACTER_FILTER_STATES.ONE_OF && !item.group);
    return ungrouped.some(item => item.type === CHARACTER_FILTER_TYPES.TAG) && ungrouped.some(item => item.type !== CHARACTER_FILTER_TYPES.TAG);
}

/**
 * Removes the group from the items if nothing outside of it is left, so that items added later are not separated from it.
 * @param {CharacterFilterItem[]} filter Character filter to change
 */
export function dropLastCharacterFilterGroup(filter) {
    if (new Set(filter.map(item => item.group ?? '')).size === 1) {
        filter.forEach(item => { delete item.group; });
    }
}

/**
 * Migrates an entry's characterFilter from old formats to the current format.
 * Handles: legacy object with isExclude/names/tags, and intermediate array with boolean exclude.
 * Target format: array of `{ type, name, state }` items.
 * @param {object} entry - The WI entry to migrate
 */
export function migrateCharacterFilter(entry) {
    // Legacy object format: { isExclude, names, tags }
    if (entry.characterFilter && !Array.isArray(entry.characterFilter) && typeof entry.characterFilter === 'object') {
        const oldFilter = entry.characterFilter;
        const newFilter = [];
        const hasNames = Array.isArray(oldFilter.names) && oldFilter.names.length > 0;
        const hasTags = Array.isArray(oldFilter.tags) && oldFilter.tags.length > 0;

        if (oldFilter.isExclude) {
            // Exclude mode: all items become EXCLUDED
            if (hasNames) {
                for (const name of oldFilter.names) {
                    newFilter.push({ type: CHARACTER_FILTER_TYPES.CHARACTER, name, state: CHARACTER_FILTER_STATES.EXCLUDED });
                }
            }
            if (hasTags) {
                for (const tag of oldFilter.tags) {
                    newFilter.push({ type: CHARACTER_FILTER_TYPES.TAG, name: tag, state: CHARACTER_FILTER_STATES.EXCLUDED });
                }
            }
        } else if (hasNames && hasTags) {
            // Both names and tags in include mode: one of the names AND one of the tags had to match.
            // A single name or tag is the same as a required one. Several of both need two groups.
            const isSingleTag = oldFilter.tags.length === 1;
            const isSingleName = oldFilter.names.length === 1;
            for (const name of oldFilter.names) {
                newFilter.push({ type: CHARACTER_FILTER_TYPES.CHARACTER, name, state: isSingleName && !isSingleTag ? CHARACTER_FILTER_STATES.REQUIRED : CHARACTER_FILTER_STATES.ONE_OF });
            }
            for (const tag of oldFilter.tags) {
                newFilter.push({ type: CHARACTER_FILTER_TYPES.TAG, name: tag, state: isSingleTag ? CHARACTER_FILTER_STATES.REQUIRED : CHARACTER_FILTER_STATES.ONE_OF });
            }
            separateTagsFromCharacters(newFilter);
        } else {
            // Only names or only tags: ONE_OF preserves exact old behavior
            if (hasNames) {
                for (const name of oldFilter.names) {
                    newFilter.push({ type: CHARACTER_FILTER_TYPES.CHARACTER, name, state: CHARACTER_FILTER_STATES.ONE_OF });
                }
            }
            if (hasTags) {
                for (const tag of oldFilter.tags) {
                    newFilter.push({ type: CHARACTER_FILTER_TYPES.TAG, name: tag, state: CHARACTER_FILTER_STATES.ONE_OF });
                }
            }
        }
        console.debug('[WI] Migrated old characterFilter object format for entry', entry.uid);
        entry.characterFilter = newFilter;
        return;
    }

    // Normalize non-array to empty array
    if (!Array.isArray(entry.characterFilter)) {
        entry.characterFilter = [];
        return;
    }

    // Intermediate array format: items may have boolean 'exclude' instead of 'state'
    for (const item of entry.characterFilter) {
        if (!item.state || !Object.values(CHARACTER_FILTER_STATES).includes(item.state)) {
            item.state = item.exclude ? CHARACTER_FILTER_STATES.EXCLUDED : CHARACTER_FILTER_STATES.ONE_OF;
            delete item.exclude;
        }
    }
}

/**
 * Whether the filter of an entry excludes, as the legacy `characterFilterExclude` field sees it.
 * `entry.characterFilterExclude` keeps the choice only while the filter has no items to store it in.
 * @param {object} entry WI entry with a migrated character filter
 * @returns {boolean} Whether all items are excluded, or an empty filter was set to exclude
 */
export function isCharacterFilterExcluding(entry) {
    return entry.characterFilter.length > 0
        ? entry.characterFilter.every(item => item.state === CHARACTER_FILTER_STATES.EXCLUDED)
        : entry.characterFilterExclude === true;
}

/**
 * Remembers the exclude choice of a filter without items, and drops it once the items store it.
 * @param {object} entry WI entry with a migrated character filter
 * @param {boolean} exclude Whether the filter excludes
 */
function rememberExclude(entry, exclude) {
    if (exclude && entry.characterFilter.length === 0) {
        entry.characterFilterExclude = true;
    } else {
        delete entry.characterFilterExclude;
    }
}

/**
 * Replaces all filter items of one type, for the legacy fields `characterFilterNames` and `characterFilterTags`.
 * An excluding filter keeps excluding. Otherwise, one of the names and one of the tags must match,
 * unless the filter already has tags as alternatives to other items.
 * @param {object} entry WI entry with a migrated character filter
 * @param {string} type One of CHARACTER_FILTER_TYPES
 * @param {string[]} names Names of the new items
 */
export function setLegacyCharacterFilterItems(entry, type, names) {
    const replaced = entry.characterFilter.filter(item => item.type === type);
    const exclude = replaced.length > 0
        ? replaced.every(item => item.state === CHARACTER_FILTER_STATES.EXCLUDED)
        : isCharacterFilterExcluding(entry);
    const keepAlternatives = hasTagsAsAlternatives(entry.characterFilter);
    const state = exclude ? CHARACTER_FILTER_STATES.EXCLUDED : CHARACTER_FILTER_STATES.ONE_OF;

    entry.characterFilter = [
        ...entry.characterFilter.filter(item => item.type !== type),
        ...names.map(name => ({ type, name, state })),
    ];
    if (!keepAlternatives) separateTagsFromCharacters(entry.characterFilter);
    dropLastCharacterFilterGroup(entry.characterFilter);
    rememberExclude(entry, exclude);
}

/**
 * Switches a whole filter between including and excluding, for the legacy field `characterFilterExclude`.
 * @param {object} entry WI entry with a migrated character filter
 * @param {boolean} exclude Whether the filter excludes
 */
export function setLegacyCharacterFilterExclude(entry, exclude) {
    const keepAlternatives = hasTagsAsAlternatives(entry.characterFilter);
    for (const item of entry.characterFilter) {
        if (exclude) {
            item.state = CHARACTER_FILTER_STATES.EXCLUDED;
        } else if (item.state === CHARACTER_FILTER_STATES.EXCLUDED) {
            item.state = CHARACTER_FILTER_STATES.ONE_OF;
        }
    }
    if (!keepAlternatives) separateTagsFromCharacters(entry.characterFilter);
    rememberExclude(entry, exclude);
}

/**
 * Decides whether an entry's character filter lets the entry through for the current chat.
 * Excluded items are checked first, then required ones, then the "one of" groups.
 * @param {CharacterFilterItem[]} filter The entry's character filter
 * @param {object} current What is active right now
 * @param {string} [current.character] File name of the active character, without extension
 * @param {string[]} [current.tags] Tag IDs of the active character
 * @param {string} [current.persona] Avatar ID of the active persona
 * @returns {{pass: boolean, reason: string}} Whether the entry applies, and why not if it does not
 */
export function evaluateCharacterFilter(filter, { character = '', tags = [], persona = '' } = {}) {
    if (!Array.isArray(filter) || filter.length === 0) {
        return { pass: true, reason: '' };
    }

    /** @param {CharacterFilterItem} item */
    const matchesItem = (item) => {
        switch (item.type) {
            case CHARACTER_FILTER_TYPES.CHARACTER:
                return Boolean(character) && item.name === character;
            case CHARACTER_FILTER_TYPES.TAG:
                return tags.includes(item.name);
            case CHARACTER_FILTER_TYPES.PERSONA:
                return Boolean(persona) && item.name === persona;
            default:
                return false;
        }
    };

    const requiredItems = filter.filter(item => item.state === CHARACTER_FILTER_STATES.REQUIRED);
    const isRedundant = (item) => CHARACTER_FILTER_SINGLETON_TYPES.includes(item.type) && requiredItems.some(required => required.type === item.type);
    const oneOfItems = filter.filter(item => item.state === CHARACTER_FILTER_STATES.ONE_OF && !isRedundant(item));
    const excludedItems = filter.filter(item => item.state === CHARACTER_FILTER_STATES.EXCLUDED);

    if (excludedItems.some(matchesItem)) {
        return { pass: false, reason: 'excluded item matched' };
    }
    if (!requiredItems.every(matchesItem)) {
        return { pass: false, reason: 'required item not matched' };
    }
    const oneOfGroups = new Set(oneOfItems.map(item => item.group ?? ''));
    const matchedGroups = new Set(oneOfItems.filter(matchesItem).map(item => item.group ?? ''));
    if (matchedGroups.size < oneOfGroups.size) {
        return { pass: false, reason: 'no oneOf item matched' };
    }
    return { pass: true, reason: '' };
}
