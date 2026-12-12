import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

import { isSafeFileName, syncDirectory } from './merged-chat-backups.js';
import { getConfigValue } from './util.js';

/** Require explicit opt-in, including when resuming an interrupted conversion. */
export function isOldBackupCompressionEnabled() {
    const enabled = getConfigValue('backups.common.compressOldBackups', false);
    return enabled === true || enabled === 'true';
}

/**
 * @param {fs.BigIntStats} a
 * @param {fs.BigIntStats} b
 */
function unchanged(a, b) {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size
        && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * Stream both passes so the cost in memory is independent of snapshot size.
 * Only the short publication step takes the chat or settings lock.
 * @param {string} directory
 * @param {string} name
 * @param {number} level
 * @param {number} before
 * @param {AbortSignal} signal
 * @param {() => Promise<void>} pace
 * @param {(publish: () => Promise<boolean>) => Promise<boolean>} commit
 */
export async function compressBackupFile(directory, name, level, before, signal, pace, commit) {
    if (!isSafeFileName(name)) return false;
    const source = path.join(directory, name);
    const destination = source + '.gz';
    const original = await fs.promises.lstat(source, { bigint: true });
    if (!original.isFile() || original.nlink !== 1n || original.mtimeMs >= before || original.ctimeMs >= before) {
        return false;
    }
    if (await fs.promises.lstat(destination).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    })) {
        return false;
    }
    await pace();
    signal.throwIfAborted();
    const temp = path.join(directory, `.backup-gzip-${nameHash(name)}-${crypto.randomBytes(16).toString('hex')}.tmp`);
    let keepMarker = false;
    const output = await fs.promises.open(temp, 'wx', 0o600);
    try {
        const created = await output.stat({ bigint: true });
        const input = await fs.promises.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const hash = crypto.createHash('sha256');
        try {
            if (!unchanged(original, await input.stat({ bigint: true }))) {
                return false;
            }
            const reader = input.createReadStream();
            reader.on('data', chunk => hash.update(chunk));
            await pipeline(reader, zlib.createGzip({ level }), output.createWriteStream(), { signal });
            if (reader.bytesRead !== Number(original.size)) {
                throw new Error('Incomplete backup read');
            }
        } finally {
            await input.close();
        }
        const metadata = await fs.promises.open(temp, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
        let ready;
        try {
            const written = await metadata.stat({ bigint: true });
            if (written.dev !== created.dev || written.ino !== created.ino || written.nlink !== 1n) {
                throw new Error('Temporary backup replaced during compression');
            }
            await metadata.chmod(Number(original.mode & 0o777n));
            await metadata.utimes(Number(original.atimeNs) / 1e9, Number(original.mtimeNs) / 1e9);
            await metadata.sync();
            ready = await metadata.stat({ bigint: true });
        } finally {
            await metadata.close();
        }
        const verified = crypto.createHash('sha256');
        await pipeline(fs.createReadStream(temp), zlib.createGunzip(), verified, { signal });
        const digest = hash.digest();
        if (!digest.equals(verified.read())) {
            throw new Error('Gzip read-back verification failed');
        }

        const publish = async () => {
            if (signal.aborted || !unchanged(original, await fs.promises.lstat(source, { bigint: true }))
                || !unchanged(ready, await fs.promises.lstat(temp, { bigint: true }))) {
                return false;
            }
            // A same-directory hard link publishes the entire file without ever
            // replacing an existing destination. Fail closed if unsupported.
            await fs.promises.link(temp, destination);
            // From this point recovery and live publishers must agree which
            // copy survives. Never roll back the gzip while another server
            // could be completing this conversion. Keep the marker on failure.
            keepMarker = true;
            await syncDirectory(directory);
            const linked = await fs.promises.lstat(destination, { bigint: true });
            if (linked.dev !== ready.dev || linked.ino !== ready.ino || linked.size !== ready.size
                || linked.mtimeNs !== ready.mtimeNs || !unchanged(original, await fs.promises.lstat(source, { bigint: true }))) {
                throw new Error('Backup changed during publication, keeping original');
            }
            rememberConversion(source, digest);
            await fs.promises.unlink(source);
            await syncDirectory(directory);
            keepMarker = false;
            return true;
        };
        return await commit(publish);
    } finally {
        await output.close();
        if (!keepMarker) await fs.promises.unlink(temp);
    }
}

/** @param {string} name */
function nameHash(name) {
    return crypto.createHash('sha256').update(name).digest('hex');
}

/**
 * A crash between linking the verified gzip and removing the original can
 * leave two retention slots occupied by one snapshot. Before startup retention,
 * finish only conversions proven to have our link and identical contents.
 * Reuse the existing directory listing and only hash names after an interruption.
 * @param {string} directory
 * @param {string[]} names
 * @param {(name: string) => boolean} eligible
 * @param {number} [before]
 */
export async function recoverBackupCompression(directory, names, eligible, before = performance.timeOrigin) {
    if (!isOldBackupCompressionEnabled()) return;
    const pending = new Map();
    for (const name of names) {
        const match = /^\.backup-gzip-([a-f0-9]{64})-[a-f0-9]{32}\.tmp$/.exec(name);
        if (match) pending.set(name, match[1]);
    }
    if (!pending.size) return;

    const hashes = new Set(pending.values());
    const originals = new Map();
    for (const name of names) {
        if (!isSafeFileName(name) || name.endsWith('.gz')) continue;
        const hash = nameHash(name);
        if (hashes.has(hash)) originals.set(hash, name);
    }
    for (const [marker, hash] of pending) {
        const temp = path.join(directory, marker);
        try {
            const stats = await fs.promises.lstat(temp, { bigint: true });
            if (!stats.isFile() || stats.ctimeMs >= before) continue;
            const name = originals.get(hash);
            if (name && stats.nlink === 2n) {
                if (!eligible(name)) continue;
                const source = path.join(directory, name);
                const destination = source + '.gz';
                const linked = await fs.promises.lstat(destination, { bigint: true });
                const original = await fs.promises.lstat(source, { bigint: true });
                if (original.isFile() && original.nlink === 1n && unchanged(stats, linked)) {
                    await syncDirectory(directory);
                    const plainHash = crypto.createHash('sha256');
                    const gzipHash = crypto.createHash('sha256');
                    await pipeline(fs.createReadStream(source), plainHash);
                    await pipeline(fs.createReadStream(temp), zlib.createGunzip(), gzipHash);
                    if (plainHash.read().equals(gzipHash.read())
                        && unchanged(original, await fs.promises.lstat(source, { bigint: true }))
                        && unchanged(stats, await fs.promises.lstat(destination, { bigint: true }))) {
                        await fs.promises.unlink(source);
                        await syncDirectory(directory);
                    }
                }
            }
            await fs.promises.unlink(temp);
        } catch (error) {
            console.warn('Could not recover interrupted backup compression', marker, error.message);
        }
    }
}

// Bound stale listing support to the last 4096 conversions (over an hour at
// the normal pace). A reused path must still match the original content hash.
/** @type {Map<string, Buffer>} */
const recentlyCompressed = new Map();

/**
 * @param {string} source
 * @param {Buffer} digest
 */
function rememberConversion(source, digest) {
    recentlyCompressed.set(path.resolve(source), digest);
    if (recentlyCompressed.size > 4096) {
        const [oldest] = recentlyCompressed.keys();
        recentlyCompressed.delete(oldest);
    }
}

/**
 * Exact filenames always take priority. Only reads can follow a conversion.
 * @param {string} source
 * @param {() => Promise<Buffer|null>} read
 * @returns {Promise<Buffer|null>}
 */
export async function readRecentlyCompressed(source, read) {
    const expected = recentlyCompressed.get(path.resolve(source));
    if (!expected) return null;
    const bytes = await read();
    return bytes && crypto.createHash('sha256').update(bytes).digest().equals(expected) ? bytes : null;
}
