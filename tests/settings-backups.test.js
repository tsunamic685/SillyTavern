import { beforeAll, afterAll, beforeEach, afterEach, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';

process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '5';
process.env.SILLYTAVERN_BACKUPS_SETTINGS_COMPRESS = 'true';

let sb;
let settingsRouter;
let backupSettings;
let flushSettingsAutoSaves;
let resetSettingsAutoSavesForTests;
let dataMaidRouter;
let server;
let rootDir;
let userRoot;
let backupsDir;
let userDirectories;

/**
 * Sends a POST request to the test Express server.
 * @param {string} url
 * @param {object} [body]
 * @returns {Promise<Response>}
 */
async function post(url, body = {}) {
    return await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

/**
 * Sends a GET request to the test Express server.
 * @param {string} url
 * @returns {Promise<Response>}
 */
async function get(url) {
    return await fetch(`http://127.0.0.1:${server.address().port}${url}`);
}

beforeAll(async () => {
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(path.resolve('..', 'default', 'config.yaml'));
    sb = await import('../src/settings-backups.js');
    ({
        router: settingsRouter,
        backupSettings,
        flushSettingsAutoSaves,
        resetSettingsAutoSavesForTests,
    } = await import('../src/endpoints/settings.js'));
    ({ router: dataMaidRouter } = await import('../src/endpoints/data-maid.js'));

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: 'bob' }, directories: userDirectories };
        next();
    });
    app.use('/settings', settingsRouter);
    app.use('/data-maid', dataMaidRouter);
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', () => resolve());
    });
});

afterAll(async () => {
    resetSettingsAutoSavesForTests();
    await sb.waitForSettingsBackups();
    await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
    process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '5';
    process.env.SILLYTAVERN_BACKUPS_SETTINGS_COMPRESS = 'true';
    resetSettingsAutoSavesForTests();
    sb.resetSettingsBackupsForTests();

    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-settings-backups-'));
    userRoot = path.join(rootDir, 'bob');
    backupsDir = path.join(userRoot, 'backups');
    userDirectories = {
        root: userRoot,
        backups: backupsDir,
        characters: path.join(userRoot, 'characters'),
        chats: path.join(userRoot, 'chats'),
        groups: path.join(userRoot, 'groups'),
        groupChats: path.join(userRoot, 'group chats'),
        userImages: path.join(userRoot, 'user', 'images'),
        files: path.join(userRoot, 'user', 'files'),
        backgrounds: path.join(userRoot, 'backgrounds'),
        avatars: path.join(userRoot, 'User Avatars'),
        thumbnailsAvatar: path.join(userRoot, 'thumbnails', 'avatar'),
        thumbnailsBg: path.join(userRoot, 'thumbnails', 'bg'),
        thumbnailsPersona: path.join(userRoot, 'thumbnails', 'persona'),
    };
    for (const dir of Object.values(userDirectories)) {
        fs.mkdirSync(dir, { recursive: true });
    }
});

afterEach(async () => {
    resetSettingsAutoSavesForTests();
    await sb.waitForSettingsBackups();
    fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('settings backups core', () => {
    test('compresses new backups by default, deduplicates identical saves, and invalidates dedup cache on external modification', async () => {
        const settingsJson = JSON.stringify({ theme: 'dark', version: 1 }, null, 4);
        fs.writeFileSync(path.join(userRoot, 'settings.json'), settingsJson, 'utf8');

        const firstName = await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: true });
        expect(firstName).toMatch(/^settings_bob_\d{8}-\d{6}\.json\.gz$/);
        const content = (await sb.readSettingsSnapshot(backupsDir, 'bob', firstName)).toString('utf8');
        expect(content).toBe(settingsJson);

        // Identical backup skipped (warm cache)
        expect(await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: true })).toBeNull();

        // Identical backup skipped (cold cache after reset)
        sb.resetSettingsBackupsForTests();
        expect(await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: true })).toBeNull();

        // Warm cache must detect if the newest backup on disk was externally truncated/corrupted
        const firstPath = path.join(backupsDir, firstName);
        fs.writeFileSync(firstPath, 'corrupted');
        const recoveredName = await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: true });
        expect(recoveredName).not.toBeNull();
        expect(recoveredName).not.toBe(firstName);
        expect((await sb.readSettingsSnapshot(backupsDir, 'bob', recoveredName)).toString('utf8')).toBe(settingsJson);

        // Legacy uncompressed backup is listed and read
        const legacyName = 'settings_bob_20250101-120000.json';
        const legacyJson = JSON.stringify({ theme: 'legacy' }, null, 4);
        fs.writeFileSync(path.join(backupsDir, legacyName), legacyJson, 'utf8');
        const listed = await sb.listSettingsBackups(backupsDir, 'bob');
        expect(listed.map(x => x.name)).toContain(legacyName);
        expect((await sb.readSettingsSnapshot(backupsDir, 'bob', legacyName)).toString('utf8')).toBe(legacyJson);
    });

    test('supports uncompressed mode via config and orders same-second & pre_restore snapshots accurately on equal mtime', async () => {
        process.env.SILLYTAVERN_BACKUPS_SETTINGS_COMPRESS = 'false';
        sb.resetSettingsBackupsForTests();

        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({ step: 1 }), 'utf8');
        const n1 = await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: false });
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({ step: 2 }), 'utf8');
        const n2 = await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: false });
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({ step: 3 }), 'utf8');
        const n3 = await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: false });

        expect(n1.endsWith('.json')).toBe(true);
        expect(new Set([n1, n2, n3]).size).toBe(3);

        // Also seed an older 2020 pre_restore, a newer 2026 regular, and a legacy non-timestamped snapshot
        // with identical mtimeMs to verify strict weak ordering (no comparator cycles)
        const oldPreRestore = 'settings_bob_pre_restore_20200101-000000.json';
        const newerRegular = 'settings_bob_20260101-000000.json';
        const legacyManual = 'settings_bob_legacy.json';
        fs.writeFileSync(path.join(backupsDir, oldPreRestore), '{}');
        fs.writeFileSync(path.join(backupsDir, newerRegular), '{}');
        fs.writeFileSync(path.join(backupsDir, legacyManual), '{}');

        const fixedSec = 1767225600;
        for (const name of [n1, n2, n3, oldPreRestore, newerRegular, legacyManual]) {
            fs.utimesSync(path.join(backupsDir, name), fixedSec, fixedSec);
        }
        const listed = await sb.listSettingsBackups(backupsDir, 'bob');
        const names = listed.map(x => x.name);
        // Tie-break sorting puts _02 > _01 > base, 2026 regular > 2020 pre_restore > legacy non-timestamped
        expect(names.indexOf(n3)).toBeLessThan(names.indexOf(n2));
        expect(names.indexOf(n2)).toBeLessThan(names.indexOf(n1));
        expect(names.indexOf(newerRegular)).toBeLessThan(names.indexOf(oldPreRestore));
        expect(names.indexOf(oldPreRestore)).toBeLessThan(names.indexOf(legacyManual));
    });

    test('isolates colliding handle prefixes (bob vs bob_alt) across list, read, restore, delete, pruning, and Data Maid', async () => {
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '2';
        sb.resetSettingsBackupsForTests();

        const bobAltFile = 'settings_bob_alt_20250101-000001.json.gz';
        const filesToSeed = [
            ['settings_bob_20250101-000001.json.gz', 1700000001],
            ['settings_bob_20250101-000002.json.gz', 1700000002],
            ['settings_bob_20250101-000003.json.gz', 1700000003],
            [bobAltFile, 1700000004],
            ['settings_bob_pre_restore_20250101-000001.json.gz', 1700000000],
        ];
        for (const [name, sec] of filesToSeed) {
            const p = path.join(backupsDir, name);
            fs.writeFileSync(p, zlib.gzipSync(JSON.stringify({ name })));
            fs.utimesSync(p, sec, sec);
        }
        const activeTmp = `settings_${'a'.repeat(40)}.123.tmp`;
        fs.writeFileSync(path.join(backupsDir, activeTmp), 'in-progress');

        // Handle prefix collision checks
        expect(sb.isSettingsSnapshotName(bobAltFile, 'bob')).toBe(false);
        expect(sb.isSettingsSnapshotName('settings_bob_.json', 'bob')).toBe(false);
        expect(sb.isSettingsSnapshotName('settings_bob_.json.gz', 'bob')).toBe(false);
        expect(sb.isSettingsSnapshotName('settings_bob_legacy.json', 'bob')).toBe(true);
        expect(sb.isSettingsSnapshotName(bobAltFile, 'bob_alt')).toBe(true);

        const listedBob = await sb.listSettingsBackups(backupsDir, 'bob');
        expect(listedBob.map(x => x.name)).not.toContain(bobAltFile);
        await expect(sb.readSettingsSnapshot(backupsDir, 'bob', bobAltFile)).rejects.toThrow(sb.SettingsBackupInvalidError);
        await expect(sb.restoreSettingsSnapshot(userRoot, backupsDir, 'bob', bobAltFile)).rejects.toThrow(sb.SettingsBackupInvalidError);
        expect(await sb.deleteSettingsBackup(backupsDir, 'bob', bobAltFile)).toBe(false);

        const reportRes = await post('/data-maid/report');
        const { report } = await reportRes.json();
        expect(report.settingsBackups.map(x => x.name)).not.toContain(bobAltFile);

        // Pruning only evicts bob's oldest regular backups
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({ fresh: true }));
        const newest = await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: false });

        const onDisk = fs.readdirSync(backupsDir);
        expect(onDisk).toContain(newest);
        expect(onDisk).toContain('settings_bob_20250101-000003.json.gz');
        expect(onDisk).not.toContain('settings_bob_20250101-000001.json.gz');
        expect(onDisk).not.toContain('settings_bob_20250101-000002.json.gz');
        expect(onDisk).toContain(bobAltFile);
        expect(onDisk).toContain('settings_bob_pre_restore_20250101-000001.json.gz');
        expect(onDisk).toContain(activeTmp);
    });

    test('handles numberOfBackups <= 0 safely: keeps pre_restore and manual snapshots, skips routine autosaves', async () => {
        for (const limit of ['0', '-1']) {
            process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = limit;
            sb.resetSettingsBackupsForTests();

            const liveSettings = JSON.stringify({ limit, live: true });
            const oldSettings = JSON.stringify({ limit, live: false });
            fs.writeFileSync(path.join(userRoot, 'settings.json'), liveSettings, 'utf8');

            // Seed an existing regular backup; routine autosave with limit <= 0 prunes it and returns null
            const oldRegular = 'settings_bob_20250101-000001.json.gz';
            fs.writeFileSync(path.join(backupsDir, oldRegular), zlib.gzipSync(oldSettings));
            const autoResult = await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: true });
            expect(autoResult).toBeNull();
            expect(fs.existsSync(path.join(backupsDir, oldRegular))).toBe(false);

            // Manual snapshot (/make-snapshot) keeps at least the newly created snapshot on disk
            const makeRes = await post('/settings/make-snapshot');
            expect(makeRes.status).toBe(204);
            const afterManual = await sb.listSettingsBackups(backupsDir, 'bob');
            expect(afterManual.filter(x => !x.isPreRestore)).toHaveLength(1);

            // Restoring a snapshot still preserves the newly created pre_restore_ safety snapshot on disk
            const targetName = afterManual[0].name;
            fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({ beforeRestore: true }), 'utf8');
            const { preRestoreName } = await sb.restoreSettingsSnapshot(userRoot, backupsDir, 'bob', targetName);
            expect(preRestoreName).toBeTruthy();
            expect(fs.existsSync(path.join(backupsDir, preRestoreName))).toBe(true);
            expect((await sb.readSettingsSnapshot(backupsDir, 'bob', preRestoreName)).toString('utf8'))
                .toBe(JSON.stringify({ beforeRestore: true }));

            // Clean backupsDir for next iteration
            for (const f of fs.readdirSync(backupsDir)) {
                fs.unlinkSync(path.join(backupsDir, f));
            }
        }
    });

    test('handles very long ASCII and multi-byte UTF-8 handles without ENAMETOOLONG', async () => {
        const longAsciiHandle = 'u'.repeat(230);
        const longUnicodeHandle = 'あ'.repeat(90); // 270 UTF-8 bytes
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({ ok: true }), 'utf8');

        for (const handle of [longAsciiHandle, longUnicodeHandle]) {
            const b1 = await sb.backupUserSettingsFile(userRoot, backupsDir, handle, { preventDuplicates: false });
            const b2 = await sb.backupUserSettingsFile(userRoot, backupsDir, handle, { preventDuplicates: false });
            expect(Buffer.byteLength(b1, 'utf8')).toBeLessThanOrEqual(255);
            expect(Buffer.byteLength(b2, 'utf8')).toBeLessThanOrEqual(255);
            expect(b1).not.toBe(b2);

            const { preRestoreName } = await sb.restoreSettingsSnapshot(userRoot, backupsDir, handle, b1);
            expect(preRestoreName).toBeTruthy();
            expect(Buffer.byteLength(preRestoreName, 'utf8')).toBeLessThanOrEqual(255);
            expect(fs.existsSync(path.join(backupsDir, preRestoreName))).toBe(true);
        }
    });

    test('restoreSettingsSnapshot validates JSON, strips UTF-8 BOM, preserves file mode, and atomically replaces settings.json', async () => {
        const liveSettings = JSON.stringify({ live: true, count: 42 }, null, 4);
        const oldSettings = JSON.stringify({ live: false, count: 1 }, null, 4);
        const settingsPath = path.join(userRoot, 'settings.json');
        fs.writeFileSync(settingsPath, liveSettings, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(settingsPath, 0o600);

        const validGz = 'settings_bob_20250101-000001.json.gz';
        const validJson = 'settings_bob_20250101-000002.json';
        const bomJson = 'settings_bob_20250101-000006.json';
        const badGzip = 'settings_bob_20250101-000003.json.gz';
        const badJson = 'settings_bob_20250101-000004.json';
        const arrayJson = 'settings_bob_20250101-000005.json';
        fs.writeFileSync(path.join(backupsDir, validGz), zlib.gzipSync(oldSettings));
        fs.writeFileSync(path.join(backupsDir, validJson), oldSettings);
        fs.writeFileSync(path.join(backupsDir, bomJson), `\uFEFF${oldSettings}`, 'utf8');
        fs.writeFileSync(path.join(backupsDir, badGzip), 'not gzip');
        fs.writeFileSync(path.join(backupsDir, badJson), '{broken json');
        fs.writeFileSync(path.join(backupsDir, arrayJson), '[1, 2, 3]');

        // Invalid snapshots must fail without modifying live settings.json
        for (const bad of [badGzip, badJson, arrayJson, '../settings.json', 'settings_bob_a\0b.json', 'settings_other_20250101-000001.json']) {
            await expect(sb.restoreSettingsSnapshot(userRoot, backupsDir, 'bob', bad)).rejects.toThrow(sb.SettingsBackupInvalidError);
            expect(fs.readFileSync(settingsPath, 'utf8')).toBe(liveSettings);
        }

        // Missing snapshot throws NotFoundError
        await expect(sb.restoreSettingsSnapshot(userRoot, backupsDir, 'bob', 'settings_bob_20990101-000000.json.gz'))
            .rejects.toThrow(sb.SettingsBackupNotFoundError);

        // Restoring a UTF-8 BOM snapshot strips the BOM so plain JSON.parse succeeds and preserves 0o600 mode
        const { preRestoreName } = await sb.restoreSettingsSnapshot(userRoot, backupsDir, 'bob', bomJson);
        expect(preRestoreName).toMatch(/^settings_bob_pre_restore_\d{8}-\d{6}\.json\.gz$/);
        const restoredText = fs.readFileSync(settingsPath, 'utf8');
        expect(restoredText.startsWith('\uFEFF')).toBe(false);
        expect(JSON.parse(restoredText)).toEqual({ live: false, count: 1 });
        expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
        expect((await sb.readSettingsSnapshot(backupsDir, 'bob', preRestoreName)).toString('utf8')).toBe(liveSettings);

        // Restoring works even if live settings.json was deleted beforehand
        fs.unlinkSync(settingsPath);
        const res2 = await sb.restoreSettingsSnapshot(userRoot, backupsDir, 'bob', validGz);
        expect(res2.preRestoreName).toBeNull();
        expect(fs.readFileSync(settingsPath, 'utf8')).toBe(oldSettings);
    });

    test('failed write leaves no temporary files behind and cleans up leftover temp files on startup', async () => {
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({ test: 1 }), 'utf8');
        const origOpen = fs.promises.open;
        fs.promises.open = async (file, flags, mode) => {
            const handle = await origOpen(file, flags, mode);
            if (String(file).endsWith('.tmp')) {
                handle.writeFile = async () => {
                    throw new Error('ENOSPC');
                };
            }
            return handle;
        };
        try {
            await expect(sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: false })).rejects.toThrow('ENOSPC');
        } finally {
            fs.promises.open = origOpen;
        }
        expect(fs.readdirSync(backupsDir)).toEqual([]);

        // Old leftover temp files are cleaned up; fresh ones are preserved
        const oldTmp = `settings_${'a'.repeat(40)}.1.tmp`;
        const oldRestoreTmp = `settings.json.${'b'.repeat(40)}.1.tmp`;
        const freshTmp = `settings_${'c'.repeat(40)}.2.tmp`;
        fs.writeFileSync(path.join(backupsDir, oldTmp), 'x');
        fs.utimesSync(path.join(backupsDir, oldTmp), 1700000000, 1700000000);
        fs.writeFileSync(path.join(userRoot, oldRestoreTmp), 'x');
        fs.utimesSync(path.join(userRoot, oldRestoreTmp), 1700000000, 1700000000);
        fs.writeFileSync(path.join(backupsDir, freshTmp), 'x');

        await sb.deleteLeftoverSettingsTempFiles(backupsDir);
        await sb.deleteLeftoverSettingsTempFiles(userRoot);

        expect(fs.readdirSync(backupsDir)).toEqual([freshTmp]);
        expect(fs.readdirSync(userRoot)).not.toContain(oldRestoreTmp);
    });

    test('setSettingsBackupsExiting switches backupUserSettingsFile to synchronous atomic writes', () => {
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({ exiting: true }), 'utf8');
        sb.setSettingsBackupsExiting();
        // Do not await: synchronous exit fallback must have written the file immediately
        void sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: true });
        const files = fs.readdirSync(backupsDir);
        expect(files).toHaveLength(1);
        expect(files[0]).toMatch(/^settings_bob_\d{8}-\d{6}\.json\.gz$/);
        expect(JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(backupsDir, files[0]))).toString('utf8')))
            .toEqual({ exiting: true });
    });
});

describe('settings snapshot HTTP endpoints & Data Maid integration', () => {
    test('make-snapshot, get-snapshots, load-snapshot, restore-snapshot, and error status codes work end-to-end', async () => {
        const v1 = JSON.stringify({ version: 'v1' }, null, 4);
        const v2 = JSON.stringify({ version: 'v2' }, null, 4);
        fs.writeFileSync(path.join(userRoot, 'settings.json'), v1, 'utf8');

        const makeRes = await post('/settings/make-snapshot');
        expect(makeRes.status).toBe(204);

        const listRes = await post('/settings/get-snapshots');
        expect(listRes.status).toBe(200);
        const snapshots = await listRes.json();
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].name).toMatch(/^settings_bob_\d{8}-\d{6}\.json\.gz$/);

        const loadRes = await post('/settings/load-snapshot', { name: snapshots[0].name });
        expect(loadRes.status).toBe(200);
        expect(await loadRes.text()).toBe(v1);

        // Corrupt gzip snapshot returns 400 on /load-snapshot (not 500)
        const corruptGz = 'settings_bob_20250101-000001.json.gz';
        fs.writeFileSync(path.join(backupsDir, corruptGz), 'corrupt-gzip');
        const corruptLoadRes = await post('/settings/load-snapshot', { name: corruptGz });
        expect(corruptLoadRes.status).toBe(400);
        expect((await corruptLoadRes.json()).error).toBeTruthy();

        // Non-corruption I/O error (EISDIR) returns 500 on /restore-snapshot (not 400)
        const dirAsSnapshot = 'settings_bob_20250101-000002.json';
        fs.mkdirSync(path.join(backupsDir, dirAsSnapshot));
        const origConsoleError = console.error;
        console.error = () => { };
        let ioErrRes;
        try {
            ioErrRes = await post('/settings/restore-snapshot', { name: dirAsSnapshot });
        } finally {
            console.error = origConsoleError;
        }
        expect(ioErrRes.status).toBe(500);
        expect((await ioErrRes.json()).error).toBeTruthy();

        // Missing & invalid name errors return 404 / 400 with JSON error payload
        const missingRes = await post('/settings/load-snapshot', { name: 'settings_bob_20990101-000000.json.gz' });
        expect(missingRes.status).toBe(404);
        expect((await missingRes.json()).error).toBeTruthy();

        const badNameRes = await post('/settings/restore-snapshot', { name: 'settings_other_20250101-000000.json' });
        expect(badNameRes.status).toBe(400);
        expect((await badNameRes.json()).error).toBeTruthy();

        // Update live settings, then restore v1 via HTTP endpoint
        fs.writeFileSync(path.join(userRoot, 'settings.json'), v2, 'utf8');
        const restoreRes = await post('/settings/restore-snapshot', { name: snapshots[0].name });
        expect(restoreRes.status).toBe(204);
        expect(fs.readFileSync(path.join(userRoot, 'settings.json'), 'utf8')).toBe(v1);

        // A pre_restore snapshot of v2 is now listed too
        const afterList = await (await post('/settings/get-snapshots')).json();
        expect(afterList.some(s => s.name.includes('_pre_restore_'))).toBe(true);
    });

    test('POST /save serializes with /restore-snapshot and flushes pending throttled autosaves on shutdown', async () => {
        // First /save writes settings.json and triggers leading-edge autosave
        const save1 = await post('/settings/save', { step: 1 });
        expect(save1.status).toBe(200);
        await sb.waitForSettingsBackups();
        expect((await sb.listSettingsBackups(backupsDir, 'bob'))).toHaveLength(1);

        // Second /save within throttle window arms trailing timer (no second backup yet)
        const save2 = await post('/settings/save', { step: 2 });
        expect(save2.status).toBe(200);
        await sb.waitForSettingsBackups();
        expect((await sb.listSettingsBackups(backupsDir, 'bob'))).toHaveLength(1);

        // Flushing autosaves (as on server shutdown) writes the second backup
        flushSettingsAutoSaves();
        await sb.waitForSettingsBackups();
        const afterFlush = await sb.listSettingsBackups(backupsDir, 'bob');
        expect(afterFlush).toHaveLength(2);
        const latestContent = JSON.parse((await sb.readSettingsSnapshot(backupsDir, 'bob', afterFlush[0].name)).toString('utf8'));
        expect(latestContent).toEqual({ step: 2 });

        // Concurrent /restore-snapshot and /save serialize cleanly without corrupting or dropping writes
        const snapName = afterFlush[1].name;
        const [rRes, sRes] = await Promise.all([
            post('/settings/restore-snapshot', { name: snapName }),
            post('/settings/save', { step: 3 }),
        ]);
        expect(rRes.status).toBe(204);
        expect(sRes.status).toBe(200);
        await sb.waitForSettingsBackups();
        const finalSettings = JSON.parse(fs.readFileSync(path.join(userRoot, 'settings.json'), 'utf8'));
        const allSnaps = await sb.listSettingsBackups(backupsDir, 'bob');
        const preRestore = allSnaps.find(s => s.isPreRestore);
        expect(preRestore).toBeTruthy();
        const preData = JSON.parse((await sb.readSettingsSnapshot(backupsDir, 'bob', preRestore.name)).toString('utf8'));
        // Either save ran first (pre_restore captured step 3, live ended on restored step 1)
        // or restore ran first (pre_restore captured step 2, live ended on saved step 3)
        expect([finalSettings.step, preData.step]).toEqual(finalSettings.step === 1 ? [1, 3] : [3, 2]);
    });

    test('backupSettings continues backing up remaining users if one user fails', async () => {
        const aliceRoot = path.join(rootDir, 'alice');
        const aliceBackups = path.join(aliceRoot, 'backups');
        fs.mkdirSync(aliceRoot, { recursive: true });
        // Place a regular file where alice's backups dir should be so mkdir fails with EEXIST
        fs.writeFileSync(aliceBackups, 'not-a-directory');
        fs.writeFileSync(path.join(aliceRoot, 'settings.json'), JSON.stringify({ user: 'alice' }), 'utf8');

        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify({ user: 'bob' }), 'utf8');

        const dirsByHandle = {
            alice: { root: aliceRoot, backups: aliceBackups },
            bob: { root: userRoot, backups: backupsDir },
        };
        const origConsoleError = console.error;
        const errors = [];
        console.error = (...args) => errors.push(args);
        try {
            await backupSettings(async () => ['alice', 'bob'], (h) => dirsByHandle[h]);
        } finally {
            console.error = origConsoleError;
        }

        expect(errors.length).toBeGreaterThan(0);
        const bobBackups = await sb.listSettingsBackups(backupsDir, 'bob');
        expect(bobBackups).toHaveLength(1);
    });

    test('Data Maid views decompressed .json.gz previews, downloads raw .gz files, ignores temp files, and deletes via locked helper', async () => {
        const settingsJson = JSON.stringify({ maid: true }, null, 4);
        fs.writeFileSync(path.join(userRoot, 'settings.json'), settingsJson, 'utf8');

        const backupName = await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: true });
        const corruptGz = 'settings_bob_20250101-000001.json.gz';
        fs.writeFileSync(path.join(backupsDir, corruptGz), 'not-gzip');
        const activeTmp = `settings_${'f'.repeat(40)}.99.tmp`;
        fs.writeFileSync(path.join(backupsDir, activeTmp), 'tmp');

        const reportRes = await post('/data-maid/report');
        expect(reportRes.status).toBe(200);
        const { report, token } = await reportRes.json();
        const settingNames = report.settingsBackups.map(x => x.name);
        expect(settingNames).toContain(backupName);
        expect(settingNames).toContain(corruptGz);
        expect(settingNames).not.toContain(activeTmp);

        const backupHash = report.settingsBackups.find(x => x.name === backupName).hash;
        const corruptHash = report.settingsBackups.find(x => x.name === corruptGz).hash;

        // Raw view (used by Download) returns valid gzip bytes
        const rawRes = await get(`/data-maid/view?hash=${encodeURIComponent(backupHash)}&token=${encodeURIComponent(token)}`);
        expect(rawRes.status).toBe(200);
        const rawBuf = Buffer.from(await rawRes.arrayBuffer());
        expect(zlib.gunzipSync(rawBuf).toString('utf8')).toBe(settingsJson);

        // Preview view (?decompress=1) returns readable decompressed JSON
        const previewRes = await get(`/data-maid/view?hash=${encodeURIComponent(backupHash)}&token=${encodeURIComponent(token)}&decompress=1`);
        expect(previewRes.status).toBe(200);
        expect(previewRes.headers.get('content-type')).toContain('application/json');
        expect(await previewRes.text()).toBe(settingsJson);

        // Preview view (?decompress=1) on corrupt gzip returns 400 plain text instead of 500
        const badPreviewRes = await get(`/data-maid/view?hash=${encodeURIComponent(corruptHash)}&token=${encodeURIComponent(token)}&decompress=1`);
        expect(badPreviewRes.status).toBe(400);
        expect(await badPreviewRes.text()).toContain('Failed to decompress');

        // Delete both settings backups via Data Maid; dedup cache is invalidated
        const delRes = await post('/data-maid/delete', { token, hashes: [backupHash, corruptHash] });
        expect(delRes.status).toBe(204);
        expect(fs.readdirSync(backupsDir)).toEqual([activeTmp]);

        const recreated = await sb.backupUserSettingsFile(userRoot, backupsDir, 'bob', { preventDuplicates: true });
        expect(recreated).not.toBeNull();
    });
});
