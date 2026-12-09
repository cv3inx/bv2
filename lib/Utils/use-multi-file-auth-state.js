import { Mutex } from 'async-mutex';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'fs/promises';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { proto } from '../../WAProto/index.js';
import { initAuthCreds } from './auth-utils.js';
import { BufferJSON } from './generics.js';

const fileLocks = new Map();

// One process-level coordinator for every auth state. Each state used to install its own
// SIGINT/SIGTERM handler; with many accounts that trips MaxListeners and lets the first
// handler call process.exit before the others have run.
const exitSavers = new Set();
let exitHandlersInstalled = false;
const flushAllSavers = () => {
    for (const flush of [...exitSavers]) {
        try {
            flush();
        }
        catch {
            // one broken saver must not prevent the others from being written
        }
    }
};
const onProcessExit = () => flushAllSavers();
const onProcessSignal = () => {
    flushAllSavers();
    process.exit(0);
};
const ensureExitHandlers = () => {
    if (exitHandlersInstalled) {
        return;
    }
    exitHandlersInstalled = true;
    process.once('exit', onProcessExit);
    process.once('SIGINT', onProcessSignal);
    process.once('SIGTERM', onProcessSignal);
};
const removeExitHandlersIfIdle = () => {
    if (exitSavers.size > 0 || !exitHandlersInstalled) {
        return;
    }
    exitHandlersInstalled = false;
    process.off('exit', onProcessExit);
    process.off('SIGINT', onProcessSignal);
    process.off('SIGTERM', onProcessSignal);
};

const getFileLock = (path) => {
    let mutex = fileLocks.get(path);
    if (!mutex) {
        mutex = new Mutex();
        fileLocks.set(path, mutex);
    }
    return mutex;
};

export const countAuthFileLocks = () => fileLocks.size;

const makeDebouncedSaver = (filePath, getData, logger, delayMs = 500) => {
    let timer = null;
    let pendingFlush = false;

    const flush = async () => {
        pendingFlush = false;
        const mutex = getFileLock(filePath);
        await mutex.acquire().then(async (release) => {
            try {
                await writeFile(filePath, JSON.stringify(getData(), BufferJSON.replacer), { encoding: 'utf-8' });
            } finally {
                release();
            }
        });
    };

    const save = () => {
        if (timer) return;
        timer = setTimeout(async () => {
            timer = null;
            try {
                await flush();
            } catch (err) {
                logger?.error?.({ err }, 'Failed to save credentials');
            }
        }, delayMs);
        pendingFlush = true;
    };

    const onExit = () => {
        if (pendingFlush && timer) {
            clearTimeout(timer);
            try {
                writeFileSync(filePath, JSON.stringify(getData(), BufferJSON.replacer));
            } catch (err) {
                // Last-chance save on the way out. Nothing left to retry with, but a silent
                // failure here loses the session and looks like a random logout next boot.
                logger?.error?.({ err, filePath }, 'Failed to save credentials on exit');
            }
        }
    };

    exitSavers.add(onExit);
    ensureExitHandlers();

    const destroy = () => {
        exitSavers.delete(onExit);
        removeExitHandlersIfIdle();
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    };

    const flushNow = async () => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        pendingFlush = true;
        await flush();
    };

    return { save, flush: flushNow, destroy };
};

export const useMultiFileAuthState = async (folder, logger) => {
    const writeData = async (data, file) => {
        const filePath = join(folder, fixFileName(file));
        const mutex = getFileLock(filePath);
        return mutex.acquire().then(async (release) => {
            try {
                await writeFile(filePath, JSON.stringify(data, BufferJSON.replacer));
            } finally {
                release();
            }
        });
    };

    const readData = async (file) => {
        try {
            const filePath = join(folder, fixFileName(file));
            const mutex = getFileLock(filePath);
            return await mutex.acquire().then(async (release) => {
                try {
                    const data = await readFile(filePath, { encoding: 'utf-8' });
                    return JSON.parse(data, BufferJSON.reviver);
                } finally {
                    release();
                }
            });
        } catch (err) {
            // A missing file is the normal "no such key yet" answer. Anything else — corrupt
            // JSON, bad permissions — also yields null, which silently starts a fresh pairing,
            // so it is logged rather than swallowed.
            if (err?.code !== 'ENOENT') {
                logger?.warn?.({ err, file }, 'Failed to read auth state file');
            }
            return null;
        }
    };

    const removeData = async (file) => {
        try {
            const filePath = join(folder, fixFileName(file));
            const mutex = getFileLock(filePath);
            return mutex.acquire().then(async (release) => {
                try {
                    await unlink(filePath);
                } catch (err) {
                    // Deleting a key that was never written is normal.
                    if (err?.code !== 'ENOENT') {
                        logger?.warn?.({ err, file }, 'Failed to remove auth state file');
                    }
                }
                finally {
                    release();
                }
            });
        } catch { }
    };

    const folderInfo = await stat(folder).catch(() => { });
    if (folderInfo) {
        if (!folderInfo.isDirectory()) {
            throw new Error(`found something that is not a directory at ${folder}, either delete it or specify a different location`);
        }
    } else {
        await mkdir(folder, { recursive: true });
    }

    const fixFileName = (file) => file?.replace(/\//g, '__')?.replace(/:/g, '-');
    const listIds = async function* (type) {
        const prefix = `${fixFileName(type)}-`;
        const longerPrefixes = ['sender-key', 'sender-key-memory']
            .filter(other => other !== type && other.startsWith(`${type}-`))
            .map(other => `${fixFileName(other)}-`);
        let files = [];
        try {
            files = await readdir(folder);
        }
        catch {
            return;
        }
        for (const file of files) {
            if (!file.startsWith(prefix) || !file.endsWith('.json')) {
                continue;
            }
            if (file.endsWith('.tmp') || file.endsWith('.bak') || longerPrefixes.some(p => file.startsWith(p))) {
                continue;
            }
            yield file.slice(prefix.length, -'.json'.length);
        }
    };
    const creds = (await readData('creds.json')) || initAuthCreds();
    const credsPath = join(folder, 'creds.json');
    const debouncer = makeDebouncedSaver(credsPath, () => creds, logger, 500);

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    await Promise.all(ids.map(async (id) => {
                        let value = await readData(`${type}-${id}.json`);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        data[id] = value;
                    }));
                    return data;
                },
                set: async (data) => {
                    const tasks = [];
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const file = `${category}-${id}.json`;
                            tasks.push(value ? writeData(value, file) : removeData(file));
                        }
                    }
                    await Promise.all(tasks);
                }
            },
            listIds,
            clear: async () => {
                const files = await readdir(folder).catch(() => []);
                await Promise.all(files
                    .filter(file => file !== 'creds.json' && (file.endsWith('.json') || file.endsWith('.tmp') || file.endsWith('.bak')))
                    .map(file => unlink(join(folder, file)).catch(() => {})));
            }
        },
        saveCreds: debouncer.save,
        _flushCreds: debouncer.flush,
        /**
         * Drops the process exit/SIGINT/SIGTERM listeners this auth state installed. A long-lived
         * host that opens and closes many sessions leaks one set per call without it, and Node
         * starts warning about listener counts after eleven.
         */
        _destroy: debouncer.destroy
    };
};
