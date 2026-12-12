import { afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { compressOldBackups, recoverOldBackups } from '../src/backup-maintenance.js';
import { backupChat, listChatBackups, readChatBackupByName, resetChatBackupsForTests, setChatBackupsExiting } from '../src/chat-backups.js';
import { addMergedBackups, getMergedBackupsPath } from '../src/merged-chat-backups.js';
import { listSettingsBackups, readSettingsSnapshot, restoreSettingsSnapshot } from '../src/settings-backups.js';
import { setConfigFilePath } from '../src/util.js';

const chat = 'chat_test_20231111-102030.jsonl';
const settings = 'settings_alice_20231111-102030.json';
const handle = 'alice';
let directory;
let controller;
const file = name => path.join(directory, name);
const run = (before = Infinity, interval = 0) => compressOldBackups([{ directory, handle }], controller.signal, before, interval);

beforeAll(() => {
    setConfigFilePath(path.resolve('..', 'default', 'config.yaml'));
});

beforeEach(() => {
    process.env.SILLYTAVERN_BACKUPS_COMMON_COMPRESSOLDBACKUPS = 'true';
    process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
    process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
    resetChatBackupsForTests();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'st-compress-'));
    controller = new AbortController();
});

afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
});

test('default configuration and malformed opt-ins do not even scan', async () => {
    fs.writeFileSync(file(chat), 'original');
    const scan = jest.spyOn(fs.promises, 'opendir');
    delete process.env.SILLYTAVERN_BACKUPS_COMMON_COMPRESSOLDBACKUPS;
    expect(await run()).toBe(0);
    process.env.SILLYTAVERN_BACKUPS_COMMON_COMPRESSOLDBACKUPS = 'no';
    expect(await run()).toBe(0);
    expect(scan).not.toHaveBeenCalled();
    expect(fs.readdirSync(directory)).toEqual([chat]);
});

test('converts standard and safety snapshots, preserving time, mode, bytes and restore behavior', async () => {
    const data = Buffer.from('{"mes":"☃"}\r\n'.repeat(24000));
    const snapshot = '{"key":42}';
    const names = [chat, 'chat_pre_overwrite_test_20231111-102030_01.jsonl', 'chat_pre_truncate_test_20231111-102030.jsonl',
        settings, 'settings_alice_pre_restore_20231111-102030_02.json'];
    const modes = new Map();
    for (const name of names) {
        fs.writeFileSync(file(name), name.endsWith('json') ? snapshot : data, { mode: 0o600 });
        fs.utimesSync(file(name), 1700000000, 1700000000);
        modes.set(name, fs.statSync(file(name)).mode & 0o777);
    }
    expect(await run()).toBe(names.length);
    expect(await run()).toBe(0);
    expect(fs.readdirSync(directory).sort()).toEqual(names.map(n => n + '.gz').sort());
    for (const name of names) {
        const stats = fs.statSync(file(name + '.gz'));
        expect(stats.mtimeMs).toBe(1700000000000);
        expect(stats.mode & 0o777).toBe(modes.get(name));
    }
    for (const name of names.filter(name => name.endsWith('.jsonl'))) {
        expect((await readChatBackupByName(directory, name + '.gz'))?.equals(data)).toBe(true);
    }
    expect(await listChatBackups(directory)).toHaveLength(3);
    expect(await listSettingsBackups(directory, handle)).toHaveLength(2);
    const root = file('root');
    fs.mkdirSync(root);
    await restoreSettingsSnapshot(root, directory, handle, settings + '.gz');
    expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(snapshot);
});

test('skips new, nonstandard, foreign, oversized, linked, compressed and conflicting files', async () => {
    const skipped = [chat, chat + '.gz', 'settings_bob_20231111-102030.json', 'settings_alice_unknown.json',
        'chat_unknown.jsonl', 'merged-chat_test.jsonl.gz', 'settings.json', chat + '.123.tmp',
        'chat_' + 'x'.repeat(227) + '_20231111-102030.jsonl'];
    for (const name of skipped) fs.writeFileSync(file(name), name);
    fs.linkSync(file('settings.json'), file(settings));
    const recent = 'chat_recent_20231111-102030.jsonl';
    fs.writeFileSync(file(recent), 'new');
    fs.utimesSync(file(recent), 2000000000, 2000000000);
    expect(await run(1999999999000, 60000)).toBe(0);
    for (const name of skipped) expect(fs.readFileSync(file(name), 'utf8')).toBe(name);
    expect(fs.existsSync(file(recent))).toBe(true);
});

if (process.platform !== 'win32') {
    test('ignores symbolic links', async () => {
        fs.writeFileSync(file('target'), 'original');
        fs.symlinkSync(file('target'), file(chat));
        expect(await run()).toBe(0);
        expect(fs.lstatSync(file(chat)).isSymbolicLink()).toBe(true);
    });
}

test('chat backup switch leaves only settings eligible', async () => {
    process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
    fs.writeFileSync(file(chat), 'chat');
    fs.writeFileSync(file(settings), '{}');
    expect(await run()).toBe(1);
    expect(fs.readdirSync(directory).sort()).toEqual([chat, settings + '.gz']);
});

test.each(['', '.gz'])('leaves both forms of a name in an existing merged index alone (%s)', async suffix => {
    fs.writeFileSync(file(chat), 'keep');
    await addMergedBackups(getMergedBackupsPath(directory, 'test', 'chat_'), [
        { name: chat + suffix, mtimeMs: 1000, data: Buffer.from('{"mes":"old"}') },
    ]);
    expect(await run()).toBe(0);
    expect(fs.readFileSync(file(chat), 'utf8')).toBe('keep');
    expect(fs.readdirSync(directory)).toHaveLength(2);
});

test('corrupt gzip read-back leaves the original intact and cleans up', async () => {
    fs.writeFileSync(file(chat), 'keep');
    const read = fs.createReadStream;
    jest.spyOn(fs, 'createReadStream').mockImplementationOnce(target => {
        fs.writeFileSync(target, zlib.gzipSync('wrong'));
        return read(target);
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await run()).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.anything(), chat, expect.stringContaining('verification failed'));
    expect(fs.readdirSync(directory)).toEqual([chat]);
    expect(fs.readFileSync(file(chat), 'utf8')).toBe('keep');
});

test('a concurrent destination wins without being overwritten', async () => {
    fs.writeFileSync(file(chat), 'keep');
    const link = fs.promises.link;
    jest.spyOn(fs.promises, 'link').mockImplementationOnce(async (from, to) => {
        fs.writeFileSync(to, 'concurrent');
        return link(from, to);
    });
    expect(await run()).toBe(0);
    expect(fs.readFileSync(file(chat), 'utf8')).toBe('keep');
    expect(fs.readFileSync(file(chat + '.gz'), 'utf8')).toBe('concurrent');
});

test('a source replaced during publication survives, and later files can still convert', async () => {
    fs.writeFileSync(file(chat), 'keep');
    fs.writeFileSync(file(settings), '{}');
    const link = fs.promises.link;
    jest.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => {
        await link(from, to);
        if (to === file(chat + '.gz')) fs.writeFileSync(file(chat), 'changed');
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await run()).toBe(1);
    expect(fs.readFileSync(file(chat), 'utf8')).toBe('changed');
    await recoverOldBackups({ directory, handle }, fs.readdirSync(directory), Infinity);
    expect(fs.readFileSync(file(chat), 'utf8')).toBe('changed');
    expect(zlib.gunzipSync(fs.readFileSync(file(chat + '.gz'))).toString()).toBe('keep');
    expect(fs.readdirSync(directory).sort()).toEqual([chat, chat + '.gz', settings + '.gz']);
});

test('one directory pass, no eager queue, abortable pause and restart', async () => {
    for (let i = 0; i < 128; i++) fs.writeFileSync(file(`chat_test_20231111-102030_${i}.jsonl`), String(i));
    const scan = jest.spyOn(fs.promises, 'opendir');
    const read = jest.spyOn(fs.promises, 'readdir');
    const unlink = fs.promises.unlink;
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async target => {
        await unlink(target);
        if (String(target).endsWith('.tmp')) setTimeout(() => controller.abort(), 50);
    });
    expect(await run(Infinity, 60000)).toBe(1);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    controller = new AbortController();
    expect(await run()).toBe(127);
    expect(fs.readdirSync(directory).every(name => name.endsWith('.gz'))).toBe(true);
});

test('global retention does not count a snapshot twice while both names exist', async () => {
    process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '3';
    const oldest = 'chat_older_20231010-100000.jsonl.gz';
    fs.writeFileSync(file(oldest), zlib.gzipSync('old'));
    fs.utimesSync(file(oldest), 1000, 1000);
    fs.writeFileSync(file(chat), 'second');
    let save;
    const link = fs.promises.link;
    jest.spyOn(fs.promises, 'link').mockImplementationOnce(async (from, to) => {
        await link(from, to);
        save = backupChat(directory, 'third', 'third');
        await new Promise(resolve => setTimeout(resolve, 80));
    });
    expect(await run()).toBe(1);
    await save;
    expect(await listChatBackups(directory)).toHaveLength(3);
    expect(fs.existsSync(file(oldest))).toBe(true);
});

test('pre-conversion listings can still be read and restored without aliasing unrelated files', async () => {
    fs.writeFileSync(file(chat), 'original');
    fs.writeFileSync(file(settings), '{"old":true}');
    expect(await run()).toBe(2);
    expect((await readChatBackupByName(directory, chat))?.toString()).toBe('original');
    expect((await readSettingsSnapshot(directory, handle, settings)).toString()).toBe('{"old":true}');
    const root = file('root');
    fs.mkdirSync(root);
    await restoreSettingsSnapshot(root, directory, handle, settings);
    expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe('{"old":true}');
    fs.writeFileSync(file(settings + '.gz'), zlib.gzipSync('{"unrelated":true}'));
    await expect(readSettingsSnapshot(directory, handle, settings)).rejects.toThrow('Snapshot not found');
    fs.writeFileSync(file(chat), 'exact');
    expect((await readChatBackupByName(directory, chat))?.toString()).toBe('exact');
});

test('leaves active baselines available to shutdown truncation protection', async () => {
    const full = '{"mes":"one"}\n'.repeat(15);
    fs.writeFileSync(file(chat), full);
    await backupChat(directory, 'test', full);
    expect(await run()).toBe(0);
    setChatBackupsExiting();
    await backupChat(directory, 'test', '');
    const safety = (await listChatBackups(directory)).find(entry => entry.name.startsWith('chat_pre_truncate_'));
    expect((await readChatBackupByName(directory, safety?.name ?? ''))?.toString()).toBe(full);
});

test.each([
    ['both names', true, true, false],
    ['original removed', false, true, false],
    ['unrelated collision', true, false, true],
])('recovers interrupted conversion before retention (%s)', async (_scenario, original, linked, keepOriginal) => {
    const marker = file(`.backup-gzip-${crypto.createHash('sha256').update(settings).digest('hex')}-${'0'.repeat(32)}.tmp`);
    fs.writeFileSync(marker, zlib.gzipSync('original'));
    if (original) fs.writeFileSync(file(settings), 'original');
    if (linked) fs.linkSync(marker, file(settings + '.gz'));
    else fs.writeFileSync(file(settings + '.gz'), zlib.gzipSync('original'));
    await recoverOldBackups({ directory, handle }, fs.readdirSync(directory), Infinity);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(file(settings))).toBe(keepOriginal);
    expect(zlib.gunzipSync(fs.readFileSync(file(settings + '.gz'))).toString()).toBe('original');
});

test('a failed source deletion keeps the recovery marker for the next enabled startup', async () => {
    fs.writeFileSync(file(chat), 'keep');
    const unlink = fs.promises.unlink;
    jest.spyOn(fs.promises, 'unlink').mockImplementationOnce(async target => {
        if (target === file(chat)) throw new Error('busy');
        await unlink(target);
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await run()).toBe(0);
    process.env.SILLYTAVERN_BACKUPS_COMMON_COMPRESSOLDBACKUPS = 'false';
    await recoverOldBackups({ directory, handle }, fs.readdirSync(directory), Infinity);
    expect(fs.readdirSync(directory)).toHaveLength(3);
    expect(fs.readFileSync(file(chat), 'utf8')).toBe('keep');
    process.env.SILLYTAVERN_BACKUPS_COMMON_COMPRESSOLDBACKUPS = 'true';
    await recoverOldBackups({ directory, handle }, fs.readdirSync(directory), Infinity);
    expect(fs.readdirSync(directory)).toEqual([chat + '.gz']);
    expect((await readChatBackupByName(directory, chat + '.gz'))?.toString()).toBe('keep');
});

test('recovery overlapping a live publisher always keeps the verified gzip', async () => {
    fs.writeFileSync(file(chat), 'keep');
    const unlink = fs.promises.unlink;
    jest.spyOn(fs.promises, 'unlink').mockImplementationOnce(async target => {
        await recoverOldBackups({ directory, handle }, fs.readdirSync(directory), Infinity);
        await unlink(target);
    });
    await run();
    expect(fs.readdirSync(directory)).toEqual([chat + '.gz']);
    expect((await readChatBackupByName(directory, chat + '.gz'))?.toString()).toBe('keep');
});
