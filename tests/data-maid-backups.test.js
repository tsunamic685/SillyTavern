import { beforeAll, afterAll, beforeEach, afterEach, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_MERGEOLDBACKUPS = 'true';
process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '50';

let userRoot;
let directories;
let server;
let backups;

/**
 * Sends a POST request to the Data Maid router.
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

beforeAll(async () => {
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(path.resolve('..', 'default', 'config.yaml'));
    backups = await import('../src/chat-backups.js');
    const { router } = await import('../src/endpoints/data-maid.js');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'test' }, directories };
        next();
    });
    app.use('/data-maid', router);
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', () => resolve());
    });
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
    backups.resetChatBackupsForTests();
    userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-data-maid-'));
    directories = {
        root: userRoot,
        backups: path.join(userRoot, 'backups'),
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
    for (const dir of Object.values(directories)) {
        fs.mkdirSync(dir, { recursive: true });
    }
});

afterEach(() => {
    fs.rmSync(userRoot, { recursive: true, force: true });
});

describe('Data Maid chat backup integration', () => {
    test('reports quarantined corrupt merged files and deletes chat/merged backups through backup locks', async () => {
        for (let i = 0; i < 12; i++) {
            const name = `chat_bob_202601${String(1 + i).padStart(2, '0')}-000000.jsonl.gz`;
            const filePath = path.join(directories.backups, name);
            fs.writeFileSync(filePath, zlib.gzipSync(`{"chat_metadata":{}}\n{"name":"c","mes":"msg ${i}"}`));
            fs.utimesSync(filePath, 1767225600 + i * 3600, 1767225600 + i * 3600);
        }
        await backups.mergeAllOldChatBackups(directories.backups);
        const corruptName = 'corrupt-merged-chat_bob_20260101-000000.jsonl.gz';
        fs.writeFileSync(path.join(directories.backups, corruptName), 'damaged');

        // Populate indexCache by listing backups
        expect(await backups.listChatBackups(directories.backups, { key: 'bob' })).toHaveLength(12);

        const reportRes = await post('/data-maid/report');
        expect(reportRes.status).toBe(200);
        const { report, token } = await reportRes.json();
        const chatBackupNames = report.chatBackups.map(x => x.name);
        expect(chatBackupNames).toContain('merged-chat_bob.jsonl.gz');
        expect(chatBackupNames).toContain(corruptName);

        const mergedHash = report.chatBackups.find(x => x.name === 'merged-chat_bob.jsonl.gz').hash;
        const corruptHash = report.chatBackups.find(x => x.name === corruptName).hash;
        const standaloneRecord = report.chatBackups.find(x => x.name.startsWith('chat_bob_'));

        const delRes = await post('/data-maid/delete', {
            token,
            hashes: [mergedHash, corruptHash, standaloneRecord.hash],
        });
        expect(delRes.status).toBe(204);

        const remaining = fs.readdirSync(directories.backups);
        expect(remaining).not.toContain('merged-chat_bob.jsonl.gz');
        expect(remaining).not.toContain(corruptName);
        expect(remaining).not.toContain(standaloneRecord.name);
        expect(await backups.listChatBackups(directories.backups, { key: 'bob' })).toHaveLength(4);
    });

    test('ignores active chat_*.tmp files and survives corrupt merged archives during batch delete', async () => {
        const activeTmp = `chat_${'a'.repeat(40)}.1234.tmp`;
        fs.writeFileSync(path.join(directories.backups, activeTmp), 'in-progress');
        const standaloneName = 'chat_alice_20260101-000000.jsonl.gz';
        fs.writeFileSync(path.join(directories.backups, standaloneName), zlib.gzipSync('{"chat_metadata":{}}'));
        const corruptMerged = 'merged-chat_alice.jsonl.gz';
        fs.writeFileSync(path.join(directories.backups, corruptMerged), 'corrupted');

        const reportRes = await post('/data-maid/report');
        expect(reportRes.status).toBe(200);
        const { report, token } = await reportRes.json();
        const names = report.chatBackups.map(x => x.name);
        expect(names).not.toContain(activeTmp);
        expect(names).toContain(standaloneName);
        expect(names).toContain(corruptMerged);

        // Simulate standalone file vanishing before delete while corrupt merged archive is also selected
        fs.unlinkSync(path.join(directories.backups, standaloneName));
        const standaloneHash = report.chatBackups.find(x => x.name === standaloneName).hash;
        const mergedHash = report.chatBackups.find(x => x.name === corruptMerged).hash;

        // Pass standalone hash BEFORE merged hash; batch delete must still succeed and remove corruptMerged
        const delRes = await post('/data-maid/delete', {
            token,
            hashes: [standaloneHash, mergedHash],
        });
        expect(delRes.status).toBe(204);
        expect(fs.readdirSync(directories.backups)).toEqual([activeTmp]);
    });
});
