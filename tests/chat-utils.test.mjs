import assert from 'node:assert/strict';
import test from 'node:test';
import { expandAppStateKeys } from 'whatsapp-rust-bridge';
import { proto } from '../WAProto/index.js';
import { decodePatches, decodeSyncdMutations, newLTHashState } from '../lib/Utils/chat-utils.js';
import { aesEncrypt, hmacSign } from '../lib/Utils/crypto.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const to64BitNetworkOrder = value => {
    const buffer = Buffer.alloc(8);
    buffer.writeUint32BE(value, 4);
    return buffer;
};
const generateMac = (data, keyId, key) => {
    const keyIdBuffer = Buffer.from(keyId);
    const keyData = Buffer.concat([Buffer.from([0x01]), keyIdBuffer]);
    const last = Buffer.alloc(8);
    last[7] = keyData.length;
    return hmacSign(Buffer.concat([keyData, data, last]), key, 'sha512').subarray(0, 32);
};
const generatePatchMac = (snapshotMac, valueMacs, version, type, key) => hmacSign(
    Buffer.concat([snapshotMac, ...valueMacs, to64BitNetworkOrder(version), Buffer.from(type, 'utf-8')]),
    key
);
const setup = () => {
    const keyData = Buffer.alloc(32, 7);
    const keys = expandAppStateKeys(keyData);
    const keyId = Buffer.from([1, 2, 3]);
    const makeMutation = (indexBytes, { validMacs = false } = {}) => {
        const syncAction = proto.SyncActionData.create({ index: Buffer.from(indexBytes) });
        const plain = Buffer.from(proto.SyncActionData.encode(syncAction).finish());
        const encrypted = aesEncrypt(plain, keys.valueEncryptionKey);
        const valueMac = validMacs ? generateMac(encrypted, keyId, keys.valueMacKey) : Buffer.alloc(32);
        const indexMac = validMacs ? hmacSign(syncAction.index, keys.indexKey) : Buffer.alloc(32);
        return {
            record: {
                keyId: { id: keyId },
                value: { blob: Buffer.concat([encrypted, valueMac]) },
                index: { blob: indexMac }
            }
        };
    };
    return { keyData, keys, keyId, makeMutation };
};

test('an app-state record that decrypts but does not decode is skipped', async () => {
    const { keyData, makeMutation } = setup();
    const bad = makeMutation(Buffer.from([0xff]));
    const good = makeMutation(Buffer.from(JSON.stringify({ id: 'good' })));
    const seen = [];
    await decodeSyncdMutations(
        [bad, good],
        newLTHashState(),
        async () => ({ keyData }),
        mutation => seen.push(mutation),
        false
    );
    assert.equal(seen.length, 1);
    assert.equal(Buffer.from(seen[0].syncAction.index).toString(), '{"id":"good"}');
});

test('a patch that fails halfway does not leak partial mutations', async () => {
    const { keyData, keys, makeMutation } = setup();
    const first = makeMutation(Buffer.from(JSON.stringify({ id: 'first' })), { validMacs: true });
    const invalid = makeMutation(Buffer.from(JSON.stringify({ id: 'second' })), { validMacs: true });
    invalid.record.index.blob = Buffer.alloc(32);
    const snapshotMac = Buffer.alloc(32, 5);
    const patchMac = generatePatchMac(
        snapshotMac,
        [first.record.value.blob.subarray(-32), invalid.record.value.blob.subarray(-32)],
        1,
        'regular_high',
        keys.patchMacKey
    );
    const syncd = {
        version: { version: 1 },
        keyId: { id: Buffer.from([1, 2, 3]) },
        snapshotMac,
        patchMac,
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
        true
    );
    assert.equal(result.state.version, 0, 'the failed patch must not advance state');
    assert.deepEqual(Object.keys(result.mutationMap), [], 'partial mutations must stay transactional');
});