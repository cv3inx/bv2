// @ts-ignore
import * as libsignal from 'libsignal';
// @ts-ignore
import { PreKeyWhisperMessage } from 'libsignal/src/protobufs.js';
import { generateSignalPubKey } from '../Utils/index.js';
import { makeMutex } from '../Utils/make-mutex.js';
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, transferDevice, WAJIDDomains } from '../WABinary/index.js';
import { SenderKeyName } from './Group/sender-key-name.js';
import { SenderKeyRecord } from './Group/sender-key-record.js';
import { GroupCipher, GroupSessionBuilder, SenderKeyDistributionMessage } from './Group/index.js';
import { LIDMappingStore } from './lid-mapping.js';
import { UsernameMappingStore } from './username-mapping.js';
/** Status publications use their own pairwise ratchet, stored beside the chat session row. */
const STATUS_SESSION_SUFFIX = '_status';
/** Extract identity key from PreKeyWhisperMessage for identity change detection */
function extractIdentityFromPkmsg(ciphertext) {
    try {
        if (!ciphertext || ciphertext.length < 2) {
            return undefined;
        }
        // Version byte check (version 3)
        const version = ciphertext[0];
        if ((version & 0xf) !== 3) {
            return undefined;
        }
        // Parse protobuf (skip version byte)
        const preKeyProto = PreKeyWhisperMessage.decode(ciphertext.slice(1));
        if (preKeyProto.identityKey?.length === 33) {
            return new Uint8Array(preKeyProto.identityKey);
        }
        return undefined;
    }
    catch {
        return undefined;
    }
}
export function makeLibSignalRepository(auth, logger, pnToLIDFunc) {
    const lidMapping = new LIDMappingStore(auth.keys, logger, pnToLIDFunc);
    const usernameMapping = new UsernameMappingStore(auth.keys, logger);
    // Parsed Signal records are mutable. Read them from the transactional key store so
    // failed operations and direct session deletions cannot leave stale ratchets cached.
    const storage = signalStorage(auth, lidMapping);
    const parsedKeys = auth.keys;
    const sessionMutationMutex = makeMutex();
    // Pairwise status ratchets share identity/pre-keys but keep their own session row.
    const statusStorage = {
        ...storage,
        loadSession: (id) => storage.loadSession(`${id}${STATUS_SESSION_SUFFIX}`),
        storeSession: (id, session) => storage.storeSession(`${id}${STATUS_SESSION_SUFFIX}`, session)
    };
    const ensureSenderKeyAndCreateSkdm = async (group, meId) => {
        const senderName = jidToSignalSenderKeyName(group, meId);
        const senderNameStr = senderName.toString();
        const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr]);
        if (!senderKey) {
            await storage.storeSenderKey(senderName, new SenderKeyRecord());
        }
        const skdm = await new GroupSessionBuilder(storage).create(senderName);
        return { senderName, skdm };
    };
    const repository = {
        supportsStatusSessions: true,
        decryptGroupMessage({ group, authorJid, msg }) {
            const senderName = jidToSignalSenderKeyName(group, authorJid);
            const cipher = new GroupCipher(storage, senderName);
            // Use transaction to ensure atomicity
            return parsedKeys.transaction(async () => {
                return cipher.decrypt(msg);
            }, group);
        },
        async processSenderKeyDistributionMessage({ item, authorJid }) {
            const builder = new GroupSessionBuilder(storage);
            if (!item.groupId) {
                throw new Error('Group ID is required for sender key distribution message');
            }
            const senderName = jidToSignalSenderKeyName(item.groupId, authorJid);
            const senderMsg = new SenderKeyDistributionMessage(null, null, null, null, item.axolotlSenderKeyDistributionMessage);
            return parsedKeys.transaction(async () => {
                const senderNameStr = senderName.toString();
                const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr]);
                if (!senderKey) {
                    await storage.storeSenderKey(senderName, new SenderKeyRecord());
                }
                await builder.process(senderName, senderMsg);
            }, item.groupId);
        },
        async decryptMessage({ jid, type, ciphertext, sessionScope }) {
            if (sessionScope !== undefined && sessionScope !== 'status') {
                throw new Error('Unsupported session scope');
            }
            const addr = jidToSignalProtocolAddress(jid);
            const session = new libsignal.SessionCipher(sessionScope === 'status' ? statusStorage : storage, addr);
            async function doDecrypt() {
                let result;
                switch (type) {
                    case 'pkmsg':
                        result = await session.decryptPreKeyWhisperMessage(ciphertext);
                        break;
                    case 'msg':
                        result = await session.decryptWhisperMessage(ciphertext);
                        break;
                }
                return result;
            }
            // If it's not a sync message, we need to ensure atomicity
            // For regular messages, we use a transaction to ensure atomicity
            return sessionMutationMutex.mutex(() => parsedKeys.transaction(async () => {
                if (type === 'pkmsg') {
                    const identityKey = extractIdentityFromPkmsg(ciphertext);
                    if (identityKey) {
                        const identityChanged = await storage.saveIdentity(addr.toString(), identityKey);
                        if (identityChanged) {
                            logger.info({ jid, addr: addr.toString() }, 'identity key changed or new contact, session will be re-established');
                        }
                    }
                }
                return await doDecrypt();
            }, jid));
        },
        async encryptMessage({ jid, data }) {
            const addr = jidToSignalProtocolAddress(jid);
            const cipher = new libsignal.SessionCipher(storage, addr);
            // Use transaction to ensure atomicity
            return sessionMutationMutex.mutex(() => parsedKeys.transaction(async () => {
                const { type: sigType, body } = await cipher.encrypt(data);
                const type = sigType === 3 ? 'pkmsg' : 'msg';
                return { type, ciphertext: Buffer.from(body, 'binary') };
            }, jid));
        },
        async encryptGroupMessage({ group, meId, data }) {
            return parsedKeys.transaction(async () => {
                const { senderName, skdm } = await ensureSenderKeyAndCreateSkdm(group, meId);
                const ciphertext = await new GroupCipher(storage, senderName).encrypt(data);
                return { ciphertext, senderKeyDistributionMessage: skdm.serialize() };
            }, group);
        },
        async getSenderKeyDistributionMessage({ group, meId }) {
            return parsedKeys.transaction(async () => {
                const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId);
                return skdm.serialize();
            }, group);
        },
        async hasSenderKey({ group, meId }) {
            const senderName = jidToSignalSenderKeyName(group, meId).toString();
            const { [senderName]: key } = await auth.keys.get('sender-key', [senderName]);
            return !!key;
        },
        async getSessionInfo(jid) {
            const addr = jidToSignalProtocolAddress(jid).toString();
            const session = (await storage.loadSession(addr));
            if (!session) {
                return null;
            }
            const open = session.getOpenSession?.();
            const baseKey = open?.indexInfo?.baseKey;
            const registrationId = open?.registrationId;
            if (!baseKey || typeof registrationId !== 'number') {
                return null;
            }
            return { baseKey: new Uint8Array(baseKey), registrationId };
        },
        async injectE2ESession({ jid, session }) {
            logger.trace({ jid }, 'injecting E2EE session');
            const cipher = new libsignal.SessionBuilder(storage, jidToSignalProtocolAddress(jid));
            return parsedKeys.transaction(async () => {
                // libsignal runtime accepts an absent prekey (initOutgoing checks `device.preKey && ...`)
                // but the bundled .d.ts marks it required.
                await cipher.initOutgoing(session);
            }, jid);
        },
        jidToSignalProtocolAddress(jid) {
            return jidToSignalProtocolAddress(jid).toString();
        },
        // Optimized direct access to LID mapping store
        lidMapping,
        usernameMapping,
        async validateSession(jid, sessionScope) {
            try {
                const addr = jidToSignalProtocolAddress(jid);
                const session = await storage.loadSessionStrict(sessionScope === 'status' ? `${addr.toString()}${STATUS_SESSION_SUFFIX}` : addr.toString());
                if (!session) {
                    return { exists: false, reason: 'no session' };
                }
                if (!session.haveOpenSession()) {
                    return { exists: false, reason: 'no open session' };
                }
                return { exists: true };
            }
            catch (error) {
                if (error?.code === 'ERR_SIGNAL_STORE_READ') {
                    return { exists: false, reason: 'storage error', error: error.cause ?? error };
                }
                return { exists: false, reason: 'validation error', error };
            }
        },
        async deleteSession(jids, sessionScope) {
            return sessionMutationMutex.mutex(async () => {
                if (!jids.length)
                    return;
            if (sessionScope !== undefined && sessionScope !== 'default' && sessionScope !== 'status') {
                throw new Error('Unsupported session scope');
            }
            // Single transaction for all deletions
            return parsedKeys.transaction(async () => {
                const sessionUpdates = {};
                const suffixes = sessionScope === 'status'
                    ? [STATUS_SESSION_SUFFIX]
                    : sessionScope === 'default'
                        ? ['']
                        : ['', STATUS_SESSION_SUFFIX];
                for (const jid of jids) {
                    const addr = jidToSignalProtocolAddress(jid).toString();
                    const resolved = await storage.resolveLIDSignalAddress(addr);
                    for (const suffix of suffixes) {
                        sessionUpdates[`${resolved}${suffix}`] = null;
                    }
                }
                await auth.keys.set({ session: sessionUpdates });
            }, `delete-${jids.length}-sessions`);
            });
        },
        close() {
            lidMapping.close();
            usernameMapping.close();
        },
        async migrateSession(fromJid, toJid) {
            return sessionMutationMutex.mutex(async () => {
            // TODO: use usync to handle this entire mess
            if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid)))
                return { migrated: 0, skipped: 0, total: 0 };
            // Only support PN to LID migration
            if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) {
                return { migrated: 0, skipped: 0, total: 1 };
            }
            const { user } = jidDecode(fromJid);
            logger.debug({ fromJid }, 'bulk device migration - loading all user devices');
            // Get user's device list from storage
            const { [user]: storedDevices } = await parsedKeys.get('device-list', [user]);
            if (!storedDevices) {
                return { migrated: 0, skipped: 0, total: 0 };
            }
            const userDevices = [...storedDevices];
            const { device: fromDevice } = jidDecode(fromJid);
            const fromDeviceStr = fromDevice?.toString() || '0';
            if (!userDevices.includes(fromDeviceStr)) {
                userDevices.push(fromDeviceStr);
            }
            // Migrated PN sessions are deleted from storage; that is the authoritative skip check.
            // Include the scoped status rows so a status ratchet can migrate after the chat row moved.
            const deviceSessionKeys = userDevices.flatMap(device => [
                `${user}.${device}`,
                `${user}.${device}${STATUS_SESSION_SUFFIX}`
            ]);
            const existingSessions = await parsedKeys.get('session', deviceSessionKeys);
            // Step 3: Convert existing sessions to JIDs (only migrate sessions that exist)
            const deviceJids = [];
            const seenDevices = new Set();
            for (const [sessionKey, sessionData] of Object.entries(existingSessions)) {
                if (sessionData) {
                    // Session exists in storage; strip the status suffix before reading the device
                    const baseKey = sessionKey.endsWith(STATUS_SESSION_SUFFIX)
                        ? sessionKey.slice(0, -STATUS_SESSION_SUFFIX.length)
                        : sessionKey;
                    const deviceStr = baseKey.split('.')[1];
                    if (!deviceStr || seenDevices.has(deviceStr))
                        continue;
                    seenDevices.add(deviceStr);
                    const deviceNum = parseInt(deviceStr);
                    let jid = deviceNum === 0 ? `${user}@s.whatsapp.net` : `${user}:${deviceNum}@s.whatsapp.net`;
                    if (deviceNum === 99) {
                        jid = `${user}:99@hosted`;
                    }
                    deviceJids.push(jid);
                }
            }
            logger.debug({
                fromJid,
                totalDevices: userDevices.length,
                devicesWithSessions: deviceJids.length,
                devices: deviceJids
            }, 'bulk device migration complete - all user devices processed');
            // Single transaction for all migrations
            return parsedKeys.transaction(async () => {
                const migrationOps = deviceJids.map(jid => {
                    const lidWithDevice = transferDevice(jid, toJid);
                    return {
                        fromAddr: jidToSignalProtocolAddress(jid),
                        toAddr: jidToSignalProtocolAddress(lidWithDevice)
                    };
                });
                const totalOps = migrationOps.length;
                let migratedCount = 0;
                // Bulk fetch both chat and status ratchets, source and destination
                const pnAddrStrings = Array.from(new Set(migrationOps.map(op => op.fromAddr.toString())));
                const lidAddrStrings = Array.from(new Set(migrationOps.map(op => op.toAddr.toString())));
                const allAddrStrings = [...new Set([
                    ...pnAddrStrings,
                    ...lidAddrStrings,
                    ...pnAddrStrings.map(id => `${id}${STATUS_SESSION_SUFFIX}`),
                    ...lidAddrStrings.map(id => `${id}${STATUS_SESSION_SUFFIX}`)
                ])];
                const sessions = await parsedKeys.get('session', allAddrStrings);
                const isOpen = (serialized) => {
                    if (!serialized)
                        return false;
                    try {
                        return libsignal.SessionRecord.deserialize(serialized).haveOpenSession();
                    }
                    catch {
                        return false;
                    }
                };
                // Prepare bulk session updates (PN → LID migration + deletion)
                const sessionUpdates = {};
                for (const op of migrationOps) {
                    const pnAddrStr = op.fromAddr.toString();
                    const lidAddrStr = op.toAddr.toString();
                    let migrated = false;
                    for (const suffix of ['', STATUS_SESSION_SUFFIX]) {
                        const fromId = `${pnAddrStr}${suffix}`;
                        const toId = `${lidAddrStr}${suffix}`;
                        // an independently established destination ratchet is never overwritten
                        if (isOpen(sessions[toId])) {
                            continue;
                        }
                        if (isOpen(sessions[fromId])) {
                            sessionUpdates[toId] = sessions[fromId];
                            sessionUpdates[fromId] = null;
                            migrated = true;
                        }
                    }
                    if (migrated) {
                        migratedCount++;
                    }
                }
                // Single bulk session update for all migrations
                if (Object.keys(sessionUpdates).length > 0) {
                    await parsedKeys.set({ session: sessionUpdates });
                    logger.debug({ migratedSessions: migratedCount }, 'bulk session migration complete');
                }
                const skippedCount = totalOps - migratedCount;
                return { migrated: migratedCount, skipped: skippedCount, total: totalOps };
            }, `migrate-${deviceJids.length}-sessions-${jidDecode(toJid)?.user}`);
            });
        }
    };
    return repository;
}
const jidToSignalProtocolAddress = (jid) => {
    const decoded = jidDecode(jid);
    const { user, device, server, domainType } = decoded;
    if (!user) {
        throw new Error(`JID decoded but user is empty: "${jid}" -> user: "${user}", server: "${server}", device: ${device}`);
    }
    const signalUser = domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user;
    const finalDevice = device || 0;
    if (device === 99 && decoded.server !== 'hosted' && decoded.server !== 'hosted.lid') {
        throw new Error('Unexpected non-hosted device JID with device 99. This ID seems invalid. ID:' + jid);
    }
    return new libsignal.ProtocolAddress(signalUser, finalDevice);
};
const jidToSignalSenderKeyName = (group, user) => {
    return new SenderKeyName(group, jidToSignalProtocolAddress(user));
};
function signalStorage({ creds, keys }, lidMapping) {
    // Shared function to resolve PN signal address to LID if mapping exists
    const resolveLIDSignalAddress = async (id) => {
        if (id.includes('.')) {
            const [deviceId, device] = id.split('.');
            const [user, domainType_] = deviceId.split('_');
            const domainType = parseInt(domainType_ || '0');
            if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID)
                return id;
            const pnJid = `${user}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`;
            const lidForPN = await lidMapping.getLIDForPN(pnJid);
            if (lidForPN) {
                const lidAddr = jidToSignalProtocolAddress(lidForPN);
                return lidAddr.toString();
            }
        }
        return id;
    };
    const loadSessionStrict = async (id) => {
        let wireJid;
        let result;
        const statusScoped = id.endsWith(STATUS_SESSION_SUFFIX);
        const sessionId = statusScoped ? id.slice(0, -STATUS_SESSION_SUFFIX.length) : id;
        try {
            wireJid = await resolveLIDSignalAddress(sessionId);
            if (statusScoped) {
                wireJid = `${wireJid}${STATUS_SESSION_SUFFIX}`;
            }
            result = await keys.get('session', [wireJid]);
        }
        catch (error) {
            const wrapped = new Error('failed to read Signal session store', { cause: error });
            wrapped.code = 'ERR_SIGNAL_STORE_READ';
            throw wrapped;
        }
        const sess = result[wireJid];
        if (sess) {
            return libsignal.SessionRecord.deserialize(sess);
        }
        return null;
    };
    return {
        resolveLIDSignalAddress,
        loadSession: async (id) => {
            try {
                return await loadSessionStrict(id);
            }
            catch (e) {
                return null;
            }
        },
        loadSessionStrict,
        storeSession: async (id, session) => {
            const statusScoped = id.endsWith(STATUS_SESSION_SUFFIX);
            const sessionId = statusScoped ? id.slice(0, -STATUS_SESSION_SUFFIX.length) : id;
            const wireJid = await resolveLIDSignalAddress(sessionId);
            const storedId = statusScoped ? `${wireJid}${STATUS_SESSION_SUFFIX}` : wireJid;
            await keys.set({ session: { [storedId]: session.serialize() } });
        },
        isTrustedIdentity: () => {
            return true; // TOFU - Trust on First Use (same as WhatsApp Web)
        },
        loadIdentityKey: async (id) => {
            const wireJid = await resolveLIDSignalAddress(id);
            const { [wireJid]: key } = await keys.get('identity-key', [wireJid]);
            return key || undefined;
        },
        saveIdentity: async (id, identityKey) => {
            const wireJid = await resolveLIDSignalAddress(id);
            const { [wireJid]: existingKey } = await keys.get('identity-key', [wireJid]);
            const keysMatch = existingKey?.length === identityKey.length && existingKey.every((byte, i) => byte === identityKey[i]);
            if (existingKey && !keysMatch) {
                // Identity changed - clear both chat and status ratchets and update key
                await keys.set({
                    session: {
                        [wireJid]: null,
                        [`${wireJid}${STATUS_SESSION_SUFFIX}`]: null
                    },
                    'identity-key': { [wireJid]: identityKey }
                });
                return true;
            }
            if (!existingKey) {
                // New contact - Trust on First Use (TOFU)
                await keys.set({ 'identity-key': { [wireJid]: identityKey } });
                return true;
            }
            return false;
        },
        loadPreKey: async (id) => {
            const keyId = id.toString();
            const { [keyId]: key } = await keys.get('pre-key', [keyId]);
            if (key) {
                return {
                    privKey: Buffer.from(key.private),
                    pubKey: Buffer.from(key.public)
                };
            }
        },
        removePreKey: (id) => keys.set({ 'pre-key': { [id]: null } }),
        loadSignedPreKey: () => {
            const key = creds.signedPreKey;
            return {
                privKey: Buffer.from(key.keyPair.private),
                pubKey: Buffer.from(key.keyPair.public)
            };
        },
        loadSenderKey: async (senderKeyName) => {
            const keyId = senderKeyName.toString();
            const { [keyId]: key } = await keys.get('sender-key', [keyId]);
            if (key) {
                return SenderKeyRecord.deserialize(key);
            }
            return new SenderKeyRecord();
        },
        storeSenderKey: async (senderKeyName, key) => {
            const keyId = senderKeyName.toString();
            const serialized = JSON.stringify(key.serialize());
            await keys.set({ 'sender-key': { [keyId]: Buffer.from(serialized, 'utf-8') } });
        },
        getOurRegistrationId: () => creds.registrationId,
        getOurIdentity: () => {
            const { signedIdentityKey } = creds;
            return {
                privKey: Buffer.from(signedIdentityKey.private),
                pubKey: Buffer.from(generateSignalPubKey(signedIdentityKey.public))
            };
        }
    };
}
//# sourceMappingURL=libsignal.js.map
