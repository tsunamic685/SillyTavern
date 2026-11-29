import { beforeAll, afterAll, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';
import vectra from 'vectra';

let root;
let server;

beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-vectors-'));

    const index = new vectra.LocalIndex(path.join(root, 'webllm', 'chat', 'model'));
    await index.createIndex();
    // The query is [1, 0], so the first number is the score
    for (const [hash, score] of [[1, 1], [2, 0.6], [3, 0.1], [4, -0.5]]) {
        await index.insertItem({ vector: [score, Math.sqrt(1 - score * score)], metadata: { hash, text: `Text ${hash}`, index: hash } });
    }

    // The modules read config values when they are imported
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));
    const { router } = await import('../src/endpoints/vectors.js');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'test' }, directories: { vectors: root } };
        next();
    });
    app.use('/vector', router);
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', () => resolve());
    });
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Queries the collection.
 * @param {object} options Request options
 * @returns {Promise<{ hashes: number[], metadata: object[] }>} Results
 */
async function query(options) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/vector/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collectionId: 'chat', searchText: 'query', source: 'webllm', model: 'model', embeddings: { query: [1, 0] }, topK: 10, ...options }),
    });
    expect(response.status).toBe(200);
    return await response.json();
}

describe('/vector/query', () => {
    test('applies the threshold to hashes and metadata', async () => {
        const results = await query({ threshold: 0.25 });
        expect(results.hashes).toEqual([1, 2]);
        expect(results.metadata.map(x => x.hash)).toEqual([1, 2]);
    });

    test('limits the number of results', async () => {
        expect((await query({ topK: 1, threshold: 0.25 })).hashes).toEqual([1]);
    });

    test('returns nothing if no item reaches the threshold', async () => {
        expect(await query({ threshold: 1, embeddings: { query: [-1, 1] } })).toEqual({ hashes: [], metadata: [] });
    });

    test('only leaves out negative scores without a threshold', async () => {
        expect((await query({})).hashes).toEqual([1, 2, 3]);
    });
});
