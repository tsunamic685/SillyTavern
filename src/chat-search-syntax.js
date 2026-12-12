import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS_FILE } from './constants.js';
import { tryParse } from './util.js';

/**
 * Canonical filter names mapped from supported user-facing aliases (lowercase).
 * @type {Record<string, string>}
 */
const FILTER_ALIASES = Object.freeze({
    char: 'character',
    character: 'character',
    persona: 'persona',
    from: 'from',
    speaker: 'from',
    after: 'after',
    since: 'since',
    before: 'before',
    on: 'on',
    during: 'on',
    created: 'created',
    updated: 'updated',
    modified: 'updated',
    'updated-after': 'updated-after',
    'updated-before': 'updated-before',
    name: 'name',
    title: 'name',
    tag: 'tag',
    tags: 'tag',
    has: 'has',
    is: 'is',
    branch: 'branch',
    checkpoint: 'branch',
    parent: 'branch',
    messages: 'messages',
    msgs: 'messages',
});

export const MAX_CHAT_TAG_LENGTH = 64;
export const MAX_CHAT_TAGS_PER_CHAT = 100;
export const MAX_EXPR_RANK = 3;
const MAX_EXPR_DEPTH = 64;
const MAX_EXPR_TOKENS = 512;

const MONTH_NAMES = Object.freeze({
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12,
});

const AVATAR_EXT_REGEX = /\.(png|jpe?g|webp|gif|avif)$/i;
const WORD_CHAR_REGEX = /[\p{L}\p{N}]/u;
const NON_SPACED_SCRIPT_REGEX = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * Checks whether `needleLower` matches `haystackLower` at the start of the string or at any
 * word start (preceded by a non-letter/non-number such as space, `_`, `-`, `.`).
 * For non-spaced scripts (CJK, Thai, etc.), matches anywhere in `haystackLower`.
 * Prevents mid-word false positives such as `tag:sfw` matching `"NSFW"` or `char:ren` matching `"Serena"`.
 * @param {string} haystackLower Lowercase candidate text
 * @param {string} needleLower Lowercase search needle
 * @returns {boolean}
 */
export function matchesWordStart(haystackLower, needleLower) {
    if (!haystackLower || !needleLower) {
        return false;
    }
    if (NON_SPACED_SCRIPT_REGEX.test(needleLower) || !WORD_CHAR_REGEX.test(needleLower[0])) {
        return haystackLower.includes(needleLower);
    }
    for (let pos = haystackLower.indexOf(needleLower); pos !== -1; pos = haystackLower.indexOf(needleLower, pos + 1)) {
        if (pos === 0) {
            return true;
        }
        const prev = haystackLower[pos - 1];
        if (!WORD_CHAR_REGEX.test(prev)) {
            return true;
        }
    }
    return false;
}

/**
 * A string filter term (e.g. `char:Alice`, `-persona:"Sir Arthur"`, `tag:="Act 1"`).
 * @typedef {object} StringFilter
 * @property {string} value Lowercase filter value
 * @property {boolean} negated Whether the filter is negated with `-`
 * @property {boolean} [exact] Whether the filter requires an exact match instead of substring match
 */

/**
 * A numeric or timestamp range constraint.
 * @typedef {object} RangeFilter
 * @property {number|null} min Lower bound, or null if unbounded below
 * @property {boolean} minInclusive Whether `min` is inclusive
 * @property {number|null} max Upper bound, or null if unbounded above
 * @property {boolean} maxInclusive Whether `max` is inclusive
 * @property {boolean} negated Whether the filter is negated with `-`
 */

/**
 * Filter leaf kind for single-predicate matching in expression ASTs.
 * @typedef {'character'|'persona'|'from'|'name'|'tag'|'has'|'is'|'branch'|'created'|'updated'|'messages'} ChatSearchFilterKind
 */

/**
 * Leaf node for a structured filter inside an expression AST.
 * @typedef {object} FilterExprNode
 * @property {'filter'} type
 * @property {ChatSearchFilterKind} kind
 * @property {StringFilter|RangeFilter} filter
 */

/**
 * Leaf node for a text term or phrase inside an expression AST.
 * @typedef {object} TextExprNode
 * @property {'text'} type
 * @property {string} text Unquoted text value
 * @property {boolean} [quoted] Whether the original token was quoted
 * @property {boolean} [grouped] Whether the text atom was explicitly wrapped in parentheses
 * @property {number} [leafId] Unique ID assigned when compiling text queries
 */

/**
 * Boolean expression AST node for structured chat search queries.
 * @typedef {FilterExprNode
 *   | TextExprNode
 *   | { type: 'not', child: ChatSearchExpr }
 *   | { type: 'and', children: ChatSearchExpr[] }
 *   | { type: 'or', children: ChatSearchExpr[] }
 *   | { type: 'nor', children: ChatSearchExpr[] }
 *   | { type: 'xor', left: ChatSearchExpr, right: ChatSearchExpr }
 * } ChatSearchExpr
 */

/**
 * 3-valued partial evaluation result for boolean expression ASTs.
 * @typedef {object} ExprEvalResult
 * @property {'true'|'false'|'unknown'} state Evaluation truth state
 * @property {number} rank Normalized match rank (`0` when false/unknown, `1..MAX_EXPR_RANK` when true)
 * @property {number} textRank Normalized positive message text match rank (`0` when satisfied without positive message text)
 */

/**
 * Parsed chat search query containing both free text and structured filters.
 * @typedef {object} ParsedChatSearchQuery
 * @property {string} text Remaining free-text query (unchanged if `hasSyntax` is false)
 * @property {boolean} hasSyntax Whether any chat search syntax token was recognized
 * @property {boolean} hasExpressions Whether boolean operators (`AND`, `OR`, `NOT`, `NOR`, `XOR`) or grouping parentheses were parsed
 * @property {ChatSearchExpr|null} expression Root boolean expression AST when `hasExpressions` is true
 * @property {boolean} needsPersonaRegistry Whether any `persona:` or `from:` filter is present (flat or inside `expression`)
 * @property {boolean} invalid Whether any filter or boolean expression had an unparseable/malformed value (matches nothing)
 * @property {StringFilter[]} characters `char:` / `character:` filters
 * @property {StringFilter[]} personas `persona:` filters
 * @property {StringFilter[]} speakers `from:` / `speaker:` filters
 * @property {StringFilter[]} names `name:` / `title:` filters
 * @property {StringFilter[]} tags `tag:` / `tags:` filters
 * @property {StringFilter[]} has `has:` filters (e.g. `has:tag`, `-has:tag`, `has:parent`)
 * @property {StringFilter[]} is `is:` filters (e.g. `is:branch`, `-is:branch`, `is:checkpoint`, `is:main`)
 * @property {StringFilter[]} branches `branch:` / `checkpoint:` / `parent:` parent-chat filters
 * @property {RangeFilter[]} created Creation date filters (`after:`, `before:`, `since:`, `on:`, `during:`, `created:`)
 * @property {RangeFilter[]} updated Last-message/updated date filters (`updated:`, `modified:`, `updated-after:`, `updated-before:`)
 * @property {RangeFilter[]} messages Message count filters (`messages:`, `msgs:`)
 * @property {string[]} excludedTexts Negated free-text terms or phrases (`-word`, `-"phrase"`)
 */

/**
 * Persona lookup data loaded from a user's `settings.json`.
 * @typedef {object} PersonaRegistry
 * @property {Map<string, { nameLower: string, titleLower: string }>} byAvatarLower Map of lowercase avatar filename to persona name/title
 */

/**
 * Participants extracted from a chat file (raw lowercase identifiers, independent of settings.json).
 * @typedef {object} ChatParticipants
 * @property {string[]} charNames Unique lowercase names of character messages (plus legacy header `character_name`)
 * @property {string[]} charAvatars Unique lowercase avatar filenames of character messages
 * @property {string[]} personaNames Unique lowercase names of user messages (plus legacy header `user_name`)
 * @property {string[]} personaAvatars Unique lowercase avatar filenames of locked persona and user messages
 * @property {string[]} allNames Unique lowercase names of all messages
 * @property {string[]} allAvatars Unique lowercase avatar filenames of all messages
 */

/**
 * Validates that a Gregorian calendar date exists without rolling over (e.g. rejects Feb 30).
 * @param {number} year Full year
 * @param {number} month Month (1-12)
 * @param {number} day Day of month (1-31)
 * @returns {boolean}
 */
function isValidCalendarDate(year, month, day) {
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return false;
    }
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Converts a local calendar date/time into UTC epoch milliseconds using `tzOffsetMinutes`
 * (matching `Date.prototype.getTimezoneOffset()`: UTC minus local, in minutes).
 * @param {number} year Full year
 * @param {number} month Month (1-12)
 * @param {number} day Day of month
 * @param {number} [hour=0] Hour (0-23)
 * @param {number} [minute=0] Minute (0-59)
 * @param {number} [second=0] Second (0-59)
 * @param {number} [ms=0] Millisecond (0-999)
 * @param {number} [tzOffsetMinutes=0] Timezone offset in minutes (UTC - local)
 * @returns {number}
 */
function localToUtcMs(year, month, day, hour = 0, minute = 0, second = 0, ms = 0, tzOffsetMinutes = 0) {
    return Date.UTC(year, month - 1, day, hour, minute, second, ms) + tzOffsetMinutes * 60_000;
}

/**
 * Parses a single date endpoint (calendar year/month/day/datetime, `today`, `yesterday`, or relative duration like `7d`).
 * Calendar values produce a half-open interval `[startMs, endExclusiveMs)`.
 * Relative durations produce an instant (`startMs === endExclusiveMs`, `isRelative: true`).
 * @param {string} raw Raw date token
 * @param {number} now Current epoch ms
 * @param {number} tzOffsetMinutes Timezone offset in minutes (UTC - local)
 * @returns {{ startMs: number, endExclusiveMs: number, isRelative: boolean }|null}
 */
export function parseDatePoint(raw, now = Date.now(), tzOffsetMinutes = 0) {
    const value = String(raw ?? '').trim().toLowerCase();
    if (!value) {
        return null;
    }

    if (value === 'today' || value === 'yesterday') {
        const localNow = new Date(now - tzOffsetMinutes * 60_000);
        const year = localNow.getUTCFullYear();
        const month = localNow.getUTCMonth() + 1;
        const day = localNow.getUTCDate() - (value === 'yesterday' ? 1 : 0);
        return {
            startMs: localToUtcMs(year, month, day, 0, 0, 0, 0, tzOffsetMinutes),
            endExclusiveMs: localToUtcMs(year, month, day + 1, 0, 0, 0, 0, tzOffsetMinutes),
            isRelative: false,
        };
    }

    // Relative duration: 12h, 7d, 2w, 3m, 1y
    const relMatch = /^(\d+)([hdwmy])$/.exec(value);
    if (relMatch) {
        const amount = Number(relMatch[1]);
        const unit = relMatch[2];
        if (!Number.isSafeInteger(amount)) {
            return null;
        }
        let targetMs;
        if (unit === 'h') {
            targetMs = now - amount * 3_600_000;
        } else if (unit === 'd') {
            targetMs = now - amount * 86_400_000;
        } else if (unit === 'w') {
            targetMs = now - amount * 7 * 86_400_000;
        } else {
            const localNow = new Date(now - tzOffsetMinutes * 60_000);
            const totalMonths = localNow.getUTCFullYear() * 12 + localNow.getUTCMonth() - (unit === 'y' ? amount * 12 : amount);
            const targetYear = Math.floor(totalMonths / 12);
            const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
            const maxDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
            const targetDay = Math.min(localNow.getUTCDate(), maxDay);
            targetMs = localToUtcMs(
                targetYear,
                targetMonth,
                targetDay,
                localNow.getUTCHours(),
                localNow.getUTCMinutes(),
                localNow.getUTCSeconds(),
                localNow.getUTCMilliseconds(),
                tzOffsetMinutes,
            );
        }
        return { startMs: targetMs, endExclusiveMs: targetMs, isRelative: true };
    }

    // Year only: YYYY
    const yearMatch = /^(\d{4})$/.exec(value);
    if (yearMatch) {
        const year = Number(yearMatch[1]);
        return {
            startMs: localToUtcMs(year, 1, 1, 0, 0, 0, 0, tzOffsetMinutes),
            endExclusiveMs: localToUtcMs(year + 1, 1, 1, 0, 0, 0, 0, tzOffsetMinutes),
            isRelative: false,
        };
    }

    // Year-Month: YYYY-MM or YYYY/MM
    const ymMatch = /^(\d{4})[-/](\d{1,2})$/.exec(value);
    if (ymMatch) {
        const year = Number(ymMatch[1]);
        const month = Number(ymMatch[2]);
        if (month < 1 || month > 12) {
            return null;
        }
        const nextYear = month === 12 ? year + 1 : year;
        const nextMonth = month === 12 ? 1 : month + 1;
        return {
            startMs: localToUtcMs(year, month, 1, 0, 0, 0, 0, tzOffsetMinutes),
            endExclusiveMs: localToUtcMs(nextYear, nextMonth, 1, 0, 0, 0, 0, tzOffsetMinutes),
            isRelative: false,
        };
    }

    // Full date: YYYY-MM-DD or YYYY/MM/DD
    const ymdMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(value);
    if (ymdMatch) {
        const year = Number(ymdMatch[1]);
        const month = Number(ymdMatch[2]);
        const day = Number(ymdMatch[3]);
        if (!isValidCalendarDate(year, month, day)) {
            return null;
        }
        return {
            startMs: localToUtcMs(year, month, day, 0, 0, 0, 0, tzOffsetMinutes),
            endExclusiveMs: localToUtcMs(year, month, day + 1, 0, 0, 0, 0, tzOffsetMinutes),
            isRelative: false,
        };
    }

    // Date and time: YYYY-MM-DD[T ]HH:MM[:SS[.mmm]][Z|±HH:MM|±HHMM]
    const dtMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[t ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(z|[+-]\d{2}:?\d{2})?$/.exec(value);
    if (dtMatch) {
        const year = Number(dtMatch[1]);
        const month = Number(dtMatch[2]);
        const day = Number(dtMatch[3]);
        const hour = Number(dtMatch[4]);
        const minute = Number(dtMatch[5]);
        const second = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;
        const ms = dtMatch[7] !== undefined ? Number(dtMatch[7].padEnd(3, '0')) : 0;
        if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
            return null;
        }

        let offsetMinutes = tzOffsetMinutes;
        if (dtMatch[8]) {
            if (dtMatch[8] === 'z') {
                offsetMinutes = 0;
            } else {
                const sign = dtMatch[8][0] === '+' ? -1 : 1;
                const clean = dtMatch[8].slice(1).replace(':', '');
                const offH = Number(clean.slice(0, 2));
                const offM = Number(clean.slice(2, 4));
                if (offH > 23 || offM > 59) {
                    return null;
                }
                offsetMinutes = sign * (offH * 60 + offM);
            }
        }

        const startMs = localToUtcMs(year, month, day, hour, minute, second, ms, offsetMinutes);
        const spanMs = dtMatch[7] !== undefined ? 1 : (dtMatch[6] !== undefined ? 1_000 : 60_000);
        return { startMs, endExclusiveMs: startMs + spanMs, isRelative: false };
    }

    return null;
}

/**
 * Parses a date filter expression according to its filter kind (`after`, `since`, `before`, `on`, `created`, `updated`, etc.).
 * @param {string} kind Canonical filter kind
 * @param {string} rawValue Filter value
 * @param {boolean} negated Whether the filter is negated
 * @param {number} now Current epoch ms
 * @param {number} tzOffsetMinutes Timezone offset in minutes (UTC - local)
 * @returns {RangeFilter|null}
 */
function parseDateFilter(kind, rawValue, negated, now, tzOffsetMinutes) {
    const value = rawValue.trim();
    if (!value) {
        return null;
    }

    if (kind === 'after' || kind === 'updated-after') {
        const point = parseDatePoint(value, now, tzOffsetMinutes);
        if (!point) {
            return null;
        }
        return {
            min: point.isRelative ? point.startMs : point.endExclusiveMs,
            minInclusive: true,
            max: null,
            maxInclusive: false,
            negated,
        };
    }

    if (kind === 'since') {
        const point = parseDatePoint(value, now, tzOffsetMinutes);
        if (!point) {
            return null;
        }
        return {
            min: point.startMs,
            minInclusive: true,
            max: null,
            maxInclusive: false,
            negated,
        };
    }

    if (kind === 'before' || kind === 'updated-before') {
        const point = parseDatePoint(value, now, tzOffsetMinutes);
        if (!point) {
            return null;
        }
        return {
            min: null,
            minInclusive: false,
            max: point.startMs,
            maxInclusive: false,
            negated,
        };
    }

    // `on`, `created`, `updated`: support `..` ranges, `>=`/`<=`/`>`/`<` comparators, or bare date points
    const rangeIndex = value.indexOf('..');
    if (rangeIndex !== -1) {
        const leftRaw = value.slice(0, rangeIndex).trim();
        const rightRaw = value.slice(rangeIndex + 2).trim();
        if (!leftRaw && !rightRaw) {
            return null;
        }
        const left = leftRaw ? parseDatePoint(leftRaw, now, tzOffsetMinutes) : null;
        const right = rightRaw ? parseDatePoint(rightRaw, now, tzOffsetMinutes) : null;
        if ((leftRaw && !left) || (rightRaw && !right)) {
            return null;
        }
        return {
            min: left ? left.startMs : null,
            minInclusive: true,
            max: right ? (right.isRelative ? right.startMs : right.endExclusiveMs) : null,
            maxInclusive: Boolean(right?.isRelative),
            negated,
        };
    }

    const compMatch = /^(>=|<=|>|<)(.+)$/.exec(value);
    if (compMatch) {
        const op = compMatch[1];
        const point = parseDatePoint(compMatch[2], now, tzOffsetMinutes);
        if (!point) {
            return null;
        }
        if (op === '>') {
            return {
                min: point.isRelative ? point.startMs : point.endExclusiveMs,
                minInclusive: true,
                max: null,
                maxInclusive: false,
                negated,
            };
        }
        if (op === '>=') {
            return {
                min: point.startMs,
                minInclusive: true,
                max: null,
                maxInclusive: false,
                negated,
            };
        }
        if (op === '<') {
            return {
                min: null,
                minInclusive: false,
                max: point.startMs,
                maxInclusive: false,
                negated,
            };
        }
        // op === '<='
        return {
            min: null,
            minInclusive: false,
            max: point.isRelative ? point.startMs : point.endExclusiveMs,
            maxInclusive: point.isRelative,
            negated,
        };
    }

    const point = parseDatePoint(value, now, tzOffsetMinutes);
    if (!point) {
        return null;
    }
    if (point.isRelative) {
        // e.g. `created:7d` or `updated:24h` means within the last duration
        return {
            min: point.startMs,
            minInclusive: true,
            max: null,
            maxInclusive: false,
            negated,
        };
    }
    return {
        min: point.startMs,
        minInclusive: true,
        max: point.endExclusiveMs,
        maxInclusive: false,
        negated,
    };
}

/**
 * Parses a non-negative integer count or range filter (`50`, `>10`, `>=10`, `<5`, `<=5`, `10..50`, `10..`, `..50`).
 * @param {string} rawValue Filter value
 * @param {boolean} negated Whether the filter is negated
 * @returns {RangeFilter|null}
 */
function parseNumberFilter(rawValue, negated) {
    const value = rawValue.trim();
    if (!value) {
        return null;
    }

    const rangeIndex = value.indexOf('..');
    if (rangeIndex !== -1) {
        const leftRaw = value.slice(0, rangeIndex).trim();
        const rightRaw = value.slice(rangeIndex + 2).trim();
        if (!leftRaw && !rightRaw) {
            return null;
        }
        if ((leftRaw && !/^\d+$/.test(leftRaw)) || (rightRaw && !/^\d+$/.test(rightRaw))) {
            return null;
        }
        return {
            min: leftRaw ? Number(leftRaw) : null,
            minInclusive: true,
            max: rightRaw ? Number(rightRaw) : null,
            maxInclusive: true,
            negated,
        };
    }

    const compMatch = /^(>=|<=|>|<|=)?(\d+)$/.exec(value);
    if (!compMatch) {
        return null;
    }
    const op = compMatch[1] || '=';
    const num = Number(compMatch[2]);
    if (!Number.isSafeInteger(num)) {
        return null;
    }
    if (op === '>') {
        return { min: num, minInclusive: false, max: null, maxInclusive: false, negated };
    }
    if (op === '>=') {
        return { min: num, minInclusive: true, max: null, maxInclusive: false, negated };
    }
    if (op === '<') {
        return { min: null, minInclusive: false, max: num, maxInclusive: false, negated };
    }
    if (op === '<=') {
        return { min: null, minInclusive: false, max: num, maxInclusive: true, negated };
    }
    return { min: num, minInclusive: true, max: num, maxInclusive: true, negated };
}

/**
 * Checks whether a numeric value satisfies a {@link RangeFilter}.
 * @param {number|null} value Value to test
 * @param {RangeFilter} filter Range filter
 * @returns {boolean}
 */
export function matchesRangeFilter(value, filter) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return false;
    }
    let matched = true;
    if (filter.min !== null) {
        matched = matched && (filter.minInclusive ? value >= filter.min : value > filter.min);
    }
    if (filter.max !== null) {
        matched = matched && (filter.maxInclusive ? value <= filter.max : value < filter.max);
    }
    return filter.negated ? !matched : matched;
}

/**
 * Reads a quoted string starting at `openQuoteIndex`, supporting `\"` / `\'` / `\\` escapes.
 * @param {string} input Input string
 * @param {number} openQuoteIndex Index of the opening quote character
 * @returns {{ value: string, endIndex: number, closed: boolean }}
 */
function readQuotedString(input, openQuoteIndex) {
    const quote = input[openQuoteIndex];
    let value = '';
    let i = openQuoteIndex + 1;
    while (i < input.length) {
        const ch = input[i];
        if (ch === '\\' && i + 1 < input.length && (input[i + 1] === quote || input[i + 1] === '\\')) {
            value += input[i + 1];
            i += 2;
            continue;
        }
        if (ch === quote) {
            return { value, endIndex: i + 1, closed: true };
        }
        value += ch;
        i++;
    }
    return { value, endIndex: i, closed: false };
}

/**
 * Converts a single parsed `key:value` filter into its normalized kind, filter object, and negation flag.
 * Returns `{ invalid: true }` on unparseable values, or `{ empty: true }` for incomplete trailing filters.
 * @param {string} canonical Canonical filter alias
 * @param {string} rawValue Raw filter value
 * @param {boolean} negated Whether `-` preceded the filter
 * @param {boolean} exact Whether `=` exact prefix was used
 * @param {number} now Reference epoch ms
 * @param {number} tz Timezone offset in minutes
 * @returns {{ empty?: boolean, invalid?: boolean, kind?: ChatSearchFilterKind, filter?: StringFilter|RangeFilter, effectiveNegated?: boolean }}
 */
function buildParsedFilter(canonical, rawValue, negated, exact, now, tz) {
    const trimmedValue = rawValue.trim();
    if (!trimmedValue) {
        return { empty: true };
    }

    if (canonical === 'character') {
        return { kind: 'character', filter: { value: trimmedValue.toLowerCase(), negated }, effectiveNegated: negated };
    }
    if (canonical === 'persona') {
        return { kind: 'persona', filter: { value: trimmedValue.toLowerCase(), negated }, effectiveNegated: negated };
    }
    if (canonical === 'from') {
        return { kind: 'from', filter: { value: trimmedValue.toLowerCase(), negated }, effectiveNegated: negated };
    }
    if (canonical === 'name') {
        return { kind: 'name', filter: { value: trimmedValue.toLowerCase(), negated }, effectiveNegated: negated };
    }
    if (canonical === 'tag') {
        return { kind: 'tag', filter: { value: trimmedValue.toLowerCase(), negated, exact }, effectiveNegated: negated };
    }
    if (canonical === 'has') {
        const hasValue = trimmedValue.toLowerCase();
        if (hasValue === 'tag' || hasValue === 'tags') {
            return { kind: 'has', filter: { value: 'tag', negated }, effectiveNegated: negated };
        }
        if (hasValue === 'parent') {
            return { kind: 'has', filter: { value: 'parent', negated }, effectiveNegated: negated };
        }
        return { invalid: true };
    }
    if (canonical === 'is') {
        const isValue = trimmedValue.toLowerCase();
        if (isValue === 'branch' || isValue === 'branches' || isValue === 'checkpoint' || isValue === 'checkpoints' || isValue === 'bookmark' || isValue === 'bookmarks') {
            return { kind: 'is', filter: { value: 'branch', negated }, effectiveNegated: negated };
        }
        if (isValue === 'main' || isValue === 'root') {
            return { kind: 'is', filter: { value: 'branch', negated: !negated }, effectiveNegated: !negated };
        }
        return { invalid: true };
    }
    if (canonical === 'branch') {
        const branchValue = trimmedValue.toLowerCase();
        if (!exact && (branchValue === 'true' || branchValue === 'yes')) {
            return { kind: 'is', filter: { value: 'branch', negated }, effectiveNegated: negated };
        }
        if (!exact && (branchValue === 'false' || branchValue === 'no' || branchValue === 'none')) {
            return { kind: 'is', filter: { value: 'branch', negated: !negated }, effectiveNegated: !negated };
        }
        return { kind: 'branch', filter: { value: branchValue, negated, exact }, effectiveNegated: negated };
    }
    if (canonical === 'messages') {
        const parsed = parseNumberFilter(trimmedValue, negated);
        return parsed ? { kind: 'messages', filter: parsed, effectiveNegated: negated } : { invalid: true };
    }
    if (canonical === 'updated' || canonical === 'updated-after' || canonical === 'updated-before') {
        const parsed = parseDateFilter(canonical, trimmedValue, negated, now, tz);
        return parsed ? { kind: 'updated', filter: parsed, effectiveNegated: negated } : { invalid: true };
    }
    // `after`, `since`, `before`, `on`, `created`
    const parsed = parseDateFilter(canonical, trimmedValue, negated, now, tz);
    return parsed ? { kind: 'created', filter: parsed, effectiveNegated: negated } : { invalid: true };
}

/**
 * Checks whether a token type can precede a prefix `NOR (` function call (i.e. no left-hand operand).
 * @param {string|null} prevType Previous token type
 * @returns {boolean}
 */
function isPrefixPosition(prevType) {
    return prevType === null
        || prevType === 'LPAREN'
        || prevType === 'NOR_LPAREN'
        || prevType === 'COMMA'
        || prevType === 'OP_AND'
        || prevType === 'OP_OR'
        || prevType === 'OP_NOR'
        || prevType === 'OP_XOR'
        || prevType === 'OP_NOT';
}

/**
 * Tokenizes a chat search query for both flat syntax and boolean expression parsing.
 * @param {string} input Raw search input
 * @param {number} now Reference epoch ms
 * @param {number} tz Timezone offset in minutes
 * @returns {{
 *   tokens: Array<Record<string, any>>,
 *   hasFilterOrExclusion: boolean,
 *   hasBooleanOperator: boolean,
 *   hasParen: boolean,
 *   invalid: boolean,
 * }}
 */
function tokenizeChatSearchQuery(input, now, tz) {
    /** @type {Array<Record<string, any>>} */
    const tokens = [];
    /** @type {Array<'group'|'nor'>} */
    const parenStack = [];
    let hasFilterOrExclusion = false;
    let hasBooleanOperator = false;
    let hasParen = false;
    let invalid = false;
    let i = 0;

    /**
     * Checks whether character at `pos` terminates an unquoted word or filter value.
     * @param {number} pos Index in input
     * @returns {boolean}
     */
    const isUnquotedDelimiter = (pos) => {
        const ch = input[pos];
        if (/\s/.test(ch)) {
            return true;
        }
        if (parenStack.length > 0 && ch === ')') {
            return true;
        }
        if (parenStack.length > 0 && parenStack[parenStack.length - 1] === 'nor' && ch === ',') {
            return true;
        }
        return false;
    };

    const pushToken = (tok) => {
        if (tokens.length >= MAX_EXPR_TOKENS) {
            invalid = true;
            return;
        }
        tokens.push(tok);
    };

    while (i < input.length) {
        while (i < input.length && /\s/.test(input[i])) {
            i++;
        }
        if (i >= input.length) {
            break;
        }

        const ch = input[i];

        // Comma inside `NOR(...)` argument lists
        if (ch === ',' && parenStack.length > 0 && parenStack[parenStack.length - 1] === 'nor') {
            pushToken({ type: 'COMMA' });
            i++;
            continue;
        }

        // Opening grouping paren
        if (ch === '(') {
            const prevType = tokens.length > 0 ? tokens[tokens.length - 1].type : null;
            const prevPrevType = tokens.length > 1 ? tokens[tokens.length - 2].type : null;
            const isNorPrefixParen = prevType === 'OP_NOR' && isPrefixPosition(prevPrevType);
            hasParen = true;
            parenStack.push(isNorPrefixParen ? 'nor' : 'group');
            if (isNorPrefixParen && !invalid) {
                tokens[tokens.length - 1] = { type: 'NOR_LPAREN' };
            } else {
                pushToken({ type: 'LPAREN' });
            }
            i++;
            continue;
        }

        // Closing grouping paren
        if (ch === ')') {
            hasParen = true;
            if (parenStack.length > 0) {
                parenStack.pop();
            }
            pushToken({ type: 'RPAREN' });
            i++;
            continue;
        }

        // Negated grouping: `-(...)` or `-NOR(...)`
        if (ch === '-' && input[i + 1] === '(') {
            hasBooleanOperator = true;
            hasParen = true;
            parenStack.push('group');
            pushToken({ type: 'OP_NOT', shorthand: true });
            pushToken({ type: 'LPAREN' });
            i += 2;
            continue;
        }

        if (ch === '-' && input.startsWith('-NOR(', i)) {
            hasBooleanOperator = true;
            hasParen = true;
            parenStack.push('nor');
            pushToken({ type: 'OP_NOT', shorthand: true });
            pushToken({ type: 'NOR_LPAREN' });
            i += 5;
            continue;
        }

        // Function-style `NOR(...)` (exact uppercase `NOR(`)
        if (input.startsWith('NOR(', i)) {
            hasBooleanOperator = true;
            hasParen = true;
            parenStack.push('nor');
            pushToken({ type: 'NOR_LPAREN' });
            i += 4;
            continue;
        }

        // 1. Check for a recognized `[-]<key>:<value>` filter
        const filterHeader = /^(-)?([a-zA-Z][a-zA-Z-]*):/.exec(input.slice(i));
        if (filterHeader) {
            const canonical = FILTER_ALIASES[filterHeader[2].toLowerCase()];
            if (canonical) {
                const negated = Boolean(filterHeader[1]);
                hasFilterOrExclusion = true;
                i += filterHeader[0].length;

                let exact = false;
                if ((canonical === 'tag' || canonical === 'branch') && i < input.length && input[i] === '=') {
                    exact = true;
                    i++;
                }

                let rawValue = '';
                if (i < input.length && (input[i] === '"' || input[i] === '\'')) {
                    const quoted = readQuotedString(input, i);
                    rawValue = quoted.value;
                    i = quoted.endIndex;
                } else {
                    const start = i;
                    let internalParenDepth = 0;
                    while (i < input.length) {
                        const valCh = input[i];
                        if (/\s/.test(valCh)) {
                            break;
                        }
                        if (internalParenDepth === 0 && parenStack.length > 0 && parenStack[parenStack.length - 1] === 'nor' && valCh === ',') {
                            break;
                        }
                        if (valCh === '(') {
                            internalParenDepth++;
                        } else if (valCh === ')') {
                            if (internalParenDepth === 0) {
                                break;
                            }
                            internalParenDepth--;
                        }
                        i++;
                    }
                    rawValue = input.slice(start, i);
                }

                const built = buildParsedFilter(canonical, rawValue, negated, exact, now, tz);
                if (built.empty) {
                    pushToken({ type: 'EMPTY_FILTER' });
                    continue;
                }
                if (built.invalid) {
                    invalid = true;
                    continue;
                }
                pushToken({
                    type: 'FILTER',
                    kind: built.kind,
                    filter: built.filter,
                    effectiveNegated: built.effectiveNegated,
                });
                continue;
            }
        }

        // 2. Check for a negated text term or phrase: `-word`, `-"phrase"`, `-'phrase'`
        if (ch === '-' && i + 1 < input.length && !isUnquotedDelimiter(i + 1) && input[i + 1] !== '-') {
            const nextChar = input[i + 1];
            if (nextChar === '"' || nextChar === '\'') {
                const quoted = readQuotedString(input, i + 1);
                if (quoted.closed || quoted.value.trim()) {
                    hasFilterOrExclusion = true;
                    const excluded = quoted.value.trim();
                    if (excluded) {
                        pushToken({ type: 'EXCLUDED_TEXT', value: excluded });
                    }
                    i = quoted.endIndex;
                    continue;
                }
            } else {
                const start = i + 1;
                let end = start;
                while (end < input.length && !isUnquotedDelimiter(end)) {
                    end++;
                }
                const excluded = input.slice(start, end).trim();
                if (excluded) {
                    hasFilterOrExclusion = true;
                    pushToken({ type: 'EXCLUDED_TEXT', value: excluded });
                    i = end;
                    continue;
                }
            }
        }

        // 3. Double-quoted literal text segment (`"char:Alice"`, `"OR"`, `"bad ending"`)
        if (ch === '"') {
            const quoted = readQuotedString(input, i);
            if (quoted.closed) {
                pushToken({
                    type: 'TEXT',
                    raw: input.slice(i, quoted.endIndex),
                    value: quoted.value,
                    quoted: true,
                });
                i = quoted.endIndex;
                continue;
            }
        }

        // 4. Unquoted word or uppercase boolean keyword (`AND`, `OR`, `NOT`, `NOR`, `XOR`)
        const start = i;
        const startsWithWordChar = WORD_CHAR_REGEX.test(ch);
        let internalParenDepth = 0;
        while (i < input.length) {
            const wordCh = input[i];
            if (/\s/.test(wordCh)) {
                break;
            }
            if (internalParenDepth === 0 && parenStack.length > 0 && parenStack[parenStack.length - 1] === 'nor' && wordCh === ',') {
                break;
            }
            if (wordCh === '(') {
                internalParenDepth++;
            } else if (wordCh === ')') {
                if (internalParenDepth === 0) {
                    if (parenStack.length > 0 || startsWithWordChar) {
                        break;
                    }
                } else {
                    internalParenDepth--;
                }
            }
            i++;
        }
        const word = input.slice(start, i);
        if (word === 'AND') {
            hasBooleanOperator = true;
            pushToken({ type: 'OP_AND' });
        } else if (word === 'OR') {
            hasBooleanOperator = true;
            pushToken({ type: 'OP_OR' });
        } else if (word === 'NOT') {
            hasBooleanOperator = true;
            pushToken({ type: 'OP_NOT' });
        } else if (word === 'NOR') {
            hasBooleanOperator = true;
            pushToken({ type: 'OP_NOR' });
        } else if (word === 'XOR') {
            hasBooleanOperator = true;
            pushToken({ type: 'OP_XOR' });
        } else {
            pushToken({ type: 'TEXT', raw: word, value: word, quoted: false });
        }
    }

    return { tokens, hasFilterOrExclusion, hasBooleanOperator, hasParen, invalid };
}

/**
 * Recursive-descent parser turning a token list into a {@link ChatSearchExpr} AST.
 * Precedence (highest to lowest): primary (`(...)`, `NOR(...)`, filters, text) > `NOT` > `AND` (explicit or implicit) > `XOR` > `OR` / `NOR`.
 * Returns `null` on syntax error (unbalanced parens, missing operand, empty `NOR()`, excessive nesting).
 * @param {Array<Record<string, any>>} tokens Lexed tokens
 * @returns {ChatSearchExpr|null}
 */
function parseExpressionTokens(tokens) {
    let pos = 0;
    let failed = false;

    const peek = () => (pos < tokens.length ? tokens[pos] : null);
    const consume = () => tokens[pos++];

    /**
     * Checks whether the next token can start an implicit-AND primary/unary expression.
     * @param {Record<string, any>|null} tok Next token
     * @returns {boolean}
     */
    const canStartUnary = (tok) => {
        if (!tok) {
            return false;
        }
        return tok.type === 'LPAREN'
            || tok.type === 'NOR_LPAREN'
            || tok.type === 'OP_NOT'
            || tok.type === 'FILTER'
            || tok.type === 'EXCLUDED_TEXT'
            || tok.type === 'TEXT';
    };

    /**
     * Parses `or_expr := xor_expr ( 'OR' xor_expr | 'NOR' xor_expr )*`.
     * Consecutive `OR`s flatten into `{ type: 'or', children }`; consecutive `NOR`s flatten into `{ type: 'nor', children }`.
     * @param {number} depth Recursion depth
     * @returns {ChatSearchExpr|null}
     */
    const parseOr = (depth) => {
        if (depth > MAX_EXPR_DEPTH) {
            failed = true;
            return null;
        }
        let left = parseXor(depth + 1);
        if (!left || failed) {
            return null;
        }
        let prevInfixOp = null;
        while (peek() && (peek().type === 'OP_OR' || peek().type === 'OP_NOR')) {
            const opType = consume().type;
            const right = parseXor(depth + 1);
            if (!right || failed) {
                failed = true;
                return null;
            }
            const nodeType = opType === 'OP_OR' ? 'or' : 'nor';
            if (prevInfixOp === opType && left.type === nodeType) {
                left.children.push(right);
            } else {
                left = { type: nodeType, children: [left, right] };
            }
            prevInfixOp = opType;
        }
        return left;
    };

    /**
     * Parses `xor_expr := and_expr ( 'XOR' and_expr )*`.
     * @param {number} depth Recursion depth
     * @returns {ChatSearchExpr|null}
     */
    const parseXor = (depth) => {
        if (depth > MAX_EXPR_DEPTH) {
            failed = true;
            return null;
        }
        let left = parseAnd(depth + 1);
        if (!left || failed) {
            return null;
        }
        while (peek()?.type === 'OP_XOR') {
            consume();
            const right = parseAnd(depth + 1);
            if (!right || failed) {
                failed = true;
                return null;
            }
            left = { type: 'xor', left, right };
        }
        return left;
    };

    /**
     * Parses `and_expr := unary_expr ( 'AND' unary_expr | unary_expr )*`.
     * Consecutive implicitly-adjacent unquoted `text` atoms merge into one multi-word phrase leaf,
     * while explicit `AND` keeps separate leaves for chat-level conjunction.
     * @param {number} depth Recursion depth
     * @returns {ChatSearchExpr|null}
     */
    const parseAnd = (depth) => {
        if (depth > MAX_EXPR_DEPTH) {
            failed = true;
            return null;
        }
        const first = parseUnary(depth + 1);
        if (!first || failed) {
            return null;
        }
        /** @type {ChatSearchExpr[]} */
        const children = [first];

        while (peek()) {
            let explicitAnd = false;
            if (peek().type === 'OP_AND') {
                explicitAnd = true;
                consume();
                if (!canStartUnary(peek())) {
                    failed = true;
                    return null;
                }
            } else if (!canStartUnary(peek())) {
                break;
            }

            const next = parseUnary(depth + 1);
            if (!next || failed) {
                failed = true;
                return null;
            }

            const prev = children[children.length - 1];
            if (!explicitAnd && prev.type === 'text' && !prev.quoted && !prev.grouped && next.type === 'text' && !next.quoted && !next.grouped) {
                prev.text = `${prev.text} ${next.text}`;
            } else {
                children.push(next);
            }
        }

        return children.length === 1 ? children[0] : { type: 'and', children };
    };

    /**
     * Parses `unary_expr := 'NOT' unary_expr | primary`.
     * @param {number} depth Recursion depth
     * @returns {ChatSearchExpr|null}
     */
    const parseUnary = (depth) => {
        if (depth > MAX_EXPR_DEPTH) {
            failed = true;
            return null;
        }
        if (peek()?.type === 'OP_NOT') {
            consume();
            const child = parseUnary(depth + 1);
            if (!child || failed) {
                failed = true;
                return null;
            }
            return { type: 'not', child };
        }
        return parsePrimary(depth + 1);
    };

    /**
     * Parses `NOR(...)` argument list after the opening paren has been consumed.
     * @param {number} depth Recursion depth
     * @returns {ChatSearchExpr|null}
     */
    const parseNorArgs = (depth) => {
        if (depth > MAX_EXPR_DEPTH) {
            failed = true;
            return null;
        }
        if (!peek() || peek().type === 'RPAREN') {
            failed = true;
            return null;
        }
        /** @type {ChatSearchExpr[]} */
        const args = [];
        const firstArg = parseOr(depth + 1);
        if (!firstArg || failed) {
            failed = true;
            return null;
        }
        args.push(firstArg);
        while (peek()?.type === 'COMMA') {
            consume();
            const arg = parseOr(depth + 1);
            if (!arg || failed) {
                failed = true;
                return null;
            }
            args.push(arg);
        }
        if (peek()?.type !== 'RPAREN') {
            failed = true;
            return null;
        }
        consume();
        return args.length === 1 ? { type: 'not', child: args[0] } : { type: 'nor', children: args };
    };

    /**
     * Parses `primary := '(' expr ')' | 'NOR(' args ')' | filter | excluded_text | text`.
     * @param {number} depth Recursion depth
     * @returns {ChatSearchExpr|null}
     */
    const parsePrimary = (depth) => {
        if (depth > MAX_EXPR_DEPTH) {
            failed = true;
            return null;
        }
        const tok = peek();
        if (!tok) {
            failed = true;
            return null;
        }

        if (tok.type === 'NOR_LPAREN') {
            consume();
            return parseNorArgs(depth + 1);
        }

        if (tok.type === 'LPAREN') {
            consume();
            if (!peek() || peek().type === 'RPAREN') {
                failed = true;
                return null;
            }
            const inner = parseOr(depth + 1);
            if (!inner || failed || peek()?.type !== 'RPAREN') {
                failed = true;
                return null;
            }
            consume();
            if (inner.type === 'text') {
                return { ...inner, grouped: true };
            }
            return inner;
        }

        if (tok.type === 'FILTER') {
            consume();
            const positiveFilter = { ...tok.filter, negated: false };
            /** @type {FilterExprNode} */
            const leaf = { type: 'filter', kind: tok.kind, filter: positiveFilter };
            return tok.effectiveNegated ? { type: 'not', child: leaf } : leaf;
        }

        if (tok.type === 'EXCLUDED_TEXT') {
            consume();
            return { type: 'not', child: { type: 'text', text: tok.value, quoted: true } };
        }

        if (tok.type === 'TEXT') {
            consume();
            const trimmed = tok.value.trim();
            if (!trimmed) {
                failed = true;
                return null;
            }
            return { type: 'text', text: trimmed, quoted: Boolean(tok.quoted) };
        }

        failed = true;
        return null;
    };

    const ast = parseOr(0);
    if (failed || !ast || pos !== tokens.length) {
        return null;
    }
    return ast;
}

/**
 * Checks whether any `persona:` or `from:` filter exists inside an expression AST.
 * @param {ChatSearchExpr|null} node AST node
 * @returns {boolean}
 */
function expressionNeedsPersonaRegistry(node) {
    if (!node) {
        return false;
    }
    if (node.type === 'filter') {
        return node.kind === 'persona' || node.kind === 'from';
    }
    if (node.type === 'not') {
        return expressionNeedsPersonaRegistry(node.child);
    }
    if (node.type === 'xor') {
        return expressionNeedsPersonaRegistry(node.left) || expressionNeedsPersonaRegistry(node.right);
    }
    if (node.type === 'and' || node.type === 'or' || node.type === 'nor') {
        return node.children.some(expressionNeedsPersonaRegistry);
    }
    return false;
}

/**
 * Parses a raw chat search string into structured filters, optional boolean expression AST, and remaining free text.
 * Queries without recognized syntax operators preserve `text` verbatim and set `hasSyntax = false`.
 * @param {string} rawQuery Raw search input
 * @param {object} [options] Parsing options
 * @param {number} [options.now] Reference timestamp in epoch ms (defaults to `Date.now()`)
 * @param {number} [options.tzOffsetMinutes=0] User timezone offset in minutes (`Date.prototype.getTimezoneOffset()`)
 * @returns {ParsedChatSearchQuery}
 */
export function parseChatSearchQuery(rawQuery, { now = Date.now(), tzOffsetMinutes = 0 } = {}) {
    const input = String(rawQuery ?? '');
    const tz = Number.isFinite(Number(tzOffsetMinutes)) ? Number(tzOffsetMinutes) : 0;

    /** @type {ParsedChatSearchQuery} */
    const result = {
        text: input,
        hasSyntax: false,
        hasExpressions: false,
        expression: null,
        needsPersonaRegistry: false,
        invalid: false,
        characters: [],
        personas: [],
        speakers: [],
        names: [],
        tags: [],
        has: [],
        is: [],
        branches: [],
        created: [],
        updated: [],
        messages: [],
        excludedTexts: [],
    };

    if (!input.trim()) {
        return result;
    }

    const lexed = tokenizeChatSearchQuery(input, now, tz);

    // Queries with no recognized filters, exclusions, or boolean keywords stay verbatim plain text
    // (preserving natural language like "Alice (laughing)", "to be or not to be", or "hello :)").
    if (!lexed.hasFilterOrExclusion && !lexed.hasBooleanOperator) {
        return result;
    }

    result.hasSyntax = true;
    if (lexed.invalid) {
        result.invalid = true;
    }

    // Enter boolean expression AST mode whenever boolean operators or grouping parens are present.
    if (lexed.hasBooleanOperator || lexed.hasParen) {
        result.hasExpressions = true;
        result.text = '';
        if (result.invalid) {
            return result;
        }
        const ast = parseExpressionTokens(lexed.tokens);
        if (!ast) {
            result.invalid = true;
            return result;
        }
        result.expression = ast;
        result.needsPersonaRegistry = expressionNeedsPersonaRegistry(ast);
        return result;
    }

    // Flat syntax mode (filters and/or `-exclusions` without boolean expressions)
    /** @type {string[]} */
    const plainParts = [];
    for (const tok of lexed.tokens) {
        if (tok.type === 'FILTER') {
            if (tok.kind === 'character') {
                result.characters.push(tok.filter);
            } else if (tok.kind === 'persona') {
                result.personas.push(tok.filter);
            } else if (tok.kind === 'from') {
                result.speakers.push(tok.filter);
            } else if (tok.kind === 'name') {
                result.names.push(tok.filter);
            } else if (tok.kind === 'tag') {
                result.tags.push(tok.filter);
            } else if (tok.kind === 'has') {
                result.has.push(tok.filter);
            } else if (tok.kind === 'is') {
                result.is.push(tok.filter);
            } else if (tok.kind === 'branch') {
                result.branches.push(tok.filter);
            } else if (tok.kind === 'messages') {
                result.messages.push(tok.filter);
            } else if (tok.kind === 'updated') {
                result.updated.push(tok.filter);
            } else if (tok.kind === 'created') {
                result.created.push(tok.filter);
            }
        } else if (tok.type === 'EXCLUDED_TEXT') {
            result.excludedTexts.push(tok.value);
        } else if (tok.type === 'TEXT') {
            plainParts.push(tok.raw);
        }
    }

    result.text = plainParts.join(' ').trim();
    result.needsPersonaRegistry = result.personas.length > 0 || result.speakers.length > 0;
    return result;
}

/**
 * Parses a SillyTavern chat timestamp (`send_date` or `create_date`) into epoch milliseconds.
 * Supports Unix ms numbers/numeric strings, ISO 8601 strings, SillyTavern humanized dates
 * (`2024-07-12@01h31m37s123ms` / `2024-6-5 @14h 56m 50s 682ms`), and legacy meridiem dates
 * (`June 19, 2023 2:20pm`).
 * @param {string|number|Date|null|undefined} timestamp Raw timestamp value
 * @returns {number|null} Epoch milliseconds, or null if unparseable
 */
export function parseChatTimestampMs(timestamp) {
    if (timestamp === null || timestamp === undefined || timestamp === '') {
        return null;
    }

    if (timestamp instanceof Date) {
        const ms = timestamp.getTime();
        return Number.isFinite(ms) ? ms : null;
    }

    if (typeof timestamp === 'number') {
        return Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : null;
    }

    if (typeof timestamp !== 'string') {
        return null;
    }

    const str = timestamp.trim();
    if (!str) {
        return null;
    }

    if (/^\d+$/.test(str)) {
        const num = Number(str);
        return Number.isFinite(num) && num >= 0 ? num : null;
    }

    // SillyTavern humanized date: `2024-07-12@01h31m37s123ms` or `2024-6-5 @14h 56m 50s 682ms`
    const humanized = /^(\d{4})-(\d{1,2})-(\d{1,2})\s?@(\d{1,2})h\s?(\d{1,2})m\s?(\d{1,2})s(?:\s?(\d{1,3})ms)?$/.exec(str);
    if (humanized) {
        const year = Number(humanized[1]);
        const month = Number(humanized[2]);
        const day = Number(humanized[3]);
        const hour = Number(humanized[4]);
        const minute = Number(humanized[5]);
        const second = Number(humanized[6]);
        const ms = humanized[7] !== undefined ? Number(humanized[7].padEnd(3, '0')) : 0;
        if (!isValidCalendarDate(year, month, day)) {
            return null;
        }
        return Date.UTC(year, month - 1, day, hour, minute, second, ms);
    }

    // Legacy meridiem format: `June 19, 2023 2:20pm` or `June 19, 2023 2:20 pm`
    const meridiem = /^([a-zA-Z]+)\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})\s*(am|pm)$/i.exec(str);
    if (meridiem) {
        const month = MONTH_NAMES[meridiem[1].toLowerCase()];
        const day = Number(meridiem[2]);
        const year = Number(meridiem[3]);
        const hour12 = Number(meridiem[4]);
        const minute = Number(meridiem[5]);
        if (!month || !isValidCalendarDate(year, month, day) || hour12 < 1 || hour12 > 12 || minute > 59) {
            return null;
        }
        const isPm = meridiem[6].toLowerCase() === 'pm';
        const hour24 = isPm ? (hour12 % 12) + 12 : hour12 % 12;
        return Date.UTC(year, month - 1, day, hour24, minute, 0, 0);
    }

    // Standard ISO 8601 / RFC 2822 strings (avoid V8's overly permissive Date.parse on arbitrary strings like "hello 5")
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}|$)/i.test(str) || /^[A-Za-z]{3},?\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\b/.test(str)) {
        const parsed = Date.parse(str);
        return Number.isFinite(parsed) ? parsed : null;
    }

    return null;
}

/**
 * Extracts avatar type and filename from a message's `force_avatar` field.
 * @param {any} forceAvatar Raw `force_avatar` value
 * @returns {{ type: 'persona'|'avatar', file: string }|null}
 */
export function extractForceAvatar(forceAvatar) {
    if (typeof forceAvatar !== 'string' || !forceAvatar) {
        return null;
    }

    if (forceAvatar.startsWith('/thumbnail?')) {
        try {
            const params = new URLSearchParams(forceAvatar.slice('/thumbnail?'.length));
            const type = params.get('type');
            const file = params.get('file');
            if ((type === 'persona' || type === 'avatar') && file) {
                return { type, file };
            }
        } catch {
            return null;
        }
        return null;
    }

    if (forceAvatar.startsWith('User Avatars/')) {
        const file = forceAvatar.slice('User Avatars/'.length);
        return file ? { type: 'persona', file } : null;
    }

    if (forceAvatar.startsWith('characters/')) {
        const file = forceAvatar.slice('characters/'.length);
        return file ? { type: 'avatar', file } : null;
    }

    return null;
}

/**
 * Checks whether an avatar filename (or its resolved persona name/title) matches a lowercase search needle.
 * Strips common image extensions so searching `png` does not match every `.png` avatar, while still
 * allowing exact filename matches like `knight.png`.
 * @param {string} needle Lowercase search value
 * @param {string} avatarLower Lowercase avatar filename
 * @param {PersonaRegistry|null} [personaRegistry=null] Persona registry for resolving persona names/titles
 * @returns {boolean}
 */
export function matchesAvatar(needle, avatarLower, personaRegistry = null) {
    if (!avatarLower) {
        return false;
    }
    if (avatarLower === needle) {
        return true;
    }
    const stem = avatarLower.replace(AVATAR_EXT_REGEX, '');
    if (stem && matchesWordStart(stem, needle)) {
        return true;
    }
    if (personaRegistry) {
        const entry = personaRegistry.byAvatarLower.get(avatarLower);
        if (entry && (matchesWordStart(entry.nameLower, needle) || matchesWordStart(entry.titleLower, needle))) {
            return true;
        }
    }
    return false;
}

/**
 * Checks whether a single parsed message object represents a pure system note (not a character message).
 * Hidden character messages (`is_system: true` without system metadata) are still treated as character messages.
 * @param {any} msg Parsed message JSON object
 * @returns {boolean}
 */
export function isPureSystemMessage(msg) {
    if (!msg || !msg.is_system) {
        return false;
    }
    return Boolean(msg.extra?.isSmallSys || msg.extra?.type || msg.force_avatar === 'img/five.png');
}

/**
 * Checks whether a single message's speaker matches a lowercase search needle.
 * @param {any} msg Parsed message JSON object
 * @param {string} needle Lowercase search value
 * @param {PersonaRegistry|null} [personaRegistry=null] Persona registry
 * @returns {boolean}
 */
export function messageMatchesSpeaker(msg, needle, personaRegistry = null) {
    if (!msg || typeof msg !== 'object') {
        return false;
    }
    if (typeof msg.name === 'string' && matchesWordStart(msg.name.toLowerCase(), needle)) {
        return true;
    }
    const isUser = Boolean(msg.is_user);
    if (typeof msg.original_avatar === 'string' && msg.original_avatar) {
        if (matchesAvatar(needle, msg.original_avatar.toLowerCase(), isUser ? personaRegistry : null)) {
            return true;
        }
    }
    const forced = extractForceAvatar(msg.force_avatar);
    if (forced) {
        if (matchesAvatar(needle, forced.file.toLowerCase(), forced.type === 'persona' ? personaRegistry : null)) {
            return true;
        }
    }
    return false;
}

/**
 * Checks whether a chat's extracted participants satisfy all `character`, `persona`, and `from` filters.
 * @param {ChatParticipants} participants Extracted chat participants
 * @param {ParsedChatSearchQuery} parsed Parsed search query
 * @param {PersonaRegistry|null} [personaRegistry=null] Persona registry
 * @returns {boolean}
 */
export function matchesParticipantFilters(participants, parsed, personaRegistry = null) {
    for (const filter of parsed.characters) {
        const found = participants.charNames.some(name => matchesWordStart(name, filter.value))
            || participants.charAvatars.some(avatar => matchesAvatar(filter.value, avatar, null));
        if (filter.negated ? found : !found) {
            return false;
        }
    }

    for (const filter of parsed.personas) {
        const found = participants.personaNames.some(name => matchesWordStart(name, filter.value))
            || participants.personaAvatars.some(avatar => matchesAvatar(filter.value, avatar, personaRegistry));
        if (filter.negated ? found : !found) {
            return false;
        }
    }

    for (const filter of parsed.speakers) {
        const found = participants.allNames.some(name => matchesWordStart(name, filter.value))
            || participants.allAvatars.some(avatar => matchesAvatar(filter.value, avatar, personaRegistry));
        if (filter.negated ? found : !found) {
            return false;
        }
    }

    return true;
}

/**
 * Creates an empty mutable participant accumulator for scanning a chat file.
 * @returns {{
 *   charNames: Set<string>,
 *   charAvatars: Set<string>,
 *   personaNames: Set<string>,
 *   personaAvatars: Set<string>,
 *   allNames: Set<string>,
 *   allAvatars: Set<string>,
 * }}
 */
export function createParticipantAccumulator() {
    return {
        charNames: new Set(),
        charAvatars: new Set(),
        personaNames: new Set(),
        personaAvatars: new Set(),
        allNames: new Set(),
        allAvatars: new Set(),
    };
}

/**
 * Records header-level participant metadata (locked persona and legacy names) into an accumulator.
 * @param {ReturnType<typeof createParticipantAccumulator>} acc Participant accumulator
 * @param {any} header Parsed header line JSON object
 */
export function addHeaderParticipants(acc, header) {
    if (!header || typeof header !== 'object') {
        return;
    }
    const lockedPersona = header.chat_metadata?.persona;
    if (typeof lockedPersona === 'string' && lockedPersona.trim()) {
        acc.personaAvatars.add(lockedPersona.trim().toLowerCase());
    }
    if (typeof header.user_name === 'string') {
        const userName = header.user_name.trim();
        if (userName && userName.toLowerCase() !== 'unused') {
            acc.personaNames.add(userName.toLowerCase());
        }
    }
    if (typeof header.character_name === 'string') {
        const charName = header.character_name.trim();
        if (charName && charName.toLowerCase() !== 'unused') {
            acc.charNames.add(charName.toLowerCase());
        }
    }
}

/**
 * Records a single message's participant metadata into an accumulator.
 * @param {ReturnType<typeof createParticipantAccumulator>} acc Participant accumulator
 * @param {any} msg Parsed message JSON object
 */
export function addMessageParticipants(acc, msg) {
    if (!msg || typeof msg !== 'object') {
        return;
    }
    const nameLower = typeof msg.name === 'string' ? msg.name.trim().toLowerCase() : '';
    const originalAvatarLower = typeof msg.original_avatar === 'string' ? msg.original_avatar.trim().toLowerCase() : '';
    const forced = extractForceAvatar(msg.force_avatar);
    const forcedLower = forced ? forced.file.trim().toLowerCase() : '';

    if (nameLower) {
        acc.allNames.add(nameLower);
    }
    if (originalAvatarLower) {
        acc.allAvatars.add(originalAvatarLower);
    }
    if (forcedLower) {
        acc.allAvatars.add(forcedLower);
    }

    if (msg.is_user) {
        if (nameLower) {
            acc.personaNames.add(nameLower);
        }
        if (originalAvatarLower) {
            acc.personaAvatars.add(originalAvatarLower);
        }
        if (forced && forced.type === 'persona' && forcedLower) {
            acc.personaAvatars.add(forcedLower);
        }
    } else if (!isPureSystemMessage(msg)) {
        if (nameLower) {
            acc.charNames.add(nameLower);
        }
        if (originalAvatarLower) {
            acc.charAvatars.add(originalAvatarLower);
        }
        if (forced && forced.type === 'avatar' && forcedLower) {
            acc.charAvatars.add(forcedLower);
        }
    }
}

/**
 * Converts a participant accumulator into a compact, cacheable {@link ChatParticipants} snapshot.
 * @param {ReturnType<typeof createParticipantAccumulator>} acc Participant accumulator
 * @returns {ChatParticipants}
 */
export function finalizeParticipants(acc) {
    return {
        charNames: [...acc.charNames],
        charAvatars: [...acc.charAvatars],
        personaNames: [...acc.personaNames],
        personaAvatars: [...acc.personaAvatars],
        allNames: [...acc.allNames],
        allAvatars: [...acc.allAvatars],
    };
}

/**
 * Cached persona registry per settings file path.
 * @typedef {object} PersonaRegistryCacheEntry
 * @property {number} size
 * @property {number} ino
 * @property {number} mtimeMs
 * @property {number} ctimeMs
 * @property {PersonaRegistry} registry
 */

/** @type {Map<string, PersonaRegistryCacheEntry>} */
const personaRegistryCache = new Map();
const PERSONA_REGISTRY_CACHE_MAX = 128;

/** @type {PersonaRegistry} */
export const EMPTY_PERSONA_REGISTRY = Object.freeze({ byAvatarLower: new Map() });

/**
 * Loads and stat-caches a user's persona name/title mappings from `settings.json`.
 * Returns {@link EMPTY_PERSONA_REGISTRY} if the directory or settings file is unavailable.
 * @param {string|null|undefined} userRootDir User root directory containing `settings.json`
 * @returns {Promise<PersonaRegistry>}
 */
export async function loadPersonaRegistry(userRootDir) {
    if (!userRootDir) {
        return EMPTY_PERSONA_REGISTRY;
    }
    const settingsPath = path.join(userRootDir, SETTINGS_FILE);
    let stats;
    try {
        stats = await fs.promises.stat(settingsPath);
    } catch {
        personaRegistryCache.delete(settingsPath);
        return EMPTY_PERSONA_REGISTRY;
    }

    const cached = personaRegistryCache.get(settingsPath);
    if (cached && cached.size === stats.size && cached.ino === stats.ino && cached.mtimeMs === stats.mtimeMs && cached.ctimeMs === stats.ctimeMs) {
        return cached.registry;
    }

    let raw;
    try {
        raw = await fs.promises.readFile(settingsPath, 'utf8');
    } catch {
        personaRegistryCache.delete(settingsPath);
        return EMPTY_PERSONA_REGISTRY;
    }

    const parsed = tryParse(raw);
    /** @type {Map<string, { nameLower: string, titleLower: string }>} */
    const byAvatarLower = new Map();
    const personas = parsed?.power_user?.personas;
    const descriptions = parsed?.power_user?.persona_descriptions;

    if (personas && typeof personas === 'object') {
        for (const [avatarId, personaName] of Object.entries(personas)) {
            const key = String(avatarId).toLowerCase();
            const nameLower = typeof personaName === 'string' ? personaName.toLowerCase() : '';
            const title = descriptions?.[avatarId]?.title;
            const titleLower = typeof title === 'string' ? title.toLowerCase() : '';
            byAvatarLower.set(key, { nameLower, titleLower });
        }
    }
    if (descriptions && typeof descriptions === 'object') {
        for (const [avatarId, desc] of Object.entries(descriptions)) {
            const key = String(avatarId).toLowerCase();
            if (!byAvatarLower.has(key) && typeof desc?.title === 'string' && desc.title) {
                byAvatarLower.set(key, { nameLower: '', titleLower: desc.title.toLowerCase() });
            }
        }
    }

    const registry = { byAvatarLower };
    personaRegistryCache.delete(settingsPath);
    personaRegistryCache.set(settingsPath, {
        size: stats.size,
        ino: stats.ino,
        mtimeMs: stats.mtimeMs,
        ctimeMs: stats.ctimeMs,
        registry,
    });
    while (personaRegistryCache.size > PERSONA_REGISTRY_CACHE_MAX) {
        personaRegistryCache.delete(personaRegistryCache.keys().next().value);
    }
    return registry;
}

/**
 * Normalizes a list of chat tag names: trims whitespace, strips control characters,
 * enforces length and count limits, and deduplicates case-insensitively while preserving casing.
 * @param {any} rawTags Raw tags value from chat metadata or API input
 * @returns {string[]}
 */
export function normalizeChatTags(rawTags) {
    if (!Array.isArray(rawTags)) {
        return [];
    }
    /** @type {string[]} */
    const normalized = [];
    const seen = new Set();

    for (const item of rawTags) {
        if (typeof item !== 'string') {
            continue;
        }
        const cleaned = item.replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_CHAT_TAG_LENGTH);
        if (!cleaned) {
            continue;
        }
        const key = cleaned.toLowerCase();
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        normalized.push(cleaned);
        if (normalized.length >= MAX_CHAT_TAGS_PER_CHAT) {
            break;
        }
    }

    return normalized;
}

/**
 * Checks whether a chat's tags satisfy all `tag:` and `has:tag` filters in a parsed search query.
 * @param {string[]|null|undefined} chatTags Chat tags
 * @param {ParsedChatSearchQuery} parsed Parsed search query
 * @returns {boolean}
 */
export function matchesTagFilters(chatTags, parsed) {
    const tags = Array.isArray(chatTags) ? chatTags : [];

    for (const filter of parsed.has) {
        if (filter.value === 'tag') {
            const hasAny = tags.length > 0;
            if (filter.negated ? hasAny : !hasAny) {
                return false;
            }
        }
    }

    if (parsed.tags.length === 0) {
        return true;
    }

    const lowerTags = tags.map(tag => tag.toLowerCase());
    for (const filter of parsed.tags) {
        const found = filter.exact
            ? lowerTags.some(tag => tag === filter.value)
            : lowerTags.some(tag => matchesWordStart(tag, filter.value));
        if (filter.negated ? found : !found) {
            return false;
        }
    }

    return true;
}

/**
 * Checks whether a chat's parent (`chat_metadata.main_chat`) satisfies all `is:branch`, `is:checkpoint`,
 * `is:main`, `has:parent`, and `branch:` / `checkpoint:` / `parent:` filters in a parsed search query.
 * @param {string|null|undefined} mainChat Parent chat name from `chat_metadata.main_chat`, or empty if not a branch/checkpoint
 * @param {ParsedChatSearchQuery} parsed Parsed search query
 * @returns {boolean}
 */
export function matchesBranchFilters(mainChat, parsed) {
    const normalized = typeof mainChat === 'string' ? mainChat.trim() : '';
    const isBranch = normalized.length > 0;

    for (const filter of parsed.is) {
        if (filter.value === 'branch') {
            if (filter.negated ? isBranch : !isBranch) {
                return false;
            }
        }
    }

    for (const filter of parsed.has) {
        if (filter.value === 'parent') {
            if (filter.negated ? isBranch : !isBranch) {
                return false;
            }
        }
    }

    if (parsed.branches.length === 0) {
        return true;
    }

    const lowerMain = normalized.toLowerCase();
    for (const filter of parsed.branches) {
        const found = isBranch && (filter.exact
            ? lowerMain === filter.value
            : matchesWordStart(lowerMain, filter.value));
        if (filter.negated ? found : !found) {
            return false;
        }
    }

    return true;
}

/**
 * Normalizes a text query rank onto the shared 3-tier expression rank scale (`0..MAX_EXPR_RANK`):
 * `3` = whole-word / whole-phrase / adjacent prefix-end match, `2` = word-start prefix match, `1` = substring match.
 * Aligns single-word (`maxRank = 3`) and multi-word (`maxRank = 5`) queries so non-adjacent whole-word phrases
 * (`rawRank = 3`) sit at the same top tier as single whole words (`rawRank = 3`) and metadata filters.
 * @param {number} rawRank Raw rank from `rankText` / `rankMessage`
 * @param {number} maxRank Text query's maximum rank (`1`, `3`, or `5`)
 * @returns {number}
 */
export function normalizeExpressionTextRank(rawRank, maxRank) {
    if (!rawRank || rawRank <= 0) {
        return 0;
    }
    if (maxRank <= 1) {
        return MAX_EXPR_RANK;
    }
    if (rawRank >= 3) {
        return MAX_EXPR_RANK;
    }
    return rawRank;
}

/**
 * Extracts positive `from:` speaker needles from a bare `from:` filter, a pure `OR` of speaker-bearing clauses,
 * or a nested `AND` containing at least one positive `from:` clause.
 * Used to propagate speaker scoping from `AND` siblings (e.g. `from:Alice AND (dragon OR wyvern)`,
 * `(from:Alice OR from:Bob) AND dragon`, `(from:Alice AND tag:Favorite) AND dragon`).
 * @param {ChatSearchExpr} node AST node
 * @returns {string[]|null}
 */
function extractPositiveSpeakers(node) {
    if (node.type === 'filter' && node.kind === 'from') {
        const filter = /** @type {StringFilter} */ (node.filter);
        return [filter.value];
    }
    if (node.type === 'or' && node.children.length > 0) {
        /** @type {string[]} */
        const collected = [];
        for (const child of node.children) {
            const sub = extractPositiveSpeakers(child);
            if (!sub) {
                return null;
            }
            collected.push(...sub);
        }
        return collected;
    }
    if (node.type === 'and' && node.children.length > 0) {
        /** @type {string[]} */
        const collected = [];
        for (const child of node.children) {
            const sub = extractPositiveSpeakers(child);
            if (sub) {
                collected.push(...sub);
            }
        }
        return collected.length > 0 ? collected : null;
    }
    return null;
}

/**
 * Compiled text leaf metadata extracted from a boolean expression AST.
 * @typedef {object} CompiledExpressionTextLeaf
 * @property {number} id Unique leaf ID matching `TextExprNode.leafId`
 * @property {string} text Raw text query string
 * @property {any} textQuery Compiled `ChatTextQuery`
 * @property {string[]|null} speakerScope Lowercase speaker needles scoping this leaf (null if unscoped)
 * @property {boolean} strictOnly True when this leaf is only evaluated under negation (whole-word/phrase only)
 */

/**
 * Walks a boolean expression AST to compile all text leaves, compute `from:` speaker scopes,
 * and determine whether participant extraction or message scanning is required.
 * @param {ChatSearchExpr} rootExpr Root AST node
 * @param {(query: string) => any} createTextQueryFn Factory for `ChatTextQuery`
 * @returns {{
 *   compiledLeaves: Map<number, CompiledExpressionTextLeaf>,
 *   leafList: CompiledExpressionTextLeaf[],
 *   needsParticipants: boolean,
 *   needsPersonaRegistry: boolean,
 *   hasPositiveText: boolean,
 *   needsMessageScan: boolean,
 * }}
 */
export function analyzeChatSearchExpression(rootExpr, createTextQueryFn) {
    /** @type {Map<number, CompiledExpressionTextLeaf>} */
    const compiledLeaves = new Map();
    /** @type {CompiledExpressionTextLeaf[]} */
    const leafList = [];
    let nextLeafId = 1;
    let needsParticipants = false;
    let needsPersonaRegistry = false;
    let hasPositiveText = false;

    /**
     * @param {ChatSearchExpr} node Current node
     * @param {boolean} inNegation Polarity flag
     * @param {string[]|null} speakerScope Inherited positive `from:` speakers
     */
    const visit = (node, inNegation, speakerScope) => {
        if (node.type === 'filter') {
            if (node.kind === 'character' || node.kind === 'persona' || node.kind === 'from') {
                needsParticipants = true;
            }
            if (node.kind === 'persona' || node.kind === 'from') {
                needsPersonaRegistry = true;
            }
            return;
        }
        if (node.type === 'text') {
            const id = nextLeafId++;
            node.leafId = id;
            const textQuery = createTextQueryFn(node.text);
            const effectiveScope = speakerScope && speakerScope.length > 0 ? [...speakerScope] : null;
            if (!inNegation && textQuery) {
                hasPositiveText = true;
            }
            const leaf = {
                id,
                text: node.text,
                textQuery,
                speakerScope: effectiveScope,
                strictOnly: inNegation,
            };
            compiledLeaves.set(id, leaf);
            leafList.push(leaf);
            return;
        }
        if (node.type === 'not') {
            visit(node.child, !inNegation, null);
            return;
        }
        if (node.type === 'nor') {
            for (const child of node.children) {
                visit(child, !inNegation, null);
            }
            return;
        }
        if (node.type === 'xor') {
            visit(node.left, inNegation, speakerScope);
            visit(node.right, inNegation, speakerScope);
            return;
        }
        if (node.type === 'or') {
            for (const child of node.children) {
                visit(child, inNegation, speakerScope);
            }
            return;
        }
        if (node.type === 'and') {
            let effectiveScope = speakerScope;
            /** @type {string[]} */
            const directSpeakers = [];
            for (const child of node.children) {
                const extracted = extractPositiveSpeakers(child);
                if (extracted) {
                    directSpeakers.push(...extracted);
                }
            }
            if (directSpeakers.length > 0) {
                effectiveScope = speakerScope ? [...new Set([...speakerScope, ...directSpeakers])] : [...new Set(directSpeakers)];
            }
            for (const child of node.children) {
                visit(child, inNegation, effectiveScope);
            }
        }
    };

    visit(rootExpr, false, null);

    return {
        compiledLeaves,
        leafList,
        needsParticipants,
        needsPersonaRegistry,
        hasPositiveText,
        needsMessageScan: needsParticipants || leafList.length > 0,
    };
}

/**
 * Evaluates a single positive summary-level filter leaf against a chat summary.
 * @param {FilterExprNode} node Filter leaf node (`tag`, `has`, `is`, `branch`, `created`, `updated`, `messages`)
 * @param {{ createdMs: number, updatedMs: number, chat_items: number, tags?: string[], mainChat?: string }} summary Chat summary
 * @returns {boolean}
 */
function matchesSingleSummaryFilter(node, summary) {
    if (node.kind === 'tag') {
        const filter = /** @type {StringFilter} */ (node.filter);
        const tags = Array.isArray(summary.tags) ? summary.tags : [];
        return filter.exact
            ? tags.some(tag => tag.toLowerCase() === filter.value)
            : tags.some(tag => matchesWordStart(tag.toLowerCase(), filter.value));
    }
    if (node.kind === 'has') {
        const filter = /** @type {StringFilter} */ (node.filter);
        if (filter.value === 'tag') {
            return Array.isArray(summary.tags) && summary.tags.length > 0;
        }
        if (filter.value === 'parent') {
            return typeof summary.mainChat === 'string' && summary.mainChat.trim().length > 0;
        }
        return false;
    }
    if (node.kind === 'is') {
        const filter = /** @type {StringFilter} */ (node.filter);
        if (filter.value === 'branch') {
            return typeof summary.mainChat === 'string' && summary.mainChat.trim().length > 0;
        }
        return false;
    }
    if (node.kind === 'branch') {
        const filter = /** @type {StringFilter} */ (node.filter);
        const normalized = typeof summary.mainChat === 'string' ? summary.mainChat.trim() : '';
        if (!normalized) {
            return false;
        }
        const lowerMain = normalized.toLowerCase();
        return filter.exact ? lowerMain === filter.value : matchesWordStart(lowerMain, filter.value);
    }
    if (node.kind === 'created') {
        return matchesRangeFilter(summary.createdMs, /** @type {RangeFilter} */ (node.filter));
    }
    if (node.kind === 'updated') {
        return matchesRangeFilter(summary.updatedMs, /** @type {RangeFilter} */ (node.filter));
    }
    if (node.kind === 'messages') {
        return matchesRangeFilter(summary.chat_items, /** @type {RangeFilter} */ (node.filter));
    }
    return false;
}

/**
 * Evaluates a single positive participant-level filter leaf (`character`, `persona`, `from`).
 * @param {FilterExprNode} node Filter leaf node
 * @param {ChatParticipants} participants Extracted chat participants
 * @param {PersonaRegistry|null} personaRegistry Persona lookup
 * @returns {boolean}
 */
function matchesSingleParticipantFilter(node, participants, personaRegistry) {
    const filter = /** @type {StringFilter} */ (node.filter);
    if (node.kind === 'character') {
        return participants.charNames.some(name => matchesWordStart(name, filter.value))
            || participants.charAvatars.some(avatar => matchesAvatar(filter.value, avatar, null));
    }
    if (node.kind === 'persona') {
        return participants.personaNames.some(name => matchesWordStart(name, filter.value))
            || participants.personaAvatars.some(avatar => matchesAvatar(filter.value, avatar, personaRegistry));
    }
    if (node.kind === 'from') {
        return participants.allNames.some(name => matchesWordStart(name, filter.value))
            || participants.allAvatars.some(avatar => matchesAvatar(filter.value, avatar, personaRegistry));
    }
    return false;
}

const EVAL_FALSE = Object.freeze({ state: /** @type {'false'} */ ('false'), rank: 0, textRank: 0 });
const EVAL_UNKNOWN = Object.freeze({ state: /** @type {'unknown'} */ ('unknown'), rank: 0, textRank: 0 });
const EVAL_TRUE_MAX = Object.freeze({ state: /** @type {'true'} */ ('true'), rank: MAX_EXPR_RANK, textRank: 0 });

/**
 * Evaluates a boolean expression AST using 3-valued Kleene logic (`true` / `false` / `unknown`)
 * so cheap filename and summary predicates short-circuit before reading chat files or scanning messages.
 * @param {ChatSearchExpr} rootExpr Root AST node
 * @param {object} ctx Available evaluation context at the current stage
 * @param {string} ctx.fileNameLower Lowercase chat filename without extension
 * @param {{ createdMs: number, updatedMs: number, chat_items: number, tags?: string[], mainChat?: string }|null} [ctx.summary=null] Chat summary if loaded
 * @param {ChatParticipants|null} [ctx.participants=null] Chat participants if loaded
 * @param {PersonaRegistry|null} [ctx.personaRegistry=null] User persona registry
 * @param {Map<number, CompiledExpressionTextLeaf>} ctx.compiledLeaves Compiled text leaves map
 * @param {Map<number, number>|null} [ctx.textLeafRanks=null] Raw message ranks per leaf ID if messages were scanned
 * @param {boolean} [ctx.messagesScanned=false] True once messages have been scanned (or chat is empty)
 * @param {(query: any, lowerText: string) => number} ctx.rankTextFn Text ranking function
 * @returns {ExprEvalResult}
 */
export function evaluateChatSearchExpression(rootExpr, ctx) {
    /**
     * @param {ChatSearchExpr} node Current node
     * @param {boolean} inNegation Polarity flag (true under an odd number of `NOT`/`NOR` ancestors)
     * @returns {ExprEvalResult}
     */
    const evalNode = (node, inNegation) => {
        if (node.type === 'filter') {
            if (node.kind === 'name') {
                const filter = /** @type {StringFilter} */ (node.filter);
                return ctx.fileNameLower.includes(filter.value) ? EVAL_TRUE_MAX : EVAL_FALSE;
            }
            if (node.kind === 'character' || node.kind === 'persona' || node.kind === 'from') {
                if (!ctx.participants) {
                    return EVAL_UNKNOWN;
                }
                return matchesSingleParticipantFilter(node, ctx.participants, ctx.personaRegistry ?? null)
                    ? EVAL_TRUE_MAX
                    : EVAL_FALSE;
            }
            if (!ctx.summary) {
                return EVAL_UNKNOWN;
            }
            return matchesSingleSummaryFilter(node, ctx.summary) ? EVAL_TRUE_MAX : EVAL_FALSE;
        }

        if (node.type === 'text') {
            const leaf = ctx.compiledLeaves.get(node.leafId);
            if (!leaf || !leaf.textQuery) {
                return EVAL_FALSE;
            }
            const nameRaw = leaf.speakerScope && leaf.speakerScope.length > 0
                ? 0
                : ctx.rankTextFn(leaf.textQuery, ctx.fileNameLower);

            if (inNegation) {
                if (nameRaw >= leaf.textQuery.maxRank) {
                    return EVAL_TRUE_MAX;
                }
                if (!ctx.messagesScanned) {
                    return EVAL_UNKNOWN;
                }
                const msgRaw = ctx.textLeafRanks?.get(node.leafId) ?? 0;
                return Math.max(nameRaw, msgRaw) >= leaf.textQuery.maxRank ? EVAL_TRUE_MAX : EVAL_FALSE;
            }

            const nameNorm = normalizeExpressionTextRank(nameRaw, leaf.textQuery.maxRank);
            if (nameNorm >= MAX_EXPR_RANK) {
                return EVAL_TRUE_MAX;
            }
            if (!ctx.messagesScanned) {
                return EVAL_UNKNOWN;
            }
            const msgRaw = ctx.textLeafRanks?.get(node.leafId) ?? 0;
            const msgNorm = normalizeExpressionTextRank(msgRaw, leaf.textQuery.maxRank);
            const bestNorm = Math.max(nameNorm, msgNorm);
            return bestNorm > 0 ? { state: 'true', rank: bestNorm, textRank: msgNorm } : EVAL_FALSE;
        }

        if (node.type === 'not') {
            const childRes = evalNode(node.child, !inNegation);
            if (childRes.state === 'true') {
                return EVAL_FALSE;
            }
            if (childRes.state === 'false') {
                return EVAL_TRUE_MAX;
            }
            return EVAL_UNKNOWN;
        }

        if (node.type === 'and') {
            let hasUnknown = false;
            let minRank = MAX_EXPR_RANK;
            let minTextRank = Infinity;
            for (const child of node.children) {
                const res = evalNode(child, inNegation);
                if (res.state === 'false') {
                    return EVAL_FALSE;
                }
                if (res.state === 'unknown') {
                    hasUnknown = true;
                } else {
                    if (res.rank < minRank) {
                        minRank = res.rank;
                    }
                    if (res.textRank > 0 && res.textRank < minTextRank) {
                        minTextRank = res.textRank;
                    }
                }
            }
            return hasUnknown ? EVAL_UNKNOWN : { state: 'true', rank: minRank, textRank: Number.isFinite(minTextRank) ? minTextRank : 0 };
        }

        if (node.type === 'or') {
            let hasUnknown = false;
            let bestRank = 0;
            let bestTextRank = 0;
            for (const child of node.children) {
                const res = evalNode(child, inNegation);
                if (res.state === 'true') {
                    if (res.rank >= MAX_EXPR_RANK) {
                        return res;
                    }
                    if (res.rank > bestRank) {
                        bestRank = res.rank;
                    }
                    if (res.textRank > bestTextRank) {
                        bestTextRank = res.textRank;
                    }
                } else if (res.state === 'unknown') {
                    hasUnknown = true;
                }
            }
            if (hasUnknown) {
                return EVAL_UNKNOWN;
            }
            return bestRank > 0 ? { state: 'true', rank: bestRank, textRank: bestTextRank } : EVAL_FALSE;
        }

        if (node.type === 'nor') {
            let hasUnknown = false;
            for (const child of node.children) {
                const res = evalNode(child, !inNegation);
                if (res.state === 'true') {
                    return EVAL_FALSE;
                }
                if (res.state === 'unknown') {
                    hasUnknown = true;
                }
            }
            return hasUnknown ? EVAL_UNKNOWN : EVAL_TRUE_MAX;
        }

        if (node.type === 'xor') {
            const leftRes = evalNode(node.left, inNegation);
            const rightRes = evalNode(node.right, inNegation);
            if (leftRes.state === 'unknown' || rightRes.state === 'unknown') {
                return EVAL_UNKNOWN;
            }
            const leftTrue = leftRes.state === 'true';
            const rightTrue = rightRes.state === 'true';
            if (leftTrue === rightTrue) {
                return EVAL_FALSE;
            }
            return leftTrue ? leftRes : rightRes;
        }

        return EVAL_FALSE;
    };

    return evalNode(rootExpr, false);
}

