import { beforeAll, afterAll, beforeEach, afterEach, describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import express from 'express';

// The endpoints read these config values at module load. Environment variables take
// precedence over config.yaml, so the modules import without a config file.
process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';

let directory;
let server;

/**
 * Sends a request to the endpoints.
 * @param {string} url Endpoint
 * @param {object} body Request body
 * @returns {Promise<Response>} Response
 */
async function post(url, body) {
    return await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

/**
 * Gets the name of a backup.
 * @param {number} index Index of the backup, 0 is the newest
 * @returns {string} File name
 */
const getName = (index) => `chat_test_20260101-${String(120000 - index).padStart(6, '0')}.jsonl.gz`;

beforeAll(async () => {
    const { router } = await import('../src/endpoints/backups.js');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'test' }, directories: { backups: directory } };
        next();
    });
    app.use('/backups', router);
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', () => resolve());
    });
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'st-backups-endpoint-'));
    for (let i = 0; i < 6; i++) {
        const chat = [{ chat_metadata: {}, user_name: 'User' }, { name: 'Char', mes: `Message ${i}`, send_date: '2026-01-01T00:00:00.000Z' }];
        const filePath = path.join(directory, getName(i));
        fs.writeFileSync(filePath, zlib.gzipSync(chat.map(x => JSON.stringify(x)).join('\n')));
        fs.utimesSync(filePath, 10_000 - i, 10_000 - i);
    }
});

afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
});

describe('/backups/chat/get', () => {
    test('lists a page of backups, newest first', async () => {
        const page = await (await post('/backups/chat/get', { limit: 3, offset: 2 })).json();
        expect(page.map(x => x.file_name)).toEqual([2, 3, 4].map(getName));
        expect(page.map(x => x.mes)).toEqual([2, 3, 4].map(x => `Message ${x}`));
    });

    test('a page contains unreadable backups, so that the following ones can be loaded', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { });
        fs.writeFileSync(path.join(directory, getName(1)), 'not compressed');
        fs.utimesSync(path.join(directory, getName(1)), 9999, 9999);
        const page = await (await post('/backups/chat/get', { limit: 3 })).json();
        expect(page.map(x => x.file_name)).toEqual([0, 1, 2].map(getName));
        expect(page[1]).toMatchObject({ chat_items: 0, mes: '[The backup could not be read]', last_mes: 9_999_000 });
    });

    test('refills the page when a backup vanishes between listing and reading', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { });
        const vanishedPath = path.join(directory, getName(1));
        const origStat = fs.promises.stat;
        let seenInList = false;
        const statSpy = jest.spyOn(fs.promises, 'stat').mockImplementation(async (target, ...args) => {
            if (target === vanishedPath) {
                if (!seenInList) {
                    seenInList = true;
                    return origStat(target, ...args);
                }
                const error = new Error('ENOENT');
                /** @type {any} */ (error).code = 'ENOENT';
                throw error;
            }
            return origStat(target, ...args);
        });
        try {
            const page = await (await post('/backups/chat/get', { limit: 3 })).json();
            expect(page.map(x => x.file_name)).toEqual([0, 2, 3].map(getName));
        } finally {
            statSpy.mockRestore();
        }
    });
});

describe('/backups/chat/download', () => {
    test('sends compressed backups decompressed', async () => {
        const response = await post('/backups/chat/download', { name: getName(0) });
        expect(response.status).toBe(200);
        expect(response.headers.get('content-disposition')).toContain(getName(0).replace('.gz', ''));
        expect(await response.text()).toContain('"mes":"Message 0"');
    });

    test('reports unreadable backups without sending an attachment header', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => { });
        fs.writeFileSync(path.join(directory, getName(0)), 'not compressed');
        const response = await post('/backups/chat/download', { name: getName(0) });
        expect(response.status).toBe(500);
        expect(response.headers.get('content-disposition')).toBeNull();
    });

    test('closes the file if the download is aborted', async () => {
        const errors = jest.spyOn(console, 'error').mockImplementation(() => { });
        fs.writeFileSync(path.join(directory, getName(0)), zlib.gzipSync(crypto.randomBytes(32 * 1024 * 1024)));

        const createReadStream = jest.spyOn(fs, 'createReadStream');
        await new Promise((resolve, reject) => {
            const request = http.request({ port: server.address().port, host: '127.0.0.1', path: '/backups/chat/download', method: 'POST', headers: { 'Content-Type': 'application/json' } }, response => {
                response.once('data', () => {
                    response.destroy();
                    resolve();
                });
            });
            request.on('error', reject);
            request.end(JSON.stringify({ name: getName(0) }));
        });

        const stream = createReadStream.mock.results[0].value;
        for (let i = 0; i < 50 && !stream.closed; i++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(stream.closed).toBe(true);
        expect(errors).not.toHaveBeenCalled();
    });
});
