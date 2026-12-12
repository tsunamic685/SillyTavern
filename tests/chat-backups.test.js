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
process.env.SILLYTAVERN_BACKUPS_CHAT_COMPRESSIONLEVEL = '6';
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
        // Existing lengths up to 228 stay backward-compatible; longer names hash-truncate safely
        for (const length of [214, 225, 226, 228]) {
            const name = 'a'.repeat(length);
            await backups.backupChat(backupsDir, name, `contents ${length}`);
            const [file] = await backups.listChatBackups(backupsDir, { key: name });
            expect(file.isCompressed).toBe(length <= 225);
            expect((await backups.readChatBackup(path.join(backupsDir, file.name))).toString()).toBe(`contents ${length}`);
        }

        for (const length of [260, 400]) {
            const name = 'b'.repeat(length);
            const expectedKey = backups.getBackupKey(name);
            expect(expectedKey.length).toBeLessThanOrEqual(222);
            await backups.backupChat(backupsDir, name, `contents ${length}`);
            const [file] = await backups.listChatBackups(backupsDir, { key: expectedKey });
            expect(file.isCompressed).toBe(true);
            expect(file.name.length).toBeLessThanOrEqual(255);
            expect((await backups.readChatBackup(path.join(backupsDir, file.name))).toString()).toBe(`contents ${length}`);

            // Pre-overwrite snapshots also stay within 255 bytes
            const preKey = backups.getBackupKey(name, backups.PRE_OVERWRITE_PREFIX);
            await backups.backupChat(backupsDir, name, `overwrite ${length}`, backups.PRE_OVERWRITE_PREFIX);
            const [preFile] = await backups.listChatBackups(backupsDir, { key: preKey, prefix: backups.PRE_OVERWRITE_PREFIX });
            expect(preFile.name.length).toBeLessThanOrEqual(255);
            expect((await backups.readChatBackup(path.join(backupsDir, preFile.name))).toString()).toBe(`overwrite ${length}`);
        }
    });

    test('same-second distinct backups get collision suffixes and sort newest first', async () => {
        const backupsDir = makeDir('same-second-backups');
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '10';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '0';
        backups.resetChatBackupsForTests();
        try {
            await backups.backupChat(backupsDir, 'Rapid', 'version 1');
            await backups.backupChat(backupsDir, 'Rapid', 'version 2');
            await backups.backupChat(backupsDir, 'Rapid', 'version 3');

            const listed = await backups.listChatBackups(backupsDir, { key: 'rapid' });
            expect(listed).toHaveLength(3);
            const contents = await Promise.all(listed.map(async f => (await backups.readChatBackup(path.join(backupsDir, f.name))).toString('utf8')));
            expect(contents.sort()).toEqual(['version 1', 'version 2', 'version 3']);

            // Force equal mtimeMs to verify tie-break sorting puts _02 > _01 > base
            const fixedSec = 1767225600;
            for (const f of listed) {
                fs.utimesSync(path.join(backupsDir, f.name), fixedSec, fixedSec);
            }
            const tied = await backups.listChatBackups(backupsDir, { key: 'rapid' });
            const tiedContents = await Promise.all(tied.map(async f => (await backups.readChatBackup(path.join(backupsDir, f.name))).toString('utf8')));
            expect(tiedContents).toEqual(['version 3', 'version 2', 'version 1']);
        } finally {
            process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
            backups.resetChatBackupsForTests();
        }
    });

    test('sudden truncation of the same chat creates a protected pre-truncate snapshot, but switching chats does not', async () => {
        const backupsDir = makeDir('truncation-guard');
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '5';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '1';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '0';
        backups.resetChatBackupsForTests();
        try {
            const makeLongChat = (integrity, count) => [
                JSON.stringify({ user_name: 'U', character_name: 'C', chat_metadata: { integrity } }),
                ...Array.from({ length: count }, (_, i) => JSON.stringify({ name: 'C', mes: `msg ${i}` })),
            ].join('\n');

            const fullChat = makeLongChat('chat-uuid-1', 20);
            const differentShortChat = makeLongChat('chat-uuid-2', 2);
            const truncatedChat = makeLongChat('chat-uuid-1', 3);

            await backups.backupChat(backupsDir, 'Hero', fullChat);
            // Different chat of the same character: must NOT trigger pre-truncate
            await backups.backupChat(backupsDir, 'Hero', differentShortChat);
            expect(fs.readdirSync(backupsDir).filter(f => f.startsWith(backups.PRE_TRUNCATE_PREFIX))).toEqual([]);

            // Back to full chat, then suddenly truncated under the same integrity slug
            await backups.backupChat(backupsDir, 'Hero', fullChat);
            await backups.backupChat(backupsDir, 'Hero', truncatedChat);
            const preTruncate = fs.readdirSync(backupsDir).filter(f => f.startsWith(backups.PRE_TRUNCATE_PREFIX));
            expect(preTruncate).toHaveLength(1);
            expect((await backups.readChatBackup(path.join(backupsDir, preTruncate[0]))).toString('utf8')).toBe(fullChat);

            // Even with maxTotalBackups = 1, protected pre-truncate and pre-overwrite snapshots are not evicted
            await backups.backupChat(backupsDir, 'Hero', fullChat, backups.PRE_OVERWRITE_PREFIX);
            backups.resetChatBackupsForTests();
            await backups.backupChat(backupsDir, 'Other', makeLongChat('other-uuid', 2));
            const remaining = fs.readdirSync(backupsDir);
            expect(remaining.some(f => f.startsWith(backups.PRE_TRUNCATE_PREFIX))).toBe(true);
            expect(remaining.some(f => f.startsWith(backups.PRE_OVERWRITE_PREFIX))).toBe(true);

            // UTF-8 BOM header and complete wipe (0 lines) also trigger pre-truncate protection
            const bomDir = makeDir('truncation-guard-bom-wipe');
            const bomFullChat = '\uFEFF' + makeLongChat('bom-uuid-1', 15);
            const bomTruncated = '\uFEFF' + makeLongChat('bom-uuid-1', 2);
            await backups.backupChat(bomDir, 'BomHero', bomFullChat);
            await backups.backupChat(bomDir, 'BomHero', bomTruncated);
            expect(fs.readdirSync(bomDir).filter(f => f.startsWith(backups.PRE_TRUNCATE_PREFIX))).toHaveLength(1);

            const wipeDir = makeDir('truncation-guard-wipe');
            await backups.backupChat(wipeDir, 'WipeHero', fullChat);
            await backups.backupChat(wipeDir, 'WipeHero', '');
            const wipeSnapshots = fs.readdirSync(wipeDir).filter(f => f.startsWith(backups.PRE_TRUNCATE_PREFIX));
            expect(wipeSnapshots).toHaveLength(1);
            expect((await backups.readChatBackup(path.join(wipeDir, wipeSnapshots[0]))).toString('utf8')).toBe(fullChat);
        } finally {
            process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
            process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
            backups.resetChatBackupsForTests();
        }
    });

    test('truncated protected-prefix keys do not collide or deadlock with chat_ keys', async () => {
        const backupsDir = makeDir('prefix-collision-deadlock');
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '5';
        backups.resetChatBackupsForTests();
        try {
            const repeatedTruncate = 'pre_truncate_'.repeat(18);
            const repeatedOverwrite = 'pre_overwrite_'.repeat(17);
            expect(`${backups.CHAT_BACKUPS_PREFIX}${backups.getBackupKey(repeatedTruncate, backups.CHAT_BACKUPS_PREFIX)}`)
                .not.toBe(`${backups.PRE_TRUNCATE_PREFIX}${backups.getBackupKey(repeatedTruncate, backups.PRE_TRUNCATE_PREFIX)}`);
            expect(`${backups.CHAT_BACKUPS_PREFIX}${backups.getBackupKey(repeatedOverwrite, backups.CHAT_BACKUPS_PREFIX)}`)
                .not.toBe(`${backups.PRE_OVERWRITE_PREFIX}${backups.getBackupKey(repeatedOverwrite, backups.PRE_OVERWRITE_PREFIX)}`);

            const longChat = [
                JSON.stringify({ user_name: 'U', character_name: 'C', chat_metadata: { integrity: 'deadlock-test' } }),
                ...Array.from({ length: 15 }, (_, i) => JSON.stringify({ name: 'C', mes: `line ${i}` })),
            ].join('\n');
            const shortChat = [
                JSON.stringify({ user_name: 'U', character_name: 'C', chat_metadata: { integrity: 'deadlock-test' } }),
                JSON.stringify({ name: 'C', mes: 'only one' }),
            ].join('\n');

            await backups.backupChat(backupsDir, repeatedTruncate, longChat);
            // Would self-deadlock if truncated lock IDs collided
            await backups.backupChat(backupsDir, repeatedTruncate, shortChat);
            await backups.waitForChatBackups();
            expect(fs.readdirSync(backupsDir).some(f => f.startsWith(backups.PRE_TRUNCATE_PREFIX))).toBe(true);
        } finally {
            process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
            backups.resetChatBackupsForTests();
        }
    });

    test('rejects path traversal in backup name helpers and deletion/read APIs', async () => {
        const backupsDir = makeDir('traversal-backups');
        const victimFile = path.join(workDir, 'victim.txt');
        fs.writeFileSync(victimFile, 'keep me');

        expect(backups.parseChatBackupName('chat_../../victim_20260101-000000.jsonl.gz')).toBeNull();
        expect(backups.parseChatBackupName('chat_a\\..\\b_20260101-000000.jsonl.gz')).toBeNull();
        expect(backups.parseChatBackupName('chat_a\0b_20260101-000000.jsonl.gz')).toBeNull();
        expect(await backups.readChatBackupByName(backupsDir, '../victim.txt')).toBeNull();
        expect(await backups.readChatBackupByName(backupsDir, 'chat_a\0b_20260101-000000.jsonl.gz')).toBeNull();
        expect(await backups.deleteChatBackup(backupsDir, '../victim.txt')).toBe(false);
        expect(await backups.deleteChatBackup(backupsDir, 'chat_../victim_20260101-000000.jsonl.gz')).toBe(false);
        expect(await backups.deleteMergedChatBackupFile(backupsDir, 'merged-chat_../victim.jsonl.gz')).toBe(false);
        expect(fs.readFileSync(victimFile, 'utf8')).toBe('keep me');
    });

    test('orders numeric collision suffixes numerically even above _99', async () => {
        const backupsDir = makeDir('numeric-suffix-order');
        const fixedSec = 1767225600;
        for (const name of [
            'chat_num_20260101-120000.jsonl.gz',
            'chat_num_20260101-120000_01.jsonl.gz',
            'chat_num_20260101-120000_99.jsonl.gz',
            'chat_num_20260101-120000_100.jsonl.gz',
        ]) {
            const p = path.join(backupsDir, name);
            fs.writeFileSync(p, 'x');
            fs.utimesSync(p, fixedSec, fixedSec);
        }
        const listed = await backups.listChatBackups(backupsDir, { key: 'num' });
        expect(listed.map(x => x.name)).toEqual([
            'chat_num_20260101-120000_100.jsonl.gz',
            'chat_num_20260101-120000_99.jsonl.gz',
            'chat_num_20260101-120000_01.jsonl.gz',
            'chat_num_20260101-120000.jsonl.gz',
        ]);
    });

    test('sync exit backups write atomically and avoid same-second collisions', async () => {
        const backupsDir = makeDir('sync-exit-backups');
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '5';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '0';
        backups.resetChatBackupsForTests();
        try {
            backups.setChatBackupsExiting();
            backups.backupChat(backupsDir, 'SyncChat', 'exit v1');
            backups.backupChat(backupsDir, 'SyncChat', 'exit v2');
            const filesOnDisk = fs.readdirSync(backupsDir).filter(f => !f.endsWith('.tmp'));
            expect(filesOnDisk).toHaveLength(2);
            expect(fs.readdirSync(backupsDir).filter(f => f.endsWith('.tmp'))).toEqual([]);
            const readAll = await Promise.all(filesOnDisk.map(async f => (await backups.readChatBackup(path.join(backupsDir, f))).toString('utf8')));
            expect(readAll.sort()).toEqual(['exit v1', 'exit v2']);
        } finally {
            process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
            backups.resetChatBackupsForTests();
        }
    });

    test('deduplicates toggling between recent states while preserving truncation guard and small retention limits', async () => {
        const backupsDir = makeDir('recent-dedup');
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '10';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '0';
        backups.resetChatBackupsForTests();
        try {
            const makeLongChat = (integrity, count) => [
                JSON.stringify({ user_name: 'U', character_name: 'C', chat_metadata: { integrity } }),
                ...Array.from({ length: count }, (_, i) => JSON.stringify({ name: 'C', mes: `msg ${i}` })),
            ].join('\n');

            const stateA = makeLongChat('toggle-uuid-a', 20);
            const stateB = makeLongChat('toggle-uuid-b', 4);
            const stateC = makeLongChat('toggle-uuid-c', 5);
            const truncatedA = makeLongChat('toggle-uuid-a', 2);

            await backups.backupChat(backupsDir, 'Toggle', stateA);
            await backups.backupChat(backupsDir, 'Toggle', stateB);
            await backups.backupChat(backupsDir, 'Toggle', stateC);
            // Toggling back across recent states should not write duplicate files
            await backups.backupChat(backupsDir, 'Toggle', stateA);
            await backups.backupChat(backupsDir, 'Toggle', stateB);
            await backups.backupChat(backupsDir, 'Toggle', stateA);

            const listed = await backups.listChatBackups(backupsDir, { key: 'toggle' });
            expect(listed).toHaveLength(3);

            // Even though stateA was deduped (not the newest file on disk), active state tracks stateA
            // so sudden truncation of toggle-uuid-a still triggers a protected pre-truncate snapshot
            await backups.backupChat(backupsDir, 'Toggle', truncatedA);
            const preTruncate = fs.readdirSync(backupsDir).filter(f => f.startsWith(backups.PRE_TRUNCATE_PREFIX));
            expect(preTruncate).toHaveLength(1);
            expect((await backups.readChatBackup(path.join(backupsDir, preTruncate[0]))).toString('utf8')).toBe(stateA);

            // Deleting a recent backup allows saving its content again
            const current = await backups.listChatBackups(backupsDir, { key: 'toggle' });
            const entries = await Promise.all(current.map(async f => ({
                name: f.name,
                body: (await backups.readChatBackup(path.join(backupsDir, f.name))).toString('utf8'),
            })));
            const stateBEntry = entries.find(entry => entry.body === stateB);
            expect(stateBEntry).toBeDefined();
            await backups.deleteChatBackup(backupsDir, /** @type {{ name: string }} */ (stateBEntry).name);
            const countAfterDelete = (await backups.listChatBackups(backupsDir, { key: 'toggle' })).length;
            await backups.backupChat(backupsDir, 'Toggle', stateB);
            expect(await backups.listChatBackups(backupsDir, { key: 'toggle' })).toHaveLength(countAfterDelete + 1);

            // Small retention limit (numberOfBackups = 2) only deduplicates the newest backup so re-saving A isn't prematurely evicted by C
            const smallDir = makeDir('recent-dedup-small');
            process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '2';
            backups.resetChatBackupsForTests();
            await backups.backupChat(smallDir, 'Small', 'state-1');
            await backups.backupChat(smallDir, 'Small', 'state-2');
            await backups.backupChat(smallDir, 'Small', 'state-1');
            await backups.backupChat(smallDir, 'Small', 'state-3');
            const smallFiles = await backups.listChatBackups(smallDir, { key: 'small' });
            const smallContents = await Promise.all(smallFiles.map(async f => (await backups.readChatBackup(path.join(smallDir, f.name))).toString('utf8')));
            expect(smallContents.sort()).toEqual(['state-1', 'state-3']);

            // Truncation guard must STILL fire when the truncated/wiped payload matches an earlier backup inside the recent dedup window
            const revertDir = makeDir('recent-dedup-revert-truncate');
            process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '10';
            backups.resetChatBackupsForTests();
            const shortStart = makeLongChat('revert-uuid', 2);
            const midGrow = makeLongChat('revert-uuid', 12);
            const longChat = makeLongChat('revert-uuid', 30);
            await backups.backupChat(revertDir, 'Revert', shortStart);
            await backups.backupChat(revertDir, 'Revert', midGrow);
            await backups.backupChat(revertDir, 'Revert', longChat);
            // Stale tab overwrites longChat with shortStart (which is in recent dedup window)
            await backups.backupChat(revertDir, 'Revert', shortStart);
            const revertSnapshots = fs.readdirSync(revertDir).filter(f => f.startsWith(backups.PRE_TRUNCATE_PREFIX));
            expect(revertSnapshots).toHaveLength(1);
            expect((await backups.readChatBackup(path.join(revertDir, revertSnapshots[0]))).toString('utf8')).toBe(longChat);

            // Wipe guard must STILL fire when newest file on disk is empty ("") while active state is a deduped long chat
            const wipeDir = makeDir('recent-dedup-wipe-newest');
            const longChatWipe = makeLongChat('wipe-active-uuid', 25);
            const otherShort = makeLongChat('other-short-uuid', 3);
            await backups.backupChat(wipeDir, 'WipeActive', longChatWipe);
            await backups.backupChat(wipeDir, 'WipeActive', otherShort);
            await backups.backupChat(wipeDir, 'WipeActive', '');
            // Switch back to longChatWipe (deduped -> active = longChatWipe, newest on disk stays "")
            await backups.backupChat(wipeDir, 'WipeActive', longChatWipe);
            // Now wipe longChatWipe to "" (matches newestState, differs from active)
            await backups.backupChat(wipeDir, 'WipeActive', '');
            const wipeSnapshots = fs.readdirSync(wipeDir).filter(f => f.startsWith(backups.PRE_TRUNCATE_PREFIX));
            expect(wipeSnapshots).toHaveLength(1);
            expect((await backups.readChatBackup(path.join(wipeDir, wipeSnapshots[0]))).toString('utf8')).toBe(longChatWipe);
        } finally {
            process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
            backups.resetChatBackupsForTests();
        }
    });

    test('coalesces rapid overlapping routine backups without coalescing protected snapshots, colliding chat names, or breaking delete/exit ordering', async () => {
        const backupsDir = makeDir('coalesce-backups');
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '20';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '0';
        backups.resetChatBackupsForTests();
        try {
            // Fire v1 (in-flight) followed immediately by v2..v6: v2..v5 coalesce into a single write of v6
            await Promise.all([
                backups.backupChat(backupsDir, 'Coalesce', 'v1'),
                backups.backupChat(backupsDir, 'Coalesce', 'v2'),
                backups.backupChat(backupsDir, 'Coalesce', 'v3'),
                backups.backupChat(backupsDir, 'Coalesce', 'v4'),
                backups.backupChat(backupsDir, 'Coalesce', 'v5'),
                backups.backupChat(backupsDir, 'Coalesce', 'v6'),
            ]);
            const listed = await backups.listChatBackups(backupsDir, { key: 'coalesce' });
            const contents = await Promise.all(listed.map(async f => (await backups.readChatBackup(path.join(backupsDir, f.name))).toString('utf8')));
            expect(contents.sort()).toEqual(['v1', 'v6']);

            // Distinct chat names that collide on the same sanitized backup key must never overwrite each other's queued backups
            const collideDir = makeDir('coalesce-key-collision');
            await Promise.all([
                backups.backupChat(collideDir, 'Hero (v1)', 'paren-1'),
                backups.backupChat(collideDir, 'Hero [v1]', 'bracket-1'),
                backups.backupChat(collideDir, 'Hero (v1)', 'paren-2'),
                backups.backupChat(collideDir, 'Hero (v1)', 'paren-3'),
            ]);
            const collideKey = backups.getBackupKey('Hero (v1)');
            const collideFiles = await backups.listChatBackups(collideDir, { key: collideKey });
            const collideContents = await Promise.all(collideFiles.map(async f => (await backups.readChatBackup(path.join(collideDir, f.name))).toString('utf8')));
            expect(collideContents.sort()).toEqual(['bracket-1', 'paren-1', 'paren-3']);

            // Protected pre-overwrite snapshots must NEVER be coalesced
            await Promise.all([
                backups.backupChat(backupsDir, 'Coalesce', 'ow-1', backups.PRE_OVERWRITE_PREFIX),
                backups.backupChat(backupsDir, 'Coalesce', 'ow-2', backups.PRE_OVERWRITE_PREFIX),
                backups.backupChat(backupsDir, 'Coalesce', 'ow-3', backups.PRE_OVERWRITE_PREFIX),
            ]);
            const preFiles = await backups.listChatBackups(backupsDir, { key: 'coalesce', prefix: backups.PRE_OVERWRITE_PREFIX });
            const preContents = await Promise.all(preFiles.map(async f => (await backups.readChatBackup(path.join(backupsDir, f.name))).toString('utf8')));
            expect(preContents.sort()).toEqual(['ow-1', 'ow-2', 'ow-3']);

            // Causal ordering across deletes: a write queued AFTER deleteChatBackup must not coalesce into a slot BEFORE it
            const orderDir = makeDir('coalesce-delete-order');
            await backups.backupChat(orderDir, 'Order', 'initial');
            const [initialFile] = await backups.listChatBackups(orderDir, { key: 'order' });
            await Promise.all([
                backups.backupChat(orderDir, 'Order', 'in-flight'),
                backups.backupChat(orderDir, 'Order', 'pre-delete-queued'),
                backups.deleteChatBackup(orderDir, initialFile.name),
                backups.backupChat(orderDir, 'Order', 'post-delete-final'),
            ]);
            const afterOrder = await backups.listChatBackups(orderDir, { key: 'order' });
            const afterContents = await Promise.all(afterOrder.map(async f => (await backups.readChatBackup(path.join(orderDir, f.name))).toString('utf8')));
            expect(afterContents).not.toContain('initial');
            expect(afterContents).toContain('pre-delete-queued');
            expect(afterContents).toContain('post-delete-final');

            // Shutdown race: a newer sync exit write cancels any older pending coalesced backup (even after detachment)
            const exitDir = makeDir('coalesce-exit-cancel');
            const p1 = backups.backupChat(exitDir, 'ExitRace (1)', 'v1-inflight');
            const p2 = backups.backupChat(exitDir, 'ExitRace (1)', 'v2-stale-queued');
            // Detach p2 from queuedBackups via a colliding key before exit
            const pOther = backups.backupChat(exitDir, 'ExitRace [1]', 'other-chat-queued');
            backups.setChatBackupsExiting();
            backups.backupChat(exitDir, 'ExitRace (1)', 'v3-newer-sync');
            await Promise.all([p1, p2, pOther]);
            await backups.waitForChatBackups();
            const exitKey = backups.getBackupKey('ExitRace (1)');
            const exitFiles = await backups.listChatBackups(exitDir, { key: exitKey });
            const exitContents = await Promise.all(exitFiles.map(async f => (await backups.readChatBackup(path.join(exitDir, f.name))).toString('utf8')));
            expect(exitContents).toContain('v1-inflight');
            expect(exitContents).toContain('other-chat-queued');
            expect(exitContents).toContain('v3-newer-sync');
            expect(exitContents).not.toContain('v2-stale-queued');
        } finally {
            process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
            backups.resetChatBackupsForTests();
        }
    });
});
