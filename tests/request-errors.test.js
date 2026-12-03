import { beforeAll, afterAll, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import fetch from 'node-fetch';
import '../src/async-errors.js';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';
process.env.SILLYTAVERN_PERFORMANCE_CHATSEARCHINDEXCAPACITY = '0';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-request-errors-'));
const directories = Object.fromEntries(['characters', 'chats', 'groups', 'groupChats'].map(x => [x, path.join(root, 'user', x)]));
let server;
let util;

const url = (/** @type {string} */ endpoint) => `http://127.0.0.1:${server.address().port}${endpoint}`;
const post = (/** @type {string} */ endpoint, /** @type {object} */ body) => fetch(url(endpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
});

/**
 * Creates a ZIP archive with one compressed file.
 * @param {string} fileName File name
 * @param {boolean} isDamaged Whether the compressed data is invalid
 * @returns {Buffer} Archive
 */
function createZip(fileName, isDamaged) {
    const contents = Buffer.from('contents '.repeat(10));
    const compressed = zlib.deflateRawSync(contents);
    const data = isDamaged ? Buffer.alloc(compressed.length, 0xFF) : compressed;
    const name = Buffer.from(fileName);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034B50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014B50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(name.length, 28);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054B50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(central.length + name.length, 12);
    end.writeUInt32LE(local.length + name.length + data.length, 16);
    return Buffer.concat([local, name, data, central, name, end]);
}

beforeAll(async () => {
    Object.values(directories).forEach(x => fs.mkdirSync(x, { recursive: true }));
    const chats = await import('../src/endpoints/chats.js');
    util = await import('../src/util.js');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'user' }, directories };
        next();
    });
    app.use('/chats', chats.router);
    app.post('/rejected', async () => { throw new Error('test'); });
    app.post('/rejected-empty', () => Promise.reject());
    app.post('/rejected-falsy', () => Promise.reject(false), (_request, response) => response.send('bypassed'));
    app.post('/rejected-route', () => Promise.reject('route'));
    app.post('/rejected-route', (_request, response) => response.send('bypassed'));
    app.post('/rejected-late', async (_request, response) => {
        response.send('sent');
        throw new Error('test');
    });
    app.post('/fine', async (_request, response) => response.send('fine'));
    app.use((error, _request, response, next) => response.headersSent ? next(error) : response.status(500).send(error.message));
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', () => resolve());
    });
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});

describe('async request handlers', () => {
    test('errors are sent to the client', async () => {
        const response = await post('/rejected', {});
        expect(response.status).toBe(500);
        expect(await response.text()).toBe('test');
        expect((await post('/rejected-empty', {})).status).toBe(500);
        expect((await post('/rejected-falsy', {})).status).toBe(500);
        expect((await post('/rejected-route', {})).status).toBe(500);
    });

    test('errors after the response was sent are handled', async () => {
        expect((await post('/rejected-late', {})).status).toBe(200);
        expect(await (await post('/fine', {})).text()).toBe('fine');
    });
});

describe('chats', () => {
    test('invalid lines are skipped when exporting a chat as text', async () => {
        fs.mkdirSync(path.join(directories.chats, 'Bob'));
        const lines = ['{"user_name":"u"}', '{"name":"Bob","mes":"one"}', 'null', '', '{"name":"Bob","mes":"two"}', '{"name":"Bob","mes":"trunc'];
        fs.writeFileSync(path.join(directories.chats, 'Bob', 'chat.jsonl'), lines.join('\n'));
        const response = await post('/chats/export', { file: 'chat.jsonl', avatar_url: 'Bob.png', is_group: false, format: 'txt', exportfilename: 'chat.txt' });
        expect(response.status).toBe(200);
        expect((await response.json()).result).toBe('Bob: one\n\nBob: two\n\n');
    });

    test('a file that cannot be read is an error when exporting it', async () => {
        fs.mkdirSync(path.join(directories.chats, 'Bob', 'folder.jsonl'));
        const response = await post('/chats/export', { file: 'folder.jsonl', avatar_url: 'Bob.png', is_group: false, format: 'txt', exportfilename: 'chat.txt' });
        expect(response.status).toBe(500);
    });

    test('groups only have chats of the group chats directory', async () => {
        const chat = '{"user_name":"u","chat_metadata":{"a":1}}\n{"name":"x","mes":"private"}';
        fs.mkdirSync(path.join(root, 'other'));
        fs.writeFileSync(path.join(root, 'other', 'secret.jsonl'), chat);
        fs.writeFileSync(path.join(directories.groupChats, 'own.jsonl'), chat);
        fs.writeFileSync(path.join(directories.groups, 'g.json'), JSON.stringify({ id: 'g', chats: ['../../other/secret', 'own'] }));
        const results = await (await post('/chats/search', { query: 'private', group_id: 'g' })).json();
        expect(results.map(x => x.file_name)).toEqual(['own']);
        const recent = await (await post('/chats/recent', { max: 10, metadata: true })).json();
        expect(recent.filter(x => x.group).map(x => x.file_name)).toEqual(['own.jsonl']);
    });
});

describe('damaged files and connections', () => {
    test('a damaged image in an archive is an error', async () => {
        const filePath = path.join(root, 'images.zip');
        fs.writeFileSync(filePath, createZip('a.png', true));
        await expect(util.getImageBuffers(filePath)).rejects.toThrow();
        fs.writeFileSync(filePath, createZip('a.png', false));
        expect(await util.getImageBuffers(filePath)).toEqual([['a.png', Buffer.from('contents '.repeat(10))]]);
    });

    test('a stream ends for the client if the remote connection is lost', async () => {
        const remote = net.createServer(socket => {
            socket.on('error', () => { });
            socket.once('data', () => {
                socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n8\r\ndata: 1\n\r\n');
                setTimeout(() => socket.destroy(), 200);
            });
        });
        const proxy = http.createServer(async (_request, response) => {
            // @ts-ignore
            await util.forwardFetchResponse(await fetch(`http://127.0.0.1:${remote.address().port}`), response);
        });
        await Promise.all([remote, proxy].map(x => new Promise(resolve => x.listen(0, '127.0.0.1', () => resolve()))));
        try {
            // @ts-ignore
            const response = await fetch(`http://127.0.0.1:${proxy.address().port}`, { signal: AbortSignal.timeout(3000) });
            await expect(response.text()).rejects.toThrow(/premature|closed/i);
        } finally {
            remote.close();
            proxy.close();
            proxy.closeAllConnections();
        }
    });
});
