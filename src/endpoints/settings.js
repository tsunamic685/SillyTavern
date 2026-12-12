import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';

import express from 'express';
import bytes from 'bytes';

import { SETTINGS_FILE } from '../constants.js';
import { getConfigValue } from '../util.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import {
    SettingsBackupInvalidError,
    SettingsBackupNotFoundError,
    backupUserSettingsFile,
    getSettingsBackupFilePrefix,
    listSettingsBackups,
    readSettingsSnapshot,
    restoreSettingsSnapshot,
    setSettingsBackupsExiting,
    writeUserSettingsFile,
} from '../settings-backups.js';

export { getSettingsBackupFilePrefix };

const ENABLE_EXTENSIONS = !!getConfigValue('extensions.enabled', true, 'boolean');
const ENABLE_EXTENSIONS_AUTO_UPDATE = !!getConfigValue('extensions.autoUpdate', true, 'boolean');
const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');
const ENABLE_REQUEST_COMPRESSION = !!getConfigValue('performance.requestCompression.enabled', false, 'boolean');
const REQUEST_COMPRESSION_MIN = bytes.parse(getConfigValue('performance.requestCompression.minPayloadSize', '256kb'));
const REQUEST_COMPRESSION_MAX = bytes.parse(getConfigValue('performance.requestCompression.maxPayloadSize', '8mb'));
const REQUEST_COMPRESSION_TIMEOUT = Number(getConfigValue('performance.requestCompression.timeout', 3000, 'number'));

// 10 minutes
const AUTOSAVE_INTERVAL = 10 * 60 * 1000;

/**
 * Map of functions to trigger settings autosave for a user.
 * @type {Map<string, function>}
 */
const AUTOSAVE_FUNCTIONS = new Map();

/**
 * Creates a leading+trailing throttled function whose timer is unref'd and properly cleared on flush/cancel.
 * @template {(...args: any[]) => void} T
 * @param {T} fn
 * @param {number} intervalMs
 * @returns {{ (...args: Parameters<T>): void, flush: () => void, cancel: () => void }}
 */
function createAutoSaveThrottle(fn, intervalMs) {
    let hasInvoked = false;
    let lastInvokeTime = 0;
    /** @type {ReturnType<typeof setTimeout>|null} */
    let timer = null;
    /** @type {Parameters<T>|null} */
    let pendingArgs = null;

    const invoke = (args) => {
        hasInvoked = true;
        lastInvokeTime = performance.now();
        pendingArgs = null;
        fn(...args);
    };

    const wrapped = (...args) => {
        const now = performance.now();
        const elapsed = now - lastInvokeTime;
        if (!hasInvoked || elapsed >= intervalMs) {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            invoke(args);
            return;
        }
        pendingArgs = args;
        if (!timer) {
            timer = setTimeout(() => {
                timer = null;
                if (pendingArgs) {
                    invoke(pendingArgs);
                }
            }, Math.max(0, intervalMs - elapsed));
            timer.unref();
        }
    };

    wrapped.flush = () => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        if (pendingArgs) {
            invoke(pendingArgs);
        }
    };

    wrapped.cancel = () => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        pendingArgs = null;
        hasInvoked = false;
        lastInvokeTime = 0;
    };

    return wrapped;
}

/**
 * Triggers autosave for a user every 10 minutes.
 * @param {string} handle User handle
 * @param {{ root: string, backups: string }} [directories] Optional directory overrides (defaults to getUserDirectories(handle))
 * @returns {void}
 */
function triggerAutoSave(handle, directories) {
    if (!AUTOSAVE_FUNCTIONS.has(handle)) {
        const throttledAutoSave = createAutoSaveThrottle((dirs) => {
            const targetDirs = dirs || getUserDirectories(handle);
            void backupUserSettingsFile(targetDirs.root, targetDirs.backups, handle, { preventDuplicates: true })
                .catch(err => console.error('Could not autosave settings backup', err));
        }, AUTOSAVE_INTERVAL);
        AUTOSAVE_FUNCTIONS.set(handle, throttledAutoSave);
    }

    const functionToCall = AUTOSAVE_FUNCTIONS.get(handle);
    if (functionToCall && typeof functionToCall === 'function') {
        functionToCall(directories);
    }
}

/**
 * Flushes any pending throttled settings autosave timers immediately.
 */
export function flushSettingsAutoSaves() {
    for (const func of AUTOSAVE_FUNCTIONS.values()) {
        if (typeof func?.flush === 'function') {
            func.flush();
        }
    }
}

/**
 * Cancels and clears all pending settings autosave throttle timers. Only for tests.
 */
export function resetSettingsAutoSavesForTests() {
    for (const func of AUTOSAVE_FUNCTIONS.values()) {
        if (typeof func?.cancel === 'function') {
            func.cancel();
        }
    }
    AUTOSAVE_FUNCTIONS.clear();
}

process.on('exit', () => {
    setSettingsBackupsExiting();
    flushSettingsAutoSaves();
});

/**
 * Reads and parses files from a directory.
 * @param {string} directoryPath Path to the directory
 * @param {string} fileExtension File extension
 * @returns {Array} Parsed files
 */
function readAndParseFromDirectory(directoryPath, fileExtension = '.json') {
    const files = fs
        .readdirSync(directoryPath)
        .filter(x => path.parse(x).ext == fileExtension)
        .sort();

    const parsedFiles = [];

    files.forEach(item => {
        try {
            const file = fs.readFileSync(path.join(directoryPath, item), 'utf-8');
            parsedFiles.push(fileExtension == '.json' ? JSON.parse(file) : file);
        } catch {
            // skip
        }
    });

    return parsedFiles;
}

/**
 * Gets a sort function for sorting strings.
 * @param {*} _
 * @returns {(a: string, b: string) => number} Sort function
 */
function sortByName(_) {
    return (a, b) => a.localeCompare(b);
}

function readPresetsFromDirectory(directoryPath, options = {}) {
    const {
        sortFunction,
        removeFileExtension = false,
        fileExtension = '.json',
    } = options;

    const files = fs.readdirSync(directoryPath).sort(sortFunction).filter(x => path.parse(x).ext == fileExtension);
    const fileContents = [];
    const fileNames = [];

    files.forEach(item => {
        try {
            const file = fs.readFileSync(path.join(directoryPath, item), 'utf8');
            JSON.parse(file);
            fileContents.push(file);
            fileNames.push(removeFileExtension ? item.replace(/\.[^/.]+$/, '') : item);
        } catch {
            // skip
            console.warn(`${item} is not a valid JSON`);
        }
    });

    return { fileContents, fileNames };
}

/**
 * Creates startup settings backups for all users, isolating per-user errors so one failure does not abort others.
 * @param {() => Promise<string[]>} [getHandles]
 * @param {(handle: string) => { root: string, backups: string }} [getDirs]
 */
export async function backupSettings(getHandles = getAllUserHandles, getDirs = getUserDirectories) {
    let userHandles;
    try {
        userHandles = await getHandles();
    } catch (err) {
        console.error('Could not list users for settings backup', err);
        return;
    }

    for (const handle of userHandles) {
        try {
            await backupUserSettings(handle, true, getDirs);
        } catch (err) {
            console.error(`Could not backup settings file for user ${handle}`, err);
        }
    }
}

/**
 * Makes a backup of the user's settings file.
 * @param {string} handle User handle
 * @param {boolean} preventDuplicates Prevent duplicate backups
 * @param {(handle: string) => { root: string, backups: string }} [getDirs]
 * @returns {Promise<string|null>}
 */
function backupUserSettings(handle, preventDuplicates, getDirs = getUserDirectories) {
    const userDirectories = getDirs(handle);

    if (!fs.existsSync(userDirectories.root)) {
        return Promise.resolve(null);
    }

    return backupUserSettingsFile(userDirectories.root, userDirectories.backups, handle, { preventDuplicates });
}

export const router = express.Router();

router.post('/save', async function (request, response) {
    try {
        await writeUserSettingsFile(
            request.user.directories.root,
            request.user.directories.backups,
            request.user.profile.handle,
            JSON.stringify(request.body ?? {}, null, 4),
        );
        triggerAutoSave(request.user.profile.handle, request.user.directories);
        response.send({ result: 'ok' });
    } catch (err) {
        console.error(err);
        response.send(err);
    }
});

// Wintermute's code
router.post('/get', (request, response) => {
    let settings;
    try {
        const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
        settings = fs.readFileSync(pathToSettings, 'utf8');
    } catch (e) {
        return response.sendStatus(500);
    }

    // NovelAI Settings
    const { fileContents: novelai_settings, fileNames: novelai_setting_names }
        = readPresetsFromDirectory(request.user.directories.novelAI_Settings, {
            sortFunction: sortByName(request.user.directories.novelAI_Settings),
            removeFileExtension: true,
        });

    // OpenAI Settings
    const { fileContents: openai_settings, fileNames: openai_setting_names }
        = readPresetsFromDirectory(request.user.directories.openAI_Settings, {
            sortFunction: sortByName(request.user.directories.openAI_Settings), removeFileExtension: true,
        });

    // TextGenerationWebUI Settings
    const { fileContents: textgenerationwebui_presets, fileNames: textgenerationwebui_preset_names }
        = readPresetsFromDirectory(request.user.directories.textGen_Settings, {
            sortFunction: sortByName(request.user.directories.textGen_Settings), removeFileExtension: true,
        });

    //Kobold
    const { fileContents: koboldai_settings, fileNames: koboldai_setting_names }
        = readPresetsFromDirectory(request.user.directories.koboldAI_Settings, {
            sortFunction: sortByName(request.user.directories.koboldAI_Settings), removeFileExtension: true,
        });

    const worldFiles = fs
        .readdirSync(request.user.directories.worlds)
        .filter(file => path.extname(file).toLowerCase() === '.json')
        .sort((a, b) => a.localeCompare(b));
    const world_names = worldFiles.map(item => path.parse(item).name);

    const themes = readAndParseFromDirectory(request.user.directories.themes);
    const movingUIPresets = readAndParseFromDirectory(request.user.directories.movingUI);
    const quickReplyPresets = readAndParseFromDirectory(request.user.directories.quickreplies);

    const instruct = readAndParseFromDirectory(request.user.directories.instruct);
    const context = readAndParseFromDirectory(request.user.directories.context);
    const sysprompt = readAndParseFromDirectory(request.user.directories.sysprompt);
    const reasoning = readAndParseFromDirectory(request.user.directories.reasoning);

    response.send({
        settings,
        koboldai_settings,
        koboldai_setting_names,
        world_names,
        novelai_settings,
        novelai_setting_names,
        openai_settings,
        openai_setting_names,
        textgenerationwebui_presets,
        textgenerationwebui_preset_names,
        themes,
        movingUIPresets,
        quickReplyPresets,
        instruct,
        context,
        sysprompt,
        reasoning,
        enable_extensions: ENABLE_EXTENSIONS,
        enable_extensions_auto_update: ENABLE_EXTENSIONS_AUTO_UPDATE,
        enable_accounts: ENABLE_ACCOUNTS,
        request_compression: {
            enabled: ENABLE_REQUEST_COMPRESSION,
            minPayloadSize: REQUEST_COMPRESSION_MIN || 0,
            maxPayloadSize: REQUEST_COMPRESSION_MAX || 0,
            timeout: REQUEST_COMPRESSION_TIMEOUT || 0,
        },
    });
});

router.post('/get-snapshots', async (request, response) => {
    try {
        const snapshots = await listSettingsBackups(request.user.directories.backups, request.user.profile.handle);
        const result = snapshots.map(x => ({ date: x.mtimeMs, name: x.name, size: x.size }));
        return response.json(result);
    } catch (error) {
        console.error(error);
        return response.status(500).json({ error: 'Failed to get settings snapshots' });
    }
});

router.post('/load-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const content = await readSettingsSnapshot(request.user.directories.backups, request.user.profile.handle, request.body?.name);
        response.type('application/json');
        return response.send(content);
    } catch (error) {
        if (error instanceof SettingsBackupInvalidError) {
            return response.status(400).json({ error: error.message });
        }
        if (error instanceof SettingsBackupNotFoundError) {
            return response.status(404).json({ error: error.message });
        }
        console.error(error);
        return response.status(500).json({ error: 'Failed to load settings snapshot' });
    }
});

router.post('/make-snapshot', async (request, response) => {
    try {
        await backupUserSettingsFile(request.user.directories.root, request.user.directories.backups, request.user.profile.handle, { preventDuplicates: false });
        return response.sendStatus(204);
    } catch (error) {
        console.error(error);
        return response.status(500).json({ error: 'Failed to make settings snapshot' });
    }
});

router.post('/restore-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        await restoreSettingsSnapshot(request.user.directories.root, request.user.directories.backups, request.user.profile.handle, request.body?.name);
        return response.sendStatus(204);
    } catch (error) {
        if (error instanceof SettingsBackupInvalidError) {
            return response.status(400).json({ error: error.message });
        }
        if (error instanceof SettingsBackupNotFoundError) {
            return response.status(404).json({ error: error.message });
        }
        console.error(error);
        return response.status(500).json({ error: 'Failed to restore settings snapshot' });
    }
});

/**
 * Initializes the settings endpoint
 */
export async function init() {
    await backupSettings();
}
