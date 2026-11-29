import { beforeEach, afterAll, describe, test, expect } from '@jest/globals';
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

        // A damaged merged file is not replaced
        fs.writeFileSync(path.join(directory, mergedName), 'damaged');
        const more = createBackups(24);
        const before = files();
        expect(await backups.mergeAllOldChatBackups(directory)).toBe(0);
        expect(files()).toEqual(before);
        expect(fs.readFileSync(path.join(directory, mergedName), 'utf8')).toBe('damaged');
        expect(created.size).toBeLessThan(more.size);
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
        fs.writeFileSync(path.join(directory, `${mergedName}.1.tmp`), 'x');
        fs.writeFileSync(path.join(directory, `${mergedName}.${process.pid}.tmp`), 'x');
        fs.writeFileSync(path.join(directory, 'other.1.tmp'), 'x');
        await backups.mergeAllOldChatBackups(directory);
        expect(files()).toEqual(['other.1.tmp', `${mergedName}.${process.pid}.tmp`].sort());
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
        expect(run('--yes').code).toBe(1);
        expect(files()).toContain(mergedName);
        const extracted = files().filter(x => x.endsWith('.jsonl'));
        expect(extracted.length).toBeGreaterThan(5);
        for (const name of extracted) {
            expect(fs.readFileSync(path.join(directory, name)).equals(created.get(`${name}.gz`))).toBe(true);
        }
    });
});
