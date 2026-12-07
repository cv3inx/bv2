import assert from 'node:assert/strict';
import test from 'node:test';
import { expandAppStateKeys } from 'whatsapp-rust-bridge';
import { proto } from '../WAProto/index.js';
import { decodePatches, newLTHashState } from '../lib/Utils/chat-utils.js';
import { aesEncrypt } from '../lib/Utils/crypto.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

test('a patch that fails halfway does not leak partial mutations', async () => {
    const keyData = Buffer.alloc(32, 7);
    const keys = expandAppStateKeys(keyData);
    const keyId = Buffer.from([1, 2, 3]);
    const makeMutation = (indexBytes) => {
        const syncAction = proto.SyncActionData.create({ index: Buffer.from(indexBytes) });
        const plain = Buffer.from(proto.SyncActionData.encode(syncAction).finish());
        const encrypted = aesEncrypt(plain, keys.valueEncryptionKey);
        return {
            record: {
                keyId: { id: keyId },
                value: { blob: Buffer.concat([encrypted, Buffer.alloc(32)]) },
                index: { blob: Buffer.alloc(32) }
            }
        };
    };
    const first = makeMutation(Buffer.from(JSON.stringify({ id: 'first' })));
    const invalid = makeMutation(Buffer.from('{not-json'));
    const syncd = {
        version: { version: 1 },
        keyId: { id: keyId },
        snapshotMac: Buffer.alloc(32),
        patchMac: Buffer.alloc(32),
        mutations: [first, invalid]
    };
    const result = await decodePatches(
        'regular_high',
        [syncd],
        newLTHashState(),
        async () => ({ keyData }),
        {},
        undefined,
        logger,
        false
    );
    assert.equal(result.state.version, 0, 'the failed patch must not advance state');
    assert.deepEqual(Object.keys(result.mutationMap), [], 'partial mutations must stay transactional');
});