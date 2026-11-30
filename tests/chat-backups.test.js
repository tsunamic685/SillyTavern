import { beforeAll, afterAll, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// chats.js reads these config values at module load. Environment variables take
// precedence over config.yaml, so setting them here lets the module import
// without a config file present. The short throttle interval keeps lodash
// timers from delaying the Jest process while still being long enough that a
// per-user (rather than per-chat) throttle would defer the second chat's backup.
process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '200';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'false';
process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
process.env.SILLYTAVERN_BACKUPS_CHAT_COMPRESS = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_SPACEOUTOLDBACKUPS = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MERGEOLDBACKUPS = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '0';

/** @type {import('../src/endpoints/chats.js')} */
let chats;
/** @type {import('../src/chat-backups.js')} */
let backups;
let workDir;

beforeAll(async () => {
    chats = await import('../src/endpoints/chats.js');
    backups = await import('../src/chat-backups.js');
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-backups-'));
});

afterAll(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
});

/**
 * Builds a minimal chat array like the client sends it.
 * @param {string} message Message text
 * @returns {object[]} Chat array
 */
function makeChat(message) {
    return [
        { user_name: 'User', character_name: 'Char', chat_metadata: {} },
        { name: 'Char', is_user: false, mes: message },
    ];
}

describe('getBackupKey', () => {
    test('keeps plain ASCII names unchanged', () => {
        expect(chats.getBackupKey('Seraphina')).toBe('seraphina');
        expect(chats.getBackupKey('Some Test')).toBe('some_test');
    });

    test('produces distinct stable keys for names that sanitize identically', () => {
        const keyA = chats.getBackupKey('雷电将军');
        const keyB = chats.getBackupKey('测试角色');

        expect(keyA).not.toBe(keyB);
        expect(chats.getBackupKey('雷电将军')).toBe(keyA);
    });
});

describe('chat backups', () => {
    test('chats with equal-length CJK names get independent backups and quotas', async () => {
        const backupsDir = path.join(workDir, 'backups');
        const chatsDir = path.join(workDir, 'chats');
        fs.mkdirSync(backupsDir, { recursive: true });
        fs.mkdirSync(chatsDir, { recursive: true });

        // numberOfBackups is 1: with a shared backup key, the second chat's
        // backup would evict the first; with a shared throttle, it would not be
        // written at the leading edge at all
        await chats.trySaveChat(makeChat('first'), path.join(chatsDir, 'a.jsonl'), true, 'test-user', '雷电将军', backupsDir);
        await chats.trySaveChat(makeChat('second'), path.join(chatsDir, 'b.jsonl'), true, 'test-user', '测试角色', backupsDir);
        // Backups are written in the background
        await backups.waitForChatBackups();

        const backupFiles = fs.readdirSync(backupsDir);
        expect(backupFiles).toHaveLength(2);

        const keyA = chats.getBackupKey('雷电将军');
        const keyB = chats.getBackupKey('测试角色');
        expect(backupFiles.some(f => f.startsWith(`chat_${keyA}_`))).toBe(true);
        expect(backupFiles.some(f => f.startsWith(`chat_${keyB}_`))).toBe(true);
    });
});


/**
 * Creates an empty directory for a test.
 * @param {string} name Directory name
 * @returns {string} Path to the directory
 */
function makeDir(name) {
    const dir = path.join(workDir, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/**
 * Saves a chat and waits for its backup. Each call uses its own user handle, so the
 * per-chat throttle doesn't defer the backup.
 * @param {string} backupsDir Backups directory
 * @param {string} name Chat name
 * @param {string} message Message text
 */
let saveCounter = 0;
async function saveAndBackUp(backupsDir, name, message) {
    const chatsDir = makeDir('chats-' + path.basename(backupsDir));
    await chats.trySaveChat(makeChat(message), path.join(chatsDir, `${name}.jsonl`), false, `user-${saveCounter++}`, name, backupsDir);
    await backups.waitForChatBackups();
}

describe('chat backup files', () => {
    test('a chat named like the start of another chat name does not delete its backups', async () => {
        const backupsDir = makeDir('prefix-backups');
        // numberOfBackups is 1: with prefix matching, Bob's backup would replace Bob Smith's
        await saveAndBackUp(backupsDir, 'Bob Smith', 'hello');
        await saveAndBackUp(backupsDir, 'Bob', 'hi');

        const keys = fs.readdirSync(backupsDir).map(f => backups.parseChatBackupName(f)?.key);
        expect(keys.sort()).toEqual(['bob', 'bob_smith']);
    });

    test('backups are compressed and can be read and listed', async () => {
        const backupsDir = makeDir('compressed-backups');
        await saveAndBackUp(backupsDir, 'Zipped', 'compressed message');

        const [file] = fs.readdirSync(backupsDir);
        expect(file).toMatch(/^chat_zipped_\d{8}-\d{6}\.jsonl\.gz$/);
        const contents = (await backups.readChatBackup(path.join(backupsDir, file))).toString('utf8');
        expect(contents).toBe(makeChat('compressed message').map(m => JSON.stringify(m)).join('\n'));

        const info = await chats.getChatInfo(path.join(backupsDir, file));
        expect(info.file_name).toBe(file);
        expect(info.chat_items).toBe(1);
        expect(info.mes).toBe('compressed message');

        const listed = await backups.listChatBackups(backupsDir);
        expect(listed.map(f => f.name)).toEqual([file]);
        expect(listed[0].isCompressed).toBe(true);
    });

    test('a backup identical to the previous one is not written again', async () => {
        const backupsDir = makeDir('identical-backups');
        await saveAndBackUp(backupsDir, 'Same', 'unchanged');
        const first = fs.readdirSync(backupsDir);
        // A new backup would replace the old one, since only one is kept: it must not be written at all
        const firstStats = fs.statSync(path.join(backupsDir, first[0]));
        await new Promise(resolve => setTimeout(resolve, 20));
        await saveAndBackUp(backupsDir, 'Same', 'unchanged');
        const second = fs.readdirSync(backupsDir);
        expect(second).toEqual(first);
        expect(fs.statSync(path.join(backupsDir, second[0])).mtimeMs).toBe(firstStats.mtimeMs);
    });

    test('uncompressed backups from before are still listed and read', async () => {
        const backupsDir = makeDir('old-backups');
        const data = makeChat('old backup').map(m => JSON.stringify(m)).join('\n');
        fs.writeFileSync(path.join(backupsDir, 'chat_old_20240101-120000.jsonl'), data);
        fs.writeFileSync(path.join(backupsDir, 'chat_older_format.jsonl'), data);

        const recognized = await backups.listChatBackups(backupsDir);
        expect(recognized.map(f => f.name)).toEqual(['chat_old_20240101-120000.jsonl']);
        const all = await backups.listChatBackups(backupsDir, { includeOtherNames: true });
        expect(all.map(f => f.name).sort()).toEqual(['chat_old_20240101-120000.jsonl', 'chat_older_format.jsonl']);
        expect((await backups.readChatBackup(path.join(backupsDir, all[0].name))).toString('utf8')).toBe(data);
    });
});

describe('selectSpacedOutBackups', () => {
    const HOUR = 60 * 60 * 1000;
    const DAY = 24 * HOUR;
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);

    test('keeps the recent backups, then one per hour, day and week', () => {
        // A backup every 10 minutes for 60 days, newest first
        const files = [];
        for (let time = now; time > now - 60 * DAY; time -= 10 * 60 * 1000) {
            files.push({ name: String(time), key: 'k', isCompressed: true, mtimeMs: time, size: 1 });
        }
        const kept = backups.selectSpacedOutBackups(files, now);

        // The 10 most recent ones
        expect(kept.slice(0, 10)).toEqual(files.slice(0, 10));
        // Then at most one per hour within a day, one per day within a month, one per week before that
        const older = kept.slice(10);
        const lastDay = older.filter(f => now - f.mtimeMs < DAY);
        const lastMonth = older.filter(f => now - f.mtimeMs >= DAY && now - f.mtimeMs < 30 * DAY);
        const beyond = older.filter(f => now - f.mtimeMs >= 30 * DAY);
        expect(new Set(lastDay.map(f => Math.floor(f.mtimeMs / HOUR))).size).toBe(lastDay.length);
        expect(new Set(lastMonth.map(f => Math.floor(f.mtimeMs / DAY))).size).toBe(lastMonth.length);
        expect(lastDay.length).toBeGreaterThanOrEqual(22);
        expect(lastMonth.length).toBeGreaterThanOrEqual(28);
        expect(beyond.length).toBeGreaterThanOrEqual(4);
        expect(beyond.length).toBeLessThanOrEqual(6);
        // Kept backups stay in order, newest first
        expect(kept.map(f => f.mtimeMs)).toEqual([...kept].sort((a, b) => b.mtimeMs - a.mtimeMs).map(f => f.mtimeMs));
    });
});

describe('total backup size limit', () => {
    afterAll(() => {
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '0';
        backups.resetChatBackupsForTests();
    });

    test('deletes the oldest backups of all chats over the limit', async () => {
        const backupsDir = makeDir('size-limit-backups');
        const data = 'x'.repeat(1000);
        // Three older backups of 1000 bytes each, of different chats
        for (const [index, name] of ['a', 'b', 'c'].entries()) {
            const file = path.join(backupsDir, `chat_${name}_2024010${index + 1}-120000.jsonl`);
            fs.writeFileSync(file, data);
            const time = new Date(Date.UTC(2024, 0, index + 1)).getTime() / 1000;
            fs.utimesSync(file, time, time);
        }

        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '2500b';
        backups.resetChatBackupsForTests();
        await saveAndBackUp(backupsDir, 'New', 'newest');

        // The new backup and the newest older ones fit in 2500 bytes; the oldest is deleted
        const remaining = fs.readdirSync(backupsDir).sort();
        expect(remaining.some(f => f.startsWith('chat_new_'))).toBe(true);
        expect(remaining).toContain('chat_c_20240103-120000.jsonl');
        expect(remaining).not.toContain('chat_a_20240101-120000.jsonl');
    });

    test('a backup that could not be written leaves no temporary file', async () => {
        const backupsDir = path.join(workDir, 'backups-full');
        fs.mkdirSync(backupsDir);
        const { writeFile } = fs.promises;
        const { error } = console;
        console.error = () => { };
        fs.promises.writeFile = async (file, contents) => {
            await writeFile(file, contents.subarray(0, 1));
            throw new Error('ENOSPC');
        };
        try {
            await backups.backupChat(backupsDir, 'Full', 'contents');
        } finally {
            fs.promises.writeFile = writeFile;
            console.error = error;
        }
        expect(fs.readdirSync(backupsDir)).toEqual([]);
        await backups.backupChat(backupsDir, 'Full', 'contents');
        expect(fs.readdirSync(backupsDir)).toHaveLength(1);
    });

    test('chats with very long names are backed up', async () => {
        const backupsDir = path.join(workDir, 'backups-long');
        fs.mkdirSync(backupsDir);
        // The longest name that fits without compression
        for (const length of [214, 225, 226, 228]) {
            const name = 'a'.repeat(length);
            await backups.backupChat(backupsDir, name, `contents ${length}`);
            const [file] = await backups.listChatBackups(backupsDir, { key: name });
            expect(file.isCompressed).toBe(length <= 225);
            expect((await backups.readChatBackup(path.join(backupsDir, file.name))).toString()).toBe(`contents ${length}`);
        }
    });
});
