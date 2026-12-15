import { Boom } from '@hapi/boom';
import { LRUCache } from 'lru-cache';
import { proto } from '../../WAProto/index.js';
import { areJidsSameUser, getBinaryNodeChild, isHostedLidUser, isHostedPnUser, isJidBroadcast, isJidGroup, isJidMetaAI, isJidNewsletter, isJidStatusBroadcast, isLidUser, isPnUser
//	transferDevice
 } from '../WABinary/index.js';
import { unpadRandomMax16 } from './generics.js';
import { decodeDecryptedMsmsgMessage, decryptMsmsgBotMessage } from './meta-ai-msmsg.js';
import { RetryReason } from './message-retry-manager.js';
const MAX_SECRETS_PER_CHAT = 20;
// Outgoing @bot message id → messageSecret. Populated when we send to @bot (or see our
// own echo), consumed when the msmsg response from @bot arrives and needs decrypting.
const botMessageSecrets = new LRUCache({ max: 4096, ttl: 60 * 60 * 1000, ttlAutopurge: true });
const botRecentSecretsByChat = new LRUCache({ max: 256, ttl: 60 * 60 * 1000, ttlAutopurge: true });
const pushRecentChatSecret = (chatJid, id, secretBuf) => {
    if (!chatJid || !secretBuf) {
        return;
    }
    const existing = botRecentSecretsByChat.get(chatJid) || [];
    const filtered = existing.filter(item => item.id !== id && !item.secret.equals(secretBuf));
    filtered.unshift({ id, secret: secretBuf });
    if (filtered.length > MAX_SECRETS_PER_CHAT) {
        filtered.length = MAX_SECRETS_PER_CHAT;
    }
    botRecentSecretsByChat.set(chatJid, filtered);
};
export const setBotMessageSecret = (id, secret, chatJid) => {
    if (!id || !secret) {
        return;
    }
    let buf;
    if (Buffer.isBuffer(secret)) {
        buf = secret;
    }
    else if (secret instanceof Uint8Array) {
        buf = Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength);
    }
    else if (typeof secret === 'string') {
        buf = Buffer.from(secret, 'base64');
    }
    else {
        return;
    }
    botMessageSecrets.set(id, buf);
    if (chatJid) {
        pushRecentChatSecret(chatJid, id, buf);
    }
};
export const getDecryptionJid = async (sender, repository) => {
    if (isLidUser(sender) || isHostedLidUser(sender)) {
        return sender;
    }
    const mapped = await repository.lidMapping.getLIDForPN(sender);
    return mapped || sender;
};
const storeMappingFromEnvelope = async (stanza, sender, repository, decryptionJid, logger) => {
    // TODO: Handle hosted IDs
    const { senderAlt } = extractAddressingContext(stanza);
    if (senderAlt && isLidUser(senderAlt) && isPnUser(sender) && decryptionJid === sender) {
        try {
            await repository.lidMapping.storeLIDPNMappings([{ lid: senderAlt, pn: sender }]);
            await repository.migrateSession(sender, senderAlt);
            logger.debug({ sender, senderAlt }, 'Stored LID mapping from envelope');
        }
        catch (error) {
            logger.warn({ sender, senderAlt, error }, 'Failed to store LID mapping');
        }
    }
};
const readIntAttr = (attrs, key) => {
    const raw = attrs?.[key];
    if (raw === undefined || raw === null || raw === '') {
        return undefined;
    }
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isFinite(parsed) ? parsed : undefined;
};
/**
 * Reads the `<meta>` child a newsletter stanza carries: admin profile, paid partnership,
 * AI content flags and the edit/original timestamps used for in-place newsletter edits.
 */
export const extractNewsletterMessageMeta = (stanza) => {
    const meta = getBinaryNodeChild(stanza, 'meta');
    if (!meta) {
        return undefined;
    }
    const result = {};
    const adminProfile = getBinaryNodeChild(meta, 'admin_profile');
    if (adminProfile) {
        const name = getBinaryNodeChild(adminProfile, 'name');
        const picture = getBinaryNodeChild(adminProfile, 'picture');
        const content = name?.content;
        result.adminProfile = {
            id: adminProfile.attrs?.id,
            name: typeof content === 'string'
                ? content
                : content instanceof Uint8Array
                    ? Buffer.from(content).toString('utf-8')
                    : undefined,
            pictureId: picture?.attrs?.id,
            pictureDirectPath: picture?.attrs?.direct_path
        };
    }
    if (getBinaryNodeChild(meta, 'paid_partnership')) {
        result.paidPartnership = true;
    }
    if (getBinaryNodeChild(meta, 'ai_content')) {
        result.aiContent = true;
    }
    const editTimestamp = readIntAttr(meta.attrs, 'msg_edit_t');
    if (editTimestamp !== undefined) {
        result.editTimestamp = editTimestamp;
    }
    const originalTimestamp = readIntAttr(meta.attrs, 'original_msg_t');
    if (originalTimestamp !== undefined) {
        result.originalTimestamp = originalTimestamp;
    }
    return Object.keys(result).length ? result : undefined;
};

export const NO_MESSAGE_FOUND_ERROR_TEXT = 'Message absent from node';
export const MISSING_KEYS_ERROR_TEXT = 'Key used already or never filled';
export const ACCOUNT_RESTRICTED_TEXT = 'Your account has been restricted';
// Retry configuration for failed decryption
export const DECRYPTION_RETRY_CONFIG = {
    maxRetries: 3,
    baseDelayMs: 100,
    sessionRecordErrors: ['No session record', 'SessionError: No session record']
};
/** NACK reason codes we send to the server (client → server) */
/**
 * Classifies a decryption failure so retries can tell a bad MAC from a missing session.
 */
export const getDecryptionRetryReason = (error) => {
    const errorMessage = error?.message || error?.toString() || '';
    if (errorMessage.includes('Bad MAC') || errorMessage.includes('No matching sessions found for message')) {
        return RetryReason.SignalErrorBadMac;
    }
    if (DECRYPTION_RETRY_CONFIG.sessionRecordErrors.some(pattern => errorMessage.includes(pattern)) ||
        errorMessage.includes('No sessions') ||
        errorMessage.includes('No open session') ||
        errorMessage.includes('No session found to decrypt message') ||
        errorMessage.includes('No SenderKeyRecord found for decryption')) {
        return RetryReason.SignalErrorNoSession;
    }
    return RetryReason.UnknownError;
};
/** NACK codes that mean "try again", as opposed to a permanent rejection. */
export const RETRYABLE_ACK_CODES = new Set(['408', '429', '500', '503']);
export const NACK_REASONS = {
    SenderReachoutTimelocked: 463,
    ParsingError: 487,
    UnrecognizedStanza: 488,
    UnrecognizedStanzaClass: 489,
    UnrecognizedStanzaType: 490,
    InvalidProtobuf: 491,
    InvalidHostedCompanionStanza: 493,
    MissingMessageSecret: 495,
    SignalErrorOldCounter: 496,
    MessageDeletedOnPeer: 499,
    UnhandledError: 500,
    UnsupportedAdminRevoke: 550,
    UnsupportedLIDGroup: 551,
    DBOperationFailed: 552
};
/**
 * Server-side error codes returned in ack stanzas (server → client) that we
 * currently have dedicated handlers for. Extend as more handlers are added.
 * Distinct from the client-side NackReason enum (WAWebCreateNackFromStanza).
 */
export const SERVER_ERROR_CODES = {
    /**
     * 1:1 message missing privacy token (tctoken). Usually means the account is
     * restricted: WhatsApp blocks starting new chats but preserves existing ones,
     * since established chats already carry a tctoken.
     */
    MessageAccountRestriction: '463',
    /** Stanza validation failure (SMAX_INVALID) — likely stale device session */
    SmaxInvalid: '479'
};
export const extractAddressingContext = (stanza) => {
    let senderAlt;
    let recipientAlt;
    const sender = stanza.attrs.participant || stanza.attrs.from;
    const addressingMode = stanza.attrs.addressing_mode || (sender?.endsWith('lid') ? 'lid' : 'pn');
    if (addressingMode === 'lid') {
        // Message is LID-addressed: sender is LID, extract corresponding PN
        // without device data
        senderAlt = stanza.attrs.participant_pn || stanza.attrs.sender_pn || stanza.attrs.peer_recipient_pn;
        recipientAlt = stanza.attrs.recipient_pn;
        // with device data
        //if (sender && senderAlt) senderAlt = transferDevice(sender, senderAlt)
    }
    else {
        // Message is PN-addressed: sender is PN, extract corresponding LID
        // without device data
        senderAlt = stanza.attrs.participant_lid || stanza.attrs.sender_lid || stanza.attrs.peer_recipient_lid;
        recipientAlt = stanza.attrs.recipient_lid;
        //with device data
        //if (sender && senderAlt) senderAlt = transferDevice(sender, senderAlt)
    }
    return {
        addressingMode,
        senderAlt,
        recipientAlt
    };
};
/**
 * Decode the received node as a message.
 * @note this will only parse the message, not decrypt it
 */
export function decodeMessageNode(stanza, meId, meLid) {
    let msgType;
    let chatId;
    let author;
    let fromMe = false;
    const msgId = stanza.attrs.id;
    const from = stanza.attrs.from;
    const participant = stanza.attrs.participant;
    const recipient = stanza.attrs.recipient;
    if (!msgId) {
        throw new Boom('Invalid message stanza: missing id attribute', { data: stanza });
    }
    if (!from) {
        throw new Boom('Invalid message stanza: missing from attribute', { data: stanza });
    }
    const addressingContext = extractAddressingContext(stanza);
    const isMe = (jid) => areJidsSameUser(jid, meId);
    const isMeLid = (jid) => areJidsSameUser(jid, meLid);
    if (isPnUser(from) || isLidUser(from) || isHostedLidUser(from) || isHostedPnUser(from)) {
        if (recipient && !isJidMetaAI(recipient)) {
            if (!isMe(from) && !isMeLid(from)) {
                throw new Boom('receipient present, but msg not from me', { data: stanza });
            }
            if (isMe(from) || isMeLid(from)) {
                fromMe = true;
            }
            chatId = recipient;
        }
        else {
            // Peer-routed self stanzas (history sync, app-state sync, etc.) arrive
            // with `from` set to our own device but no `recipient` attribute —
            // still mark as fromMe so self-only protocolMessage handlers run.
            if (isMe(from) || isMeLid(from)) {
                fromMe = true;
            }
            chatId = from;
        }
        msgType = 'chat';
        author = from;
    }
    else if (isJidGroup(from)) {
        if (!participant) {
            throw new Boom('No participant in group message');
        }
        if (isMe(participant) || isMeLid(participant)) {
            fromMe = true;
        }
        msgType = 'group';
        author = participant;
        chatId = from;
    }
    else if (isJidBroadcast(from)) {
        if (!participant) {
            throw new Boom('No participant in group message');
        }
        const isParticipantMe = isMe(participant) || isMeLid(participant);
        if (isJidStatusBroadcast(from)) {
            msgType = isParticipantMe ? 'direct_peer_status' : 'other_status';
        }
        else {
            msgType = isParticipantMe ? 'peer_broadcast' : 'other_broadcast';
        }
        fromMe = isParticipantMe;
        chatId = from;
        author = participant;
    }
    else if (isJidMetaAI(from)) {
        // @bot responses (Meta AI) arrive from a bare @bot jid — treat them as a 1:1 chat
        msgType = 'chat';
        chatId = from;
        author = from;
        fromMe = false;
    }
    else if (isJidNewsletter(from)) {
        msgType = 'newsletter';
        chatId = from;
        author = from;
        if (isMe(from) || isMeLid(from)) {
            fromMe = true;
        }
    }
    else {
        throw new Boom('Unknown message type', { data: stanza });
    }
    const pushname = stanza?.attrs?.notify;
    const peerRecipientUsername = stanza.attrs.peer_recipient_username || stanza.attrs.recipient_username;
    const senderUsername = fromMe ? undefined : stanza.attrs.username;
    const key = {
        remoteJid: chatId,
        remoteJidAlt: !isJidGroup(chatId) ? (fromMe && recipient ? addressingContext.recipientAlt : addressingContext.senderAlt) : undefined,
        remoteJidUsername: !isJidGroup(chatId) ? senderUsername || peerRecipientUsername : undefined,
        fromMe,
        id: msgId,
        participant,
        participantAlt: isJidGroup(chatId) ? addressingContext.senderAlt : undefined,
        participantUsername: stanza.attrs.participant ? stanza.attrs.participant_username : undefined,
        addressingMode: addressingContext.addressingMode,
        ...(msgType === 'newsletter' && stanza.attrs.server_id ? { server_id: stanza.attrs.server_id } : {})
    };
    const fullMessage = {
        key,
        category: stanza.attrs.category,
        messageTimestamp: +stanza.attrs.t,
        pushName: pushname,
        statusKind: isJidStatusBroadcast(from)
            ? 'personal'
            : stanza.tag === 'status'
                ? isJidGroup(from)
                    ? 'group'
                    : isJidNewsletter(from)
                        ? 'channel'
                        : undefined
                : undefined,
        broadcast: isJidBroadcast(from)
    };
    if (isJidGroup(from) && (stanza.tag === 'status' || getBinaryNodeChild(stanza, 'meta')?.attrs.is_group_status === 'true')) {
        fullMessage.isGroupStatus = true;
    }
    if (msgType === 'newsletter') {
        const meta = extractNewsletterMessageMeta(stanza);
        if (meta) {
            fullMessage.newsletterMeta = meta;
            if (meta.adminProfile?.name) {
                fullMessage.pushName = fullMessage.pushName || meta.adminProfile.name;
            }
        }
        if (stanza.attrs.is_sender === 'true') {
            fullMessage.key.fromMe = true;
            fullMessage.key.isNewsletterSender = true;
        }
    }
    if (key.fromMe) {
        fullMessage.status = proto.WebMessageInfo.Status.SERVER_ACK;
    }
    return {
        fullMessage,
        author,
        sender: msgType === 'chat' ? author : chatId
    };
}
export const UNSUPPORTED_STATUS_SESSION_ERROR_TEXT = 'Signal repository does not support status sessions';
/**
 * Whether a stanza's pairwise part belongs to the status ratchet. Status
 * publications use `<meta session_scope="status">`; group statuses also need
 * the group `status` stanza tag.
 */
export const getStatusSessionScope = (stanza) => {
    const from = stanza.attrs.from;
    if (!from)
        return undefined;
    const scope = getBinaryNodeChild(stanza, 'meta')?.attrs.session_scope;
    const statusContext = isJidStatusBroadcast(from) || (stanza.tag === 'status' && isJidGroup(from) && scope === 'status');
    return statusContext && scope === 'status' ? 'status' : undefined;
};
export const decryptMessageNode = (stanza, meId, meLid, repository, logger) => {
    const { fullMessage, author, sender } = decodeMessageNode(stanza, meId, meLid);
    const sessionScope = getStatusSessionScope(stanza);
    return {
        fullMessage,
        category: stanza.attrs.category,
        author,
        async decrypt() {
            let decryptables = 0;
            if (Array.isArray(stanza.content)) {
                // msmsg replies carry their key material in sibling <meta>/<bot> nodes, so
                // collect those before walking the enc nodes.
                let metaTargetId = null;
                let metaTargetSenderJid = null;
                let botEditTargetId = null;
                let botType = null;
                if (stanza.content.some(n => n?.attrs?.type === 'msmsg')) {
                    for (const { tag, attrs } of stanza.content) {
                        if (tag === 'meta' && attrs?.target_id) {
                            metaTargetId = attrs.target_id;
                        }
                        if (tag === 'meta' && attrs?.target_sender_jid) {
                            metaTargetSenderJid = attrs.target_sender_jid;
                        }
                        if (tag === 'bot' && attrs && 'edit_target_id' in attrs) {
                            botEditTargetId = attrs.edit_target_id; // can be '' for the 'first' type
                        }
                        if (tag === 'bot' && attrs?.edit) {
                            botType = attrs.edit;
                        }
                    }
                }
                for (const { tag, attrs, content } of stanza.content) {
                    if (tag === 'verified_name' && content instanceof Uint8Array) {
                        const cert = proto.VerifiedNameCertificate.decode(content);
                        const details = proto.VerifiedNameCertificate.Details.decode(cert.details);
                        fullMessage.verifiedBizName = details.verifiedName;
                    }
                    if (tag === 'unavailable' && attrs.type === 'view_once') {
                        fullMessage.key.isViewOnce = true; // TODO: remove from here and add a STUB TYPE
                    }
                    if (attrs.count && tag === 'enc') {
                        fullMessage.retryCount = Number(attrs.count);
                    }
                    if (tag !== 'enc' && tag !== 'plaintext') {
                        continue;
                    }
                    if (!(content instanceof Uint8Array)) {
                        continue;
                    }
                    decryptables += 1;
                    let msgBuffer;
                    const decryptionJid = await getDecryptionJid(author, repository);
                    if (tag !== 'plaintext') {
                        // TODO: Handle hosted devices
                        await storeMappingFromEnvelope(stanza, author, repository, decryptionJid, logger);
                    }
                    try {
                        const e2eType = tag === 'plaintext' ? 'plaintext' : attrs.type;
                        switch (e2eType) {
                            case 'skmsg':
                                msgBuffer = await repository.decryptGroupMessage({
                                    group: sender,
                                    authorJid: author,
                                    msg: content
                                });
                                break;
                            case 'pkmsg':
                            case 'msg':
                                if (sessionScope && !repository.supportsStatusSessions) {
                                    throw new Error(UNSUPPORTED_STATUS_SESSION_ERROR_TEXT);
                                }
                                msgBuffer = await repository.decryptMessage({
                                    jid: decryptionJid,
                                    type: e2eType,
                                    ciphertext: content,
                                    sessionScope
                                });
                                break;
                            case 'msmsg': {
                                // botType: null = non-streaming (no <bot> node), 'full'/'last' = complete
                                // response, 'first' = streaming partial, which we intentionally skip.
                                if (botType !== null && !['full', 'last'].includes(botType)) {
                                    break;
                                }
                                const secretIdCandidates = [botEditTargetId, metaTargetId, fullMessage.key?.id].filter(Boolean);
                                const secretCandidates = [];
                                const seenSecrets = new Set();
                                for (const idCandidate of secretIdCandidates) {
                                    const byId = botMessageSecrets.get(idCandidate);
                                    if (!byId) {
                                        continue;
                                    }
                                    const fp = byId.toString('hex');
                                    if (!seenSecrets.has(fp)) {
                                        seenSecrets.add(fp);
                                        secretCandidates.push({ source: `id:${idCandidate}`, secret: byId });
                                    }
                                }
                                for (const item of botRecentSecretsByChat.get(sender) || []) {
                                    const fp = item.secret.toString('hex');
                                    if (!seenSecrets.has(fp)) {
                                        seenSecrets.add(fp);
                                        secretCandidates.push({ source: `chat:${item.id}`, secret: item.secret });
                                    }
                                    if (secretCandidates.length >= 6) {
                                        break;
                                    }
                                }
                                if (!secretCandidates.length) {
                                    logger.warn({ metaTargetId, botType, secretIdCandidates }, 'msmsg: no candidate messageSecret found, skipping');
                                    break;
                                }
                                const msMsg = proto.MessageSecretMessage.decode(content);
                                const helperKey = {
                                    participant: author,
                                    meId: metaTargetSenderJid || `${meLid.split(':')[0]}@lid`,
                                    meLid,
                                    botEditTargetId,
                                    metaTargetId,
                                    stanzaId: stanza.attrs?.id
                                };
                                let decryptErr;
                                for (const candidate of secretCandidates) {
                                    try {
                                        msgBuffer = await decryptMsmsgBotMessage(candidate.secret, helperKey, msMsg);
                                        logger.debug({ source: candidate.source }, 'msmsg: decrypted with candidate secret');
                                        break;
                                    }
                                    catch (e) {
                                        decryptErr = e;
                                    }
                                }
                                if (!msgBuffer && decryptErr) {
                                    logger.warn({
                                        secretCandidateSources: secretCandidates.map(candidate => candidate.source),
                                        cause: decryptErr?.message
                                    }, 'msmsg: helper decryption failed for all candidate secrets');
                                    throw decryptErr;
                                }
                                break;
                            }
                            case 'plaintext':
                                msgBuffer = content;
                                break;
                            default:
                                throw new Error(`Unknown e2e type: ${e2eType}`);
                        }
                        if (!msgBuffer) {
                            // a skipped streaming msmsg partial leaves nothing to decode
                            continue;
                        }
                        let msg = e2eType === 'msmsg'
                            ? decodeDecryptedMsmsgMessage(msgBuffer)
                            : proto.Message.decode(e2eType !== 'plaintext' ? unpadRandomMax16(msgBuffer) : msgBuffer);
                        const outerMessageContextInfo = msg.messageContextInfo;
                        msg = msg.deviceSentMessage?.message || msg;
                        // deviceSentMessage.message may omit messageContextInfo (which carries the
                        // messageSecret for @bot) even though the outer wrapper has it — preserve it
                        if (outerMessageContextInfo && !msg.messageContextInfo) {
                            msg.messageContextInfo = outerMessageContextInfo;
                        }
                        if ((msg.groupStatusMessageV2?.message || msg.groupStatusMessage?.message) && isJidGroup(fullMessage.key.remoteJid)) {
                            fullMessage.statusKind = 'group';
                            fullMessage.isGroupStatus = true;
                        }
                        if (msg.senderKeyDistributionMessage) {
                            //eslint-disable-next-line max-depth
                            try {
                                await repository.processSenderKeyDistributionMessage({
                                    authorJid: author,
                                    item: msg.senderKeyDistributionMessage
                                });
                            }
                            catch (err) {
                                logger.error({ key: fullMessage.key, err }, 'failed to process sender key distribution message');
                            }
                        }
                        if (fullMessage.message) {
                            Object.assign(fullMessage.message, msg);
                        }
                        else {
                            fullMessage.message = msg;
                        }
                        // stash the messageSecret from any message — the AI group server can set it
                        // on any of them, and the msmsg reply needs it to decrypt
                        const secret = msg.messageContextInfo?.messageSecret;
                        if (secret) {
                            setBotMessageSecret(fullMessage.key.id, secret, fullMessage.key.remoteJid);
                        }
                    }
                    catch (err) {
                        const decryptionErrorCode = getDecryptionRetryReason(err);
                        const errorContext = {
                            key: fullMessage.key,
                            err,
                            messageType: tag === 'plaintext' ? 'plaintext' : attrs.type,
                            sender,
                            author,
                            decryptionErrorCode,
                            isSessionRecordError: isSessionRecordError(err)
                        };
                        if (decryptionErrorCode === RetryReason.SignalErrorBadMac || decryptionErrorCode === RetryReason.SignalErrorNoSession) {
                            logger.debug(errorContext, 'session decryption failed');
                        }
                        else {
                            logger.error(errorContext, 'failed to decrypt message');
                        }
                        fullMessage.messageStubType = proto.WebMessageInfo.StubType.CIPHERTEXT;
                        fullMessage.messageStubParameters = [err.message.toString()];
                        if (err?.message === UNSUPPORTED_STATUS_SESSION_ERROR_TEXT) {
                            return;
                        }
                    }
                }
            }
            // if nothing was found to decrypt
            if (!decryptables && !fullMessage.key?.isViewOnce) {
                fullMessage.messageStubType = proto.WebMessageInfo.StubType.CIPHERTEXT;
                fullMessage.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT];
            }
        }
    };
};
/**
 * Utility function to check if an error is related to missing session record
 */
function isSessionRecordError(error) {
    const errorMessage = error?.message || error?.toString() || '';
    return DECRYPTION_RETRY_CONFIG.sessionRecordErrors.some(errorPattern => errorMessage.includes(errorPattern));
}
//# sourceMappingURL=decode-wa-message.js.map