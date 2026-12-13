import { readFile, rename, stat, writeFile } from 'fs/promises';
import { DEFAULT_CACHE_TTLS } from '../Defaults/index.js';
import { proto } from '../../WAProto/index.js';
import { initAuthCreds } from './auth-utils.js';
import { BufferJSON } from './generics.js';
import { LRUCache } from 'lru-cache';
import { Mutex } from 'async-mutex';
// Lia@Changes 25-03-26 --- Add useSingleFileAuthState with integrated cache
const FLUSH_TIMEOUT_MS = 3000;
// Lia@Changes 22-04-26 --- Enhanced useSingleFileAuthState with LRUCache
export const useSingleFileAuthState = async (fileName, logger) => {
    const cache = new LRUCache({
        max: 20000,
        ttl: 1000 * DEFAULT_CACHE_TTLS.SIGNAL_STORE,
        updateAgeOnGet: false,
        updateAgeOnHas: false,
        ttlAutopurge: true
    });
    // Lia@Changes 26-04-26 --- Add mutex for prevent race condition
    const mutex = new Mutex();
    let fileData = {};
    let isLoaded = false;
    let flushTimeout = null;
    const loadKey = async () => {
        return await mutex.runExclusive(async () => {
            if (isLoaded)
                return;
            try {
                const data = JSON.parse(await readFile(fileName, 'utf-8'), BufferJSON.reviver);
                fileData = data || {};
                for (const [keyName, value] of Object.entries(fileData)) {
                    cache.set(keyName, value);
                }
            }
            catch (err) {
                // A missing file is a fresh session. Corrupt JSON or bad permissions also land
                // here and silently discard a working session, so they are logged.
                if (err?.code !== 'ENOENT') {
                    logger?.warn?.({ err, fileName }, 'Failed to load auth state file, starting empty');
                }
                fileData = {};
            }
            isLoaded = true;
        });
    };
    const flushNow = async () => {
        if (flushTimeout) {
            clearTimeout(flushTimeout);
            flushTimeout = null;
        }
        await mutex.runExclusive(async () => {
            const tempFile = fileName + '.temp';
            await writeFile(tempFile, JSON.stringify(fileData, BufferJSON.replacer));
            await rename(tempFile, fileName);
        });
    };
    const flushKey = () => {
        if (flushTimeout)
            return;
        flushTimeout = setTimeout(() => {
            flushTimeout = null;
            flushNow().catch(err => {
                // Swallowing this lost every key written since the last successful flush with
                // no trace, which surfaces later as a session that cannot decrypt.
                logger?.error?.({ err, fileName }, 'Failed to flush auth state file');
            });
        }, FLUSH_TIMEOUT_MS);
    };
    const writeKey = (keyName, value) => {
        cache.set(keyName, value);
        fileData[keyName] = value;
        flushKey();
    };
    const removeKey = (keyName) => {
        cache.delete(keyName);
        delete fileData[keyName];
        flushKey();
    };
    const fileInfo = await stat(fileName).catch(() => null);
    if (!fileInfo) {
        await writeFile(fileName, '{}');
    }
    else if (!fileInfo.isFile()) {
        throw new Error(`found something that is not a file at ${fileName}, either delete it or specify a different location`);
    }
    await loadKey();
    const creds = fileData['creds'] || initAuthCreds();
    return {
        state: {
            creds,
            keys: {
                get: (type, ids) => {
                    const data = {};
                    for (const id of ids) {
                        const keyName = type + id;
                        let value = cache.get(keyName);
                        if (value === undefined && fileData[keyName] !== undefined) {
                            value = fileData[keyName];
                            cache.set(keyName, value);
                        }
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        data[id] = value;
                    }
                    return data;
                },
                set: (data) => {
                    for (const category in data) {
                        for (const id in data[category]) {
                            const keyName = category + id;
                            const value = data[category][id];
                            value ? writeKey(keyName, value) : removeKey(keyName);
                        }
                    }
                }
            }
        },
        saveCreds: () => writeKey('creds', creds),
        _flushCreds: flushNow,
        _destroy: () => {
            if (flushTimeout) {
                clearTimeout(flushTimeout);
                flushTimeout = null;
            }
        }
    };
};
//# sourceMappingURL=use-single-file-auth-state.js.map