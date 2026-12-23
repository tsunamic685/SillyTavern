import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import process from 'node:process';

import express from 'express';
import sanitize from 'sanitize-filename';
import writeFileAtomic, { sync as writeFileAtomicSync } from 'write-file-atomic';
import _ from 'lodash';
import bytes from 'bytes';

import validateAvatarUrlMiddleware from '../middleware/validateFileName.js';
import { CHAT_BACKUPS_PREFIX, PRE_OVERWRITE_PREFIX, backupChat, getBackupKey, setChatBackupsExiting } from '../chat-backups.js';
import {
    EMPTY_PERSONA_REGISTRY,
    MAX_EXPR_RANK,
    addHeaderParticipants,
    addMessageParticipants,
    analyzeChatSearchExpression,
    createParticipantAccumulator,
    evaluateChatSearchExpression,
    finalizeParticipants,
    loadPersonaRegistry,
    matchesBranchFilters,
    matchesParticipantFilters,
    matchesRangeFilter,
    matchesTagFilters,
    messageMatchesSpeaker,
    normalizeChatTags,
    parseChatSearchQuery,
    parseChatTimestampMs,
} from '../chat-search-syntax.js';
import {
    getConfigValue,
    getUniqueName,
    humanizedDateTime,
    tryParse,
    formatBytes,
    tryWriteFileSync,
    tryReadFileSync,
    tryDeleteFile,
    readFirstLine,
    isPathUnderParent,
    sanitizeFileName,
} from '../util.js';

const throttleInterval = Number(getConfigValue('backups.chat.throttleInterval', 10_000, 'number'));
const checkIntegrity = !!getConfigValue('backups.chat.checkIntegrity', true, 'boolean');

export { CHAT_BACKUPS_PREFIX, getBackupKey };

/** Number of chat files read at the same time when searching */
const SEARCH_CONCURRENCY = 8;

/** Number of files and directories accessed at the same time when looking for recent chats */
const RECENT_CHATS_CONCURRENCY = 16;

/**
 * Maps items with an async function, limiting how many are processed at the same time.
 * @template T, R
 * @param {T[]} items Items to map
 * @param {number} concurrency Maximum number of items processed at the same time
 * @param {(item: T) => Promise<R>} mapFunction Function to map an item
 * @returns {Promise<R[]>} Results in the order of the items
 */
export async function mapConcurrently(items, concurrency, mapFunction) {
    /** @type {R[]} */
    const results = new Array(items.length);
    let nextIndex = 0;
    const work = async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            results[index] = await mapFunction(items[index]);
        }
    };
    await Promise.all(Array.from({ length: concurrency }, work));
    return results;
}

/**
 * @type {Map<string, import('lodash').DebouncedFunc<typeof backupChat>>}
 */
const backupFunctions = new Map();

/**
 * Gets a backup function for a user and chat.
 * Throttling is keyed per user and chat so that rapid saves in one chat cannot
 * swallow the throttled backup of another chat saved in the same window.
 * @param {string} handle User handle
 * @param {string} filePath The conversation file, since a character can have many chats.
 * @returns {typeof backupChat} Backup function
 */
function getBackupFunction(handle, filePath) {
    const key = `${handle}\0${filePath}`;
    let backup = backupFunctions.get(key);
    if (!backup) {
        backup = _.throttle(backupChat, throttleInterval, { leading: true, trailing: true });
        backupFunctions.set(key, backup);
    }
    return backup;
}

/**
 * Gets a preview message from a chat message string.
 * @param {string} [lastMessage] - The message to truncate
 * @returns {string} A truncated preview of the last message or empty string if no messages
 */
function getPreviewMessage(lastMessage) {
    const strlen = 400;

    if (!lastMessage) {
        return '';
    }

    return lastMessage.length > strlen
        ? '...' + lastMessage.substring(lastMessage.length - strlen)
        : lastMessage;
}

/**
 * @typedef {object} ChatFile
 * @property {string} [pngFile] - The avatar file name of the character the chat belongs to
 * @property {string} [groupId] - The ID of the group the chat belongs to
 * @property {string} filePath - The path to the chat file
 * @property {number} mtime - When the chat file was last changed
 * @property {fs.Stats} stats - The stats of the chat file
 */

/**
 * Lists all chat files of a user: character chats, group chats, and chats that belong to neither.
 * @param {import('../users.js').UserDirectoryList} directories - User directories
 * @returns {Promise<ChatFile[]>} The chat files, in no particular order
 */
async function listAllChatFiles(directories) {
    /** @typedef {Omit<ChatFile, 'mtime'|'stats'>} ChatFilePath */

    /** @returns {Promise<ChatFilePath[]>} */
    const getCharacterChatFiles = async () => {
        const pngDirents = await fs.promises.readdir(directories.characters, { withFileTypes: true });
        const pngFiles = pngDirents.filter(e => e.isFile() && path.extname(e.name) === '.png').map(e => e.name);

        const chatFiles = await mapConcurrently(pngFiles, RECENT_CHATS_CONCURRENCY, async (pngFile) => {
            const pathToChats = path.join(directories.chats, pngFile.replace('.png', ''));
            try {
                const files = await fs.promises.readdir(pathToChats);
                return files
                    .filter(file => path.extname(file) === '.jsonl')
                    .map(file => ({ pngFile, filePath: path.join(pathToChats, file) }));
            } catch {
                // Characters without chats have no directory
                return [];
            }
        });

        return chatFiles.flat();
    };

    /** @returns {Promise<ChatFilePath[]>} */
    const getGroupChatFiles = async () => {
        const groupDirents = await fs.promises.readdir(directories.groups, { withFileTypes: true });
        const groups = groupDirents.filter(e => e.isFile() && path.extname(e.name) === '.json').map(e => e.name);

        const chatFiles = await mapConcurrently(groups, RECENT_CHATS_CONCURRENCY, async (group) => {
            try {
                const groupPath = path.join(directories.groups, group);
                const groupContents = await fs.promises.readFile(groupPath, 'utf8');
                const groupData = JSON.parse(groupContents);
                const chats = Array.isArray(groupData.chats) ? groupData.chats : [];
                return chats.map(chat => ({ groupId: groupData.id, filePath: path.join(directories.groupChats, sanitize(`${chat}.jsonl`)) }));
            } catch {
                // Skip group files that can't be read or parsed
                return [];
            }
        });

        return chatFiles.flat();
    };

    /** @returns {Promise<ChatFilePath[]>} */
    const getRootChatFiles = async () => {
        const dirents = await fs.promises.readdir(directories.chats, { withFileTypes: true });
        return dirents
            .filter(e => e.isFile() && path.extname(e.name) === '.jsonl')
            .map(e => ({ filePath: path.join(directories.chats, e.name) }));
    };

    const chatFileLists = await Promise.allSettled([getCharacterChatFiles(), getGroupChatFiles(), getRootChatFiles()]);
    const chatFilePaths = chatFileLists.flatMap(x => x.status === 'fulfilled' ? x.value : []);
    return (await mapConcurrently(chatFilePaths, RECENT_CHATS_CONCURRENCY, async (chatFile) => {
        try {
            const stats = await fs.promises.stat(chatFile.filePath);
            return { ...chatFile, mtime: stats.mtimeMs, stats };
        } catch {
            // Skip chats that don't exist, such as those that were deleted from a group
            return null;
        }
    })).filter(x => x !== null);
}

/**
 * Finds the message that made a chat match a text query.
 * @param {string} filePath - Path to the chat file
 * @param {ChatTextQuery} query - The text query
 * @param {number} rank - The rank of the message
 * @returns {Promise<string|null>} The message text, or null if it isn't there anymore
 */
async function findMatchMessage(filePath, query, rank) {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    let missing = query.fragments;
    let isHeader = true;
    try {
        for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
            if (isHeader) {
                isHeader = false;
                continue;
            }
            const message = String(tryParse(line)?.mes || '');
            const text = message.toLowerCase();
            missing = missing.filter(fragment => !text.includes(fragment));
            if (query.rankMessage ? query.rankMessage(text) >= rank : missing.length === 0) {
                return message;
            }
        }
    } catch (error) {
        console.warn('Could not read the matching message of a chat:', filePath, error.message);
    } finally {
        stream.destroy();
    }
    return null;
}

/**
 * Cuts out the part of a message around the first search term found in it.
 * @param {string} message - The message text
 * @param {string[]} fragments - The lowercase search terms
 * @returns {string} The excerpt
 */
function getMatchPreview(message, fragments) {
    const strlen = 400;
    const lowered = message.toLowerCase();
    const positions = fragments.map(fragment => lowered.indexOf(fragment)).filter(index => index >= 0);
    const start = Math.max(0, Math.min(...positions, message.length) - strlen / 4);
    const end = start + strlen;
    return (start > 0 ? '...' : '') + message.substring(start, end) + (end < message.length ? '...' : '');
}

process.on('exit', () => {
    // Backups are normally written in the background, which can't finish while exiting
    setChatBackupsExiting();
    for (const func of backupFunctions.values()) {
        func.flush();
    }
    flushChatInfoDiskCacheSync();
});

/**
 * Imports a chat from Ooba's format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData JSON data
 * @returns {string} Chat data
 */
function importOobaChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const arr of jsonData.data_visible) {
        if (arr[0]) {
            const userMessage = {
                name: userName,
                is_user: true,
                send_date: new Date().toISOString(),
                mes: arr[0],
                extra: {},
            };
            chat.push(userMessage);
        }
        if (arr[1]) {
            const charMessage = {
                name: characterName,
                is_user: false,
                send_date: new Date().toISOString(),
                mes: arr[1],
                extra: {},
            };
            chat.push(charMessage);
        }
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Imports a chat from Agnai's format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData Chat data
 * @returns {string} Chat data
 */
function importAgnaiChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const message of jsonData.messages) {
        const isUser = !!message.userId;
        chat.push({
            name: isUser ? userName : characterName,
            is_user: isUser,
            send_date: new Date().toISOString(),
            mes: message.msg,
            extra: {},
        });
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Imports a chat from CAI Tools format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData JSON data
 * @returns {string[]} Converted data
 */
function importCAIChat(userName, characterName, jsonData) {
    /**
     * Converts the chat data to suitable format.
     * @param {object} history Imported chat data
     * @returns {object[]} Converted chat data
     */
    function convert(history) {
        const starter = {
            chat_metadata: {},
            user_name: 'unused',
            character_name: 'unused',
        };

        const historyData = history.msgs.map((msg) => ({
            name: msg.src.is_human ? userName : characterName,
            is_user: msg.src.is_human,
            send_date: new Date().toISOString(),
            mes: msg.text,
            extra: {},
        }));

        return [starter, ...historyData];
    }

    return (jsonData.histories.histories ?? []).map(history => convert(history).map(obj => JSON.stringify(obj)).join('\n'));
}

/**
 * Imports a chat from Kobold Lite format.
 * @param {string} _userName User name
 * @param {string} _characterName Character name
 * @param {object} data JSON data
 * @returns {string} Chat data
 */
function importKoboldLiteChat(_userName, _characterName, data) {
    const inputToken = '{{[INPUT]}}';
    const outputToken = '{{[OUTPUT]}}';

    /** @type {function(string): object} */
    function processKoboldMessage(msg) {
        const isUser = msg.includes(inputToken);
        return {
            name: isUser ? userName : characterName,
            is_user: isUser,
            mes: msg.replaceAll(inputToken, '').replaceAll(outputToken, '').trim(),
            send_date: new Date().toISOString(),
            extra: {},
        };
    }

    // Create the header
    const userName = String(data.savedsettings.chatname);
    const characterName = String(data.savedsettings.chatopponent).split('||$||')[0];
    const header = {
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    };
    // Format messages
    const formattedMessages = data.actions.map(processKoboldMessage);
    // Add prompt if available
    if (data.prompt) {
        formattedMessages.unshift(processKoboldMessage(data.prompt));
    }
    // Combine header and messages
    const chatData = [header, ...formattedMessages];
    return chatData.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Flattens `msg` and `swipes` data from Chub Chat format.
 * Only changes enough to make it compatible with the standard chat serialization format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {string[]} lines serialised JSONL data
 * @returns {string} Converted data
 */
function flattenChubChat(userName, characterName, lines) {
    function flattenSwipe(swipe) {
        return swipe.message ? swipe.message : swipe;
    }

    function convert(line) {
        const lineData = tryParse(line);
        if (!lineData) return line;

        if (lineData.mes && lineData.mes.message) {
            lineData.mes = lineData?.mes.message;
        }

        if (lineData?.swipes && Array.isArray(lineData.swipes)) {
            lineData.swipes = lineData.swipes.map(swipe => flattenSwipe(swipe));
        }

        return JSON.stringify(lineData);
    }

    return (lines ?? []).map(convert).join('\n');
}

/**
 * Removes stored /inject filters from the metadata header of a JSONL chat file.
 * The injections themselves are kept; an imported chat starts without filters
 * until they are set again by running /inject in this installation.
 * @param {string} data JSONL chat file contents
 * @returns {string} Chat file contents without stored inject filters
 */
export function removeInjectFilters(data) {
    const newlineIndex = data.indexOf('\n');
    const headerLine = newlineIndex === -1 ? data : data.slice(0, newlineIndex);
    const rest = newlineIndex === -1 ? '' : data.slice(newlineIndex);
    const header = tryParse(headerLine);
    const injects = header?.chat_metadata?.script_injects;

    if (!_.isPlainObject(injects)) {
        return data;
    }

    let changed = false;
    for (const inject of Object.values(injects)) {
        if (_.isPlainObject(inject) && Object.hasOwn(inject, 'filter')) {
            delete inject.filter;
            changed = true;
        }
    }

    return changed ? JSON.stringify(header) + rest : data;
}

/**
 * Imports a chat from RisuAI format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData Imported chat data
 * @returns {string} Chat data
 */
function importRisuChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const message of jsonData.data.message) {
        const isUser = message.role === 'user';
        chat.push({
            name: message.name ?? (isUser ? userName : characterName),
            is_user: isUser,
            send_date: new Date(Number(message.time ?? Date.now())).toISOString(),
            mes: message.data ?? '',
            extra: {},
        });
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Checks if the chat being saved has the same integrity as the one being loaded.
 * @param {string} filePath Path to the chat file
 * @param {string} integritySlug Integrity slug
 * @param {import('node:fs').BigIntStats | undefined} before File observed before the header read
 * @returns {Promise<boolean>} Whether the chat is intact
 */
async function checkChatIntegrity(filePath, integritySlug, before) {
    if (!before || before.size === 0n) {
        return true;
    }

    // Parse the first line of the chat file as JSON. Strip a UTF-8 BOM an external editor may have added.
    const firstLine = await readFirstLine(filePath);
    const jsonData = tryParse(String(firstLine ?? '').replace(/^\uFEFF/, ''));

    // If the first line of a non-empty file is not a JSON object, the file may be corrupted or truncated.
    // Fail the check so the client asks for an explicit overwrite confirmation instead of silently losing data.
    if (typeof jsonData !== 'object' || jsonData === null || Array.isArray(jsonData)) {
        console.warn(`File "${filePath}" is not empty, but its first line could not be parsed as a chat header. Overwriting it requires an explicit confirmation.`);
        return false;
    }

    const chatIntegrity = jsonData?.chat_metadata?.integrity;

    // If the chat has no integrity metadata, assume it's intact (legacy chats created before integrity checks existed)
    if (!chatIntegrity) {
        console.debug(`File "${filePath}" does not have integrity metadata matching "${integritySlug}". The integrity validation has been skipped.`);
        return true;
    }

    // Check if the integrity matches
    return chatIntegrity === integritySlug;
}

/**
 * @typedef {Object} ChatInfo
 * @property {string} [file_id] - The name of the chat file (without extension)
 * @property {string} [file_name] - The name of the chat file (with extension)
 * @property {string} [file_size] - The size of the chat file in a human-readable format
 * @property {number} [chat_items] - The number of chat items in the file
 * @property {boolean} [is_empty] - Whether the file has no messages, at most the header with the chat details
 * @property {string} [mes] - The last message in the chat
 * @property {number|string} [last_mes] - The timestamp of the last message
 * @property {number} [updated_ms] - Parsed epoch ms of the last message
 * @property {number} [mtime_ms] - File modification time in epoch ms
 * @property {object} [chat_metadata] - Additional chat metadata
 * @property {string} [main_chat] - Parent chat name if this chat is a branch or checkpoint
 * @property {boolean} [match] - Whether the chat matches the search criteria
 * @property {number} [match_rank] - With a text query, the rank of the chat's best message (see {@link ChatTextQuery})
 */

/**
 * Search terms that must all be found in the messages of a chat.
 * @typedef {object} ChatTextQuery
 * @property {string[]} fragments - Lowercase search fragments. Without `rankMessage`, a chat matches when every fragment
 * is contained in the text of at least one of its messages (not counting the header line), and its rank is 1.
 * @property {(text: string) => number} [rankMessage] - If set, ranks the lowercase text of each message (not counting the
 * header line) from 0 (no match) to `maxRank`. The rank of a chat is the highest of its messages, and it matches if that is
 * above 0. Only texts that contain every fragment may be ranked above 0.
 * @property {number} maxRank - The highest rank: what `rankMessage` gives at most, or 1 without it. A chat is only searched
 * until a message has it.
 */

/**
 * Separates the words of a query: whitespace, markup and punctuation. Symbols are part of the words (c++, $100, ❤),
 * and so is the punctuation that is commonly part of a term (c#, 100%, at&t, @name).
 */
const QUERY_SEPARATOR_REGEX = /(?:\s|(?![#%&@])\p{P})+/u;

/**
 * Matches what is between two words of a sentence in a message, such as markup and punctuation.
 * Marks belong to the character before them, as in the emoji variation of a symbol.
 */
const SENTENCE_GAP_STICKY = /(?:[^\p{L}\p{M}\p{N}]\p{M}*)+/uy;
/** Matches non-whitespace punctuation or symbols between parts of a single token (e.g. don't / don’t, well-known) */
const TIGHT_GAP_STICKY = /(?:[^\p{L}\p{M}\p{N}\s\0]\p{M}*)+/uy;
const WORD_CHAR_REGEX = /^[\p{L}\p{M}\p{N}]$/u;
const MARK_REGEX = /^\p{M}$/u;
const LETTER_OR_NUMBER_REGEX = /[\p{L}\p{N}]/u;
/** Scripts that don't separate words with spaces, so word boundaries aren't expected around them */
const NON_SPACED_SCRIPT_REGEX = /^(?!\p{M})[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]$/u;

/**
 * Checks whether an index falls in the middle of a UTF-16 surrogate pair.
 * @param {string} text Text
 * @param {number} index Code-unit index
 * @returns {boolean}
 */
function isSurrogateSplit(text, index) {
    if (index <= 0 || index >= text.length) {
        return false;
    }
    const prev = text.charCodeAt(index - 1);
    const next = text.charCodeAt(index);
    return prev >= 0xD800 && prev <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF;
}

/**
 * Gets the Unicode character starting at an index.
 * @param {string} text Text
 * @param {number} index Code-unit index
 * @returns {string}
 */
function codePointCharAt(text, index) {
    const codePoint = text.codePointAt(index);
    return codePoint === undefined ? '' : String.fromCodePoint(codePoint);
}

/**
 * Gets the Unicode character immediately preceding an index.
 * @param {string} text Text
 * @param {number} index Code-unit index
 * @returns {string}
 */
function prevCodePointChar(text, index) {
    if (index <= 0) {
        return '';
    }
    const prev = text.charCodeAt(index - 1);
    if (index >= 2 && prev >= 0xDC00 && prev <= 0xDFFF) {
        const high = text.charCodeAt(index - 2);
        if (high >= 0xD800 && high <= 0xDBFF) {
            return text.slice(index - 2, index);
        }
    }
    return text[index - 1];
}

/**
 * Gets the index right after the Unicode character starting at `index`.
 * @param {string} text Text
 * @param {number} index Code-unit index
 * @returns {number}
 */
function nextCodePointIndex(text, index) {
    const codePoint = text.codePointAt(index);
    return index + (codePoint !== undefined && codePoint > 0xFFFF ? 2 : 1);
}

/**
 * Checks whether a single Unicode character is a word character in a space-separated script.
 * @param {string} char Single Unicode character
 * @returns {boolean}
 */
function isSpacedWordChar(char) {
    return WORD_CHAR_REGEX.test(char) && !NON_SPACED_SCRIPT_REGEX.test(char);
}

/**
 * Gets the last Unicode character before `end` in `text` that isn't a combining mark.
 * @param {string} text Text
 * @param {number} [end=text.length] Code-unit index to search backward from
 * @returns {string}
 */
function prevBaseCodePointChar(text, end = text.length) {
    for (let index = end; index > 0;) {
        const char = prevCodePointChar(text, index);
        if (!MARK_REGEX.test(char)) {
            return char;
        }
        index -= char.length;
    }
    return '';
}

/**
 * Checks whether `pos` is a valid start boundary for a word match in `text`.
 * @param {string} text Text
 * @param {number} pos Code-unit index at the start of the match
 * @param {boolean} needsStartBoundary Whether a preceding spaced word character invalidates the boundary
 * @param {boolean} startsWithMark Whether the matched word starts with a combining mark
 * @returns {boolean}
 */
function hasStartBoundary(text, pos, needsStartBoundary, startsWithMark) {
    if (!needsStartBoundary || pos <= 0) {
        return true;
    }
    const prevChar = prevCodePointChar(text, pos);
    if (startsWithMark) {
        return !WORD_CHAR_REGEX.test(prevChar);
    }
    const prevBaseChar = MARK_REGEX.test(prevChar) ? prevBaseCodePointChar(text, pos - prevChar.length) : prevChar;
    return !isSpacedWordChar(prevBaseChar);
}

/**
 * Checks whether `end` is a valid end boundary for a word match in `text`.
 * @param {string} text Text
 * @param {number} end Code-unit index immediately after the match
 * @param {boolean} needsEndBoundary Whether a following spaced word character invalidates the boundary
 * @returns {boolean}
 */
function hasEndBoundary(text, end, needsEndBoundary) {
    if (end >= text.length) {
        return true;
    }
    const nextChar = codePointCharAt(text, end);
    if (MARK_REGEX.test(nextChar)) {
        return false;
    }
    return !needsEndBoundary || !isSpacedWordChar(nextChar);
}

/**
 * Precomputed word metadata for boundary and sentence matching.
 * @typedef {object} WordMeta
 * @property {string} word Lowercase word
 * @property {number} firstLN Index of the first letter or number, or -1 if symbol-only
 * @property {boolean} startsWithMark Whether the word starts with a combining mark
 * @property {boolean} needsStartBoundary Whether a preceding spaced word character invalidates a word start
 * @property {boolean} needsEndBoundary Whether a following spaced word character invalidates a word end
 */

/**
 * Builds boundary metadata for a lowercase search word.
 * @param {string} word Non-empty lowercase word
 * @returns {WordMeta}
 */
function createWordMeta(word) {
    const firstChar = codePointCharAt(word, 0);
    const lastBaseChar = prevBaseCodePointChar(word);
    return {
        word,
        firstLN: word.search(LETTER_OR_NUMBER_REGEX),
        startsWithMark: MARK_REGEX.test(firstChar),
        needsStartBoundary: isSpacedWordChar(firstChar),
        needsEndBoundary: isSpacedWordChar(lastBaseChar),
    };
}

/**
 * Finds the strongest word-boundary match for a word in `text`:
 * 2 for a whole word, 1 for a word start (prefix), 0 if only found inside another word or absent.
 * @param {string} text Lowercase text
 * @param {WordMeta} meta Word metadata
 * @returns {number}
 */
function matchWord(text, { word, startsWithMark, needsStartBoundary, needsEndBoundary }) {
    let best = 0;
    for (let pos = text.indexOf(word); pos !== -1; pos = text.indexOf(word, pos + 1)) {
        const end = pos + word.length;
        if (isSurrogateSplit(text, pos) || isSurrogateSplit(text, end)) {
            continue;
        }
        if (!hasStartBoundary(text, pos, needsStartBoundary, startsWithMark)) {
            continue;
        }
        if (hasEndBoundary(text, end, needsEndBoundary)) {
            return 2;
        }
        best = 1;
    }
    return best;
}

/**
 * Creates a linear-time matcher that checks whether a text contains `words` in order separated by
 * `gapSticky` (without exponential regex backtracking when symbols or `#%&@` are repeated).
 * Without `allowMidWord`, returns 2 for a whole-word end, 1 for a prefix end, or 0.
 * With `allowMidWord`, returns 3 for whole-word, 2 for word-start prefix, 1 for mid-word, or 0.
 * @param {string[]} words Lowercase words (at least 2)
 * @param {RegExp} [gapSticky=SENTENCE_GAP_STICKY] Sticky regex matching the gap between words
 * @param {boolean} [allowMidWord=false] Whether to also report matches without a start boundary as rank 1
 * @returns {(text: string) => number}
 */
function createSentenceMatcher(words, gapSticky = SENTENCE_GAP_STICKY, allowMidWord = false) {
    const wordMeta = words.map(createWordMeta);
    const firstWord = wordMeta[0];
    const maxScore = allowMidWord ? 3 : 2;

    return (text) => {
        let best = 0;
        for (let p0 = text.indexOf(firstWord.word); p0 !== -1;) {
            if (isSurrogateSplit(text, p0) || isSurrogateSplit(text, p0 + firstWord.word.length)) {
                p0 = text.indexOf(firstWord.word, p0 + 1);
                continue;
            }
            const atStart = hasStartBoundary(text, p0, firstWord.needsStartBoundary, firstWord.startsWithMark);
            if (!atStart && (!allowMidWord || best >= 1)) {
                p0 = text.indexOf(firstWord.word, p0 + 1);
                continue;
            }

            let pos = p0 + firstWord.word.length;
            let firstGapEnd = -1;
            let matched = 0;
            for (let i = 1; i < wordMeta.length; i++) {
                gapSticky.lastIndex = pos;
                if (!gapSticky.exec(text)) {
                    matched = 0;
                    break;
                }
                const gapEnd = gapSticky.lastIndex;
                if (i === 1) {
                    firstGapEnd = gapEnd;
                }
                const minStart = nextCodePointIndex(text, pos);
                const { word, firstLN, needsEndBoundary } = wordMeta[i];
                const isLast = i === wordMeta.length - 1;

                if (firstLN !== -1) {
                    // Since [pos, gapEnd) has no letters/numbers and text[gapEnd] is the first one,
                    // any word containing a letter/number can only match at gapEnd - firstLN.
                    const p = gapEnd - firstLN;
                    if (p < minStart || p > gapEnd || isSurrogateSplit(text, p) || !text.startsWith(word, p) || isSurrogateSplit(text, p + word.length)) {
                        matched = 0;
                        break;
                    }
                    pos = p + word.length;
                    if (isLast) {
                        matched = hasEndBoundary(text, pos, needsEndBoundary) ? 2 : 1;
                    }
                } else {
                    // A symbol-only word stays inside the current gap run, so the earliest valid match
                    // (not followed by a combining mark if another gap is needed) dominates all later ones.
                    let found = -1;
                    for (let p = text.indexOf(word, minStart); p !== -1 && p <= gapEnd; p = text.indexOf(word, p + 1)) {
                        const end = p + word.length;
                        if (isSurrogateSplit(text, p) || isSurrogateSplit(text, end)) {
                            continue;
                        }
                        if (!isLast) {
                            if (end >= gapEnd || MARK_REGEX.test(codePointCharAt(text, end))) {
                                continue;
                            }
                            found = end;
                            break;
                        }
                        if (hasEndBoundary(text, end, needsEndBoundary)) {
                            found = end;
                            matched = 2;
                            break;
                        }
                        if (found === -1) {
                            found = end;
                            matched = 1;
                        }
                    }
                    if (found === -1) {
                        matched = 0;
                        break;
                    }
                    pos = found;
                }
            }
            const score = matched > 0 ? (allowMidWord ? (atStart ? 1 + matched : 1) : matched) : 0;
            if (score === maxScore) {
                return maxScore;
            }
            if (score > best) {
                best = score;
            }
            // If words[0] has no letters/numbers and entered a gap run, no later match in that same gap run can succeed
            const nextFrom = firstWord.firstLN === -1 && !firstWord.needsStartBoundary && firstGapEnd > p0 ? firstGapEnd : p0 + 1;
            p0 = text.indexOf(firstWord.word, nextFrom);
        }
        return best;
    };
}

/**
 * Creates the text query for a search with several words. Ranks messages in one pass:
 * 5 = whole-word sentence, 4 = prefix-end sentence, 3 = all whole words in the same message,
 * 2 = all word starts in the same message, 1 = all substrings in the same message.
 * @param {string} query Search query
 * @returns {ChatTextQuery|null} Text query, or null if the query doesn't have several words
 */
export function createSentenceQuery(query) {
    const text = query.trim().toLowerCase();
    const words = text.split(QUERY_SEPARATOR_REGEX).filter(word => word);
    if (!/\s/.test(text) || words.length < 2) {
        return null;
    }

    const matchesSentence = createSentenceMatcher(words);
    const fragments = [...new Set(words)];
    const uniqueWords = fragments.map(createWordMeta);
    return {
        fragments,
        rankMessage: (messageText) => {
            if (!fragments.every(word => messageText.includes(word))) {
                return 0;
            }
            const sentenceMatch = matchesSentence(messageText);
            if (sentenceMatch > 0) {
                return 3 + sentenceMatch;
            }
            let minWordMatch = 2;
            for (const meta of uniqueWords) {
                minWordMatch = Math.min(minWordMatch, matchWord(messageText, meta));
                if (minWordMatch === 0) {
                    break;
                }
            }
            return 1 + minWordMatch;
        },
        maxRank: 5,
    };
}

/**
 * Creates the ranked text query for any chat search string.
 * - Multi-word queries use {@link createSentenceQuery} (ranks 1..5).
 * - Single-token compounds/contractions with internal punctuation (e.g. `don't`, `well-known`) match their
 *   parts across non-whitespace punctuation so curly apostrophes and typographic dashes match (ranks 1..3).
 * - Single words rank whole words (3), word starts (2), and substrings (1).
 * @param {string} query Search query
 * @returns {ChatTextQuery|null} Text query, or null if the query is empty
 */
export function createSearchQuery(query) {
    const text = String(query ?? '').trim().toLowerCase();
    if (!text) {
        return null;
    }

    const sentenceQuery = createSentenceQuery(text);
    if (sentenceQuery) {
        return sentenceQuery;
    }

    if (!/\s/.test(text)) {
        const words = text.split(QUERY_SEPARATOR_REGEX).filter(word => word);
        if (words.length >= 2) {
            const matchesTight = createSentenceMatcher(words, TIGHT_GAP_STICKY, true);
            const fragments = [...new Set(words)];
            return {
                fragments,
                rankMessage: (messageText) => {
                    if (!fragments.every(word => messageText.includes(word))) {
                        return 0;
                    }
                    return matchesTight(messageText) || (messageText.includes(text) ? 1 : 0);
                },
                maxRank: 3,
            };
        }

        const wordMeta = createWordMeta(text);
        return {
            fragments: [text],
            rankMessage: messageText => !messageText.includes(text) ? 0 : 1 + matchWord(messageText, wordMeta),
            maxRank: 3,
        };
    }

    const fragments = [...new Set(text.split(/\s+/).filter(Boolean))];
    return { fragments, maxRank: 1 };
}

/**
 * Ranks a text by a query like the text of a single message.
 * @param {ChatTextQuery} query Text query
 * @param {string} text Lowercase text
 * @returns {number} Rank, 0 if it doesn't match
 */
function rankText(query, text) {
    return query.rankMessage ? query.rankMessage(text) : Number(query.fragments.every(fragment => text.includes(fragment)));
}

/**
 * Gets the fragment of a query that messages are searched for before they are ranked.
 * @param {ChatTextQuery} query Text query with a function to rank messages
 * @returns {string} The longest fragment, as it's usually the rarest
 */
function getLongestFragment({ fragments }) {
    return fragments.reduce((a, b) => b.length > a.length ? b : a);
}

/**
 * Compiled chat search query combining structured syntax filters, optional boolean expression AST, and ranked text matching.
 * @typedef {object} CompiledChatSearch
 * @property {import('../chat-search-syntax.js').ParsedChatSearchQuery} parsed Parsed syntax AST
 * @property {ChatTextQuery|null} textQuery Ranked positive text query, or null if no positive text
 * @property {ChatTextQuery[]} excludeQueries Compiled whole-word/phrase exclusion queries
 * @property {import('../chat-search-syntax.js').PersonaRegistry} personaRegistry User persona name/title lookup
 * @property {number} maxRank Maximum rank (`textQuery ? textQuery.maxRank : 1`, or `MAX_EXPR_RANK` for expressions with positive text)
 * @property {boolean} hasSyntax Whether any syntax filter, exclusion, or boolean expression was parsed
 * @property {boolean} hasExpressions Whether a boolean expression AST is active
 * @property {boolean} invalid Whether any filter or boolean expression had an invalid value (matches nothing)
 * @property {boolean} needsParticipants Whether `char:`, `persona:`, or `from:` filters are present
 * @property {boolean} needsPersonaRegistry Whether `persona:` or `from:` filters are present
 * @property {boolean} hasPositiveSpeakers Whether positive `from:` filters scope the text query (flat mode)
 * @property {boolean} needsMessageScan Whether messages need to be inspected (text, exclusions, or participants)
 * @property {Map<number, import('../chat-search-syntax.js').CompiledExpressionTextLeaf>|null} compiledLeaves Compiled text leaves for expression ASTs
 * @property {import('../chat-search-syntax.js').CompiledExpressionTextLeaf[]} leafList Ordered list of compiled text leaves
 */

/**
 * Compiles a raw chat search string into a {@link CompiledChatSearch} object.
 * @param {string} rawQuery Raw search string
 * @param {object} [options] Compilation options
 * @param {number} [options.now] Reference epoch ms for relative date filters
 * @param {number} [options.tzOffsetMinutes=0] User timezone offset in minutes (`Date.prototype.getTimezoneOffset()`)
 * @param {import('../chat-search-syntax.js').PersonaRegistry} [options.personaRegistry] Persona name/title lookup
 * @returns {CompiledChatSearch}
 */
export function createChatSearchMatcher(rawQuery, { now = Date.now(), tzOffsetMinutes = 0, personaRegistry = EMPTY_PERSONA_REGISTRY } = {}) {
    const parsed = parseChatSearchQuery(rawQuery, { now, tzOffsetMinutes });

    if (parsed.hasExpressions) {
        const exprInfo = parsed.expression && !parsed.invalid
            ? analyzeChatSearchExpression(parsed.expression, createSearchQuery)
            : {
                compiledLeaves: new Map(),
                leafList: [],
                needsParticipants: false,
                needsPersonaRegistry: false,
                hasPositiveText: false,
                needsMessageScan: false,
            };

        return {
            parsed,
            textQuery: null,
            excludeQueries: [],
            personaRegistry: personaRegistry ?? EMPTY_PERSONA_REGISTRY,
            maxRank: exprInfo.hasPositiveText ? MAX_EXPR_RANK : 1,
            hasSyntax: true,
            hasExpressions: true,
            invalid: parsed.invalid,
            needsParticipants: exprInfo.needsParticipants,
            needsPersonaRegistry: exprInfo.needsPersonaRegistry,
            hasPositiveSpeakers: false,
            needsMessageScan: exprInfo.needsMessageScan,
            compiledLeaves: exprInfo.compiledLeaves,
            leafList: exprInfo.leafList,
        };
    }

    const textQuery = parsed.text ? createSearchQuery(parsed.text) : null;
    const excludeQueries = parsed.excludedTexts
        .map(term => createSearchQuery(term))
        .filter(Boolean);
    const needsParticipants = parsed.characters.length > 0 || parsed.personas.length > 0 || parsed.speakers.length > 0;
    const hasPositiveSpeakers = parsed.speakers.some(filter => !filter.negated);
    const needsMessageScan = Boolean(textQuery || excludeQueries.length > 0 || needsParticipants);

    return {
        parsed,
        textQuery,
        excludeQueries,
        personaRegistry: personaRegistry ?? EMPTY_PERSONA_REGISTRY,
        maxRank: textQuery ? textQuery.maxRank : 1,
        hasSyntax: parsed.hasSyntax,
        hasExpressions: false,
        invalid: parsed.invalid,
        needsParticipants,
        needsPersonaRegistry: parsed.needsPersonaRegistry,
        hasPositiveSpeakers,
        needsMessageScan,
        compiledLeaves: null,
        leafList: [],
    };
}

/**
 * Evaluates a compiled boolean expression query at the current knowledge stage (filename, summary, participants, messages).
 * @param {CompiledChatSearch} syntaxQuery Compiled expression query
 * @param {object} stage Stage data
 * @param {string} stage.fileNameLower Lowercase chat filename without extension
 * @param {{ createdMs: number, updatedMs: number, chat_items: number, tags?: string[], mainChat?: string }|null} [stage.summary=null] Chat summary
 * @param {import('../chat-search-syntax.js').ChatParticipants|null} [stage.participants=null] Chat participants
 * @param {Map<number, number>|null} [stage.textLeafRanks=null] Raw message ranks per leaf ID
 * @param {boolean} [stage.messagesScanned=false] True once messages have been scanned (or chat is empty)
 * @returns {import('../chat-search-syntax.js').ExprEvalResult}
 */
function evaluateExpressionAtStage(syntaxQuery, { fileNameLower, summary = null, participants = null, textLeafRanks = null, messagesScanned = false }) {
    if (!syntaxQuery.parsed.expression || syntaxQuery.invalid) {
        return { state: 'false', rank: 0, textRank: 0 };
    }
    return evaluateChatSearchExpression(syntaxQuery.parsed.expression, {
        fileNameLower,
        summary,
        participants,
        personaRegistry: syntaxQuery.personaRegistry,
        compiledLeaves: syntaxQuery.compiledLeaves,
        textLeafRanks,
        messagesScanned,
        rankTextFn: rankText,
    });
}

/**
 * Scales a boolean expression evaluation result to the query's `maxRank` (`0`, `1`, or `1..MAX_EXPR_RANK`).
 * @param {import('../chat-search-syntax.js').ExprEvalResult} evalResult Evaluation result
 * @param {CompiledChatSearch} syntaxQuery Compiled expression query
 * @returns {number}
 */
function scaleExpressionResultRank(evalResult, syntaxQuery) {
    if (evalResult.state !== 'true') {
        return 0;
    }
    return Math.min(syntaxQuery.maxRank, Math.max(1, evalResult.rank));
}

/**
 * Scales the positive message-text rank component of an expression evaluation result (`0` for metadata-only matches).
 * @param {import('../chat-search-syntax.js').ExprEvalResult} evalResult Evaluation result
 * @param {CompiledChatSearch} syntaxQuery Compiled expression query
 * @returns {number}
 */
function scaleExpressionTextRank(evalResult, syntaxQuery) {
    if (evalResult.state !== 'true' || !evalResult.textRank) {
        return 0;
    }
    return Math.min(syntaxQuery.maxRank, Math.max(0, evalResult.textRank));
}

/**
 * Creates a single-pass scanner that tracks participants and all text leaf ranks for a boolean expression query.
 * @param {CompiledChatSearch} syntaxQuery Compiled expression query
 * @param {boolean} collectParticipants Whether to accumulate chat participants
 */
function createExpressionMessageScanner(syntaxQuery, collectParticipants) {
    const participantAcc = collectParticipants ? createParticipantAccumulator() : null;
    /** @type {Map<number, number>} */
    const leafRanks = new Map();
    let remainingLeaves = syntaxQuery.leafList.filter(leaf => Boolean(leaf.textQuery));

    return {
        participantAcc,
        leafRanks,
        feedHeader(headerObj) {
            if (participantAcc && headerObj) {
                addHeaderParticipants(participantAcc, headerObj);
            }
        },
        feedMessage(jsonData) {
            if (!jsonData) {
                return;
            }
            if (participantAcc) {
                addMessageParticipants(participantAcc, jsonData);
            }
            if (remainingLeaves.length === 0) {
                return;
            }
            const text = String(jsonData.mes || '').toLowerCase();
            let completedAny = false;
            for (const leaf of remainingLeaves) {
                if (leaf.speakerScope && leaf.speakerScope.length > 0) {
                    const speakerOk = leaf.speakerScope.some(needle => messageMatchesSpeaker(jsonData, needle, syntaxQuery.personaRegistry));
                    if (!speakerOk) {
                        continue;
                    }
                }
                const lineRank = rankText(leaf.textQuery, text);
                const prevRank = leafRanks.get(leaf.id) ?? 0;
                if (lineRank > prevRank) {
                    leafRanks.set(leaf.id, lineRank);
                    if (lineRank >= leaf.textQuery.maxRank) {
                        completedAny = true;
                    }
                }
            }
            if (completedAny) {
                remainingLeaves = remainingLeaves.filter(leaf => (leafRanks.get(leaf.id) ?? 0) < leaf.textQuery.maxRank);
            }
        },
        isDone() {
            return !participantAcc && remainingLeaves.length === 0;
        },
    };
}

/**
 * Evaluates a compiled boolean expression query over an uncompressed chat buffer in one pass.
 * @param {Buffer} contents Full file contents
 * @param {CompiledChatSearch} syntaxQuery Compiled expression query
 * @param {string} fileNameLower Lowercase chat filename without extension
 * @param {{ createdMs: number, updatedMs: number, chat_items: number, tags?: string[], mainChat?: string }} summary Chat summary
 * @param {import('../chat-search-syntax.js').ChatParticipants|null} cachedParticipants Cached participants, if available
 * @returns {{ participants: import('../chat-search-syntax.js').ChatParticipants|null, newParticipants: boolean, filtersMatched: boolean, matchRank: number, textMatchRank: number }}
 */
function scanBufferForExpression(contents, syntaxQuery, fileNameLower, summary, cachedParticipants) {
    const lines = decodeLinePart(contents).split(/\r?\n|\r(?!\n)/);
    if (lines[lines.length - 1] === '') {
        lines.pop();
    }

    const collectParticipants = syntaxQuery.needsParticipants && !cachedParticipants;
    const scanner = createExpressionMessageScanner(syntaxQuery, collectParticipants);
    if (lines.length > 0) {
        scanner.feedHeader(tryParse(lines[0]));
    }
    for (let i = 1; i < lines.length; i++) {
        scanner.feedMessage(tryParse(lines[i]));
        if (scanner.isDone()) {
            break;
        }
    }

    const participants = cachedParticipants ?? (scanner.participantAcc ? finalizeParticipants(scanner.participantAcc) : null);
    const evalRes = evaluateExpressionAtStage(syntaxQuery, {
        fileNameLower,
        summary,
        participants,
        textLeafRanks: scanner.leafRanks,
        messagesScanned: true,
    });
    return {
        participants,
        newParticipants: Boolean(scanner.participantAcc),
        filtersMatched: evalRes.state === 'true',
        matchRank: scaleExpressionResultRank(evalRes, syntaxQuery),
        textMatchRank: scaleExpressionTextRank(evalRes, syntaxQuery),
    };
}

/**
 * Checks whether a chat filename matches all `name:` filters and avoids all `-term` exclusions.
 * @param {string} fileId Chat filename without extension
 * @param {CompiledChatSearch} syntaxQuery Compiled syntax search
 * @returns {boolean}
 */
function matchesFileNameSyntax(fileId, syntaxQuery) {
    const lowerName = String(fileId ?? '').toLowerCase();
    for (const filter of syntaxQuery.parsed.names) {
        const found = lowerName.includes(filter.value);
        if (filter.negated ? found : !found) {
            return false;
        }
    }
    for (const excludeQuery of syntaxQuery.excludeQueries) {
        if (rankText(excludeQuery, lowerName) >= excludeQuery.maxRank) {
            return false;
        }
    }
    return true;
}

/**
 * Checks whether a chat's summary timestamps, tags, branch parent, and message count satisfy `created`, `updated`, `messages`, `tag`, `has:`, `is:`, and `branch:` filters.
 * @param {{ createdMs: number, updatedMs: number, chat_items: number, tags?: string[], mainChat?: string }} summary Chat summary fields
 * @param {CompiledChatSearch} syntaxQuery Compiled syntax search
 * @returns {boolean}
 */
function matchesSummarySyntax(summary, syntaxQuery) {
    if (!matchesTagFilters(summary.tags, syntaxQuery.parsed)) {
        return false;
    }
    if (!matchesBranchFilters(summary.mainChat, syntaxQuery.parsed)) {
        return false;
    }
    for (const filter of syntaxQuery.parsed.created) {
        if (!matchesRangeFilter(summary.createdMs, filter)) {
            return false;
        }
    }
    for (const filter of syntaxQuery.parsed.updated) {
        if (!matchesRangeFilter(summary.updatedMs, filter)) {
            return false;
        }
    }
    for (const filter of syntaxQuery.parsed.messages) {
        if (!matchesRangeFilter(summary.chat_items, filter)) {
            return false;
        }
    }
    return true;
}

/**
 * Computes a fallback creation timestamp from file stats when neither header `create_date` nor first message `send_date` exists.
 * @param {fs.Stats} stats File stats
 * @returns {number}
 */
function getFallbackCreatedMs(stats) {
    return stats.birthtimeMs > 0 ? Math.min(stats.birthtimeMs, stats.mtimeMs) : stats.mtimeMs;
}

/**
 * Cached summary of a chat file, valid for as long as the file's size, inode and modification times are unchanged.
 * @typedef {object} ChatInfoCacheEntry
 * @property {number} size - File size in bytes
 * @property {number} ino - File inode
 * @property {number} mtimeMs - Modification time
 * @property {number} ctimeMs - Status change time
 * @property {number} chat_items - Number of chat items
 * @property {string} mes - The last message
 * @property {number|string} last_mes - The timestamp of the last message
 * @property {number} createdMs - Creation timestamp in epoch ms
 * @property {number} updatedMs - Last message / modification timestamp in epoch ms
 * @property {string[]} tags - Normalized chat tags from `chat_metadata.tags`
 * @property {string} mainChat - Parent chat name from `chat_metadata.main_chat`, or empty string if not a branch/checkpoint
 * @property {boolean} isEmpty - Whether the file has no messages, at most the header with the chat details
 * @property {boolean} hasLastLine - Whether the file ended with a non-empty line
 */

/** @type {Map<string, ChatInfoCacheEntry>} */
const chatInfoCache = new Map();
const CHAT_INFO_CACHE_MAX_ENTRIES = 10_000;
const CHAT_INFO_CACHE_MAX_MESSAGE_LENGTH = 32 * 1024;
const CHAT_INFO_DISK_CACHE_VERSION = 2;
const CHAT_INFO_DISK_FLUSH_DELAY_MS = 5_000;

/** @type {boolean|null} */
let chatInfoDiskCacheEnabled = null;
let chatInfoDiskCacheLoaded = false;
/** @type {Promise<void>|null} */
let chatInfoDiskLoadPromise = null;
let chatInfoDiskDirty = false;
/** @type {ReturnType<typeof setTimeout>|null} */
let chatInfoDiskFlushTimer = null;
/** @type {Promise<void>|null} */
let chatInfoDiskFlushPromise = null;
/** @type {Set<string>} Paths invalidated before initial disk hydration finished */
const chatInfoInvalidatedBeforeLoad = new Set();

/**
 * Checks whether disk caching is enabled in config (read lazily so tests can configure before use).
 * @returns {boolean}
 */
function isChatInfoDiskCacheEnabled() {
    chatInfoDiskCacheEnabled ??= !!getConfigValue('performance.useDiskCache', true, 'boolean');
    return chatInfoDiskCacheEnabled;
}

/**
 * Returns the path to the persistent chat summary cache file, or null if DATA_ROOT is unset.
 * @returns {string|null}
 */
function getChatInfoCacheFilePath() {
    if (!globalThis.DATA_ROOT) {
        return null;
    }
    return path.join(globalThis.DATA_ROOT, '_cache', 'chats', 'chat-info-cache.json');
}

/**
 * Validates the shape of a persisted {@link ChatInfoCacheEntry} loaded from disk.
 * @param {any} entry Candidate entry
 * @returns {entry is ChatInfoCacheEntry}
 */
function isValidPersistedChatInfoEntry(entry) {
    return Boolean(
        entry
        && typeof entry === 'object'
        && !Array.isArray(entry)
        && Number.isFinite(entry.size)
        && Number.isFinite(entry.ino)
        && Number.isFinite(entry.mtimeMs)
        && Number.isFinite(entry.ctimeMs)
        && Number.isInteger(entry.chat_items)
        && entry.chat_items >= 0
        && typeof entry.mes === 'string'
        && entry.mes.length <= CHAT_INFO_CACHE_MAX_MESSAGE_LENGTH
        && (typeof entry.last_mes === 'string' || Number.isFinite(entry.last_mes))
        && Number.isFinite(entry.createdMs)
        && Number.isFinite(entry.updatedMs)
        && Array.isArray(entry.tags)
        && entry.tags.every(tag => typeof tag === 'string')
        && typeof entry.mainChat === 'string'
        && typeof entry.isEmpty === 'boolean'
        && typeof entry.hasLastLine === 'boolean',
    );
}

/**
 * Marks the persistent chat summary cache as needing a debounced write to disk.
 */
function markChatInfoDiskCacheDirty() {
    if (!getChatInfoCacheFilePath() || !isChatInfoDiskCacheEnabled()) {
        return;
    }
    chatInfoDiskDirty = true;
    if (chatInfoDiskFlushTimer === null) {
        chatInfoDiskFlushTimer = setTimeout(() => {
            chatInfoDiskFlushTimer = null;
            void flushChatInfoDiskCache();
        }, CHAT_INFO_DISK_FLUSH_DELAY_MS);
        chatInfoDiskFlushTimer.unref?.();
    }
}

/**
 * Hydrates `chatInfoCache` from disk once per server run. Concurrent callers share one read.
 * @returns {Promise<void>}
 */
async function ensureChatInfoDiskCacheLoaded() {
    if (chatInfoDiskCacheLoaded) {
        return;
    }
    const cacheFilePath = getChatInfoCacheFilePath();
    if (!cacheFilePath || !isChatInfoDiskCacheEnabled()) {
        chatInfoDiskCacheLoaded = true;
        chatInfoInvalidatedBeforeLoad.clear();
        return;
    }
    if (chatInfoDiskLoadPromise) {
        return chatInfoDiskLoadPromise;
    }

    chatInfoDiskLoadPromise = (async () => {
        try {
            const raw = await fs.promises.readFile(cacheFilePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed?.version !== CHAT_INFO_DISK_CACHE_VERSION || !Array.isArray(parsed.entries)) {
                return;
            }
            const startIndex = Math.max(0, parsed.entries.length - CHAT_INFO_CACHE_MAX_ENTRIES);
            for (let i = startIndex; i < parsed.entries.length; i++) {
                const pair = parsed.entries[i];
                if (!Array.isArray(pair) || pair.length !== 2) {
                    continue;
                }
                const [filePath, entry] = pair;
                if (typeof filePath !== 'string' || !filePath) {
                    continue;
                }
                if (chatInfoCache.has(filePath) || chatInfoInvalidatedBeforeLoad.has(filePath)) {
                    continue;
                }
                if (!isValidPersistedChatInfoEntry(entry)) {
                    continue;
                }
                chatInfoCache.set(filePath, entry);
            }
            while (chatInfoCache.size > CHAT_INFO_CACHE_MAX_ENTRIES) {
                chatInfoCache.delete(chatInfoCache.keys().next().value);
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                console.warn('Could not load chat info disk cache, starting fresh:', error?.message ?? error);
            }
        } finally {
            chatInfoDiskCacheLoaded = true;
            chatInfoDiskLoadPromise = null;
            chatInfoInvalidatedBeforeLoad.clear();
        }
    })();

    return chatInfoDiskLoadPromise;
}

/**
 * Eagerly initializes the persistent chat summary cache on server startup.
 * @returns {Promise<void>}
 */
export async function initChatInfoDiskCache() {
    await ensureChatInfoDiskCacheLoaded();
}

/**
 * Flushes pending chat summary cache updates atomically to disk.
 * @returns {Promise<void>}
 */
export async function flushChatInfoDiskCache() {
    if (chatInfoDiskFlushTimer !== null) {
        clearTimeout(chatInfoDiskFlushTimer);
        chatInfoDiskFlushTimer = null;
    }
    const cacheFilePath = getChatInfoCacheFilePath();
    if (!chatInfoDiskDirty || !cacheFilePath || !isChatInfoDiskCacheEnabled()) {
        if (!cacheFilePath) {
            chatInfoDiskDirty = false;
        }
        return;
    }
    if (chatInfoDiskFlushPromise) {
        await chatInfoDiskFlushPromise;
        if (!chatInfoDiskDirty) {
            return;
        }
    }

    const doFlush = async () => {
        while (chatInfoDiskDirty) {
            chatInfoDiskDirty = false;
            const payload = JSON.stringify({
                version: CHAT_INFO_DISK_CACHE_VERSION,
                entries: [...chatInfoCache.entries()],
            });
            try {
                await fs.promises.mkdir(path.dirname(cacheFilePath), { recursive: true });
                await writeFileAtomic(cacheFilePath, payload, 'utf8');
            } catch (error) {
                console.warn('Could not write chat info disk cache:', error?.message ?? error);
                break;
            }
        }
    };

    chatInfoDiskFlushPromise = doFlush().finally(() => {
        chatInfoDiskFlushPromise = null;
    });
    return chatInfoDiskFlushPromise;
}

/**
 * Synchronously flushes pending chat summary cache updates on process exit.
 */
function flushChatInfoDiskCacheSync() {
    if (chatInfoDiskFlushTimer !== null) {
        clearTimeout(chatInfoDiskFlushTimer);
        chatInfoDiskFlushTimer = null;
    }
    const cacheFilePath = getChatInfoCacheFilePath();
    if (!chatInfoDiskDirty || !cacheFilePath || !isChatInfoDiskCacheEnabled()) {
        if (!cacheFilePath) {
            chatInfoDiskDirty = false;
        }
        return;
    }
    chatInfoDiskDirty = false;
    try {
        const payload = JSON.stringify({
            version: CHAT_INFO_DISK_CACHE_VERSION,
            entries: [...chatInfoCache.entries()],
        });
        fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
        writeFileAtomicSync(cacheFilePath, payload, 'utf8');
    } catch (error) {
        console.warn('Could not write chat info disk cache on exit:', error?.message ?? error);
    }
}

/**
 * Flushes and cleans up the chat summary disk cache during graceful server shutdown.
 * @returns {Promise<void>}
 */
export async function disposeChatInfoDiskCache() {
    await flushChatInfoDiskCache();
}

/**
 * Resets in-memory and disk-loader cache state for unit tests.
 * @param {object} [options] Options
 * @param {boolean} [options.clearMemory=true] Whether to clear `chatInfoCache`
 * @param {boolean} [options.resetDiskState=true] Whether to reset disk hydration & config flags
 */
export function resetChatInfoCacheForTesting({ clearMemory = true, resetDiskState = true } = {}) {
    if (chatInfoDiskFlushTimer !== null) {
        clearTimeout(chatInfoDiskFlushTimer);
        chatInfoDiskFlushTimer = null;
    }
    if (clearMemory) {
        chatInfoCache.clear();
    }
    if (resetDiskState) {
        chatInfoDiskCacheEnabled = null;
        chatInfoDiskCacheLoaded = false;
        chatInfoDiskLoadPromise = null;
        chatInfoDiskDirty = false;
        chatInfoInvalidatedBeforeLoad.clear();
    }
}

/**
 * Cached participants extracted from a chat file, valid while size/inode/mtime/ctime are unchanged.
 * @typedef {object} ChatParticipantCacheEntry
 * @property {number} size
 * @property {number} ino
 * @property {number} mtimeMs
 * @property {number} ctimeMs
 * @property {import('../chat-search-syntax.js').ChatParticipants} participants
 */

/** @type {Map<string, ChatParticipantCacheEntry>} */
const chatParticipantCache = new Map();
const CHAT_PARTICIPANT_CACHE_MAX_ENTRIES = 10_000;

/**
 * Gets cached chat participants if the file hasn't changed since they were extracted.
 * @param {string} pathToFile Path to the chat file
 * @param {fs.Stats} stats Current file stats
 * @returns {import('../chat-search-syntax.js').ChatParticipants|null}
 */
function getCachedParticipants(pathToFile, stats) {
    const entry = chatParticipantCache.get(pathToFile);
    if (!entry) {
        return null;
    }
    if (entry.size !== stats.size || entry.ino !== stats.ino || entry.mtimeMs !== stats.mtimeMs || entry.ctimeMs !== stats.ctimeMs) {
        chatParticipantCache.delete(pathToFile);
        return null;
    }
    chatParticipantCache.delete(pathToFile);
    chatParticipantCache.set(pathToFile, entry);
    return entry.participants;
}

/**
 * Stores extracted chat participants in the LRU cache.
 * @param {string} pathToFile Path to the chat file
 * @param {fs.Stats} stats File stats
 * @param {import('../chat-search-syntax.js').ChatParticipants} participants Extracted participants
 */
function setCachedParticipants(pathToFile, stats, participants) {
    chatParticipantCache.delete(pathToFile);
    chatParticipantCache.set(pathToFile, {
        size: stats.size,
        ino: stats.ino,
        mtimeMs: stats.mtimeMs,
        ctimeMs: stats.ctimeMs,
        participants,
    });
    while (chatParticipantCache.size > CHAT_PARTICIPANT_CACHE_MAX_ENTRIES) {
        chatParticipantCache.delete(chatParticipantCache.keys().next().value);
    }
}

/**
 * Gets the cached summary of a chat file if the file hasn't changed since it was cached.
 * @param {string} pathToFile Path to the chat file
 * @param {fs.Stats} stats Current file stats
 * @returns {ChatInfoCacheEntry|null}
 */
function getCachedChatInfo(pathToFile, stats) {
    const entry = chatInfoCache.get(pathToFile);
    if (!entry) {
        return null;
    }
    if (entry.size !== stats.size || entry.ino !== stats.ino || entry.mtimeMs !== stats.mtimeMs || entry.ctimeMs !== stats.ctimeMs) {
        chatInfoCache.delete(pathToFile);
        markChatInfoDiskCacheDirty();
        return null;
    }
    // Refresh the entry's position for least-recently-used eviction
    chatInfoCache.delete(pathToFile);
    chatInfoCache.set(pathToFile, entry);
    return entry;
}

/**
 * Stores the summary of a chat file in the cache.
 * @param {string} pathToFile Path to the chat file
 * @param {ChatInfoCacheEntry} entry Summary to store
 */
function setCachedChatInfo(pathToFile, entry) {
    const hadPrevious = chatInfoCache.delete(pathToFile);
    if (typeof entry.mes === 'string' && entry.mes.length > CHAT_INFO_CACHE_MAX_MESSAGE_LENGTH) {
        if (hadPrevious) {
            markChatInfoDiskCacheDirty();
        }
        return;
    }
    chatInfoCache.set(pathToFile, entry);
    while (chatInfoCache.size > CHAT_INFO_CACHE_MAX_ENTRIES) {
        chatInfoCache.delete(chatInfoCache.keys().next().value);
    }
    markChatInfoDiskCacheDirty();
}

/** Matches a "mes" key and the first character of its value in a raw JSON line */
const MES_KEY_REGEX = /"mes"\s*:\s*./g;

/**
 * Checks whether a lowercase search fragment can be looked up in a raw JSON line without parsing it.
 * Such a fragment is printable ASCII without characters that JSON may escape, so if a message contains it,
 * the raw line contains it too (unless the line uses \u escapes, which is checked separately).
 * @param {string} fragment Search fragment
 * @returns {boolean}
 */
function isRawSearchable(fragment) {
    return /^[\x20-\x7E]+$/.test(fragment) && !/["\\/]/.test(fragment);
}

/** Maximum size of a chat file that is read into memory at once */
const CHAT_READ_AT_ONCE_MAX_SIZE = 32 * 1024 * 1024;

/** Size of the start of a large chat file that is searched before reading the rest */
const CHAT_SEARCH_HEAD_SIZE = 256 * 1024;

/** Maximum number of chat files read into memory at the same time, to bound memory use */
const CHAT_READ_AT_ONCE_CONCURRENCY = 4;

let activeChatFileReads = 0;
/** @type {(() => void)[]} */
const queuedChatFileReads = [];

/**
 * Reads a whole chat file, limiting how many files are held in memory at once.
 * @param {string} pathToFile Path to the chat file
 * @param {number} expectedSize Size of the file when it was checked
 * @param {AbortSignal} [signal] Abort signal
 * @param {(head: Buffer) => boolean} [checkHead] Called with the start of a large file before the rest is read.
 * If it returns true, the rest isn't read and null is returned.
 * @returns {Promise<Buffer|null>} File contents. If the file has changed in size, they are a different length than expected.
 */
async function readChatFile(pathToFile, expectedSize, signal, checkHead) {
    if (activeChatFileReads >= CHAT_READ_AT_ONCE_CONCURRENCY) {
        // The slot is handed over by the read that finishes
        await new Promise(resolve => queuedChatFileReads.push(resolve));
    } else {
        activeChatFileReads++;
    }
    try {
        signal?.throwIfAborted();
        const handle = await fs.promises.open(pathToFile, 'r');
        try {
            // Reading one more byte than expected shows whether the file has grown
            const buffer = Buffer.allocUnsafe(expectedSize + 1);
            let length = 0;
            const readUntil = async (/** @type {number} */ end) => {
                while (length < end) {
                    signal?.throwIfAborted();
                    const { bytesRead } = await handle.read(buffer, length, end - length, length);
                    if (bytesRead === 0) {
                        break;
                    }
                    length += bytesRead;
                }
            };
            if (checkHead && expectedSize > CHAT_SEARCH_HEAD_SIZE) {
                await readUntil(CHAT_SEARCH_HEAD_SIZE);
                if (checkHead(buffer.subarray(0, length))) {
                    return null;
                }
            }
            await readUntil(buffer.length);
            return buffer.subarray(0, length);
        } finally {
            await handle.close();
        }
    } finally {
        const next = queuedChatFileReads.shift();
        if (next) {
            next();
        } else {
            activeChatFileReads--;
        }
    }
}

/**
 * Decodes a part of a chat file that starts at a line boundary the way readline does: with a streaming
 * decoder that is never flushed, so an incomplete character at the end is dropped.
 * @param {Buffer} bytes Bytes to decode
 * @returns {string}
 */
function decodeLinePart(bytes) {
    return new StringDecoder('utf8').write(bytes);
}

/**
 * Finds the line count and the first, second and last lines of chat file contents, exactly like reading
 * the file with readline and crlfDelay: Infinity, where "\n", "\r\n" and a lone "\r" end a line
 * and a trailing empty line isn't counted.
 * @param {Buffer} contents File contents
 * @returns {{ lineCount: number, firstLine: string|undefined, secondLine: string|undefined, lastLine: string|undefined }}
 */
function getLineSummary(contents) {
    const lastLineEndAt = (/** @type {number} */ end) => end < 0 ? -1 : Math.max(contents.lastIndexOf(LF, end), contents.lastIndexOf(CR, end));
    // Decodes the line that ends with the line ending at the given position. Decoding the line ending too
    // makes the decoder handle an incomplete character before it like readline does.
    const decodeLineEndingAt = (/** @type {number} */ start, /** @type {number} */ end) => decodeLinePart(contents.subarray(start, end + 1)).slice(0, -1);

    let lineEndings = 0;
    for (let i = contents.indexOf(LF); i !== -1; i = contents.indexOf(LF, i + 1)) {
        lineEndings++;
    }
    for (let i = contents.indexOf(CR); i !== -1; i = contents.indexOf(CR, i + 1)) {
        if (contents[i + 1] !== LF) {
            lineEndings++;
        }
    }

    const firstLineEnd = Math.min(...[contents.indexOf(LF), contents.indexOf(CR)].filter(i => i !== -1));
    const lastLineEnd = lastLineEndAt(contents.length - 1);
    // Text after the last line ending, if any
    const trailing = decodeLinePart(contents.subarray(lastLineEnd + 1));

    if (lastLineEnd === -1) {
        return trailing
            ? { lineCount: 1, firstLine: trailing, secondLine: undefined, lastLine: trailing }
            : { lineCount: 0, firstLine: undefined, secondLine: undefined, lastLine: undefined };
    }

    const firstLine = decodeLineEndingAt(0, firstLineEnd);
    const lineCount = trailing ? lineEndings + 1 : lineEndings;
    const lastLine = trailing
        ? trailing
        : (() => {
            const lastLineEndStart = contents[lastLineEnd] === LF && lastLineEnd > 0 && contents[lastLineEnd - 1] === CR ? lastLineEnd - 1 : lastLineEnd;
            const previousLineEnd = lastLineEndAt(lastLineEndStart - 1);
            return decodeLineEndingAt(previousLineEnd + 1, lastLineEndStart);
        })();

    let secondLine;
    if (lineCount === 2) {
        secondLine = lastLine;
    } else if (lineCount > 2) {
        const secondLineStart = contents[firstLineEnd] === CR && contents[firstLineEnd + 1] === LF
            ? firstLineEnd + 2
            : firstLineEnd + 1;
        const secondLineEnds = [contents.indexOf(LF, secondLineStart), contents.indexOf(CR, secondLineStart)].filter(i => i !== -1);
        secondLine = secondLineEnds.length > 0
            ? decodeLineEndingAt(secondLineStart, Math.min(...secondLineEnds))
            : decodeLinePart(contents.subarray(secondLineStart));
    }

    return { lineCount, firstLine, secondLine, lastLine };
}

/**
 * Creates the summary of a chat file from its lines.
 * @param {string} pathToFile Path to the chat file
 * @param {fs.Stats} stats File stats
 * @param {number} lineCount Number of lines
 * @param {string|undefined} lastLine The last line
 * @param {string|undefined} [firstLine] The header line
 * @param {string|undefined} [secondLine] The first message line
 * @returns {ChatInfoCacheEntry}
 */
function createChatSummary(pathToFile, stats, lineCount, lastLine, firstLine = undefined, secondLine = undefined) {
    const headerData = firstLine ? tryParse(firstLine) : null;
    const firstMessageData = secondLine ? tryParse(secondLine) : null;
    const createdMs = parseChatTimestampMs(headerData?.create_date)
        ?? parseChatTimestampMs(firstMessageData?.send_date)
        ?? getFallbackCreatedMs(stats);

    /** @type {ChatInfoCacheEntry} */
    const summary = {
        size: stats.size,
        ino: stats.ino,
        mtimeMs: stats.mtimeMs,
        ctimeMs: stats.ctimeMs,
        chat_items: 0,
        mes: '[The chat is empty]',
        last_mes: stats.mtimeMs,
        createdMs,
        updatedMs: stats.mtimeMs,
        tags: normalizeChatTags(headerData?.chat_metadata?.tags),
        mainChat: typeof headerData?.chat_metadata?.main_chat === 'string' ? headerData.chat_metadata.main_chat.trim() : '',
        isEmpty: true,
        hasLastLine: !!lastLine,
    };

    if (lastLine) {
        const jsonData = tryParse(lastLine);
        if (jsonData && (jsonData.name || jsonData.character_name || jsonData.chat_metadata)) {
            summary.chat_items = (lineCount - 1);
            // A single line is the header, unless it is a message from a file without one
            summary.isEmpty = lineCount === 1 && jsonData.mes === undefined;
            summary.mes = summary.isEmpty ? summary.mes : (jsonData.mes || '[The message is empty]');
            summary.last_mes = jsonData.send_date || new Date(Math.round(stats.mtimeMs)).toISOString();
            summary.updatedMs = parseChatTimestampMs(jsonData.send_date) ?? stats.mtimeMs;
        } else {
            // The last line is unparseable or lacks known fields (e.g. a truncated write or an external edit).
            // Resolve a degraded preview from the stat data instead of hiding an otherwise intact chat
            // from the chat list, search and recents.
            console.warn('Found an invalid or corrupted last line in a chat file:', pathToFile);
            // Exclude both the metadata line and the unreadable trailing line.
            summary.chat_items = Math.max(lineCount - 2, 0);
            summary.isEmpty = false;
            summary.mes = '[The message is empty]';
        }
    }
    // Otherwise the file was truncated after the stat reported a non-zero size; treat it like an empty chat

    return summary;
}

const MES_KEY = Buffer.from('"mes"');
const LF = 0x0A;
const CR = 0x0D;
const QUOTE = 0x22;
const COLON = 0x3A;
const BACKSLASH = 0x5C;

/** Non-ASCII characters that become ASCII when lowercased, U+0130 (İ) and U+212A (Kelvin sign), as UTF-8 read as Latin-1 */
const LOWERCASE_TO_ASCII_LATIN1 = ['\u00C4\u00B0', '\u00E2\u0084\u00AA'];

/**
 * A "mes" key found in raw chat file contents.
 * @typedef {object} MessageKey
 * @property {number} keyStart - Position of the key
 * @property {number} valueStart - Start of the string value after its opening quote, or -1 if the key isn't written as "mes":"..."
 * @property {number} valueEnd - Position of the value's closing quote, or -1 like valueStart
 */

/**
 * Finds the "mes" keys and their string values in raw chat file contents.
 * Values whose closing quote can't be found are skipped, since they can't be part of a valid line.
 * @param {Buffer} contents Raw file contents
 * @yields {MessageKey}
 */
function* findMessageKeys(contents) {
    for (let at = contents.indexOf(MES_KEY); at !== -1; at = contents.indexOf(MES_KEY, at + 1)) {
        if (contents[at + 5] !== COLON || contents[at + 6] !== QUOTE) {
            yield { keyStart: at, valueStart: -1, valueEnd: -1 };
            continue;
        }

        // Find the closing quote of the value: one that isn't escaped by an odd number of backslashes
        const valueStart = at + 7;
        let valueEnd = contents.indexOf(QUOTE, valueStart);
        while (valueEnd !== -1) {
            let backslashes = 0;
            for (let i = valueEnd - 1; i >= valueStart && contents[i] === BACKSLASH; i--) {
                backslashes++;
            }
            if (backslashes % 2 === 0) {
                break;
            }
            valueEnd = contents.indexOf(QUOTE, valueEnd + 1);
        }
        if (valueEnd !== -1) {
            yield { keyStart: at, valueStart, valueEnd };
        }
    }
}

/**
 * Decodes a JSON string value in raw chat file contents exactly like parsing its line would.
 * @param {Buffer} contents Raw file contents
 * @param {number} valueStart Start of the value, after its opening quote
 * @param {number} valueEnd Position of the value's closing quote
 * @returns {string|null} The value, or null if it isn't a valid string (so its line can't be valid either)
 */
function decodeStringValue(contents, valueStart, valueEnd) {
    // The value starts and ends next to an ASCII quote, so it decodes like it does as part of its line
    const decodedValue = decodeLinePart(contents.subarray(valueStart, valueEnd + 1)).slice(0, -1);
    if (!decodedValue.includes('\\')) {
        return decodedValue;
    }
    try {
        return JSON.parse(`"${decodedValue}"`);
    } catch {
        return null;
    }
}

/**
 * Checks whether a JSON string value in raw chat file contents may contain one of the search fragments,
 * returning its lowercased decoded value when it does (or `true` when `decodeOnHit` is false and the
 * raw ASCII check succeeded without decoding). Returns `null` if the value can't contain any fragment.
 * The contents must not contain \u escapes.
 * @param {Buffer} contents Raw file contents
 * @param {number} valueStart Start of the value, after its opening quote
 * @param {number} valueEnd Position of the value's closing quote
 * @param {string[]} fragments Lowercase search fragments
 * @param {boolean} isRawQuery Whether all fragments pass {@link isRawSearchable}
 * @param {boolean} decodeOnHit Whether to return the decoded lowercase value on a raw hit
 * @returns {string|boolean|null}
 */
function matchRawValue(contents, valueStart, valueEnd, fragments, isRawQuery, decodeOnHit) {
    if (isRawQuery) {
        // Latin-1 maps each byte to one character and lowercasing it only changes ASCII letters into ASCII,
        // so this is an ASCII case-insensitive search over the raw bytes. Escape sequences can only cause
        // false hits, since the fragments contain no characters that JSON escapes.
        const rawValue = contents.toString('latin1', valueStart, valueEnd);
        if (!LOWERCASE_TO_ASCII_LATIN1.some(sequence => rawValue.includes(sequence))) {
            const lowerRawValue = rawValue.toLowerCase();
            if (!fragments.some(fragment => lowerRawValue.includes(fragment))) {
                return null;
            }
            if (!decodeOnHit) {
                return true;
            }
        }
    }

    const value = decodeStringValue(contents, valueStart, valueEnd);
    if (value === null) {
        return null;
    }
    const lowerValue = value.toLowerCase();
    return fragments.some(fragment => lowerValue.includes(fragment)) ? lowerValue : null;
}

/**
 * Searches the messages in raw chat file contents for text query fragments, giving the same result
 * as parsing every line, but only decoding the message texts (not swipes, reasoning or other data).
 * A line is only parsed to confirm a hit, so text in other fields can't cause a false match.
 * A match is always confirmed by parsing, so a found match is certain. Not finding one is only certain
 * if every message is written in a way that is found here, which is checked at the end.
 * @param {Buffer} contents Raw file contents, or the start of them if `isPartial` is set
 * @param {ChatTextQuery} query Text query with at least one fragment
 * @param {boolean} [isPartial=false] Whether the contents are only the start of the file
 * @param {number} [minRank=1] Minimum rank of interest; lower-ranked messages are skipped
 * @returns {number|null} Rank of the chat (0 if it doesn't reach `minRank`), or null if that can't be determined this way
 */
function searchChatContents(contents, query, isPartial = false, minRank = 1) {
    const { rankMessage, maxRank } = query;
    const fragments = rankMessage ? [getLongestFragment(query)] : query.fragments;
    let rank = 0;
    let remainingFragments = fragments;
    let hasIrregularKeys = false;
    let lastParsedLineStart = -1;
    const isRawQuery = fragments.every(isRawSearchable);

    for (const { keyStart, valueStart, valueEnd } of findMessageKeys(contents)) {
        // Values of "mes" keys written any other way than "mes":"..." aren't searched here
        if (valueStart === -1) {
            hasIrregularKeys = true;
            continue;
        }

        const candidate = matchRawValue(contents, valueStart, valueEnd, remainingFragments, isRawQuery, Boolean(rankMessage));
        if (candidate === null) {
            continue;
        }

        // Skip parsing the full JSON line (including swipes/extra) unless this message text can beat the best rank so far
        if (rankMessage && rankMessage(/** @type {string} */ (candidate)) <= Math.max(rank, minRank - 1)) {
            continue;
        }

        // Confirm the hit by parsing the line, which could also be nested data or an invalid line
        const lineStart = Math.max(contents.lastIndexOf(LF, keyStart), contents.lastIndexOf(CR, keyStart)) + 1;
        // The header line is never matched, and a line is only parsed once
        if (lineStart === 0 || lineStart === lastParsedLineStart) {
            continue;
        }
        lastParsedLineStart = lineStart;
        const lineEnds = [contents.indexOf(LF, valueEnd), contents.indexOf(CR, valueEnd)].filter(i => i !== -1);
        // The end of the line may not have been read yet
        if (isPartial && lineEnds.length === 0) {
            continue;
        }
        const line = lineEnds.length > 0
            ? decodeLinePart(contents.subarray(lineStart, Math.min(...lineEnds) + 1)).slice(0, -1)
            : decodeLinePart(contents.subarray(lineStart));
        const jsonData = tryParse(line);
        if (jsonData) {
            const text = String(jsonData.mes || '').toLowerCase();
            if (rankMessage) {
                const lineRank = rankMessage(text);
                if (lineRank >= minRank && lineRank > rank) {
                    rank = lineRank;
                    if (rank >= maxRank) {
                        return rank;
                    }
                }
                continue;
            }
            remainingFragments = remainingFragments.filter(fragment => !text.includes(fragment));
            if (remainingFragments.length === 0) {
                return maxRank;
            }
        }
    }

    // A message, or one with a higher rank, could be in the rest of the file, in an irregular key, or in a value
    // with \u escapes (which the raw search can miss, as can escaped keys)
    if (isPartial || hasIrregularKeys || contents.includes('\\u')) {
        return null;
    }
    return rank;
}

/**
 * The lowercase message texts of a chat file, used to search it without reading the file.
 * @typedef {object} ChatSearchIndexEntry
 * @property {number} size - File size in bytes
 * @property {number} ino - File inode
 * @property {number} mtimeMs - Modification time
 * @property {number} ctimeMs - Status change time
 * @property {Buffer} text - Lowercase message texts as UTF-8, separated by null characters
 * @property {boolean} isExact - Whether the text has exactly the messages that a line-by-line search checks.
 * Otherwise it may also have other texts, so a hit has to be confirmed by searching the file.
 * @property {number} lastUsed - When the entry was last used
 */

/** @type {number|null} */
let chatSearchIndexCapacity = null;

/**
 * Gets the maximum memory used by the chat search index, in bytes. Read on first use, so that
 * importing this module doesn't need the config value.
 * @returns {number}
 */
function getSearchIndexCapacity() {
    chatSearchIndexCapacity ??= bytes.parse(getConfigValue('performance.chatSearchIndexCapacity', '100mb')) ?? 0;
    return chatSearchIndexCapacity;
}

/** Separates the messages in the text of an index entry, as messages can have several lines */
const MESSAGE_SEPARATOR = '\0';

/** Estimated memory used by an index entry besides its text */
const CHAT_SEARCH_INDEX_ENTRY_OVERHEAD = 200;

/** Index entries used more recently than this aren't evicted to make room for others, which would otherwise happen on every search once the index is full */
const CHAT_SEARCH_INDEX_MIN_AGE_TO_EVICT = 60_000;

/** @type {Map<string, ChatSearchIndexEntry>} In least recently used order */
const chatSearchIndex = new Map();
let chatSearchIndexSize = 0;
/** Smallest entry size within capacity that didn't fit since the last entry was removed */
let minFailedIndexEntrySize = Infinity;

/**
 * Gets the memory used by an index entry.
 * @param {ChatSearchIndexEntry} entry Index entry
 * @returns {number}
 */
function getSearchIndexEntrySize(entry) {
    return entry.text.length + CHAT_SEARCH_INDEX_ENTRY_OVERHEAD;
}

/**
 * Removes an entry from the chat search index.
 * @param {string} pathToFile Path to the chat file
 */
function deleteSearchIndexEntry(pathToFile) {
    const entry = chatSearchIndex.get(pathToFile);
    if (entry) {
        chatSearchIndex.delete(pathToFile);
        chatSearchIndexSize -= getSearchIndexEntrySize(entry);
        minFailedIndexEntrySize = Infinity;
    }
}

/**
 * Moves cached summary, participant, and search index entries for a renamed chat file
 * so subsequent chat history opens and searches don't have to re-read the file from disk.
 * @param {string} oldPath Previous file path
 * @param {string} newPath New file path
 * @param {fs.Stats|null} newStats Current stats of the renamed file
 */
function moveChatCache(oldPath, newPath, newStats) {
    if (!newStats) {
        invalidateChatCache(oldPath);
        invalidateChatCache(newPath);
        return;
    }

    if (!chatInfoDiskCacheLoaded) {
        chatInfoInvalidatedBeforeLoad.add(oldPath);
    }
    const infoEntry = chatInfoCache.get(oldPath);
    const removedOld = chatInfoCache.delete(oldPath);
    if (infoEntry) {
        setCachedChatInfo(newPath, {
            ...infoEntry,
            size: newStats.size,
            ino: newStats.ino,
            mtimeMs: newStats.mtimeMs,
            ctimeMs: newStats.ctimeMs,
        });
    } else {
        const removedNew = chatInfoCache.delete(newPath);
        if (removedOld || removedNew) {
            markChatInfoDiskCacheDirty();
        }
    }

    const participantEntry = chatParticipantCache.get(oldPath);
    chatParticipantCache.delete(oldPath);
    if (participantEntry) {
        setCachedParticipants(newPath, newStats, participantEntry.participants);
    } else {
        chatParticipantCache.delete(newPath);
    }

    const searchEntry = chatSearchIndex.get(oldPath);
    if (searchEntry) {
        chatSearchIndex.delete(oldPath);
        deleteSearchIndexEntry(newPath);
        searchEntry.size = newStats.size;
        searchEntry.ino = newStats.ino;
        searchEntry.mtimeMs = newStats.mtimeMs;
        searchEntry.ctimeMs = newStats.ctimeMs;
        searchEntry.lastUsed = Date.now();
        chatSearchIndex.set(newPath, searchEntry);
    } else {
        deleteSearchIndexEntry(newPath);
    }
}

/**
 * Removes a chat file from the summary cache, participant cache, and search index.
 * @param {string} pathToFile Path to the chat file
 */
export function invalidateChatCache(pathToFile) {
    if (!chatInfoDiskCacheLoaded) {
        chatInfoInvalidatedBeforeLoad.add(pathToFile);
    }
    if (chatInfoCache.delete(pathToFile)) {
        markChatInfoDiskCacheDirty();
    }
    chatParticipantCache.delete(pathToFile);
    deleteSearchIndexEntry(pathToFile);
}

/**
 * Gets the index entry of a chat file if the file hasn't changed since it was indexed.
 * @param {string} pathToFile Path to the chat file
 * @param {fs.Stats} stats Current file stats
 * @returns {ChatSearchIndexEntry|null}
 */
function getSearchIndexEntry(pathToFile, stats) {
    const entry = chatSearchIndex.get(pathToFile);
    if (!entry) {
        return null;
    }
    if (entry.size !== stats.size || entry.ino !== stats.ino || entry.mtimeMs !== stats.mtimeMs || entry.ctimeMs !== stats.ctimeMs) {
        deleteSearchIndexEntry(pathToFile);
        return null;
    }
    // Move the entry to the end of the least recently used order
    entry.lastUsed = Date.now();
    chatSearchIndex.delete(pathToFile);
    chatSearchIndex.set(pathToFile, entry);
    return entry;
}

/**
 * Checks whether an index entry may be evicted to make room for another one.
 * @param {string} pathToFile Path to the chat file of the entry
 * @param {ChatSearchIndexEntry} entry Index entry
 * @param {Set<string>} protectedFiles Files whose entries must be kept, usually those of the current search.
 * Evicting them for other files of the same search would make every search rebuild entries once the index is full.
 * @param {number} now Current time
 * @returns {boolean}
 */
function isSearchIndexEntryEvictable(pathToFile, entry, protectedFiles, now) {
    return !protectedFiles.has(pathToFile) && now - entry.lastUsed >= CHAT_SEARCH_INDEX_MIN_AGE_TO_EVICT;
}

/**
 * Makes room in the chat search index for a new entry by evicting old entries, if possible.
 * Nothing is evicted if there can't be enough room.
 * @param {number} size Memory the entry needs
 * @param {Set<string>} protectedFiles Files whose entries must be kept
 * @returns {boolean} Whether there is room for the entry
 */
function makeSearchIndexRoom(size, protectedFiles) {
    if (size > getSearchIndexCapacity()) {
        return false;
    }
    const needed = chatSearchIndexSize + size - getSearchIndexCapacity();
    if (needed <= 0) {
        return true;
    }
    const now = Date.now();
    const evicted = [];
    let freed = 0;
    for (const [pathToFile, entry] of chatSearchIndex) {
        if (isSearchIndexEntryEvictable(pathToFile, entry, protectedFiles, now)) {
            evicted.push(pathToFile);
            freed += getSearchIndexEntrySize(entry);
            if (freed >= needed) {
                evicted.forEach(deleteSearchIndexEntry);
                return true;
            }
        }
    }
    return false;
}

/**
 * Checks whether it's worth indexing another file.
 * @param {Set<string>} protectedFiles Files whose entries must be kept
 * @param {number} [fileSize=0] Size of the file in bytes
 * @returns {boolean}
 */
function hasSearchIndexRoom(protectedFiles, fileSize = 0) {
    const capacity = getSearchIndexCapacity();
    if (capacity <= 0) {
        return false;
    }
    const free = capacity - chatSearchIndexSize;
    if (minFailedIndexEntrySize === Infinity && free > CHAT_SEARCH_INDEX_ENTRY_OVERHEAD) {
        return true;
    }
    const estimated = fileSize > 0 ? fileSize + CHAT_SEARCH_INDEX_ENTRY_OVERHEAD : CHAT_SEARCH_INDEX_ENTRY_OVERHEAD;
    const needed = minFailedIndexEntrySize < Infinity ? Math.min(minFailedIndexEntrySize, estimated) : estimated;
    if (needed > capacity) {
        return false;
    }
    let available = free;
    if (available >= needed) {
        return true;
    }
    const now = Date.now();
    for (const [pathToFile, entry] of chatSearchIndex) {
        if (isSearchIndexEntryEvictable(pathToFile, entry, protectedFiles, now)) {
            available += getSearchIndexEntrySize(entry);
            if (available >= needed) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Creates the search index entry of a chat file and adds it to the index if there is room.
 * @param {string} pathToFile Path to the chat file
 * @param {fs.Stats} stats File stats
 * @param {Buffer} contents File contents
 * @param {Set<string>} protectedFiles Files whose entries must be kept
 * @returns {ChatSearchIndexEntry|null} The entry, or null if the file can't be indexed
 */
function indexChatFile(pathToFile, stats, contents, protectedFiles) {
    /** @type {string[]|null} */
    let texts = null;
    let isExact = false;

    // Usually only the message values need to be decoded, but they can include values from nested data,
    // the header line or invalid lines. Escaped or irregular keys could be missed, so such files are parsed instead.
    if (!contents.includes('\\u')) {
        texts = [];
        for (const { valueStart, valueEnd } of findMessageKeys(contents)) {
            if (valueStart === -1) {
                texts = null;
                break;
            }
            const value = decodeStringValue(contents, valueStart, valueEnd);
            if (value !== null) {
                texts.push(value.toLowerCase());
            }
        }
    }

    if (!texts) {
        // Split the lines like readline does, which skips a trailing empty line. The header line is never matched.
        const lines = decodeLinePart(contents).split(/\r?\n|\r(?!\n)/);
        if (lines[lines.length - 1] === '') {
            lines.pop();
        }
        texts = [];
        for (const line of lines.slice(1)) {
            const jsonData = tryParse(line);
            if (jsonData) {
                texts.push(String(jsonData.mes || '').toLowerCase());
            }
        }
        isExact = true;
    }

    const joinedText = texts.map(text => text.replaceAll(MESSAGE_SEPARATOR, ' ')).join(MESSAGE_SEPARATOR);
    // Lone surrogates would be replaced in UTF-8, which could cause false matches
    if (!joinedText.isWellFormed()) {
        return null;
    }
    // Copy small texts out of the shared buffer pool so that they don't keep a larger pool slab in memory
    const encodedText = Buffer.from(joinedText, 'utf8');
    const text = Buffer.allocUnsafeSlow(encodedText.length);
    encodedText.copy(text);

    /** @type {ChatSearchIndexEntry} */
    const entry = { size: stats.size, ino: stats.ino, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, text, isExact, lastUsed: Date.now() };
    const entrySize = getSearchIndexEntrySize(entry);
    deleteSearchIndexEntry(pathToFile);
    if (makeSearchIndexRoom(entrySize, protectedFiles)) {
        chatSearchIndex.set(pathToFile, entry);
        chatSearchIndexSize += entrySize;
    } else if (entrySize <= getSearchIndexCapacity()) {
        minFailedIndexEntrySize = Math.min(minFailedIndexEntrySize, entrySize);
    }
    return entry;
}

/**
 * Searches a search index entry for a text query.
 * @param {ChatSearchIndexEntry} entry Index entry
 * @param {ChatTextQuery} query Text query
 * @param {Buffer[]} fragments Lowercase search fragments of the query as UTF-8
 * @param {number} [minRank=1] Minimum rank of interest; lower-ranked entries are ruled out without reading the file
 * @returns {number|null} Rank of the chat (0 if it doesn't reach `minRank`), or null if a hit has to be confirmed
 */
function searchIndexEntry(entry, query, fragments, minRank = 1) {
    if (!fragments.every(fragment => entry.text.includes(fragment))) {
        return 0;
    }
    // Messages that rank above 0 contain every fragment, so they are found by the longest one, which is usually the rarest
    const longestFragment = fragments.reduce((a, b) => b.length > a.length ? b : a);
    const rank = query.rankMessage ? rankIndexMessages(entry.text, query, longestFragment) : 1;
    // An entry that isn't exact may have more texts than the messages, so it can only rule a match out
    if (rank < minRank) {
        return 0;
    }
    return entry.isExact ? rank : null;
}

/**
 * Ranks the messages in an index entry by a query.
 * @param {Buffer} text Message texts
 * @param {ChatTextQuery} query Text query with a function to rank messages
 * @param {Buffer} fragment A fragment of the query as UTF-8, to find the messages that may match
 * @returns {number} The highest rank of a message
 */
function rankIndexMessages(text, query, fragment) {
    let rank = 0;
    for (let at = text.indexOf(fragment); at !== -1 && rank < query.maxRank;) {
        const start = text.lastIndexOf(0, at) + 1;
        const nextSeparator = text.indexOf(0, at);
        const end = nextSeparator === -1 ? text.length : nextSeparator;
        rank = Math.max(rank, query.rankMessage(text.toString('utf8', start, end)));
        at = text.indexOf(fragment, end);
    }
    return rank;
}

/**
 * Evaluates a single {@link ChatTextQuery} against a chat file using the in-memory search index
 * (if available) and raw buffer scan, without falling back to streaming.
 * @param {string} pathToFile Path to the chat file
 * @param {fs.Stats} stats File stats
 * @param {Buffer|null} contents Previously read file contents, if any
 * @param {ChatTextQuery} query Text query with at least one fragment
 * @param {number} minRank Minimum rank of interest
 * @param {object} options Scan options
 * @param {AbortSignal} [options.signal] Abort signal
 * @param {Set<string>} options.searchedFiles Files of the current search
 * @param {boolean} [options.allowHeadCheck=true] Whether early head-check optimization is allowed
 * @returns {Promise<{ rank: number|null, contents: Buffer|null, vanished: boolean }>}
 */
async function evaluateTextQueryFast(pathToFile, stats, contents, query, minRank, { signal, searchedFiles, allowHeadCheck = true }) {
    const canUseIndex = getSearchIndexCapacity() > 0
        && query.fragments.every(fragment => fragment.isWellFormed() && !fragment.includes(MESSAGE_SEPARATOR));
    const encodedFragments = canUseIndex ? query.fragments.map(fragment => Buffer.from(fragment, 'utf8')) : [];
    let indexEntry = canUseIndex ? getSearchIndexEntry(pathToFile, stats) : null;
    if (indexEntry) {
        const isMatch = searchIndexEntry(indexEntry, query, encodedFragments, minRank);
        if (isMatch !== null) {
            return { rank: isMatch, contents, vanished: false };
        }
    }

    const shouldIndex = canUseIndex && !indexEntry && hasSearchIndexRoom(searchedFiles, stats.size);

    try {
        if (!contents) {
            const checkHead = (!allowHeadCheck || shouldIndex)
                ? undefined
                : (/** @type {Buffer} */ head) => searchChatContents(head, query, true, query.maxRank) >= query.maxRank;
            contents = await readChatFile(pathToFile, stats.size, signal, checkHead);
            if (!contents) {
                return { rank: query.maxRank, contents: null, vanished: false };
            }
        }
    } catch (error) {
        if (error.code === 'ENOENT') {
            return { rank: 0, contents: null, vanished: true };
        }
        throw error;
    }

    if (contents.length !== stats.size) {
        return { rank: null, contents: null, vanished: false };
    }

    if (shouldIndex) {
        indexEntry = indexChatFile(pathToFile, stats, contents, searchedFiles);
        const isMatch = indexEntry ? searchIndexEntry(indexEntry, query, encodedFragments, minRank) : null;
        if (isMatch !== null) {
            return { rank: isMatch, contents, vanished: false };
        }
    }

    const isMatch = searchChatContents(contents, query, false, minRank);
    return { rank: isMatch, contents, vanished: false };
}

/**
 * Evaluates a compiled syntax query over an uncompressed chat file buffer in one pass,
 * extracting participants, checking exclusions, and ranking messages (optionally scoped to `from:` speakers).
 * @param {Buffer} contents Full file contents
 * @param {CompiledChatSearch} syntaxQuery Compiled syntax query
 * @param {number} effectiveMinRank Minimum rank of interest for `syntaxQuery.textQuery`
 * @returns {{ participants: import('../chat-search-syntax.js').ChatParticipants, filtersMatched: boolean, matchRank: number }}
 */
function scanBufferForSyntax(contents, syntaxQuery, effectiveMinRank) {
    const lines = decodeLinePart(contents).split(/\r?\n|\r(?!\n)/);
    if (lines[lines.length - 1] === '') {
        lines.pop();
    }

    const acc = createParticipantAccumulator();
    if (lines.length > 0) {
        addHeaderParticipants(acc, tryParse(lines[0]));
    }

    const { textQuery, excludeQueries, parsed, personaRegistry, hasPositiveSpeakers } = syntaxQuery;
    const positiveSpeakers = hasPositiveSpeakers ? parsed.speakers.filter(f => !f.negated) : [];
    const rankMessage = textQuery?.rankMessage;
    let remainingFragments = textQuery && !rankMessage ? [...textQuery.fragments] : [];
    let matchRank = 0;
    let excluded = false;

    for (let i = 1; i < lines.length; i++) {
        const jsonData = tryParse(lines[i]);
        if (!jsonData) {
            continue;
        }
        addMessageParticipants(acc, jsonData);

        if (excluded) {
            continue;
        }

        const needsText = excludeQueries.length > 0 || (textQuery && matchRank < syntaxQuery.maxRank);
        if (!needsText) {
            continue;
        }

        const text = String(jsonData.mes || '').toLowerCase();
        if (excludeQueries.length > 0) {
            for (const exQuery of excludeQueries) {
                if (rankText(exQuery, text) >= exQuery.maxRank) {
                    excluded = true;
                    break;
                }
            }
            if (excluded) {
                continue;
            }
        }

        if (textQuery && matchRank < syntaxQuery.maxRank) {
            if (hasPositiveSpeakers && !positiveSpeakers.some(filter => messageMatchesSpeaker(jsonData, filter.value, personaRegistry))) {
                continue;
            }
            if (rankMessage) {
                const lineRank = rankMessage(text);
                if (lineRank >= effectiveMinRank && lineRank > matchRank) {
                    matchRank = lineRank;
                }
            } else {
                remainingFragments = remainingFragments.filter(fragment => !text.includes(fragment));
                if (remainingFragments.length === 0) {
                    matchRank = syntaxQuery.maxRank;
                }
            }
        }
    }

    const participants = finalizeParticipants(acc);
    const filtersMatched = !excluded && matchesParticipantFilters(participants, parsed, personaRegistry);
    const finalRank = !filtersMatched ? 0 : (textQuery ? (matchRank >= effectiveMinRank ? matchRank : 0) : 1);
    return { participants, filtersMatched, matchRank: finalRank };
}

/**
 * Reads the information from a chat file.
 * @param {string} pathToFile - Path to the chat file
 * @param {object} additionalData - Additional data to include in the result
 * @param {boolean} withMetadata - Whether to read chat metadata
 * @param {ChatMatchFunction|ChatTextQuery|CompiledChatSearch|null} matcher - Optional function, text query, or compiled syntax query to match messages
 * @param {object} [options] - Additional options
 * @param {AbortSignal} [options.signal] - Aborts reading the file. The returned promise is then rejected.
 * @param {Set<string>} [options.searchedFiles] - All files of the current search, whose search index entries are kept
 * @param {number} [options.minRank=1] - Minimum rank of interest for text queries; lower-ranked chats report rank 0
 * @param {fs.Stats|null} [options.stats=null] - Pre-fetched file stats to avoid redundant `stat()` syscalls
 * @returns {Promise<ChatInfo>}
 *
 * @typedef {(textArray: string[]) => boolean} ChatMatchFunction
 */
export async function getChatInfo(pathToFile, additionalData = {}, withMetadata = false, matcher = null, { signal, searchedFiles = new Set(), minRank = 1, stats: prefetchedStats = null } = {}) {
    signal?.throwIfAborted();

    const parsedPath = path.parse(pathToFile);
    // Compressed chat backups are read through a decompressing stream
    const isCompressed = pathToFile.endsWith('.gz');
    const matchFunction = typeof matcher === 'function' ? matcher : null;
    const syntaxQuery = !matchFunction && matcher?.parsed ? /** @type {CompiledChatSearch} */ (matcher) : null;
    const textQuery = syntaxQuery
        ? syntaxQuery.textQuery
        : (!matchFunction && Array.isArray(matcher?.fragments) ? /** @type {ChatTextQuery} */ (matcher) : null);
    const hasMatcher = !!(matchFunction || textQuery || syntaxQuery);
    if (textQuery && !(textQuery.maxRank >= 1)) {
        throw new TypeError('A text query needs a maximum rank');
    }
    // Messages are searched until a message has this rank
    const maxRank = textQuery ? textQuery.maxRank : 1;
    const effectiveMinRank = textQuery ? Math.max(1, Math.min(minRank, maxRank)) : 1;

    // A chat that is deleted while a scan is running is not an error: treat it like a corrupted chat and move on.
    const chatVanished = () => {
        console.warn('Chat file was deleted while it was being scanned:', pathToFile);
        return { match: false };
    };

    const fileNameLower = parsedPath.name.toLowerCase();

    if (syntaxQuery) {
        if (syntaxQuery.invalid) {
            return {
                match: false,
                match_rank: 0,
                filters_matched: false,
                file_id: parsedPath.name,
                file_name: parsedPath.base,
                ...additionalData,
            };
        }
        if (syntaxQuery.hasExpressions) {
            const stage1 = evaluateExpressionAtStage(syntaxQuery, { fileNameLower });
            if (stage1.state === 'false') {
                return {
                    match: false,
                    match_rank: 0,
                    filters_matched: false,
                    file_id: parsedPath.name,
                    file_name: parsedPath.base,
                    ...additionalData,
                };
            }
        } else if (!matchesFileNameSyntax(parsedPath.name, syntaxQuery)) {
            return {
                match: false,
                match_rank: 0,
                filters_matched: false,
                file_id: parsedPath.name,
                file_name: parsedPath.base,
                ...additionalData,
            };
        }
    }

    let stats = prefetchedStats;
    if (!stats) {
        try {
            stats = await fs.promises.stat(pathToFile);
        } catch (error) {
            if (error.code === 'ENOENT') {
                return chatVanished();
            }
            throw error;
        }
    }

    signal?.throwIfAborted();

    const chatData = {
        match: false,
        ...(textQuery || syntaxQuery ? { match_rank: 0 } : {}),
        ...(syntaxQuery ? { filters_matched: false } : {}),
        file_id: parsedPath.name,
        file_name: parsedPath.base,
        file_size: formatBytes(stats.size),
        chat_items: 0,
        is_empty: true,
        mes: '[The chat is empty]',
        last_mes: stats.mtimeMs,
        updated_ms: stats.mtimeMs,
        mtime_ms: stats.mtimeMs,
        tags: [],
        main_chat: '',
        ...additionalData,
    };

    if (stats.size === 0) {
        if (syntaxQuery) {
            const emptySummary = { createdMs: getFallbackCreatedMs(stats), updatedMs: stats.mtimeMs, chat_items: 0, tags: [], mainChat: '' };
            const emptyParticipants = finalizeParticipants(createParticipantAccumulator());
            if (syntaxQuery.hasExpressions) {
                const evalRes = evaluateExpressionAtStage(syntaxQuery, {
                    fileNameLower,
                    summary: emptySummary,
                    participants: emptyParticipants,
                    textLeafRanks: new Map(),
                    messagesScanned: true,
                });
                chatData.filters_matched = evalRes.state === 'true';
                chatData.match_rank = scaleExpressionResultRank(evalRes, syntaxQuery);
                chatData.text_match_rank = scaleExpressionTextRank(evalRes, syntaxQuery);
                chatData.match = chatData.match_rank > 0;
            } else {
                const filtersMatched = matchesSummarySyntax(emptySummary, syntaxQuery)
                    && matchesParticipantFilters(emptyParticipants, syntaxQuery.parsed, syntaxQuery.personaRegistry);
                chatData.filters_matched = filtersMatched;
                chatData.match_rank = filtersMatched && !textQuery ? 1 : 0;
                chatData.match = chatData.match_rank > 0;
            }
        }
        return chatData;
    }

    /**
     * Fills the chat data from a file summary.
     * @param {ChatInfoCacheEntry} summary File summary
     * @param {number} matchRank Rank of the best match the matcher found, 0 if none
     * @param {boolean} [filtersMatched=true] Whether syntax filters matched
     * @param {number} [textMatchRank=0] Positive message-text match rank for boolean expressions
     * @returns {ChatInfo}
     */
    const applySummary = (summary, matchRank, filtersMatched = true, textMatchRank = 0) => {
        if (syntaxQuery) {
            chatData.filters_matched = Boolean(filtersMatched);
            if (syntaxQuery.hasExpressions) {
                chatData.text_match_rank = filtersMatched ? textMatchRank : 0;
            }
        }
        // A file without a final non-empty line is treated like an empty chat
        if (summary.hasLastLine) {
            chatData.chat_items = summary.chat_items;
            chatData.is_empty = summary.isEmpty;
            chatData.mes = summary.mes;
            chatData.last_mes = summary.last_mes;
            chatData.updated_ms = summary.updatedMs;
            chatData.mtime_ms = summary.mtimeMs;
            chatData.tags = summary.tags;
            chatData.main_chat = summary.mainChat || '';
            chatData.match = hasMatcher ? matchRank > 0 : true;
            if (textQuery || syntaxQuery) {
                chatData.match_rank = matchRank;
            }
        } else if (syntaxQuery && filtersMatched) {
            chatData.match_rank = syntaxQuery.hasExpressions ? matchRank : (!textQuery ? 1 : 0);
            chatData.match = chatData.match_rank > 0;
        }
        return chatData;
    };

    if (!chatInfoDiskCacheLoaded) {
        await ensureChatInfoDiskCacheLoaded();
    }
    let cached = getCachedChatInfo(pathToFile, stats);
    /** @type {Buffer|null} The whole file, if it was read at once */
    let contents = null;
    let hasReadMetadata = false;

    /**
     * Reads the chat metadata from the header line.
     * @param {string} line Header line
     */
    const readMetadata = (line) => {
        const jsonData = tryParse(line);
        if (jsonData && _.isObjectLike(jsonData.chat_metadata)) {
            chatData.chat_metadata = jsonData.chat_metadata;
        }
    };

    // Without a cached summary, read the file at once and find its lines without splitting all of it.
    // Custom match functions need every line, so they use the line-by-line reader below.
    if (!cached && !matchFunction && !isCompressed && stats.size <= CHAT_READ_AT_ONCE_MAX_SIZE) {
        try {
            contents = await readChatFile(pathToFile, stats.size, signal);
        } catch (error) {
            if (error.code === 'ENOENT') {
                return chatVanished();
            }
            throw error;
        }

        // Otherwise the file changed after the stat; the line-by-line reader below handles it like before
        if (contents.length === stats.size) {
            const lines = getLineSummary(contents);
            cached = createChatSummary(pathToFile, stats, lines.lineCount, lines.lastLine, lines.firstLine, lines.secondLine);
            setCachedChatInfo(pathToFile, cached);
            if (withMetadata && lines.lineCount > 0) {
                readMetadata(lines.firstLine);
            }
            hasReadMetadata = true;
        } else {
            contents = null;
        }
    }

    // With a summary, check summary-level syntax filters (or short-circuit boolean AST) before doing any message scan
    const needsMetadata = withMetadata && !hasReadMetadata;
    if (cached && syntaxQuery) {
        if (syntaxQuery.hasExpressions) {
            const stage2 = evaluateExpressionAtStage(syntaxQuery, { fileNameLower, summary: cached });
            if (stage2.state === 'false') {
                return applySummary(cached, 0, false);
            }
            if (stage2.state === 'true' && !needsMetadata) {
                return applySummary(cached, scaleExpressionResultRank(stage2, syntaxQuery), true, scaleExpressionTextRank(stage2, syntaxQuery));
            }
        } else if (!matchesSummarySyntax(cached, syntaxQuery)) {
            return applySummary(cached, 0, false);
        }
    }

    // With a summary, the file only needs to be read for the metadata or until the matcher finds a match
    const needsMatch = hasMatcher && (!cached || cached.hasLastLine || Boolean(syntaxQuery));
    if (cached && !needsMetadata && !needsMatch) {
        return applySummary(cached, 0, true);
    }

    if (cached && syntaxQuery && !needsMetadata && !syntaxQuery.needsMessageScan) {
        if (syntaxQuery.hasExpressions) {
            const evalRes = evaluateExpressionAtStage(syntaxQuery, {
                fileNameLower,
                summary: cached,
                textLeafRanks: new Map(),
                messagesScanned: true,
            });
            return applySummary(cached, scaleExpressionResultRank(evalRes, syntaxQuery), evalRes.state === 'true', scaleExpressionTextRank(evalRes, syntaxQuery));
        }
        return applySummary(cached, 1, true);
    }

    // Fast paths for syntax queries when the summary is cached and metadata isn't requested
    if (cached && syntaxQuery && !needsMetadata && !isCompressed && stats.size <= CHAT_READ_AT_ONCE_MAX_SIZE) {
        if (syntaxQuery.hasExpressions) {
            const cachedParticipants = syntaxQuery.needsParticipants ? getCachedParticipants(pathToFile, stats) : null;
            if (cachedParticipants) {
                const stage25 = evaluateExpressionAtStage(syntaxQuery, {
                    fileNameLower,
                    summary: cached,
                    participants: cachedParticipants,
                });
                if (stage25.state === 'false') {
                    return applySummary(cached, 0, false);
                }
                if (stage25.state === 'true') {
                    return applySummary(cached, scaleExpressionResultRank(stage25, syntaxQuery), true, scaleExpressionTextRank(stage25, syntaxQuery));
                }
            }

            try {
                if (!contents) {
                    contents = await readChatFile(pathToFile, stats.size, signal);
                }
            } catch (error) {
                if (error.code === 'ENOENT') {
                    return chatVanished();
                }
                throw error;
            }

            if (contents && contents.length === stats.size) {
                const scan = scanBufferForExpression(contents, syntaxQuery, fileNameLower, cached, cachedParticipants);
                if (scan.newParticipants && scan.participants) {
                    setCachedParticipants(pathToFile, stats, scan.participants);
                }
                return applySummary(cached, scan.matchRank, scan.filtersMatched, scan.textMatchRank);
            }
        } else {
            const cachedParticipants = syntaxQuery.needsParticipants ? getCachedParticipants(pathToFile, stats) : null;
            if (cachedParticipants && !matchesParticipantFilters(cachedParticipants, syntaxQuery.parsed, syntaxQuery.personaRegistry)) {
                return applySummary(cached, 0, false);
            }

            // Fast path A: participants aren't needed (or already verified from cache) and text isn't scoped to `from:` speakers
            const canUseTextFastPath = (!syntaxQuery.needsParticipants || Boolean(cachedParticipants))
                && !(syntaxQuery.hasPositiveSpeakers && textQuery);
            if (canUseTextFastPath) {
                let fellBack = false;
                for (const exQuery of syntaxQuery.excludeQueries) {
                    if (exQuery.fragments.length === 0) {
                        continue;
                    }
                    const exRes = await evaluateTextQueryFast(pathToFile, stats, contents, exQuery, exQuery.maxRank, {
                        signal,
                        searchedFiles,
                        allowHeadCheck: true,
                    });
                    if (exRes.vanished) {
                        return chatVanished();
                    }
                    contents = exRes.contents;
                    if (exRes.rank === null) {
                        fellBack = true;
                        break;
                    }
                    if (exRes.rank >= exQuery.maxRank) {
                        return applySummary(cached, 0, false);
                    }
                }

                if (!fellBack) {
                    if (!textQuery) {
                        return applySummary(cached, 1, true);
                    }
                    if (textQuery.fragments.length > 0) {
                        const textRes = await evaluateTextQueryFast(pathToFile, stats, contents, textQuery, effectiveMinRank, {
                            signal,
                            searchedFiles,
                            allowHeadCheck: true,
                        });
                        if (textRes.vanished) {
                            return chatVanished();
                        }
                        contents = textRes.contents;
                        if (textRes.rank !== null) {
                            return applySummary(cached, textRes.rank, true);
                        }
                    }
                }
            } else {
                // Fast path B: single-pass buffer scan for participants and/or `from:` speaker-scoped text
                try {
                    if (!contents) {
                        contents = await readChatFile(pathToFile, stats.size, signal);
                    }
                } catch (error) {
                    if (error.code === 'ENOENT') {
                        return chatVanished();
                    }
                    throw error;
                }

                if (contents && contents.length === stats.size) {
                    const scan = scanBufferForSyntax(contents, syntaxQuery, effectiveMinRank);
                    setCachedParticipants(pathToFile, stats, scan.participants);
                    return applySummary(cached, scan.matchRank, scan.filtersMatched);
                }
            }
        }
    }

    const rankMessage = textQuery?.rankMessage;
    /** @type {string[]} Fragments of a text query that weren't found yet. If messages are ranked, the fragment they are searched for. */
    let remainingFragments = rankMessage ? [getLongestFragment(textQuery)] : [...(textQuery?.fragments ?? [])];
    /** @type {Set<string>} Fragments that can't be looked up in a raw line */
    const rawUnsearchable = new Set(remainingFragments.filter(f => !isRawSearchable(f)));
    /** Rank of the best match so far */
    let matchRank = 0;

    /**
     * Checks a message line against the text query.
     * @param {string} line Raw line
     */
    const matchTextQuery = (line) => {
        // Only parse lines whose raw text may contain one of the remaining fragments.
        // The raw check is only reliable when the message is a plain JSON string (non-string values are
        // matched by their string conversion) and the line has no \u escapes, otherwise the line is parsed.
        // A single "mes" key in the line is the top-level one, if the message has any.
        const mesKeys = line.match(MES_KEY_REGEX);
        const hasStringMessage = mesKeys?.length === 1 && mesKeys[0].endsWith('"');
        let mayMatch = remainingFragments.length === 0
            || !hasStringMessage
            || line.includes('\\u')
            || remainingFragments.some(f => rawUnsearchable.has(f));
        if (!mayMatch) {
            const lowerLine = line.toLowerCase();
            mayMatch = remainingFragments.some(fragment => lowerLine.includes(fragment));
        }
        if (!mayMatch) {
            return;
        }
        const jsonData = tryParse(line);
        if (jsonData) {
            const text = String(jsonData.mes || '').toLowerCase();
            if (rankMessage) {
                const lineRank = rankMessage(text);
                if (lineRank >= effectiveMinRank && lineRank > matchRank) {
                    matchRank = lineRank;
                }
                return;
            }
            remainingFragments = remainingFragments.filter(fragment => !text.includes(fragment));
            if (remainingFragments.length === 0) {
                matchRank = maxRank;
            }
        }
    };

    // Fast path for plain text searches: with a summary, only the message texts need to be searched
    const canSearchContents = !syntaxQuery && cached && needsMatch && textQuery && !needsMetadata && !isCompressed
        && textQuery.fragments.length > 0
        && stats.size <= CHAT_READ_AT_ONCE_MAX_SIZE;
    if (canSearchContents) {
        const res = await evaluateTextQueryFast(pathToFile, stats, contents, textQuery, effectiveMinRank, {
            signal,
            searchedFiles,
            allowHeadCheck: true,
        });
        if (res.vanished) {
            return chatVanished();
        }
        if (res.rank !== null) {
            return applySummary(cached, res.rank);
        }
    }

    return new Promise((res, rej) => {
        let settled = false;
        const fileStream = fs.createReadStream(pathToFile);
        const input = isCompressed ? fileStream.pipe(zlib.createGunzip()) : fileStream;
        const rl = readline.createInterface({
            input,
            crlfDelay: Infinity,
        });

        /**
         * Stops reading the file and settles the promise.
         * @param {(value: any) => void} settle Function to settle the promise with
         * @param {any} value Value to settle with
         */
        const finish = (settle, value) => {
            if (settled) {
                return;
            }
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            rl.close();
            fileStream.destroy();
            if (input !== fileStream) {
                input.destroy();
            }
            settle(value);
        };

        const onAbort = () => finish(rej, signal.reason);
        signal?.addEventListener('abort', onAbort, { once: true });

        /**
         * Handles errors from the file stream or readline.
         * @param {NodeJS.ErrnoException} error Error
         */
        const onError = (error) => {
            // The file can still disappear between the stat above and the stream opening
            if (error.code === 'ENOENT') {
                finish(res, chatVanished());
                return;
            }
            finish(rej, error);
        };

        fileStream.on('error', onError);
        // Piping doesn't forward errors, such as invalid compressed data
        if (input !== fileStream) {
            input.on('error', onError);
        }
        // readline re-emits input stream errors; without a listener the emit throws
        rl.on('error', onError);

        let firstLine;
        let secondLine;
        let lastLine;
        let itemCounter = 0;
        let matchBuffer = [];
        const exprScanner = syntaxQuery?.hasExpressions
            ? createExpressionMessageScanner(syntaxQuery, syntaxQuery.needsParticipants)
            : null;
        const participantAcc = !exprScanner && syntaxQuery?.needsParticipants ? createParticipantAccumulator() : null;
        const positiveSpeakers = !exprScanner && syntaxQuery?.hasPositiveSpeakers ? syntaxQuery.parsed.speakers.filter(f => !f.negated) : [];
        let excluded = false;

        rl.on('line', (line) => {
            if (settled) {
                return;
            }
            if (itemCounter === 0) {
                firstLine = line;
                if (withMetadata) {
                    readMetadata(line);
                }
                if (exprScanner) {
                    exprScanner.feedHeader(tryParse(line));
                } else if (participantAcc) {
                    addHeaderParticipants(participantAcc, tryParse(line));
                }
            } else {
                if (itemCounter === 1) {
                    secondLine = line;
                }
                if (exprScanner) {
                    exprScanner.feedMessage(tryParse(line));
                } else if (syntaxQuery) {
                    const needsPerMessageParse = Boolean(participantAcc || syntaxQuery.excludeQueries.length > 0 || syntaxQuery.hasPositiveSpeakers);
                    if (needsPerMessageParse) {
                        const jsonData = tryParse(line);
                        if (jsonData) {
                            if (participantAcc) {
                                addMessageParticipants(participantAcc, jsonData);
                            }
                            if (!excluded) {
                                const needsText = syntaxQuery.excludeQueries.length > 0 || (textQuery && matchRank < maxRank);
                                if (needsText) {
                                    const text = String(jsonData.mes || '').toLowerCase();
                                    for (const exQuery of syntaxQuery.excludeQueries) {
                                        if (rankText(exQuery, text) >= exQuery.maxRank) {
                                            excluded = true;
                                            break;
                                        }
                                    }
                                    if (!excluded && textQuery && matchRank < maxRank) {
                                        const speakerOk = !syntaxQuery.hasPositiveSpeakers
                                            || positiveSpeakers.some(filter => messageMatchesSpeaker(jsonData, filter.value, syntaxQuery.personaRegistry));
                                        if (speakerOk) {
                                            if (rankMessage) {
                                                const lineRank = rankMessage(text);
                                                if (lineRank >= effectiveMinRank && lineRank > matchRank) {
                                                    matchRank = lineRank;
                                                }
                                            } else {
                                                remainingFragments = remainingFragments.filter(fragment => !text.includes(fragment));
                                                if (remainingFragments.length === 0) {
                                                    matchRank = maxRank;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    } else if (textQuery && matchRank < maxRank) {
                        matchTextQuery(line);
                    }
                } else if (hasMatcher && matchRank < maxRank) {
                    if (textQuery) {
                        matchTextQuery(line);
                    } else {
                        const jsonData = tryParse(line);
                        if (jsonData) {
                            matchBuffer.push(jsonData.mes || '');
                            if (matchFunction(matchBuffer)) {
                                matchRank = maxRank;
                                matchBuffer = [];
                            }
                        }
                    }
                }
            }
            itemCounter++;
            lastLine = line;

            // Stop early when everything else is already known from the summary
            const canFinishEarly = cached && (
                exprScanner
                    ? exprScanner.isDone()
                    : (!syntaxQuery
                        ? (!needsMatch || matchRank >= maxRank)
                        : (excluded || (!participantAcc && syntaxQuery.excludeQueries.length === 0 && (!textQuery || matchRank >= maxRank))))
            );
            if (canFinishEarly) {
                if (exprScanner) {
                    const evalRes = evaluateExpressionAtStage(syntaxQuery, {
                        fileNameLower,
                        summary: cached,
                        participants: null,
                        textLeafRanks: exprScanner.leafRanks,
                        messagesScanned: true,
                    });
                    finish(res, applySummary(cached, scaleExpressionResultRank(evalRes, syntaxQuery), evalRes.state === 'true', scaleExpressionTextRank(evalRes, syntaxQuery)));
                } else if (syntaxQuery) {
                    finish(res, applySummary(cached, excluded ? 0 : (textQuery ? matchRank : 1), !excluded));
                } else {
                    finish(res, applySummary(cached, matchRank));
                }
            }
        });

        rl.on('close', () => {
            if (settled) {
                return;
            }

            const summary = cached ?? createChatSummary(pathToFile, stats, itemCounter, lastLine, firstLine, secondLine);
            if (!cached) {
                setCachedChatInfo(pathToFile, summary);
            }
            if (exprScanner) {
                let participants = null;
                if (exprScanner.participantAcc) {
                    participants = finalizeParticipants(exprScanner.participantAcc);
                    setCachedParticipants(pathToFile, stats, participants);
                }
                const evalRes = evaluateExpressionAtStage(syntaxQuery, {
                    fileNameLower,
                    summary,
                    participants,
                    textLeafRanks: exprScanner.leafRanks,
                    messagesScanned: true,
                });
                finish(res, applySummary(summary, scaleExpressionResultRank(evalRes, syntaxQuery), evalRes.state === 'true', scaleExpressionTextRank(evalRes, syntaxQuery)));
                return;
            }
            if (syntaxQuery) {
                let filtersMatched = !excluded && matchesSummarySyntax(summary, syntaxQuery);
                if (participantAcc) {
                    const participants = finalizeParticipants(participantAcc);
                    setCachedParticipants(pathToFile, stats, participants);
                    filtersMatched = filtersMatched && matchesParticipantFilters(participants, syntaxQuery.parsed, syntaxQuery.personaRegistry);
                }
                const finalRank = !filtersMatched ? 0 : (textQuery ? (matchRank >= effectiveMinRank ? matchRank : 0) : 1);
                finish(res, applySummary(summary, finalRank, filtersMatched));
                return;
            }
            finish(res, applySummary(summary, matchRank));
        });
    });
}

export const router = express.Router();

// https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error
class IntegrityMismatchError extends Error {
    constructor(...params) {
        // Pass remaining arguments (including vendor specific ones) to parent constructor
        super(...params);
        // Maintains proper stack trace for where our error was thrown (non-standard)
        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, IntegrityMismatchError);
        }
        this.date = new Date();
    }
}

/**
 * Tries to save the chat data to a file, performing an integrity check if required.
 * @param {Array} chatData The chat array to save.
 * @param {string} filePath Target file path for the data.
 * @param {boolean} skipIntegrityCheck If undefined, the chat's integrity will not be checked.
 * @param {string} handle The users handle, passed to getBackupFunction.
 * @param {string} cardName Passed to backupChat.
 * @param {string} backupDirectory Passed to backupChat.
 * @param {boolean} [isNewChat] The client just started this chat, so it must not replace a chat that has messages.
 */
export async function trySaveChat(chatData, filePath, skipIntegrityCheck = false, handle, cardName, backupDirectory, isNewChat = false) {
    const jsonlData = chatData?.map(m => JSON.stringify(m)).join('\n');

    const doIntegrityCheck = (checkIntegrity && !skipIntegrityCheck);
    const chatIntegritySlug = doIntegrityCheck ? chatData?.[0]?.chat_metadata?.integrity : undefined;

    // Existing files with an integrity slug should not be overwritten if incoming metadata lost its slug
    if (doIntegrityCheck) {
        // A stream can still read a matching header from an unlinked or replaced file.
        const before = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
        const valid = await checkChatIntegrity(filePath, chatIntegritySlug, before);
        const after = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
        // Metadata changes can update ctime even when the chat contents are unchanged.
        if (before?.ino !== after?.ino || before?.mtimeNs !== after?.mtimeNs || before?.size !== after?.size) {
            throw new IntegrityMismatchError(`Chat integrity check failed for "${filePath}". The file changed during the integrity check.`);
        }
        if (!valid) {
            throw new IntegrityMismatchError(`Chat integrity check failed for "${filePath}". The expected integrity slug was "${chatIntegritySlug}".`);
        }
    }

    // A chat the client just started must not replace a file that already has messages: the client never loaded them.
    if (doIntegrityCheck && isNewChat && (tryReadFileSync(filePath) ?? '').split('\n').filter(line => line.trim()).length > 1) {
        throw new IntegrityMismatchError(`Chat integrity check failed for "${filePath}". A new chat would replace an existing chat.`);
    }

    // A confirmed overwrite (skipIntegrityCheck === true) replaces the existing chat file,
    // which would permanently destroy the previous content. Before the file is overwritten,
    // snapshot its current bytes so the user can always restore the pre-overwrite state.
    // This must be awaited (bypassing the throttled backup function) to guarantee the
    // snapshot is on disk before the overwrite below. The dedicated prefix keeps these
    // snapshots separate from regular backups while still being listable and restorable
    // through the backup browser (they start with the CHAT_BACKUPS_PREFIX guard).
    if (skipIntegrityCheck) {
        const previousContent = tryReadFileSync(filePath);
        if (previousContent) {
            await backupChat(backupDirectory, cardName, previousContent, PRE_OVERWRITE_PREFIX);
        }
    }

    tryWriteFileSync(filePath, jsonlData);
    invalidateChatCache(filePath);
    getBackupFunction(handle, filePath)(backupDirectory, cardName, jsonlData, CHAT_BACKUPS_PREFIX, filePath);
}

router.post('/save', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const handle = request.user.profile.handle;
        const cardName = String(request.body.avatar_url).replace('.png', '');
        const chatData = request.body.chat;
        const chatFileName = `${String(request.body.file_name)}.jsonl`;
        const chatFilePath = path.join(request.user.directories.chats, cardName, sanitize(chatFileName));
        if (!isPathUnderParent(request.user.directories.chats, chatFilePath)) {
            return response.sendStatus(400);
        }

        if (Array.isArray(chatData)) {
            await trySaveChat(chatData, chatFilePath, request.body.force, handle, cardName, request.user.directories.backups, request.body.new_chat);
            return response.send({ ok: true });
        } else {
            return response.status(400).send({ error: 'The request\'s body.chat is not an array.' });
        }
    } catch (error) {
        if (error instanceof IntegrityMismatchError) {
            console.error(error.message);
            return response.status(400).send({ error: 'integrity' });
        }
        console.error(error);
        return response.status(500).send({ error: 'An error has occurred, see the console logs for more information.' });
    }
});

/**
 * Gets the chat as an object.
 * @param {string} chatFilePath The full chat file path.
 * @returns {Array} [] if the file is missing or empty. Throws if the file or any of its lines cannot be read.
 */
export function getChatData(chatFilePath) {
    let chatData = [];

    // A missing file is an empty chat. A file that exists but cannot be read must not look like one.
    let chatJSON = '';
    try {
        chatJSON = fs.readFileSync(chatFilePath, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }
    if (chatJSON.length > 0) {
        // Strip a UTF-8 BOM an external editor may have added, so that the header can be parsed.
        const lines = chatJSON.replace(/^\uFEFF/, '').split('\n').filter(line => line.trim());
        // A line that can't be parsed would be left out of the chat and lost at its next save, so the chat must not load.
        chatData = lines.map(line => {
            const data = tryParse(line);
            if (!data) {
                throw new Error(`A line of ${chatFilePath} could not be read`);
            }
            return data;
        });
    } else {
        console.warn(`File not found: ${chatFilePath}. The chat does not exist or is empty.`);
    }

    return chatData;
}

/**
 * Reads a JSONL chat file asynchronously and serializes it as a JSON array string
 * without re-stringifying parsed message objects.
 * @param {string} chatFilePath The full chat file path.
 * @returns {Promise<string>} Serialized JSON array string (or '[]' if missing/empty). Rejects if the file or any of its lines cannot be read.
 */
async function getChatDataJson(chatFilePath) {
    let chatJSON = '';
    try {
        chatJSON = await fs.promises.readFile(chatFilePath, 'utf8');
    } catch (error) {
        // A missing file is an empty chat. A file that exists but cannot be read must not look like one.
        if (error?.code !== 'ENOENT') {
            throw error;
        }
    }

    if (chatJSON.length === 0) {
        console.warn(`File not found: ${chatFilePath}. The chat does not exist or is empty.`);
        return '[]';
    }

    // Strip a UTF-8 BOM an external editor may have added, so that the header can be parsed.
    const lines = chatJSON.replace(/^\uFEFF/, '').split('\n');
    /** @type {string[]} */
    const validLines = [];
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed) {
            continue;
        }
        // A line that can't be parsed would be left out of the chat and lost at its next save, so the chat must not load.
        if (!tryParse(trimmed)) {
            throw new Error(`A line of ${chatFilePath} could not be read`);
        }
        validLines.push(trimmed);
    }
    return `[${validLines.join(',')}]`;
}

router.post('/get', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const dirName = String(request.body.avatar_url).replace('.png', '');
        const directoryPath = path.join(request.user.directories.chats, dirName);
        if (!isPathUnderParent(request.user.directories.chats, directoryPath)) {
            return response.sendStatus(400);
        }
        const chatDirExists = fs.existsSync(directoryPath);

        //if no chat dir for the character is found, make one with the character name
        if (!chatDirExists) {
            fs.mkdirSync(directoryPath);
            return response.send({});
        }

        if (!request.body.file_name) {
            return response.send({});
        }

        const chatFileName = `${String(request.body.file_name)}.jsonl`;
        const chatFilePath = path.join(directoryPath, sanitize(chatFileName));

        const json = await getChatDataJson(chatFilePath);
        return response.type('application/json').send(json);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/rename', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body || !request.body.original_file || !request.body.renamed_file) {
            return response.sendStatus(400);
        }

        const pathToFolder = request.body.is_group
            ? request.user.directories.groupChats
            : path.join(request.user.directories.chats, String(request.body.avatar_url).replace('.png', ''));
        if (!request.body.is_group && !isPathUnderParent(request.user.directories.chats, pathToFolder)) {
            return response.sendStatus(400);
        }
        const pathToOriginalFile = path.join(pathToFolder, sanitize(request.body.original_file));
        const pathToRenamedFile = path.join(pathToFolder, sanitize(request.body.renamed_file));
        const sanitizedFileName = path.parse(pathToRenamedFile).name;
        console.debug('Old chat name', pathToOriginalFile);
        console.debug('New chat name', pathToRenamedFile);

        if (!fs.existsSync(pathToOriginalFile) || fs.existsSync(pathToRenamedFile)) {
            console.error('Either Source or Destination files are not available');
            return response.status(400).send({ error: true });
        }

        try {
            await fs.promises.rename(pathToOriginalFile, pathToRenamedFile);
        } catch (renameErr) {
            if (renameErr?.code !== 'EXDEV') {
                throw renameErr;
            }
            await fs.promises.copyFile(pathToOriginalFile, pathToRenamedFile);
            await fs.promises.unlink(pathToOriginalFile);
        }

        let renamedStats = null;
        try {
            renamedStats = await fs.promises.stat(pathToRenamedFile);
        } catch {
            renamedStats = null;
        }
        moveChatCache(pathToOriginalFile, pathToRenamedFile, renamedStats);
        console.info('Successfully renamed chat file.');
        return response.send({ ok: true, sanitizedFileName });
    } catch (error) {
        console.error('Error renaming chat file:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/delete', validateAvatarUrlMiddleware, function (request, response) {
    try {
        if (!path.extname(request.body.chatfile)) {
            request.body.chatfile += '.jsonl';
        }

        const dirName = String(request.body.avatar_url).replace('.png', '');
        const chatFileName = String(request.body.chatfile);
        const chatFilePath = path.join(request.user.directories.chats, dirName, sanitize(chatFileName));
        if (!isPathUnderParent(request.user.directories.chats, chatFilePath)) {
            return response.sendStatus(400);
        }
        //Return success if the file was deleted.
        if (tryDeleteFile(chatFilePath)) {
            invalidateChatCache(chatFilePath);
            return response.send({ ok: true });
        } else {
            console.error('The chat file was not deleted.');
            return response.sendStatus(400);
        }
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/export', validateAvatarUrlMiddleware, async function (request, response) {
    if (!request.body.file || (!request.body.avatar_url && request.body.is_group === false)) {
        return response.sendStatus(400);
    }
    const pathToFolder = request.body.is_group
        ? request.user.directories.groupChats
        : path.join(request.user.directories.chats, String(request.body.avatar_url).replace('.png', ''));
    const filename = path.join(pathToFolder, sanitize(request.body.file));
    if (!request.body.is_group && !isPathUnderParent(request.user.directories.chats, filename)) {
        return response.sendStatus(400);
    }
    let exportfilename = request.body.exportfilename;
    if (!fs.existsSync(filename)) {
        const errorMessage = {
            message: `Could not find JSONL file to export. Source chat file: ${filename}.`,
        };
        console.error(errorMessage.message);
        return response.status(404).json(errorMessage);
    }
    try {
        // Short path for JSONL files
        if (request.body.format === 'jsonl') {
            try {
                const rawFile = fs.readFileSync(filename, 'utf8');
                const successMessage = {
                    message: `Chat saved to ${exportfilename}`,
                    result: rawFile,
                };

                console.info(`Chat exported as ${exportfilename}`);
                return response.status(200).json(successMessage);
            } catch (err) {
                console.error(err);
                const errorMessage = {
                    message: `Could not read JSONL file to export. Source chat file: ${filename}.`,
                };
                console.error(errorMessage.message);
                return response.status(500).json(errorMessage);
            }
        }

        const readStream = fs.createReadStream(filename);
        const rl = readline.createInterface({
            input: readStream,
        });
        let buffer = '';
        let hasFailed = false;
        const onError = (error) => {
            if (!hasFailed) {
                hasFailed = true;
                console.error('chat export failed.', error);
                response.sendStatus(500);
            }
        };
        readStream.on('error', onError);
        // readline re-emits input stream errors; without a listener the emit throws
        rl.on('error', onError);
        rl.on('line', (line) => {
            const data = tryParse(line);
            // Skip invalid lines and non-printable/prompt-hidden messages
            if (!data || data.is_system) {
                return;
            }
            if (data.mes) {
                const name = data.name;
                const message = String(data?.extra?.display_text || data?.mes || '').replace(/\r?\n/g, '\n');
                buffer += (`${name}: ${message}\n\n`);
            }
        });
        rl.on('close', () => {
            if (hasFailed) {
                return;
            }
            const successMessage = {
                message: `Chat saved to ${exportfilename}`,
                result: buffer,
            };
            console.info(`Chat exported as ${exportfilename}`);
            return response.status(200).json(successMessage);
        });
    } catch (err) {
        console.error('chat export failed.', err);
        return response.sendStatus(400);
    }
});

router.post('/group/import', function (request, response) {
    try {
        const filedata = request.file;

        if (!filedata) {
            return response.sendStatus(400);
        }

        const chatname = humanizedDateTime();
        const pathToUpload = path.join(filedata.destination, filedata.filename);
        const pathToNewFile = path.join(request.user.directories.groupChats, `${chatname}.jsonl`);
        const data = fs.readFileSync(pathToUpload, 'utf8');
        const importedData = removeInjectFilters(data);
        if (importedData !== data) {
            writeFileAtomicSync(pathToNewFile, importedData, 'utf8');
        } else {
            fs.copyFileSync(pathToUpload, pathToNewFile);
        }
        fs.unlinkSync(pathToUpload);
        return response.send({ res: chatname });
    } catch (error) {
        console.error(error);
        return response.send({ error: true });
    }
});

router.post('/import', validateAvatarUrlMiddleware, function (request, response) {
    if (!request.body) return response.sendStatus(400);

    const format = request.body.file_type;
    const avatarUrl = (request.body.avatar_url).replace('.png', '');
    const characterName = sanitize(request.body.character_name) || 'Character';
    const userName = sanitize(request.body.user_name) || 'User';
    const fileNames = [];

    if (!request.file) {
        return response.sendStatus(400);
    }

    const directoryPath = path.join(request.user.directories.chats, avatarUrl);
    if (!isPathUnderParent(request.user.directories.chats, directoryPath)) {
        return response.sendStatus(400);
    }

    try {
        const pathToUpload = path.join(request.file.destination, request.file.filename);
        const data = fs.readFileSync(pathToUpload, 'utf8');

        if (format === 'json') {
            fs.unlinkSync(pathToUpload);
            const jsonData = JSON.parse(data);

            /** @type {function(string, string, object): string|string[]} */
            let importFunc;

            if (jsonData.savedsettings !== undefined) { // Kobold Lite format
                importFunc = importKoboldLiteChat;
            } else if (jsonData.histories !== undefined) { // CAI Tools format
                importFunc = importCAIChat;
            } else if (Array.isArray(jsonData.data_visible)) { // oobabooga's format
                importFunc = importOobaChat;
            } else if (Array.isArray(jsonData.messages)) { // Agnai's format
                importFunc = importAgnaiChat;
            } else if (jsonData.type === 'risuChat') { // RisuAI format
                importFunc = importRisuChat;
            } else { // Unknown format
                console.error('Incorrect chat format .json');
                return response.send({ error: true });
            }

            const handleChat = (chat) => {
                const base = `${characterName} - ${humanizedDateTime()} imported`;
                const name = getUniqueName(base, candidate => fs.existsSync(path.join(directoryPath, `${candidate}.jsonl`)), { startIndex: 0 });
                if (!name) {
                    throw new Error('Could not allocate an imported chat name');
                }
                const fileName = `${name}.jsonl`;
                const filePath = path.join(directoryPath, fileName);
                fileNames.push(fileName);
                writeFileAtomicSync(filePath, chat, 'utf8');
            };

            const chat = importFunc(userName, characterName, jsonData);

            if (Array.isArray(chat)) {
                chat.forEach(handleChat);
            } else {
                handleChat(chat);
            }

            return response.send({ res: true, fileNames });
        }

        if (format === 'jsonl') {
            const importedData = removeInjectFilters(data);
            let lines = importedData.split('\n');
            const header = lines[0];

            const jsonData = JSON.parse(header);

            if (!(jsonData.user_name !== undefined || jsonData.name !== undefined || jsonData.chat_metadata !== undefined)) {
                console.error('Incorrect chat format .jsonl');
                return response.send({ error: true });
            }

            // Do a tiny bit of work to import Chub Chat data
            // Processing the entire file is so fast that it's not worth checking if it's a Chub chat first
            let flattenedChat = importedData;
            try {
                // flattening is unlikely to break, but it's not worth failing to
                // import normal chats in an attempt to import a Chub chat
                flattenedChat = flattenChubChat(userName, characterName, lines);
            } catch (error) {
                console.warn('Failed to flatten Chub Chat data: ', error);
            }

            const fileName = `${characterName} - ${humanizedDateTime()} imported.jsonl`;
            const filePath = path.join(directoryPath, fileName);
            fileNames.push(fileName);
            if (flattenedChat !== data) {
                writeFileAtomicSync(filePath, flattenedChat, 'utf8');
            } else {
                fs.copyFileSync(pathToUpload, filePath);
            }
            fs.unlinkSync(pathToUpload);
            response.send({ res: true, fileNames });
        }
    } catch (error) {
        console.error(error);
        return response.send({ error: true });
    }
});

router.post('/group/get', async (request, response) => {
    if (!request.body || !request.body.id) {
        return response.sendStatus(400);
    }

    const id = request.body.id;
    const chatFilePath = path.join(request.user.directories.groupChats, sanitize(`${id}.jsonl`));

    try {
        const json = await getChatDataJson(chatFilePath);
        return response.type('application/json').send(json);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/group/info', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const id = request.body.id;
        const chatFilePath = path.join(request.user.directories.groupChats, sanitize(`${id}.jsonl`));

        const chatInfo = await getChatInfo(chatFilePath);
        return response.send(chatInfo);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/group/delete', (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const id = request.body.id;
        const chatFilePath = path.join(request.user.directories.groupChats, sanitize(`${id}.jsonl`));

        //Return success if the file was deleted.
        if (tryDeleteFile(chatFilePath)) {
            invalidateChatCache(chatFilePath);
            return response.send({ ok: true });
        } else {
            console.error('The group chat file was not deleted.');
            return response.sendStatus(400);
        }
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/group/save', async function (request, response) {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const id = request.body.id;
        const handle = request.user.profile.handle;
        const chatFilePath = path.join(request.user.directories.groupChats, sanitize(`${id}.jsonl`));
        const chatData = request.body.chat;

        if (Array.isArray(chatData)) {
            await trySaveChat(chatData, chatFilePath, request.body.force, handle, String(id), request.user.directories.backups, request.body.new_chat);
            return response.send({ ok: true });
        } else {
            return response.status(400).send({ error: 'The request\'s body.chat is not an array.' });
        }
    } catch (error) {
        if (error instanceof IntegrityMismatchError) {
            console.error(error.message);
            return response.status(400).send({ error: 'integrity' });
        }
        console.error(error);
        return response.status(500).send({ error: 'An error has occurred, see the console logs for more information.' });
    }
});

router.post('/search', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const { query, avatar_url, group_id, all, max } = request.body;

        /** @type {string[]} */
        let chatFiles = [];
        /** @type {Map<string, ChatFile>} When searching all chats, whose they are */
        const chatFileOwners = new Map();

        if (all) {
            // Every chat of the user, latest first
            for (const chatFile of (await listAllChatFiles(request.user.directories)).sort((a, b) => b.mtime - a.mtime)) {
                chatFileOwners.set(chatFile.filePath, chatFile);
            }
            chatFiles = [...chatFileOwners.keys()];
        } else if (group_id) {
            // Find group's chat IDs first
            const groupDir = path.join(request.user.directories.groups);
            const groupFiles = fs.readdirSync(groupDir)
                .filter(file => path.extname(file) === '.json');

            let targetGroup;
            for (const groupFile of groupFiles) {
                try {
                    const groupData = JSON.parse(fs.readFileSync(path.join(groupDir, groupFile), 'utf8'));
                    if (groupData.id === group_id) {
                        targetGroup = groupData;
                        break;
                    }
                } catch (error) {
                    console.warn(groupFile, 'group file is corrupted:', error);
                }
            }

            if (!Array.isArray(targetGroup?.chats)) {
                return response.send([]);
            }

            // Find group chat files for given group ID
            const groupChatsDir = path.join(request.user.directories.groupChats);
            chatFiles = targetGroup.chats
                .map(chatId => path.join(groupChatsDir, sanitize(`${chatId}.jsonl`)))
                .filter(fileName => fs.existsSync(fileName));
        } else {
            // Regular character chat directory
            const character_name = sanitizeFileName(String(avatar_url ?? '').replace('.png', ''));
            const directoryPath = path.join(request.user.directories.chats, character_name);

            if (!character_name || !fs.existsSync(directoryPath)) {
                return response.send([]);
            }

            chatFiles = fs.readdirSync(directoryPath)
                .filter(file => path.extname(file) === '.jsonl')
                .map(fileName => path.join(directoryPath, fileName));
        }

        /**
         * @typedef {object} SearchChatResult
         * @property {string} [file_name] - The name of the chat file
         * @property {string} [file_size] - The size of the chat file in a human-readable format
         * @property {number} [message_count] - The number of messages in the chat
         * @property {number|string} [last_mes] - The timestamp of the last message
         * @property {number} [last_mes_ms] - Parsed epoch ms of the last message
         * @property {number} [mtime_ms] - File modification time in epoch ms
         * @property {boolean} [is_empty] - Whether the chat has no messages
         * @property {string} [preview_message] - A preview of the last message
         * @property {string[]} [tags] - Chat tags
         * @property {string} [main_chat] - Parent chat name if this chat is a branch or checkpoint
         * @property {string} [match_message] - An excerpt of the message that matched the query, if one did
         * @property {string} [avatar] - The avatar of the character the chat belongs to, when searching all chats
         * @property {string} [group] - The ID of the group the chat belongs to, when searching all chats
         */

        // Parse optional chat search syntax (char:, persona:, from:, after:, before:, created:, updated:, name:, messages:, -exclusions)
        // and rank matches by whole-word / sentence precision in one pass (see createSearchQuery).
        const tzOffsetMinutes = Number.isFinite(Number(request.body.tz_offset)) ? Number(request.body.tz_offset) : 0;
        const compiled = query ? createChatSearchMatcher(String(query), { tzOffsetMinutes }) : null;
        if (compiled?.invalid) {
            return response.send([]);
        }
        if (compiled?.hasSyntax && compiled.needsPersonaRegistry) {
            compiled.personaRegistry = await loadPersonaRegistry(request.user?.directories?.root);
        }

        const syntaxQuery = compiled?.hasSyntax ? compiled : null;
        /** @type {ChatTextQuery|null} */
        const textQuery = compiled ? compiled.textQuery : null;
        /** @type {ChatTextQuery|CompiledChatSearch|null} */
        const matcher = syntaxQuery ?? textQuery;
        const maxRank = syntaxQuery?.hasExpressions ? syntaxQuery.maxRank : (textQuery ? textQuery.maxRank : 1);

        /**
         * Ranks the name of a chat like a message.
         * @param {string} name Chat name
         * @returns {number} Rank, 0 if it doesn't match
         */
        const rankName = (name) => {
            if (syntaxQuery?.hasPositiveSpeakers || syntaxQuery?.hasExpressions) {
                return 0;
            }
            return textQuery ? rankText(textQuery, name.toLowerCase()) : maxRank;
        };

        if (syntaxQuery?.hasExpressions) {
            chatFiles = chatFiles.filter(file => evaluateExpressionAtStage(syntaxQuery, { fileNameLower: path.parse(file).name.toLowerCase() }).state !== 'false');
        } else if (syntaxQuery && (syntaxQuery.parsed.names.length > 0 || syntaxQuery.excludeQueries.length > 0)) {
            chatFiles = chatFiles.filter(file => matchesFileNameSyntax(path.parse(file).name, syntaxQuery));
        }

        // When a limit or offset is requested, scan the most recently modified files first and stop early
        // once enough results are found, so that large chat histories don't need to be read in full.
        const limit = Number(request.body.limit ?? max);
        const hasLimit = Number.isSafeInteger(limit) && limit > 0;
        const offset = Number(request.body.offset);
        const hasOffset = Number.isSafeInteger(offset) && offset > 0;
        const targetCount = hasLimit ? (hasOffset ? offset + limit : limit) : 0;
        /** @type {Map<string, fs.Stats>} */
        const fileStats = new Map();
        /** @type {Map<SearchChatResult, { filePath: string, rank: number }>} Results found by the text of a message */
        const messageMatches = new Map();

        if (hasLimit || hasOffset || all) {
            const statResults = await mapConcurrently(chatFiles, RECENT_CHATS_CONCURRENCY, async (file) => {
                try {
                    return chatFileOwners.get(file)?.stats ?? await fs.promises.stat(file);
                } catch {
                    return null;
                }
            });
            statResults.forEach((stats, index) => {
                if (stats) {
                    fileStats.set(chatFiles[index], stats);
                }
            });
            // Files that failed to stat are dropped here; getChatInfo would skip them anyway
            chatFiles = chatFiles.filter(file => fileStats.has(file)).sort((a, b) => fileStats.get(b).mtimeMs - fileStats.get(a).mtimeMs);

            // Always scan the currently open chat first so it is shown regardless of its modification time
            const currentChat = typeof request.body.current_chat === 'string' ? request.body.current_chat : '';
            const currentChatIndex = currentChat ? chatFiles.findIndex(file => path.parse(file).name === currentChat) : -1;
            if (currentChatIndex > 0) {
                chatFiles.unshift(...chatFiles.splice(currentChatIndex, 1));
            }
        }

        // Stop scanning when the client goes away, e.g. when a newer search replaces this one
        const scanController = new AbortController();
        response.on('close', () => scanController.abort());

        const searchedFiles = new Set(chatFiles);

        // Chats with at least the highest rank found in any message are shown (or all matching chats if
        // only chat names matched). This depends on all chats, not only on those within the limit, so
        // that loading more results doesn't change it.
        /** @type {SearchChatResult[][]} Results with at least rank `r` (1-indexed) */
        const resultsByRank = Array.from({ length: maxRank + 1 }, () => []);
        let bestMessageRank = maxRank === 1 ? 1 : 0;

        // Read several files at once, so that waiting for the disk overlaps with processing.
        // Results are still collected in the scan order.
        /** @type {Map<number, Promise<{ value?: ChatInfo, error?: any }>>} */
        const pending = new Map();
        let nextFileIndex = 0;
        const fillQueue = () => {
            // Once the current best tier has already reached `targetCount`, lower-or-equal messages can neither
            // enter that bucket nor raise `bestMessageRank`, so only strictly higher ranks matter.
            const minRank = hasLimit && bestMessageRank > 0 && resultsByRank[bestMessageRank].length >= targetCount
                ? Math.min(maxRank, bestMessageRank + 1)
                : Math.max(1, bestMessageRank);
            while (pending.size < SEARCH_CONCURRENCY && nextFileIndex < chatFiles.length) {
                const index = nextFileIndex++;
                const filePath = chatFiles[index];
                const promise = getChatInfo(filePath, {}, false, matcher, {
                    signal: scanController.signal,
                    searchedFiles,
                    minRank,
                    stats: fileStats.get(filePath) ?? null,
                })
                    .then(value => ({ value }), error => ({ error }));
                pending.set(index, promise);
            }
        };

        try {
            for (let index = 0; index < chatFiles.length; index++) {
                if (hasLimit && bestMessageRank >= maxRank && resultsByRank[maxRank].length >= targetCount) {
                    break;
                }

                fillQueue();
                const { value: chatInfo, error } = await pending.get(index);
                pending.delete(index);

                if (scanController.signal.aborted) {
                    // Nobody is waiting for the results anymore
                    return;
                }

                if (error) {
                    throw error;
                }

                // Skip corrupted or invalid chat files
                if (!chatInfo.file_name) {
                    continue;
                }

                // Chats that failed structured syntax filters are excluded regardless of chat name
                if (syntaxQuery && !chatInfo.filters_matched) {
                    continue;
                }

                // Without a text query, every chat passing the syntax filters is included. Empty chats only match text by their name.
                const messageRank = syntaxQuery?.hasExpressions
                    ? (chatInfo.text_match_rank ?? 0)
                    : (textQuery ? (chatInfo.match_rank ?? 0) : maxRank);
                const rank = syntaxQuery?.hasExpressions
                    ? (chatInfo.match_rank ?? 0)
                    : Math.max(messageRank, rankName(chatInfo.file_id ?? ''));
                if (rank === 0) {
                    continue;
                }

                if (messageRank > bestMessageRank) {
                    bestMessageRank = messageRank;
                }

                const minRank = Math.max(1, bestMessageRank);
                if (rank < minRank) {
                    continue;
                }

                /** @type {SearchChatResult} */
                const result = {
                    file_name: chatInfo.file_id,
                    file_size: chatInfo.file_size,
                    message_count: chatInfo.chat_items,
                    is_empty: chatInfo.is_empty,
                    last_mes: chatInfo.last_mes,
                    last_mes_ms: chatInfo.updated_ms ?? 0,
                    mtime_ms: chatInfo.mtime_ms ?? 0,
                    preview_message: getPreviewMessage(chatInfo.mes),
                    tags: chatInfo.tags ?? [],
                    main_chat: chatInfo.main_chat ?? '',
                    avatar: chatFileOwners.get(chatFiles[index])?.pngFile,
                    group: chatFileOwners.get(chatFiles[index])?.groupId,
                };
                if (messageRank > 0 && textQuery && !syntaxQuery) {
                    messageMatches.set(result, { filePath: chatFiles[index], rank: messageRank });
                }
                for (let r = minRank; r <= rank; r++) {
                    if (!hasLimit || resultsByRank[r].length < targetCount) {
                        resultsByRank[r].push(result);
                    }
                }
            }
        } finally {
            // Cancel reads that are no longer needed (e.g. after reaching the limit)
            scanController.abort();
        }

        const matchedResults = resultsByRank[Math.max(1, bestMessageRank)];
        const pageResults = hasOffset ? matchedResults.slice(offset, hasLimit ? offset + limit : undefined) : matchedResults;
        if (!matcher) {
            response.setHeader('X-Chat-Total-Count', String(chatFiles.length));
        }
        if (textQuery && request.body.match_message !== false) {
            await mapConcurrently(pageResults, SEARCH_CONCURRENCY, async (result) => {
                const match = messageMatches.get(result);
                const message = match ? await findMatchMessage(match.filePath, textQuery, match.rank) : null;
                if (message) {
                    result.match_message = getMatchPreview(message, textQuery.fragments);
                }
            });
        }
        return response.send(pageResults);
    } catch (error) {
        console.error('Chat search error:', error);
        return response.status(500).json({ error: 'Search failed' });
    }
});

/**
 * Updates `chat_metadata.tags` on line 0 of a chat JSONL file while preserving all message lines untouched.
 * @param {string} chatFilePath Full path to the `.jsonl` chat file
 * @param {string[]} tags Normalized tags to store
 * @returns {boolean} True if updated, false if header could not be parsed as an object
 */
function updateChatFileTags(chatFilePath, tags) {
    const raw = fs.readFileSync(chatFilePath, 'utf8');
    if (raw.length === 0) {
        const header = {
            chat_metadata: tags.length > 0 ? { tags } : {},
            user_name: 'unused',
            character_name: 'unused',
        };
        writeFileAtomicSync(chatFilePath, JSON.stringify(header), 'utf8');
        invalidateChatCache(chatFilePath);
        return true;
    }

    const lfIndex = raw.indexOf('\n');
    const crIndex = raw.indexOf('\r');
    const firstBreak = lfIndex === -1 ? crIndex : (crIndex === -1 ? lfIndex : Math.min(lfIndex, crIndex));
    const firstLine = firstBreak === -1 ? raw : raw.slice(0, firstBreak);
    const rest = firstBreak === -1 ? '' : raw.slice(firstBreak);

    const parsedHeader = tryParse(firstLine);
    if (!parsedHeader || typeof parsedHeader !== 'object' || Array.isArray(parsedHeader)) {
        return false;
    }

    const isHeaderObject = Object.hasOwn(parsedHeader, 'chat_metadata')
        || Object.hasOwn(parsedHeader, 'user_name')
        || Object.hasOwn(parsedHeader, 'character_name');

    if (isHeaderObject) {
        const metadata = (parsedHeader.chat_metadata && typeof parsedHeader.chat_metadata === 'object' && !Array.isArray(parsedHeader.chat_metadata))
            ? { ...parsedHeader.chat_metadata }
            : {};
        if (tags.length > 0) {
            metadata.tags = tags;
        } else {
            delete metadata.tags;
        }
        const updatedHeader = { ...parsedHeader, chat_metadata: metadata };
        writeFileAtomicSync(chatFilePath, `${JSON.stringify(updatedHeader)}${rest}`, 'utf8');
    } else {
        // Legacy headerless chat: prepend a valid header line
        const newHeader = {
            chat_metadata: tags.length > 0 ? { tags } : {},
            user_name: 'unused',
            character_name: 'unused',
        };
        writeFileAtomicSync(chatFilePath, `${JSON.stringify(newHeader)}\n${raw}`, 'utf8');
    }

    invalidateChatCache(chatFilePath);
    return true;
}

router.post('/tags', validateAvatarUrlMiddleware, function (request, response) {
    try {
        const { avatar_url, group_id, is_group, file_name, tags } = request.body || {};
        const isGroup = Boolean(is_group || group_id);

        if (typeof file_name !== 'string' || !file_name.trim() || !Array.isArray(tags)) {
            return response.status(400).json({ error: 'Invalid file_name or tags' });
        }

        if (!isGroup && (typeof avatar_url !== 'string' || !avatar_url.trim())) {
            return response.status(400).json({ error: 'Missing avatar_url' });
        }

        const chatFileName = file_name.endsWith('.jsonl') ? file_name : `${file_name}.jsonl`;
        const sanitizedFileName = sanitize(chatFileName);
        if (!sanitizedFileName || !sanitizedFileName.endsWith('.jsonl') || sanitizedFileName === '.jsonl') {
            return response.status(400).json({ error: 'Invalid file_name' });
        }

        const baseDir = isGroup
            ? request.user.directories.groupChats
            : path.join(request.user.directories.chats, String(avatar_url).replace('.png', ''));

        if (!isGroup && !isPathUnderParent(request.user.directories.chats, baseDir)) {
            return response.sendStatus(400);
        }

        const chatFilePath = path.join(baseDir, sanitizedFileName);
        const parentBoundary = isGroup ? request.user.directories.groupChats : request.user.directories.chats;
        if (!isPathUnderParent(parentBoundary, chatFilePath)) {
            return response.sendStatus(400);
        }

        let fileStats;
        try {
            fileStats = fs.statSync(chatFilePath);
        } catch (err) {
            if (err.code === 'ENOENT') {
                return response.status(404).json({ error: 'Chat file not found' });
            }
            throw err;
        }
        if (!fileStats.isFile()) {
            return response.status(404).json({ error: 'Chat file not found' });
        }

        const normalizedTags = normalizeChatTags(tags);
        if (!updateChatFileTags(chatFilePath, normalizedTags)) {
            return response.status(400).json({ error: 'Invalid chat header' });
        }

        return response.json({ ok: true, tags: normalizedTags });
    } catch (error) {
        console.error('Error updating chat tags:', error);
        return response.status(500).json({ error: 'Failed to update chat tags' });
    }
});

/**
 * Lists all `.jsonl` chat file paths for a character or group.
 * @param {import('express').Request} request Express request
 * @param {{ avatar_url?: string|null, group_id?: string|null }} scope Character or group scope
 * @returns {string[]|null} Array of chat file paths, or null if scope is invalid
 */
function listScopedChatFiles(request, { avatar_url, group_id }) {
    if (group_id) {
        const groupDir = path.join(request.user.directories.groups);
        if (!fs.existsSync(groupDir)) {
            return [];
        }
        const groupFiles = fs.readdirSync(groupDir)
            .filter(file => path.extname(file) === '.json');

        let targetGroup;
        for (const groupFile of groupFiles) {
            try {
                const groupData = JSON.parse(fs.readFileSync(path.join(groupDir, groupFile), 'utf8'));
                if (groupData.id === group_id) {
                    targetGroup = groupData;
                    break;
                }
            } catch (error) {
                console.warn(groupFile, 'group file is corrupted:', error);
            }
        }

        if (!Array.isArray(targetGroup?.chats)) {
            return [];
        }

        const groupChatsDir = path.join(request.user.directories.groupChats);
        return targetGroup.chats
            .map(chatId => path.join(groupChatsDir, sanitize(`${chatId}.jsonl`)))
            .filter(filePath => isPathUnderParent(groupChatsDir, filePath) && fs.existsSync(filePath));
    }

    if (typeof avatar_url !== 'string' || !avatar_url.trim()) {
        return null;
    }

    const characterName = avatar_url.replace('.png', '');
    const directoryPath = path.join(request.user.directories.chats, characterName);
    if (!isPathUnderParent(request.user.directories.chats, directoryPath)) {
        return null;
    }
    if (!fs.existsSync(directoryPath)) {
        return [];
    }

    return fs.readdirSync(directoryPath)
        .filter(file => path.extname(file) === '.jsonl')
        .map(fileName => path.join(directoryPath, fileName));
}

/**
 * Computes the next tag list for a single chat under a bulk tag operation.
 * Returns null if the chat's tags would not change.
 * @param {string[]} currentTags Current normalized tags on the chat
 * @param {{ action: 'add'|'remove'|'rename'|'clear', tags: string[], fromTag: string, toTag: string }} op Bulk operation
 * @returns {string[]|null}
 */
function computeNextTagsForBulk(currentTags, op) {
    const normalizedCurrent = normalizeChatTags(currentTags);

    if (op.action === 'clear') {
        return normalizedCurrent.length > 0 ? [] : null;
    }

    if (op.action === 'add') {
        const merged = normalizeChatTags([...normalizedCurrent, ...op.tags]);
        return merged.length !== normalizedCurrent.length ? merged : null;
    }

    if (op.action === 'remove') {
        const removeSet = new Set(op.tags.map(tag => tag.toLowerCase()));
        const remaining = normalizedCurrent.filter(tag => !removeSet.has(tag.toLowerCase()));
        return remaining.length !== normalizedCurrent.length ? remaining : null;
    }

    if (op.action === 'rename') {
        const fromLower = op.fromTag.toLowerCase();
        if (!normalizedCurrent.some(tag => tag.toLowerCase() === fromLower)) {
            return null;
        }
        const renamed = normalizeChatTags(
            normalizedCurrent.map(tag => (tag.toLowerCase() === fromLower ? op.toTag : tag)),
        );
        const changed = renamed.length !== normalizedCurrent.length
            || renamed.some((tag, index) => tag !== normalizedCurrent[index]);
        return changed ? renamed : null;
    }

    return null;
}

router.post('/tags/bulk', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const {
            avatar_url,
            group_id,
            is_group,
            action,
            tags,
            from_tag,
            to_tag,
            file_names,
            query,
            tz_offset,
            dry_run = false,
        } = request.body || {};

        const isGroup = Boolean(is_group || group_id);
        const validActions = new Set(['add', 'remove', 'rename', 'clear']);
        if (typeof action !== 'string' || !validActions.has(action)) {
            return response.status(400).json({ error: 'Invalid bulk tag action' });
        }

        const normalizedInputTags = Array.isArray(tags) ? normalizeChatTags(tags) : [];
        const fromTag = typeof from_tag === 'string' ? normalizeChatTags([from_tag])[0] ?? '' : '';
        const toTag = typeof to_tag === 'string' ? normalizeChatTags([to_tag])[0] ?? '' : '';

        if ((action === 'add' || action === 'remove') && normalizedInputTags.length === 0) {
            return response.status(400).json({ error: 'At least one valid tag is required' });
        }
        if (action === 'rename' && (!fromTag || !toTag)) {
            return response.status(400).json({ error: 'Both from_tag and to_tag are required' });
        }

        const allScopedFiles = listScopedChatFiles(request, {
            avatar_url: isGroup ? null : avatar_url,
            group_id: isGroup ? group_id : null,
        });
        if (allScopedFiles === null) {
            return response.status(400).json({ error: 'Invalid character or group scope' });
        }

        /** @type {string[]} */
        let targetFiles = [];

        if (Array.isArray(file_names)) {
            const scopedByName = new Map(allScopedFiles.map(filePath => [path.parse(filePath).name, filePath]));
            const seenPaths = new Set();
            for (const rawName of file_names) {
                if (typeof rawName !== 'string' || !rawName.trim()) {
                    continue;
                }
                const cleanId = path.parse(sanitize(rawName.endsWith('.jsonl') ? rawName : `${rawName}.jsonl`)).name;
                const matchedPath = scopedByName.get(cleanId);
                if (matchedPath && !seenPaths.has(matchedPath)) {
                    seenPaths.add(matchedPath);
                    targetFiles.push(matchedPath);
                }
            }
        } else {
            // Match all scoped chats against optional search/syntax query (no page limit)
            const tzOffsetMinutes = Number.isFinite(Number(tz_offset)) ? Number(tz_offset) : 0;
            const queryString = typeof query === 'string' ? query : '';
            const compiled = queryString ? createChatSearchMatcher(queryString, { tzOffsetMinutes }) : null;
            if (compiled?.invalid) {
                return response.json({ ok: true, matched: 0, updated: 0, dry_run: Boolean(dry_run), updated_files: [] });
            }
            if (compiled?.hasSyntax && compiled.needsPersonaRegistry) {
                compiled.personaRegistry = await loadPersonaRegistry(request.user?.directories?.root);
            }

            const syntaxQuery = compiled?.hasSyntax ? compiled : null;
            const textQuery = compiled ? compiled.textQuery : null;
            const matcher = syntaxQuery ?? textQuery;
            const maxRank = syntaxQuery?.hasExpressions ? syntaxQuery.maxRank : (textQuery ? textQuery.maxRank : 1);

            let candidates = allScopedFiles;
            if (syntaxQuery?.hasExpressions) {
                candidates = candidates.filter(file => evaluateExpressionAtStage(syntaxQuery, { fileNameLower: path.parse(file).name.toLowerCase() }).state !== 'false');
            } else if (syntaxQuery && (syntaxQuery.parsed.names.length > 0 || syntaxQuery.excludeQueries.length > 0)) {
                candidates = candidates.filter(file => matchesFileNameSyntax(path.parse(file).name, syntaxQuery));
            }

            const searchedFiles = new Set(candidates);
            const infos = await mapConcurrently(candidates, SEARCH_CONCURRENCY, async (filePath) => {
                const info = await getChatInfo(filePath, {}, false, matcher, { searchedFiles });
                return { filePath, info };
            });

            const rankName = (name) => {
                if (syntaxQuery?.hasPositiveSpeakers || syntaxQuery?.hasExpressions) {
                    return 0;
                }
                return textQuery ? rankText(textQuery, name.toLowerCase()) : maxRank;
            };

            let bestMessageRank = maxRank === 1 ? 1 : 0;
            /** @type {{ filePath: string, rank: number }[]} */
            const ranked = [];
            for (const { filePath, info } of infos) {
                if (!info.file_name) {
                    continue;
                }
                if (syntaxQuery && !info.filters_matched) {
                    continue;
                }
                const messageRank = syntaxQuery?.hasExpressions
                    ? (info.text_match_rank ?? 0)
                    : (textQuery ? (info.match_rank ?? 0) : maxRank);
                const rank = syntaxQuery?.hasExpressions
                    ? (info.match_rank ?? 0)
                    : Math.max(messageRank, rankName(info.file_id ?? ''));
                if (rank === 0) {
                    continue;
                }
                if (messageRank > bestMessageRank) {
                    bestMessageRank = messageRank;
                }
                ranked.push({ filePath, rank });
            }

            const minRank = Math.max(1, bestMessageRank);
            targetFiles = ranked.filter(item => item.rank >= minRank).map(item => item.filePath);
        }

        const isDryRun = Boolean(dry_run);
        const op = { action: /** @type {'add'|'remove'|'rename'|'clear'} */ (action), tags: normalizedInputTags, fromTag, toTag };
        /** @type {{ file_name: string, tags: string[] }[]} */
        const updatedFiles = [];

        const targetInfos = await mapConcurrently(targetFiles, SEARCH_CONCURRENCY, async (filePath) => {
            const info = await getChatInfo(filePath);
            return { filePath, info };
        });

        for (const { filePath, info } of targetInfos) {
            if (!info.file_name) {
                continue;
            }
            const nextTags = computeNextTagsForBulk(info.tags ?? [], op);
            if (nextTags === null) {
                continue;
            }
            if (!isDryRun) {
                if (!updateChatFileTags(filePath, nextTags)) {
                    continue;
                }
            }
            updatedFiles.push({ file_name: info.file_id, tags: nextTags });
        }

        return response.json({
            ok: true,
            matched: targetFiles.length,
            updated: updatedFiles.length,
            dry_run: isDryRun,
            updated_files: updatedFiles,
        });
    } catch (error) {
        console.error('Error bulk updating chat tags:', error);
        return response.status(500).json({ error: 'Failed to bulk update chat tags' });
    }
});

router.post('/recent', async function (request, response) {
    try {
        /** @typedef {ChatFile & {pinned: boolean}} RecentChatFile */
        /** @type {import('../../public/scripts/welcome-screen.js').PinnedChat[]} */
        const pinnedChats = Array.isArray(request.body.pinned) ? request.body.pinned : [];
        const isPinned = (/** @type {ChatFile} */ chatFile) => pinnedChats.some(p => p.file_name === path.basename(chatFile.filePath) && (p.avatar || undefined) === chatFile.pngFile && (p.group || undefined) === chatFile.groupId);

        // Checked once per chat, because the sorting compares each chat many times
        /** @type {RecentChatFile[]} */
        const allChatFiles = (await listAllChatFiles(request.user.directories)).map(chatFile => ({ ...chatFile, pinned: isPinned(chatFile) }));

        const max = parseInt(request.body.max ?? Number.MAX_SAFE_INTEGER) + pinnedChats.length;
        const recentChats = allChatFiles.sort((a, b) => {
            if (a.pinned && !b.pinned) return -1;
            if (!a.pinned && b.pinned) return 1;

            return b.mtime - a.mtime;
        }).slice(0, max);
        const withMetadata = !!request.body.metadata;
        const chatData = (await mapConcurrently(recentChats, SEARCH_CONCURRENCY, async (file) => {
            try {
                return file.groupId
                    ? await getChatInfo(file.filePath, { group: file.groupId }, withMetadata, null, { stats: file.stats })
                    : await getChatInfo(file.filePath, { avatar: file.pngFile }, withMetadata, null, { stats: file.stats });
            } catch {
                return null;
            }
        })).filter(x => x !== null);
        const validFiles = chatData.filter(i => i.file_name);

        return response.send(validFiles);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
