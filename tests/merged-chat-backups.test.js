import { beforeEach, afterAll, describe, test, expect, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALSIZE = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '200';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_COMPRESS = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_COMPRESSIONLEVEL = '6';
process.env.SILLYTAVERN_BACKUPS_CHAT_SPACEOUTOLDBACKUPS = 'false';
process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '50';
process.env.SILLYTAVERN_BACKUPS_CHAT_MERGEOLDBACKUPS = 'true';

const backups = await import('../src/chat-backups.js');
const { getChatInfo } = await import('../src/endpoints/chats.js');
const script = path.resolve('..', 'extract-chat-backups.mjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-merged-'));
const directory = path.join(root, 'user', 'backups');
const mergedName = 'merged-chat_bob.jsonl.gz';

beforeEach(() => {
    backups.resetChatBackupsForTests();
    process.env.SILLYTAVERN_BACKUPS_CHAT_MERGEOLDBACKUPS = 'true';
    process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '50';
    process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/**
 * Creates backups of a chat that gets longer with each of them.
 * @param {number} count Number of backups
 * @param {string} [key] Backup key
 * @returns {Map<string, Buffer>} Contents by file name
 */
function createBackups(count, key = 'bob') {
    const result = new Map();
    const lines = [JSON.stringify({ chat_metadata: {}, user_name: 'u', character_name: 'c' })];
    for (let i = 0; i < count; i++) {
        lines.push(JSON.stringify({ name: 'c', mes: `message ${i} “ü” 😀 ${Array.from({ length: 20 }, (_, n) => crypto.createHash('sha512').update(`${i} ${n}`).digest('base64')).join(' ')}`, send_date: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z` }));
        const name = `chat_${key}_202601${String(1 + Math.floor(i / 24)).padStart(2, '0')}-${String(i % 24).padStart(2, '0')}0000.jsonl.gz`;
        const data = Buffer.from(lines.join('\n'));
        fs.writeFileSync(path.join(directory, name), zlib.gzipSync(data));
        fs.utimesSync(path.join(directory, name), 1767225600 + i * 3600, 1767225600 + i * 3600);
        result.set(name, data);
    }
    return result;
}

const files = () => fs.readdirSync(directory).sort();

describe('merging chat backups', () => {
    test('is disabled by default', async () => {
        process.env.SILLYTAVERN_BACKUPS_CHAT_MERGEOLDBACKUPS = 'false';
        const created = createBackups(20);
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(0);
        await backups.backupChat(directory, 'bob', 'new');
        expect(files()).toEqual(expect.arrayContaining([...created.keys()]));
        expect(files()).not.toContain(mergedName);
    });

    test('keeps the 5 newest files, and every backup with the same contents', async () => {
        const created = createBackups(20);
        const before = await backups.listChatBackups(directory, { key: 'bob' });
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(15);
        expect(files()).toEqual([...[...created.keys()].slice(15), mergedName].sort());

        const after = await backups.listChatBackups(directory, { key: 'bob' });
        expect(after.map(x => [x.name, x.key, Math.round(x.mtimeMs)])).toEqual(before.map(x => [x.name, x.key, Math.round(x.mtimeMs)]));
        for (const [name, data] of created) {
            expect((await backups.readChatBackupByName(directory, name)).equals(data)).toBe(true);
        }
    });

    test('keeps the information that is shown for the backups', async () => {
        const created = createBackups(14);
        const special = ['', '{}', '{"chat_metadata":{}}', '{"chat_metadata":{}}\n{"name":"c","mes":""}', '{"chat_metadata":{}}\n{"name":"c","mes":"x"}\n', '{"chat_metadata":{}}\r\n{"name":"c","mes":"y","send_date":5}\r\n', '{"chat_metadata":{}}\n{broken'];
        special.forEach((data, i) => {
            const name = `chat_bob_20250101-00000${i}.jsonl.gz`;
            fs.writeFileSync(path.join(directory, name), zlib.gzipSync(data));
            fs.utimesSync(path.join(directory, name), 1700000000 + i, 1700000000 + i);
            created.set(name, Buffer.from(data));
        });
        const expected = new Map();
        for (const name of created.keys()) {
            const { chat_items, mes, last_mes } = await getChatInfo(path.join(directory, name));
            expected.set(name, { chat_items, mes: mes.length > 400 ? `...${mes.slice(-400)}` : mes, last_mes });
        }
        await backups.mergeAllOldChatBackups(directory);
        const merged = (await backups.listChatBackups(directory)).filter(x => x.merged);
        expect(merged).toHaveLength(16);
        for (const { name, merged: { chat_items, mes, last_mes } } of merged) {
            expect({ name, chat_items, mes, last_mes }).toEqual({ name, ...expected.get(name) });
            expect((await backups.readChatBackupByName(directory, name)).equals(created.get(name))).toBe(true);
        }
    });

    test('adds to merged backups later, and only in batches', async () => {
        createBackups(10);
        await backups.mergeAllOldChatBackups(directory);
        expect(files()).toHaveLength(6);
        for (let i = 0; i < 4; i++) {
            fs.writeFileSync(path.join(directory, `chat_bob_2027010${i + 1}-000000.jsonl.gz`), zlib.gzipSync(`new ${i}`));
        }
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(0);
        await backups.backupChat(directory, 'bob', 'newest');
        expect(files()).toHaveLength(6);
        expect(await backups.listChatBackups(directory, { key: 'bob' })).toHaveLength(15);
    });

    test('does not mix chats whose names start the same', async () => {
        createBackups(12, 'bob');
        createBackups(12, 'bob_smith');
        await backups.mergeAllOldChatBackups(directory);
        expect(await backups.listChatBackups(directory, { key: 'bob' })).toHaveLength(12);
        expect(await backups.listChatBackups(directory, { key: 'bob_smith' })).toHaveLength(12);
        expect(files()).toEqual(expect.arrayContaining([mergedName, 'merged-chat_bob_smith.jsonl.gz']));
    });

    test('applies the limits to merged backups', async () => {
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '8';
        const created = createBackups(20);
        await backups.mergeAllOldChatBackups(directory);
        await backups.backupChat(directory, 'bob', 'newest');
        const names = (await backups.listChatBackups(directory, { key: 'bob' })).map(x => x.name);
        expect(names).toHaveLength(8);
        expect(names.slice(1)).toEqual([...created.keys()].reverse().slice(0, 7));
    });

    test('applies the total limit to merged backups, and deletes empty merged files', async () => {
        createBackups(20);
        createBackups(12, 'zoe');
        await backups.mergeAllOldChatBackups(directory);
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '1';
        backups.resetChatBackupsForTests();
        await backups.backupChat(directory, 'zoe', 'newest');
        expect(await backups.listChatBackups(directory)).toHaveLength(1);
        expect(files().filter(x => x.startsWith('merged-'))).toEqual([]);
    });

    test('deletes a single merged backup', async () => {
        const created = createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const [first, second] = [...created.keys()];
        expect(await backups.deleteMergedChatBackup(directory, first)).toBe(true);
        expect(await backups.deleteMergedChatBackup(directory, first)).toBe(false);
        expect(await backups.deleteMergedChatBackup(directory, '../x')).toBe(false);
        expect(await backups.readChatBackupByName(directory, first)).toBeNull();
        expect((await backups.readChatBackupByName(directory, second)).equals(created.get(second))).toBe(true);
    });

    test('merged backups stay usable after it is disabled again', async () => {
        const created = createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        process.env.SILLYTAVERN_BACKUPS_CHAT_MERGEOLDBACKUPS = 'false';
        backups.resetChatBackupsForTests();
        expect(await backups.listChatBackups(directory)).toHaveLength(12);
        for (const [name, data] of created) {
            expect((await backups.readChatBackupByName(directory, name)).equals(data)).toBe(true);
        }
    });

    test('never loses files if something is wrong', async () => {
        const created = createBackups(12);
        // Not valid UTF-8, and not valid gzip
        fs.writeFileSync(path.join(directory, 'chat_bob_20200101-000000.jsonl.gz'), zlib.gzipSync(Buffer.from([0xff, 0xfe, 0x00])));
        fs.writeFileSync(path.join(directory, 'chat_bob_20200101-000001.jsonl.gz'), 'not gzip');
        [0, 1].forEach(i => fs.utimesSync(path.join(directory, `chat_bob_20200101-00000${i}.jsonl.gz`), 1000 + i, 1000 + i));
        await backups.mergeAllOldChatBackups(directory);
        expect(files()).toEqual(expect.arrayContaining(['chat_bob_20200101-000000.jsonl.gz', 'chat_bob_20200101-000001.jsonl.gz', mergedName]));
        expect((await backups.listChatBackups(directory)).filter(x => x.merged)).toHaveLength(7);

        // An unsupported newer format version is never quarantined or replaced
        const futureVersion = zlib.gzipSync(JSON.stringify({ version: 99, backups: [] }) + '\n');
        fs.writeFileSync(path.join(directory, mergedName), futureVersion);
        const more = createBackups(24);
        const beforeFuture = files();
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(0);
        expect(files()).toEqual(beforeFuture);
        expect(fs.readFileSync(path.join(directory, mergedName)).equals(futureVersion)).toBe(true);
        expect(created.size).toBeLessThan(more.size);

        // A genuinely damaged merged file is quarantined with its exact bytes preserved, unblocking new merges
        fs.writeFileSync(path.join(directory, mergedName), 'damaged');
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(19);
        const quarantined = files().filter(x => x.startsWith('corrupt-merged-chat_bob_'));
        expect(quarantined).toHaveLength(1);
        expect(fs.readFileSync(path.join(directory, quarantined[0]), 'utf8')).toBe('damaged');
        for (const [name, data] of more) {
            expect((await backups.readChatBackupByName(directory, name)).equals(data)).toBe(true);
        }
    });

    test('rescues intact entries from a truncated merged file on read and quarantine-salvages on merge', async () => {
        const created = createBackups(30);
        await backups.mergeAllOldChatBackups(directory);
        const mergedPath = path.join(directory, mergedName);
        const original = fs.readFileSync(mergedPath);
        const truncated = original.subarray(0, Math.floor(original.length * 0.85));
        fs.writeFileSync(mergedPath, truncated);

        // Intact earliest entries can still be read directly via lenient Z_SYNC_FLUSH salvage
        const names = [...created.keys()];
        expect((await backups.readChatBackupByName(directory, names[0])).equals(created.get(names[0]))).toBe(true);
        // Damaged tail entry inside the truncated archive still throws
        await expect(backups.readChatBackupByName(directory, names[24])).rejects.toThrow();

        // Adding a new merge batch quarantines the truncated file and preserves all salvaged + new entries
        for (let i = 0; i < 6; i++) {
            const name = `chat_bob_2027020${i + 1}-000000.jsonl.gz`;
            const data = Buffer.from(`new backup ${i}`);
            fs.writeFileSync(path.join(directory, name), zlib.gzipSync(data));
            fs.utimesSync(path.join(directory, name), 1800000000 + i, 1800000000 + i);
            created.set(name, data);
        }
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(6);
        const quarantined = files().filter(x => x.startsWith('corrupt-merged-chat_bob_'));
        expect(quarantined).toHaveLength(1);
        expect(fs.readFileSync(path.join(directory, quarantined[0])).equals(truncated)).toBe(true);
        // Earliest salvaged backup and newly merged backups are all readable in the rebuilt merged file
        expect((await backups.readChatBackupByName(directory, names[0])).equals(created.get(names[0]))).toBe(true);
        expect((await backups.readChatBackupByName(directory, 'chat_bob_20270201-000000.jsonl.gz')).toString()).toBe('new backup 0');
    });

    test('deletes a whole merged file safely and invalidates cache', async () => {
        createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        expect(await backups.listChatBackups(directory, { key: 'bob' })).toHaveLength(12);
        expect(await backups.deleteMergedChatBackupFile(directory, mergedName)).toBe(true);
        expect(await backups.deleteMergedChatBackupFile(directory, mergedName)).toBe(false);
        expect(await backups.listChatBackups(directory, { key: 'bob' })).toHaveLength(5);
    });

    test('quarantine preserves original file even if post-rename directory sync fails, and handles long names and repeated corruptions', async () => {
        // Post-rename sync failure must not delete the quarantined copy or leave stale indexCache
        createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const mergedPath = path.join(directory, mergedName);
        fs.writeFileSync(mergedPath, 'corrupt-1');
        // Second batch to merge
        for (let i = 0; i < 6; i++) {
            const name = `chat_bob_2027030${i + 1}-000000.jsonl.gz`;
            fs.writeFileSync(path.join(directory, name), zlib.gzipSync(`b1 ${i}`));
            fs.utimesSync(path.join(directory, name), 1810000000 + i, 1810000000 + i);
        }
        const origOpen = fs.promises.open;
        const openSpy = jest.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, ...rest) => {
            if (path.resolve(String(target)) === path.resolve(directory) && flags === 'r') {
                const err = new Error('EIO');
                /** @type {any} */ (err).code = 'EIO';
                throw err;
            }
            return origOpen(target, flags, ...rest);
        });
        try {
            expect(await backups.mergeAllOldChatBackups(directory)).toBe(6);
        } finally {
            openSpy.mockRestore();
        }
        const firstQuarantined = files().filter(x => x.startsWith('corrupt-merged-chat_bob_'));
        expect(firstQuarantined).toHaveLength(1);
        expect(fs.readFileSync(path.join(directory, firstQuarantined[0]), 'utf8')).toBe('corrupt-1');
        expect((await backups.readChatBackupByName(directory, 'chat_bob_20270301-000000.jsonl.gz')).toString()).toBe('b1 0');

        // Same-second second corruption gets a distinct quarantine filename
        fs.writeFileSync(mergedPath, 'corrupt-2');
        for (let i = 0; i < 6; i++) {
            const name = `chat_bob_2027040${i + 1}-000000.jsonl.gz`;
            fs.writeFileSync(path.join(directory, name), zlib.gzipSync(`b2 ${i}`));
            fs.utimesSync(path.join(directory, name), 1820000000 + i, 1820000000 + i);
        }
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(6);
        const allQuarantined = files().filter(x => x.startsWith('corrupt-merged-chat_bob_'));
        expect(allQuarantined).toHaveLength(2);

        // Long key near 255 bytes quarantines without ENAMETOOLONG
        const longKey = 'z'.repeat(225);
        createBackups(12, longKey);
        await backups.mergeAllOldChatBackups(directory);
        fs.writeFileSync(path.join(directory, `merged-chat_${longKey}.jsonl.gz`), 'corrupt-long');
        for (let i = 0; i < 6; i++) {
            const name = `chat_${longKey}_2027050${i + 1}-000000.jsonl.gz`;
            fs.writeFileSync(path.join(directory, name), zlib.gzipSync(`long ${i}`));
            fs.utimesSync(path.join(directory, name), 1830000000 + i, 1830000000 + i);
        }
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(6);
        const longQuarantined = files().filter(x => x.startsWith('corrupt-merged-chat_z'));
        expect(longQuarantined).toHaveLength(1);
        expect(longQuarantined[0].length).toBeLessThanOrEqual(255);
        expect(fs.readFileSync(path.join(directory, longQuarantined[0]), 'utf8')).toBe('corrupt-long');
    });

    test('readChatBackupByName returns null if merged file vanishes mid-read', async () => {
        const created = createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const [firstName] = created.keys();
        fs.unlinkSync(path.join(directory, mergedName));
        expect(await backups.readChatBackupByName(directory, firstName)).toBeNull();
    });

    test('can be repeated after it was interrupted before the files were deleted', async () => {
        const created = createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const merged = fs.readFileSync(path.join(directory, mergedName));
        for (const [name, data] of created) {
            fs.writeFileSync(path.join(directory, name), zlib.gzipSync(data));
        }
        expect(await backups.listChatBackups(directory)).toHaveLength(12);
        await backups.mergeAllOldChatBackups(directory);
        expect(await backups.listChatBackups(directory)).toHaveLength(12);
        expect(files()).toHaveLength(6);
        expect(fs.readFileSync(path.join(directory, mergedName)).equals(merged)).toBe(true);
    });

    test('deletes temporary files that were left behind', async () => {
        const hash = 'a'.repeat(40);
        const leftovers = [`${mergedName}.1.tmp`, `${mergedName}.${process.pid}.tmp`, `chat_${hash}.1.tmp`, `merged-${hash}.1.tmp`, 'chat_bob_20260101-000000.jsonl.gz.1.tmp'];
        const others = ['other.1.tmp', 'merged-other.1.tmp', 'chat_other.1.tmp', 'chat_bob_20260101-000000.jsonl.gz'];
        for (const name of [...leftovers, ...others]) {
            fs.writeFileSync(path.join(directory, name), 'x');
            fs.utimesSync(path.join(directory, name), 1767225600, 1767225600);
        }
        // Still being written
        fs.writeFileSync(path.join(directory, `${mergedName}.2.tmp`), 'x');
        await backups.deleteLeftoverFiles(directory);
        expect(files()).toEqual([...others, `${mergedName}.2.tmp`].sort());
        await backups.deleteLeftoverFiles(path.join(directory, 'missing'));
    });

    test('does not rewrite the merged file for every new backup at the limit', async () => {
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '20';
        createBackups(20);
        await backups.mergeAllOldChatBackups(directory);
        const original = fs.readFileSync(path.join(directory, mergedName));
        for (let i = 0; i < 4; i++) {
            // Backups in the same second have the same name
            const name = `chat_bob_20260201-00000${i}.jsonl.gz`;
            fs.writeFileSync(path.join(directory, name), zlib.gzipSync(String(i)));
            fs.utimesSync(path.join(directory, name), 1769904000 + i, 1769904000 + i);
        }
        await backups.backupChat(directory, 'bob', 'newest');
        // 5 over the limit, so they are deleted, and 5 more are merged
        expect(await backups.listChatBackups(directory, { key: 'bob' })).toHaveLength(20);
        expect(fs.readFileSync(path.join(directory, mergedName)).equals(original)).toBe(false);

        const rewritten = fs.readFileSync(path.join(directory, mergedName));
        await new Promise(resolve => setTimeout(resolve, 1100));
        await backups.backupChat(directory, 'bob', 'one more');
        expect(await backups.listChatBackups(directory, { key: 'bob' })).toHaveLength(21);
        expect(fs.readFileSync(path.join(directory, mergedName)).equals(rewritten)).toBe(true);
    });

    test('deletes backups while they are being merged', async () => {
        for (let delay = 0; delay < 20; delay++) {
            fs.rmSync(directory, { recursive: true });
            fs.mkdirSync(directory);
            const [, name] = createBackups(20).keys();
            const merging = backups.mergeAllOldChatBackups(directory);
            await new Promise(resolve => setTimeout(resolve, delay));
            expect(await backups.deleteChatBackup(directory, name)).toBe(true);
            await merging;
            expect((await backups.listChatBackups(directory)).map(x => x.name)).not.toContain(name);
        }
    });

    test('deletes other backups if the merged file is damaged', async () => {
        const names = [...createBackups(20).keys()];
        await backups.mergeAllOldChatBackups(directory);
        const mergedPath = path.join(directory, mergedName);
        fs.writeFileSync(mergedPath, fs.readFileSync(mergedPath).subarray(0, -2000));
        expect(await backups.deleteChatBackup(directory, names[19])).toBe(true);
        await expect(backups.deleteChatBackup(directory, names[0])).rejects.toThrow();
        fs.writeFileSync(mergedPath, 'x');
        expect(await backups.deleteChatBackup(directory, names[18])).toBe(true);
        expect(files()).not.toContain(names[18]);
        expect(files()).toContain(mergedName);
        expect(await backups.deleteChatBackup(directory, 'chat_old.jsonl')).toBe(false);
    });

    test('backups and merging at the same time keep everything', async () => {
        createBackups(30);
        await Promise.all([
            backups.mergeAllOldChatBackups(directory),
            backups.backupChat(directory, 'bob', 'a'),
            backups.mergeAllOldChatBackups(directory),
            backups.deleteMergedChatBackup(directory, 'chat_bob_20260101-000000.jsonl.gz'),
        ]);
        const list = await backups.listChatBackups(directory, { key: 'bob' });
        expect(list.length).toBeGreaterThanOrEqual(30);
        for (const file of list) {
            expect(await backups.readChatBackupByName(directory, file.name)).not.toBeNull();
        }
    });

    test('deletes leftover temporary files from pre-overwrite and pre-truncate backups', async () => {
        const preOverwriteTmp = `chat_pre_overwrite_${'a'.repeat(40)}.1.tmp`;
        const preTruncateTmp = `chat_pre_truncate_${'b'.repeat(40)}.1.tmp`;
        for (const tmp of [preOverwriteTmp, preTruncateTmp]) {
            const filePath = path.join(directory, tmp);
            fs.writeFileSync(filePath, 'x');
            fs.utimesSync(filePath, 1767225600, 1767225600);
        }
        await backups.deleteLeftoverFiles(directory);
        expect(files()).not.toContain(preOverwriteTmp);
        expect(files()).not.toContain(preTruncateTmp);
    });

    test('keeps merged backups listed if a duplicate standalone file vanishes before stat', async () => {
        const created = createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const [firstName, firstData] = [...created][0];
        const firstPath = path.join(directory, firstName);
        fs.writeFileSync(firstPath, zlib.gzipSync(firstData));

        const origStat = fs.promises.stat;
        const statSpy = jest.spyOn(fs.promises, 'stat').mockImplementation(async (target, ...args) => {
            if (target === firstPath) {
                const error = new Error('ENOENT');
                /** @type {any} */ (error).code = 'ENOENT';
                throw error;
            }
            return origStat(target, ...args);
        });
        try {
            const list = await backups.listChatBackups(directory, { key: 'bob' });
            expect(list.map(x => x.name)).toContain(firstName);
        } finally {
            statSpy.mockRestore();
        }
    });

    test('stops merging remaining chats when exiting, and writes sync backup after newest was deleted', async () => {
        createBackups(12, 'bob');
        createBackups(12, 'alice');
        backups.setChatBackupsExiting();
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(0);

        backups.resetChatBackupsForTests();
        await backups.backupChat(directory, 'carol', 'same-data');
        const [{ name }] = await backups.listChatBackups(directory, { key: 'carol' });
        await backups.deleteChatBackup(directory, name);
        expect(await backups.listChatBackups(directory, { key: 'carol' })).toHaveLength(0);

        backups.setChatBackupsExiting();
        backups.backupChat(directory, 'carol', 'same-data');
        expect(await backups.listChatBackups(directory, { key: 'carol' })).toHaveLength(1);
    });

    test('clusters line versions by slot for better v1 gzip compression while staying compatible with extract-chat-backups', async () => {
        // Deterministic pseudo-prose so gzip's 32 KiB window actually matters
        let seed = 42;
        const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
        const words = Array.from({ length: 2000 }, (_, i) => `w${i.toString(36)}q`);
        const prose = (n) => Array.from({ length: n }, () => words[Math.floor(rand() * words.length)]).join(' ');

        const baseHeader = { user_name: 'U', character_name: 'C', chat_metadata: { note: prose(1200) } };
        const msgs = Array.from({ length: 20 }, () => ({ name: 'C', mes: prose(120) }));
        const created = new Map();
        const naiveSeen = new Set();

        for (let s = 0; s < 16; s++) {
            const header = structuredClone(baseHeader);
            header.chat_metadata.save = s;
            // Add >32 KiB of new messages between backups and edit early slot 3
            for (let k = 0; k < 10; k++) {
                msgs.push({ name: 'C', mes: prose(120) });
            }
            msgs[2].mes += ` edit_${s}`;
            const chatLines = [JSON.stringify(header), ...msgs.map(m => JSON.stringify(m))];
            for (const line of chatLines) {
                naiveSeen.add(line);
            }
            const name = `chat_clust_202601${String(1 + Math.floor(s / 24)).padStart(2, '0')}-${String(s % 24).padStart(2, '0')}0000.jsonl.gz`;
            const data = Buffer.from(chatLines.join('\n'), 'utf8');
            const filePath = path.join(directory, name);
            fs.writeFileSync(filePath, zlib.gzipSync(data));
            fs.utimesSync(filePath, 1767225600 + s * 3600, 1767225600 + s * 3600);
            created.set(name, data);
        }

        expect(await backups.mergeAllOldChatBackups(directory)).toBe(11);
        const mergedPath = path.join(directory, 'merged-chat_clust.jsonl.gz');
        const mergedBytes = fs.readFileSync(mergedPath);
        const decompressed = zlib.gunzipSync(mergedBytes).toString('utf8');
        const decompressedLines = decompressed.split('\n');
        const index = JSON.parse(decompressedLines.shift());
        expect(index.version).toBe(1);
        expect(index.backups).toHaveLength(11);

        // Slot 0 headers (all 11 distinct versions) should be clustered consecutively at the start of the pool
        for (let i = 0; i < 11; i++) {
            expect(JSON.parse(decompressedLines[i]).chat_metadata.save).toBe(i);
        }

        // Clustered merged file should beat naive insertion-order gzip on the exact same unique lines
        const naivePool = [...naiveSeen];
        const naiveGzipped = zlib.gzipSync(Buffer.from(`${JSON.stringify(index)}\n${naivePool.slice(0, decompressedLines.length).join('\n')}`, 'utf8'));
        expect(mergedBytes.length).toBeLessThan(naiveGzipped.length);

        // Every backup reads back byte-for-byte identically
        for (const [name, data] of created) {
            expect((await backups.readChatBackupByName(directory, name)).equals(data)).toBe(true);
        }

        // Standalone CLI extractor verifies and extracts clustered v1 archives cleanly
        const verifyOutput = execFileSync(process.execPath, [script, '--verify', root], { encoding: 'utf8', stdio: 'pipe' });
        expect(verifyOutput).toContain('Verified 16 chat backups');
    });

    test('handles incremental merges/removals with repeated lines, multi-byte UTF-8 across chunks, and legacy v1 files', async () => {
        const { addMergedBackups, removeMergedBackups, readMergedBackup } = await import('../src/merged-chat-backups.js');
        const mergedPath = path.join(directory, mergedName);

        // Build >128 KiB chats containing repeated lines (non-monotonic ranges) and multi-byte UTF-8
        const repeatedLine = JSON.stringify({ name: 'u', mes: 'Continue 🚀 日本語 — café' });
        const bigMsg = (i) => JSON.stringify({ name: 'c', mes: `Turn ${i}: ${'🌍世界é'.repeat(2000)}` });
        const b1 = Buffer.from([JSON.stringify({ chat_metadata: { v: 1 } }), repeatedLine, bigMsg(1), repeatedLine, bigMsg(2)].join('\n'), 'utf8');
        const b2 = Buffer.from([JSON.stringify({ chat_metadata: { v: 2 } }), repeatedLine, bigMsg(1), repeatedLine, bigMsg(2), bigMsg(3), repeatedLine].join('\n'), 'utf8');
        const b3 = Buffer.from([JSON.stringify({ chat_metadata: { v: 3 } }), repeatedLine, bigMsg(1), bigMsg(4)].join('\n'), 'utf8');

        // Start from a legacy non-clustered v1 merged file with duplicate lines in the pool and omitted optional fields
        const b1Lines = b1.toString('utf8').split('\n');
        const legacyIndex = {
            version: 1,
            backups: [{
                name: 'chat_bob_20260101-000000.jsonl.gz',
                mtimeMs: 1000,
                sha256: crypto.createHash('sha256').update(b1).digest('hex'),
                ranges: [[0, 4]],
            }],
        };
        fs.writeFileSync(mergedPath, zlib.gzipSync(`${JSON.stringify(legacyIndex)}\n${b1Lines.join('\n')}`));

        // Incrementally add b2 and b3 without re-materializing b1
        const added = await addMergedBackups(mergedPath, [
            { name: 'chat_bob_20260101-010000.jsonl.gz', mtimeMs: 2000, data: b2 },
            { name: 'chat_bob_20260101-020000.jsonl.gz', mtimeMs: 3000, data: b3 },
        ]);
        expect(added).toEqual(['chat_bob_20260101-010000.jsonl.gz', 'chat_bob_20260101-020000.jsonl.gz']);

        expect((await readMergedBackup(mergedPath, 'chat_bob_20260101-000000.jsonl.gz')).equals(b1)).toBe(true);
        expect((await readMergedBackup(mergedPath, 'chat_bob_20260101-010000.jsonl.gz')).equals(b2)).toBe(true);
        expect((await readMergedBackup(mergedPath, 'chat_bob_20260101-020000.jsonl.gz')).equals(b3)).toBe(true);
        expect(await readMergedBackup(mergedPath, 'chat_bob_20260101-999999.jsonl.gz')).toBeNull();

        // Incrementally remove middle backup b2 and verify b1 & b3 stay intact
        expect(await removeMergedBackups(mergedPath, ['chat_bob_20260101-010000.jsonl.gz'])).toBe(true);
        expect(await readMergedBackup(mergedPath, 'chat_bob_20260101-010000.jsonl.gz')).toBeNull();
        expect((await readMergedBackup(mergedPath, 'chat_bob_20260101-000000.jsonl.gz')).equals(b1)).toBe(true);
        expect((await readMergedBackup(mergedPath, 'chat_bob_20260101-020000.jsonl.gz')).equals(b3)).toBe(true);
    });

    test('bounds gzip input even for a huge index and a single long line containing surrogate pairs', async () => {
        const { addMergedBackups, readMergedBackup } = await import('../src/merged-chat-backups.js');
        const file = path.join(directory, mergedName);
        const name = 'chat_bob_20260101-000000.jsonl.gz';
        const limit = 64 * 1024;
        // Repeating a single line creates many disjoint ranges in the v1 index.
        const data = Buffer.from('a'.repeat(limit - 1) + '😀'.repeat(limit) + '\nrepeat'.repeat(12000));
        const gzip = zlib.createGzip();
        const write = jest.spyOn(Object.getPrototypeOf(gzip), 'write');
        gzip.destroy();
        try {
            await addMergedBackups(file, [{ name, mtimeMs: 1000, data }]);
            const lengths = write.mock.calls.map(([chunk]) => String(chunk).length);
            expect(lengths.length).toBeGreaterThan(1);
            expect(Math.max(...lengths)).toBeLessThanOrEqual(limit);
            expect((await readMergedBackup(file, name))?.equals(data)).toBe(true);
        } finally {
            write.mockRestore();
        }
    });

    test('normalizes and applies configured gzip compression levels', async () => {
        const { normalizeCompressionLevel } = await import('../src/merged-chat-backups.js');
        expect(normalizeCompressionLevel(0)).toBe(1);
        expect(normalizeCompressionLevel(99)).toBe(9);
        expect(normalizeCompressionLevel(-1)).toBe(-1);
        expect(normalizeCompressionLevel('invalid', 6)).toBe(6);
        expect(normalizeCompressionLevel(null, 6)).toBe(6);
        expect(normalizeCompressionLevel('', 6)).toBe(6);
        expect(normalizeCompressionLevel('   ', 6)).toBe(6);
        expect(normalizeCompressionLevel(false, 6)).toBe(6);
        expect(normalizeCompressionLevel(true, 6)).toBe(6);
        expect(normalizeCompressionLevel(3.9)).toBe(3);

        const payload = Array.from({ length: 400 }, (_, i) => JSON.stringify({ name: 'c', mes: `Repeated text pattern ${i % 15} ${'alpha beta gamma delta '.repeat(12)}` })).join('\n');
        try {
            process.env.SILLYTAVERN_BACKUPS_CHAT_COMPRESSIONLEVEL = '1';
            backups.resetChatBackupsForTests();
            await backups.backupChat(directory, 'fast', payload);
            const [fastFile] = await backups.listChatBackups(directory, { key: 'fast' });

            process.env.SILLYTAVERN_BACKUPS_CHAT_COMPRESSIONLEVEL = '9';
            backups.resetChatBackupsForTests();
            await backups.backupChat(directory, 'dense', payload);
            const [denseFile] = await backups.listChatBackups(directory, { key: 'dense' });

            expect(denseFile.size).toBeLessThan(fastFile.size);
            expect((await backups.readChatBackup(path.join(directory, fastFile.name))).toString('utf8')).toBe(payload);
            expect((await backups.readChatBackup(path.join(directory, denseFile.name))).toString('utf8')).toBe(payload);
        } finally {
            process.env.SILLYTAVERN_BACKUPS_CHAT_COMPRESSIONLEVEL = '6';
            backups.resetChatBackupsForTests();
        }
    });

    test('a damaged duplicate index entry cannot mask valid copies or unrelated backups', async () => {
        const name = 'chat_bob_20260101-000000.jsonl.gz';
        const other = 'chat_bob_20260101-000001.jsonl.gz';
        const sha256 = crypto.createHash('sha256').update('intact').digest('hex');
        const valid = { name, mtimeMs: 1000, sha256, ranges: [[0, 0]] };
        const index = { version: 1, backups: [{ ...valid, sha256: 'bad' }, valid, { ...valid, name: other }] };
        fs.writeFileSync(path.join(directory, mergedName), zlib.gzipSync(JSON.stringify(index) + '\nintact'));
        expect((await backups.listChatBackups(directory)).map(file => file.name).sort()).toEqual([name, other]);
        for (const file of [name, other]) {
            expect((await backups.readChatBackupByName(directory, file))?.toString()).toBe('intact');
        }
    });

    test('lists recoverable backups when a small archive fails CRC before emitting its header', async () => {
        const { addMergedBackups } = await import('../src/merged-chat-backups.js');
        const mergedPath = path.join(directory, mergedName);
        const name = 'chat_bob_20260101-000000.jsonl.gz';
        const data = Buffer.from('still recoverable');
        await addMergedBackups(mergedPath, [{ name, mtimeMs: 1000, data }]);
        const damaged = fs.readFileSync(mergedPath);
        damaged[damaged.length - 8] ^= 0xff;
        fs.writeFileSync(mergedPath, damaged);

        expect(await backups.readChatBackupByName(directory, name)).toEqual(data);
        const listed = await backups.listChatBackups(directory, { key: 'bob' });
        expect(listed.map(file => file.name)).toEqual([name]);
    });

    test('salvages intact entries when gzip CRC32 trailer is corrupted and handles 0-byte / empty-ranges v1 entries', async () => {
        const { addMergedBackups, readMergedBackup, removeMergedBackups } = await import('../src/merged-chat-backups.js');
        const mergedPath = path.join(directory, mergedName);

        const created = createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const names = [...created.keys()];

        // Flip a byte in the 8-byte gzip CRC32 trailer (causing Z_DATA_ERROR after all data chunks emit)
        const original = fs.readFileSync(mergedPath);
        const badTrailer = Buffer.from(original);
        badTrailer[badTrailer.length - 6] ^= 0xff;
        fs.writeFileSync(mergedPath, badTrailer);

        // Targeted lenient read rescues intact entry despite bad CRC32 trailer
        expect((await readMergedBackup(mergedPath, names[0])).equals(created.get(names[0]))).toBe(true);

        // Incremental merge quarantines the bad-trailer file and salvages ALL 7 previously merged backups (not 0)
        const extraName = 'chat_bob_20270601-000000.jsonl.gz';
        const extraData = Buffer.from('extra after bad trailer', 'utf8');
        const added = await addMergedBackups(mergedPath, [{ name: extraName, mtimeMs: 1850000000000, data: extraData }]);
        expect(added).toEqual([extraName]);
        expect(files().filter(x => x.startsWith('corrupt-merged-chat_bob_'))).toHaveLength(1);
        for (const name of names.slice(0, 7)) {
            expect((await readMergedBackup(mergedPath, name)).equals(created.get(name))).toBe(true);
        }
        expect((await readMergedBackup(mergedPath, extraName)).equals(extraData)).toBe(true);

        // 0-byte backup and legacy empty-ranges (`ranges: []`) entry round-trip cleanly
        const emptyPath = path.join(directory, 'merged-chat_empty.jsonl.gz');
        const emptySha = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
        const emptyLegacyIndex = {
            version: 1,
            backups: [{
                name: 'chat_empty_20260101-000000.jsonl.gz',
                mtimeMs: 1000,
                sha256: emptySha,
                ranges: [],
            }],
        };
        fs.writeFileSync(emptyPath, zlib.gzipSync(`${JSON.stringify(emptyLegacyIndex)}\n`));
        expect((await readMergedBackup(emptyPath, 'chat_empty_20260101-000000.jsonl.gz')).length).toBe(0);

        const secondEmpty = 'chat_empty_20260101-010000.jsonl.gz';
        expect(await addMergedBackups(emptyPath, [{ name: secondEmpty, mtimeMs: 2000, data: Buffer.alloc(0) }])).toEqual([secondEmpty]);
        expect((await readMergedBackup(emptyPath, 'chat_empty_20260101-000000.jsonl.gz')).length).toBe(0);
        expect((await readMergedBackup(emptyPath, secondEmpty)).length).toBe(0);
        expect(await removeMergedBackups(emptyPath, ['chat_empty_20260101-000000.jsonl.gz'])).toBe(true);
        expect((await readMergedBackup(emptyPath, secondEmpty)).length).toBe(0);
    });
});

describe('extracting chat backups', () => {
    const run = (...args) => {
        try {
            return { code: 0, output: execFileSync(process.execPath, [script, ...args, root], { encoding: 'utf8', stdio: 'pipe' }) };
        } catch (error) {
            return { code: error.status, output: `${error.stdout}${error.stderr}` };
        }
    };

    test('restores every backup, with its name, contents and time', async () => {
        const created = createBackups(20);
        await backups.mergeAllOldChatBackups(directory);
        expect(run('--yes').code).toBe(0);
        expect(files()).toEqual([...created.keys()].map(x => x.replace(/\.gz$/, '')).sort());
        [...created].forEach(([name, data], i) => {
            const filePath = path.join(directory, name.replace(/\.gz$/, ''));
            expect(fs.readFileSync(filePath).equals(data)).toBe(true);
            expect(Math.round(fs.statSync(filePath).mtimeMs / 1000)).toBe(1767225600 + i * 3600);
        });
        expect(run('--yes').output).toContain('no compressed chat backups');
    });

    test('merges and extracts backups with very long names', async () => {
        // The names with their extension have the maximum length of 255
        const key = 'x'.repeat(255 - 'chat__20260101-000000.jsonl.gz'.length);
        const created = createBackups(12, key);
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(7);
        expect(run('--yes').code).toBe(0);
        expect(files()).toEqual([...created.keys()].map(x => x.replace(/\.gz$/, '')).sort());
    });

    test('changes nothing without confirmation or with --dry-run', async () => {
        createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const before = files();
        expect(run().code).toBe(1);
        expect(run('--dry-run').code).toBe(0);
        expect(run('--nope').code).toBe(1);
        expect(files()).toEqual(before);
    });

    test('--keep keeps the compressed files', async () => {
        createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const before = files();
        expect(run('--yes', '--keep').code).toBe(0);
        expect(files()).toHaveLength(before.length + 12);
        expect(run('--yes').code).toBe(0);
        expect(files()).toHaveLength(12);
    });

    test('never replaces other files', async () => {
        createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        fs.writeFileSync(path.join(directory, 'chat_bob_20260101-000000.jsonl'), 'other');
        expect(run('--yes').code).toBe(1);
        expect(fs.readFileSync(path.join(directory, 'chat_bob_20260101-000000.jsonl'), 'utf8')).toBe('other');
        expect(files()).toContain(mergedName);
    });

    test('rescues what it can from a damaged file, and keeps the file', async () => {
        const created = createBackups(30);
        await backups.mergeAllOldChatBackups(directory);
        const filePath = path.join(directory, mergedName);
        const contents = fs.readFileSync(filePath);
        fs.writeFileSync(filePath, contents.subarray(0, Math.floor(contents.length * 0.9)));
        expect(run('--dry-run').code).toBe(1);
        expect(run('--yes').code).toBe(1);
        expect(files()).toContain(mergedName);
        const extracted = files().filter(x => x.endsWith('.jsonl'));
        expect(extracted.length).toBeGreaterThan(5);
        for (const name of extracted) {
            expect(fs.readFileSync(path.join(directory, name)).equals(created.get(`${name}.gz`))).toBe(true);
        }
    });

    test('skips entries with invalid ranges instead of aborting intact backups', async () => {
        const created = createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const filePath = path.join(directory, mergedName);
        const text = zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf8');
        const newline = text.indexOf('\n');
        const index = JSON.parse(text.slice(0, newline));
        index.backups[0].ranges = null;
        index.backups[1].mtimeMs = 'not-a-number';
        fs.writeFileSync(filePath, zlib.gzipSync(`${JSON.stringify(index)}${text.slice(newline)}`));

        expect(run('--dry-run').code).toBe(1);
        expect(run('--yes').code).toBe(1);
        const extracted = files().filter(x => x.endsWith('.jsonl'));
        expect(extracted).toHaveLength(11);
        expect(extracted).not.toContain(index.backups[0].name.replace(/\.gz$/, ''));
        for (const name of extracted) {
            expect(fs.readFileSync(path.join(directory, name)).equals(created.get(`${name}.gz`))).toBe(true);
        }
    });

    test('--verify reports healthy and damaged backups without modifying files', async () => {
        createBackups(12);
        await backups.mergeAllOldChatBackups(directory);
        const before = files();
        const ok = run('--verify');
        expect(ok.code).toBe(0);
        expect(ok.output).toContain('Verified 12 chat backups');
        expect(files()).toEqual(before);

        // Quarantined corrupt file causes --verify to exit 1
        const corruptFile = 'corrupt-merged-chat_bob_20260101-000000.jsonl.gz';
        fs.writeFileSync(path.join(directory, corruptFile), 'damaged');
        const withCorrupt = run('--verify');
        expect(withCorrupt.code).toBe(1);
        expect(withCorrupt.output).toContain('1 quarantined corrupt file(s)');
        fs.unlinkSync(path.join(directory, corruptFile));

        // Corrupt standalone gzip causes --verify to exit 1
        fs.writeFileSync(path.join(directory, 'chat_bob_20260101-000000.jsonl.gz'), 'not gzip');
        const bad = run('--verify');
        expect(bad.code).toBe(1);
        expect(bad.output).toContain('1 unreadable file(s)');
        fs.unlinkSync(path.join(directory, 'chat_bob_20260101-000000.jsonl.gz'));

        // Truncating only the last 4 bytes (gzip trailer) must still fail --verify
        const mergedPath = path.join(directory, mergedName);
        const fullMerged = fs.readFileSync(mergedPath);
        fs.writeFileSync(mergedPath, fullMerged.subarray(0, fullMerged.length - 4));
        const trailerTruncated = run('--verify');
        expect(trailerTruncated.code).toBe(1);
        expect(trailerTruncated.output).toContain('Gzip stream is truncated or has a damaged trailer');

        // When only quarantined corrupt files exist (no other compressed backups), --verify still prints their paths and exits 1
        for (const f of files()) {
            fs.unlinkSync(path.join(directory, f));
        }
        fs.writeFileSync(path.join(directory, corruptFile), 'damaged');
        const onlyCorrupt = run('--verify');
        expect(onlyCorrupt.code).toBe(1);
        expect(onlyCorrupt.output).toContain(corruptFile);
    });
});
