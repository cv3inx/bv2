import NodeCache from '@cacheable/node-cache';
import { Boom } from '@hapi/boom';
import { randomBytes } from 'crypto';
import { unlink } from 'fs/promises';
import { proto } from '../../WAProto/index.js';
import { BIZ_BOT_SUPPORT_PAYLOAD, DEFAULT_CACHE_TTLS, MAX_OUTBOUND_RESEND_ENTRIES, MEMBER_LABEL_MAX_LENGTH, WA_DEFAULT_EPHEMERAL } from '../Defaults/index.js';
import { aggregateMessageKeysNotFromMe, assertMediaContent, assertMeId, bindWaitForEvent, decryptMediaRetryData, DEF_MEDIA_HOST, delay, encodeNewsletterMessage, encodeSignedDeviceIdentity, encodeWAMessage, encryptMediaRetryRequest, encryptedStream, extractDeviceJids, generateMessageIDV2, generateParticipantHashV2, generateWAMessage, generateWAMessageFromContent, getChatThemeExamples, getStatusCodeForMediaRetry, getUrlFromDirectPath, getWAUploadToServer, hashImagePollOption, hasValidAlbumMedia, isChatThemeExample, MessageRetryManager, normalizeMessageContent, parseAndInjectE2ESessions, prepareAudioStickerMessage, prepareChatThemeMessages, prepareWAMessageMedia, senderKeyResetSummary, getStream, toBuffer, toNumber, toSdImage, shouldIncludeBizBinaryNode, TTLCache, unixTimestampSeconds } from '../Utils/index.js';
import { AssociationType } from '../Types/index.js';
import { setBotMessageSecret } from '../Utils/decode-wa-message.js';
import { getUrlInfo } from '../Utils/link-preview.js';
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex.js';
import { getMessageReportingToken, shouldIncludeReportingToken } from '../Utils/reporting-utils.js';
import { buildMergedTcTokenIndexWrite, isTcTokenExpired, resolveIssuanceJid, resolveTcTokenJid, shouldSendNewTcToken, storeTcTokensFromIqResult } from '../Utils/tc-token-utils.js';
import { areJidsSameUser, getBinaryNodeChild, getBinaryNodeChildren, getBizBinaryNode, isHostedLidUser, isHostedPnUser, isJidBot, isJidGroup, isJidMetaAI, isJidNewsletter, isLidUser, isPnUser, jidDecode, jidEncode, jidNormalizedUser, PSA_WID, S_WHATSAPP_NET } from '../WABinary/index.js';
import { USyncQuery, USyncUser } from '../WAUSync/index.js';
import { makeNewsletterSocket } from './newsletter.js';
import { buildGroupHistoryReportingNode, buildPollAddOptionLists, encodeGroupHistory, generateGroupHistoryReportingTokens, GROUP_HISTORY_MAX_DOWNLOAD_BYTES, GROUP_HISTORY_MAX_INFLATED_BYTES, GROUP_HISTORY_MAX_RECORDS, GROUP_HISTORY_MIMETYPE, GROUP_HISTORY_TIME_LIMIT_SECONDS, isExpiredDisappearingMessage, selectGroupHistoryMessages, selectOutOfWindowPinnedMessages, toGroupHistoryWebMessageInfo } from '../Utils/group-history.js';
const MAX_ENC_MEDIA_TYPE_DEPTH = 10;
/** The `mediatype` attribute of `<enc>`, following WA Web's mediaTypeFromProtobuf: unwrap first. */
const getEncMediaType = (message, depth = 0) => {
    if (!message || depth > MAX_ENC_MEDIA_TYPE_DEPTH) {
        return undefined;
    }
    const wrapped = message.deviceSentMessage ||
        message.ephemeralMessage ||
        message.groupMentionedMessage ||
        message.viewOnceMessageV2Extension ||
        message.viewOnceMessage ||
        message.viewOnceMessageV2 ||
        message.documentWithCaptionMessage ||
        message.spoilerMessage ||
        message.botInvokeMessage ||
        message.associatedChildMessage ||
        message.pollCreationOptionImageMessage;
    if (wrapped) {
        return getEncMediaType(wrapped.message, depth + 1);
    }
    if (message.imageMessage) return 'image';
    if (message.instantImageMessage) return 'instant_image';
    if (message.instantVideoMessage) return 'instant_video';
    if (message.stickerMessage) return 'sticker';
    if (message.stickerPackMessage || message.audioStickerPackMessage) return 'sticker_pack';
    if (message.lottieStickerMessage || message.audioStickerMessage) return 'sticker';
    if (message.locationMessage) return message.locationMessage.isLive ? 'livelocation' : 'location';
    if (message.liveLocationMessage) return 'livelocation';
    if (message.contactMessage) return 'vcard';
    if (message.contactsArrayMessage) return 'contact_array';
    if (message.documentMessage) return 'document';
    if (message.audioMessage) return message.audioMessage.ptt ? 'ptt' : 'audio';
    if (message.videoMessage) return message.videoMessage.gifPlayback ? 'gif' : 'video';
    if (message.ptvMessage) return 'ptv';
    if (message.buttonsResponseMessage) return 'buttons_response';
    if (message.listMessage) return 'list';
    if (message.listResponseMessage) return 'list_response';
    if (message.orderMessage) return 'order';
    if (message.productMessage) return 'product';
    if (message.groupInviteMessage || message.eventInviteMessage) return 'url';
    if (message.interactiveResponseMessage) return 'native_flow_response';
    if (message.messageHistoryBundle) return 'group_history';
    if (message.musicMessage) return 'music';
    if (message.albumMessage) return 'collection';
    const container = message.questionMessage || message.questionReplyMessage || message.newsletterAdminProfileMessage;
    return container ? getEncMediaType(container.message, depth + 1) : undefined;
};

const HIDDEN_SECRET_ENC_TYPES = new Set([
    proto.Message.SecretEncryptedMessage?.SecretEncType?.EVENT_EDIT,
    proto.Message.SecretEncryptedMessage?.SecretEncType?.MESSAGE_EDIT
].filter(value => typeof value === 'number'));
const HIDDEN_PROTOCOL_TYPES = new Set([
    proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE,
    proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE,
    proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE
].filter(value => typeof value === 'number'));
/**
 * A recipient that cannot decrypt these add-ons should hide the placeholder,
 * matching WA Web's decryptFailAttributeFromProtobuf.
 */
const shouldHideDecryptFail = (message) => {
    const content = normalizeMessageContent(message);
    if (!content) {
        return false;
    }
    const protocol = content.protocolMessage;
    return !!(
        content.reactionMessage ||
        content.encReactionMessage ||
        content.pollUpdateMessage?.vote ||
        content.keepInChatMessage ||
        content.editedMessage ||
        content.pinInChatMessage ||
        content.botInvokeMessage?.message?.protocolMessage?.type === proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE ||
        content.encEventResponseMessage ||
        (typeof content.secretEncryptedMessage?.secretEncType === 'number' && HIDDEN_SECRET_ENC_TYPES.has(content.secretEncryptedMessage.secretEncType)) ||
        content.messageHistoryNotice ||
        content.statusNotificationMessage ||
        (protocol && (protocol.editedMessage || (typeof protocol.type === 'number' && HIDDEN_PROTOCOL_TYPES.has(protocol.type))))
    );
};
/** Whether the content is view-once media; a view-once wrapper around other content does not count. */
const isViewOnceMedia = (message) => {
    const inner = message.ephemeralMessage?.message ?? message;
    const wrapped = (inner.viewOnceMessage || inner.viewOnceMessageV2 || inner.viewOnceMessageV2Extension)?.message;
    return !!(wrapped?.imageMessage || wrapped?.videoMessage || wrapped?.ptvMessage || wrapped?.audioMessage);
};
// Lia@Changes 08-09-26 --- Resolve the media type for the "media" shortcut of groupStatus()
const detectMediaTypeFromBuffer = (buffer) => {
    const head = buffer.toString('latin1', 0, 12);
    if (/^(\x89PNG|\xff\xd8\xff|GIF8)/.test(head) || (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP')) {
        return 'image';
    }
    if (head.slice(4, 8) === 'ftyp') {
        return 'video';
    }
    if (head.startsWith('OggS') || head.startsWith('ID3') || /^\xff[\xe0-\xff]/.test(head)) {
        return 'audio';
    }
    return 'image';
};
const detectMediaTypeFromString = (value) => {
    const pathname = value.split(/[?#]/)[0].toLowerCase();
    if (/\.(mp4|mkv|mov|3gp|webm|avi)$/.test(pathname)) {
        return 'video';
    }
    if (/\.(mp3|m4a|aac|wav|opus|ogg|amr)$/.test(pathname)) {
        return 'audio';
    }
    return 'image';
};
const getMediaTypeForGroupStatus = (media) => {
    if (!media) {
        return null;
    }
    if (Buffer.isBuffer(media)) {
        return detectMediaTypeFromBuffer(media);
    }
    if (typeof media === 'string') {
        return detectMediaTypeFromString(media);
    }
    if (typeof media === 'object' && typeof media.url === 'string') {
        return detectMediaTypeFromString(media.url);
    }
    return null;
};
/**
 * Builds the protocol message and stanza attribute node that set or clear a group member label.
 * An empty label is the delete form, which the server expects with `tag_reason=user_delete`.
 */
/**
 * Wraps the HD copy the way official clients send it: the media goes inside associatedChildMessage
 * and messageContextInfo points back at the SD parent.
 */
export const buildHdChildMessage = (message, parentKey, isVideo) => {
    const { messageContextInfo, ...outer } = message;
    const inner = normalizeMessageContent(outer) ?? outer;
    const mediaKey = isVideo ? 'videoMessage' : 'imageMessage';
    if (!inner[mediaKey]) {
        throw new Boom(`HD child is missing ${mediaKey}`, { statusCode: 400 });
    }
    inner[mediaKey].contextInfo = {
        ...(inner[mediaKey].contextInfo || {}),
        pairedMediaType: isVideo ? proto.ContextInfo.PairedMediaType.HD_VIDEO_CHILD : proto.ContextInfo.PairedMediaType.HD_IMAGE_CHILD
    };
    return {
        messageContextInfo: {
            ...(messageContextInfo || {}),
            messageAssociation: {
                parentMessageKey: parentKey,
                associationType: isVideo ? AssociationType.HD_VIDEO_DUAL_UPLOAD : AssociationType.HD_IMAGE_DUAL_UPLOAD
            }
        },
        associatedChildMessage: { message: inner }
    };
};
export const buildMemberLabelMessage = (jid, memberLabel, options = {}) => {
    if (!isJidGroup(jid)) {
        throw new Boom('a member label belongs to a group, so jid must be a group jid', { statusCode: 400, data: { jid } });
    }
    const label = memberLabel === undefined || memberLabel === null
        ? ''
        : [...String(memberLabel)].slice(0, MEMBER_LABEL_MAX_LENGTH).join('');
    const showAdminBadge = typeof options.showAdminBadge === 'boolean' ? options.showAdminBadge : undefined;
    const memberLabelPayload = {
        label,
        labelTimestamp: unixTimestampSeconds()
    };
    if (showAdminBadge !== undefined) {
        memberLabelPayload.showAdminBadge = showAdminBadge;
    }
    return {
        label,
        showAdminBadge,
        content: {
            protocolMessage: {
                type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
                memberLabel: memberLabelPayload
            }
        },
        node: {
            tag: 'meta',
            attrs: {
                tag_reason: label ? 'user_update' : 'user_delete',
                appdata: 'member_tag'
            },
            content: undefined
        }
    };
};
export const makeMessagesSocket = (config) => {
    const { logger, linkPreviewImageThumbnailWidth, generateHighQualityLinkPreview, options: httpRequestOptions, patchMessageBeforeSending, cachedGroupMetadata, enableRecentMessageCache, maxMsgRetryCount } = config;
    const sock = makeNewsletterSocket(config);
    const { ev, authState, messageMutex, signalRepository, upsertMessage, query, fetchPrivacySettings, sendNode, sendNodeAndWaitForAck, groupMetadata, groupToggleEphemeral, registerSocketEndHandler, messageSecretStore } = sock;
    /**
     * Echo a message we just sent back into our own store, off the send path.
     *
     * It runs detached on purpose - the caller has already handed the message to the server and
     * must not wait on bookkeeping - which is exactly why it needs its own catch: a rejection from
     * a detached async callback is an unhandled rejection, and Node kills the process over it,
     * disconnecting every other account the host is running.
     */
    const emitOwnUpsert = (msg) => {
        messageMutex
            .mutex(() => upsertMessage(msg, 'append'))
            .catch((err) => logger.error({ err, key: msg?.key }, 'failed to upsert own message'));
    };
    const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
    /**
     * Set of tctoken storage JIDs with a fire-and-forget `issuePrivacyTokens` IQ in flight.
     * Prevents duplicate IQs from rapid back-to-back sends before `senderTimestamp` persists.
     * Entries are always removed in `.finally()`, so the set is bounded by concurrency.
     */
    const inFlightTcTokenIssuance = new Set();
    const userDevicesCache = config.userDevicesCache ||
        new NodeCache({
            stdTTL: DEFAULT_CACHE_TTLS.USER_DEVICES, // 5 minutes
            useClones: false
        });
    /** Serializes writes to userDevicesCache across USync refresh and device-notification handling. */
    const devicesMutex = makeMutex();

    /**
     * Last sent payload per message id, so a retryable NACK can be resent without a store lookup.
     */
    const outboundResendCache = config.outboundResendCache ||
        new TTLCache({ stdTTL: DEFAULT_CACHE_TTLS.OUTBOUND_RESEND, maxKeys: MAX_OUTBOUND_RESEND_ENTRIES });
    const rememberOutboundMessage = (messageId, jid, message, options) => {
        if (!messageId || !message) {
            return;
        }
        try {
            outboundResendCache.set(messageId, { jid, message, options });
        }
        catch { }
    };
    // Initialize message retry manager if enabled
    const messageRetryManager = enableRecentMessageCache ? new MessageRetryManager(logger, maxMsgRetryCount, config.recentMessageCache) : null;
    // Prevent race conditions in Signal session encryption by user
    const encryptionMutex = makeKeyedMutex();
    // Prevent race conditions in media connection refresh
    const mediaConnMutex = makeKeyedMutex();
    let mediaConn;
    /** Per-socket media host; updated whenever media_conn is fetched. Defaults to the public WhatsApp host. */
    let mediaHost = DEF_MEDIA_HOST;
    const refreshMediaConn = async (forceGet = false) => {
        return mediaConnMutex.mutex('media-conn', async () => {
            const media = await mediaConn;
            if (!media || forceGet || new Date().getTime() - media.fetchDate.getTime() > media.ttl * 1000) {
                const pending = (async () => {
                    const result = await query({
                        tag: 'iq',
                        attrs: {
                            type: 'set',
                            xmlns: 'w:m',
                            to: S_WHATSAPP_NET
                        },
                        content: [{ tag: 'media_conn', attrs: {} }]
                    });
                    const mediaConnNode = getBinaryNodeChild(result, 'media_conn');
                    if (!mediaConnNode) {
                        throw new Boom('Media connection node not found', { statusCode: 500 });
                    }
                    const node = {
                        hosts: getBinaryNodeChildren(mediaConnNode, 'host').map(({ attrs }) => ({
                            hostname: attrs.hostname,
                            maxContentLengthBytes: +attrs.maxContentLengthBytes
                        })),
                        auth: mediaConnNode.attrs.auth,
                        ttl: +mediaConnNode.attrs.ttl,
                        fetchDate: new Date()
                    };
                    logger.debug('fetched media conn');
                    if (node.hosts[0]) {
                        mediaHost = node.hosts[0].hostname;
                    }
                    return node;
                })();
                mediaConn = pending;
                // A failed fetch must not stay cached: the `await mediaConn` above would rethrow
                // the same rejection on every later call, so one transient server hiccup would
                // break media for the rest of the socket's life. Guard against clobbering a newer
                // fetch that already succeeded.
                pending.catch(() => {
                    if (mediaConn === pending) {
                        mediaConn = undefined;
                    }
                });
                return pending;
            }
            return mediaConn;
        });
    };
    /**
     * generic send receipt function
     * used for receipts of phone call, read, delivery etc.
     * */
    const sendReceipt = async (jid, participant, messageIds, type, statusKind) => {
        if (!messageIds || messageIds.length === 0) {
            throw new Boom('missing ids in receipt');
        }
        const node = {
            tag: 'receipt',
            attrs: {
                id: messageIds[0]
            }
        };
        const isReadReceipt = type === 'read' || type === 'read-self';
        if (isReadReceipt) {
            node.attrs.t = unixTimestampSeconds().toString();
        }
        if (type === 'sender' && (isPnUser(jid) || isLidUser(jid))) {
            node.attrs.recipient = jid;
            node.attrs.to = participant;
        }
        else {
            node.attrs.to = jid;
            if (participant) {
                node.attrs.participant = participant;
            }
        }
        if (type) {
            node.attrs.type = type;
        }
        if (statusKind) {
            node.attrs.class = 'status';
        }
        const remainingMessageIds = messageIds.slice(1);
        if (remainingMessageIds.length) {
            node.content = [
                {
                    tag: 'list',
                    attrs: {},
                    content: remainingMessageIds.map(id => ({
                        tag: 'item',
                        attrs: { id }
                    }))
                }
            ];
        }
        logger.debug({ attrs: node.attrs, messageIds }, 'sending receipt for messages');
        await sendNode(node);
    };
    /** Correctly bulk send receipts to multiple chats, participants */
    const sendReceipts = async (keys, type) => {
        const recps = aggregateMessageKeysNotFromMe(keys);
        for (const { jid, participant, messageIds } of recps) {
            await sendReceipt(jid, participant, messageIds, type);
        }
    };
    /** Bulk read messages. Keys can be from different chats & participants */
    const readMessages = async (keys) => {
        const privacySettings = await fetchPrivacySettings();
        // based on privacy settings, we have to change the read type
        const readType = privacySettings.readreceipts === 'all' ? 'read' : 'read-self';
        await sendReceipts(keys, readType);
    };
    /** Fetch all the devices we've to send a message to */
    const getUSyncDevices = async (jids, useCache, ignoreZeroDevices) => {
        const deviceResults = [];
        if (!useCache) {
            logger.debug('not using cache for devices');
        }
        const toFetch = [];
        const jidsWithUser = jids
            .map(jid => {
            const decoded = jidDecode(jid);
            const user = decoded?.user;
            const device = decoded?.device;
            const isExplicitDevice = typeof device === 'number' && device >= 0;
            if (isExplicitDevice && user) {
                deviceResults.push({
                    user,
                    device,
                    jid
                });
                return null;
            }
            jid = jidNormalizedUser(jid);
            return { jid, user };
        })
            .filter(jid => jid !== null);
        let mgetDevices;
        if (useCache && userDevicesCache.mget) {
            const usersToFetch = jidsWithUser.map(j => j?.user).filter(Boolean);
            mgetDevices = await userDevicesCache.mget(usersToFetch);
        }
        for (const { jid, user } of jidsWithUser) {
            if (useCache) {
                const devices = mgetDevices?.[user] ||
                    (userDevicesCache.mget ? undefined : (await userDevicesCache.get(user)));
                if (devices) {
                    const devicesWithJid = devices.map(d => ({
                        ...d,
                        jid: jidEncode(d.user, d.server, d.device)
                    }));
                    deviceResults.push(...devicesWithJid);
                    logger.trace({ user }, 'using cache for devices');
                }
                else {
                    toFetch.push(jid);
                }
            }
            else {
                toFetch.push(jid);
            }
        }
        if (!toFetch.length) {
            return deviceResults;
        }
        const requestedLidUsers = new Set();
        for (const jid of toFetch) {
            if (isLidUser(jid) || isHostedLidUser(jid)) {
                const user = jidDecode(jid)?.user;
                if (user)
                    requestedLidUsers.add(user);
            }
        }
        const query = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol();
        for (const jid of toFetch) {
            query.withUser(new USyncUser().withId(jid)); // todo: investigate - the idea here is that <user> should have an inline lid field with the lid being the pn equivalent
        }
        const result = await sock.executeUSyncQuery(query);
        if (result) {
            // the lid protocol returns each user's LID with the devices, so store the pairs and migrate sessions
            const lidResults = result.list.filter(a => !!a.lid);
            if (lidResults.length > 0) {
                logger.trace('Storing LID maps from device call');
                await signalRepository.lidMapping.storeLIDPNMappings(lidResults.map(a => ({ lid: a.lid, pn: a.id })));
                // Force-refresh sessions for newly mapped LIDs to align identity addressing
                try {
                    const lids = lidResults.map(a => a.lid);
                    if (lids.length) {
                        await assertSessions(lids, true);
                    }
                }
                catch (e) {
                    logger.warn({ e, count: lidResults.length }, 'failed to assert sessions for newly mapped LIDs');
                }
            }
            const extracted = extractDeviceJids(result?.list, authState.creds.me.id, authState.creds.me.lid, ignoreZeroDevices);
            const deviceMap = {};
            for (const item of extracted) {
                deviceMap[item.user] = deviceMap[item.user] || [];
                deviceMap[item.user]?.push(item);
            }
            // Process each user's devices as a group for bulk LID migration
            for (const [user, userDevices] of Object.entries(deviceMap)) {
                const isLidUser = requestedLidUsers.has(user);
                // Process all devices for this user
                for (const item of userDevices) {
                    const finalJid = isLidUser
                        ? jidEncode(user, item.server, item.device)
                        : jidEncode(item.user, item.server, item.device);
                    deviceResults.push({
                        ...item,
                        jid: finalJid
                    });
                    logger.debug({
                        user: item.user,
                        device: item.device,
                        finalJid,
                        usedLid: isLidUser
                    }, 'Processed device with LID priority');
                }
            }
            await devicesMutex.mutex(async () => {
                if (userDevicesCache.mset) {
                    // if the cache supports mset, we can set all devices in one go
                    await userDevicesCache.mset(Object.entries(deviceMap).map(([key, value]) => ({ key, value })));
                }
                else {
                    for (const key in deviceMap) {
                        if (deviceMap[key])
                            await userDevicesCache.set(key, deviceMap[key]);
                    }
                }
            });
            const userDeviceUpdates = {};
            for (const [userId, devices] of Object.entries(deviceMap)) {
                if (devices && devices.length > 0) {
                    userDeviceUpdates[userId] = devices.map(d => d.device?.toString() || '0');
                }
            }
            if (Object.keys(userDeviceUpdates).length > 0) {
                try {
                    await authState.keys.set({ 'device-list': userDeviceUpdates });
                    logger.debug({ userCount: Object.keys(userDeviceUpdates).length }, 'stored user device lists for bulk migration');
                }
                catch (error) {
                    logger.warn({ error }, 'failed to store user device lists');
                }
            }
        }
        return deviceResults;
    };
    /**
     * Maps receivers to participant ids, so group direct sends use the group's
     * addressing mode (a LID group gets LIDs). Accepts participant ids, LIDs or
     * phone numbers.
     */
    const resolveGroupDirectRecipients = (receivers, participants) => {
        const result = new Set();
        for (const receiver of receivers) {
            const participant = participants.find(p => areJidsSameUser(p.id, receiver) ||
                (!!p.lid && areJidsSameUser(p.lid, receiver)) ||
                (!!p.phoneNumber && areJidsSameUser(p.phoneNumber, receiver)));
            if (participant) {
                result.add(jidNormalizedUser(participant.id));
            }
        }
        return [...result];
    };
    /**
     * Update Member Label
     */
    const updateMemberLabel = async (jid, memberLabel, options = {}) => {
        const { showAdminBadge, additionalNodes, ...sendOptions } = options;
        const { label, showAdminBadge: appliedShowAdminBadge, content, node } = buildMemberLabelMessage(jid, memberLabel, { showAdminBadge });
        const messageId = await relayMessage(jid, content, {
            ...sendOptions,
            additionalNodes: [node, ...(additionalNodes ?? [])]
        });
        return { jid, label, showAdminBadge: appliedShowAdminBadge ?? null, messageId };
    };
    const removeMemberLabel = (jid, options = {}) => updateMemberLabel(jid, '', options);
    const assertSessions = async (jids, force) => {
        let didFetchNewSession = false;
        const uniqueJids = [...new Set(jids)];
        const jidsRequiringFetch = [];
        logger.debug({ jids }, 'assertSessions call with jids');
        for (const jid of uniqueJids) {
            if (!force) {
                const sessionValidation = await signalRepository.validateSession(jid);
                if (sessionValidation.exists) {
                    continue;
                }
                if (sessionValidation.reason === 'storage error') {
                    throw sessionValidation.error || new Error(`failed to read session store for ${jid}`);
                }
            }
            jidsRequiringFetch.push(jid);
        }
        if (jidsRequiringFetch.length) {
            // Preserve recipients without a mapping, including explicit device-zero aliases.
            const mappings = await signalRepository.lidMapping.getLIDsForPNs(
                jidsRequiringFetch.filter(jid => isPnUser(jid) || isHostedPnUser(jid))
            );
            const lidByPN = new Map((mappings || []).map(({ pn, lid }) => [pn.replace(':0@', '@'), lid]));
            const wireJids = [...new Set(jidsRequiringFetch.map(jid => lidByPN.get(jid.replace(':0@', '@')) || jid))];
            logger.debug({ jidsRequiringFetch, wireJids }, 'fetching sessions');
            let lastError;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    const result = await query({
                        tag: 'iq',
                        attrs: {
                            xmlns: 'encrypt',
                            type: 'get',
                            to: S_WHATSAPP_NET
                        },
                        content: [
                            {
                                tag: 'key',
                                attrs: {},
                                content: wireJids.map(jid => {
                                    const attrs = { jid };
                                    if (force)
                                        attrs.reason = 'identity';
                                    return { tag: 'user', attrs };
                                })
                            }
                        ]
                    });
                    await parseAndInjectE2ESessions(result, signalRepository);
                    didFetchNewSession = true;
                    lastError = null;
                    break;
                } catch (err) {
                    lastError = err;
                    if (err?.data === 503 && attempt < 2) {
                        logger.warn({ attempt, jids: jidsRequiringFetch.length }, 'service-unavailable fetching sessions, retrying');
                        await delay(1000 * Math.pow(2, attempt));
                        continue;
                    }
                    throw err;
                }
            }
            if (lastError) throw lastError;
        }
        return didFetchNewSession;
    };
    /** Fetches sessions without failing the whole fan-out when some devices' keys are refused. */
    const assertSessionsForSend = async (jids) => {
        try {
            await assertSessions(jids);
            return undefined;
        }
        catch (err) {
            logger.warn({ err, count: jids.length }, 'could not fetch every session, sending to the devices that have one');
            return err;
        }
    };
    const sendPeerDataOperationMessage = async (pdoMessage) => {
        //TODO: for later, abstract the logic to send a Peer Message instead of just PDO - useful for App State Key Resync with phone
        if (!authState.creds.me?.id) {
            throw new Boom('Not authenticated');
        }
        const protocolMessage = {
            protocolMessage: {
                peerDataOperationRequestMessage: pdoMessage,
                type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
            }
        };
        const meJid = jidNormalizedUser(authState.creds.me.id);
        const msgId = await relayMessage(meJid, protocolMessage, {
            additionalAttributes: {
                category: 'peer',
                push_priority: 'high_force'
            },
            additionalNodes: [
                {
                    tag: 'meta',
                    attrs: { appdata: 'default' }
                }
            ]
        });
        return msgId;
    };
    const createParticipantNodes = async (recipientJids, message, extraAttrs, dsmMessage) => {
        if (!recipientJids.length) {
            return { nodes: [], shouldIncludeDeviceIdentity: false };
        }
        const patched = await patchMessageBeforeSending(message, recipientJids);
        const patchedMessages = Array.isArray(patched)
            ? patched
            : recipientJids.map(jid => ({ recipientJid: jid, message: patched }));
        let shouldIncludeDeviceIdentity = false;
        const meId = authState.creds.me.id;
        const meLid = authState.creds.me?.lid;
        const meLidUser = meLid ? jidDecode(meLid)?.user : null;
        const encryptionPromises = patchedMessages.map(async ({ recipientJid: jid, message: patchedMessage }) => {
            try {
                if (!jid)
                    return null;
                let msgToEncrypt = patchedMessage;
                if (dsmMessage) {
                    const { user: targetUser } = jidDecode(jid);
                    const { user: ownPnUser } = jidDecode(meId);
                    const ownLidUser = meLidUser;
                    const isOwnUser = targetUser === ownPnUser || (ownLidUser && targetUser === ownLidUser);
                    const isExactSenderDevice = jid === meId || (meLid && jid === meLid);
                    if (isOwnUser && !isExactSenderDevice) {
                        msgToEncrypt = dsmMessage;
                        logger.debug({ jid, targetUser }, 'Using DSM for own device');
                    }
                }
                const bytes = encodeWAMessage(msgToEncrypt);
                const mutexKey = jid;
                const node = await encryptionMutex.mutex(mutexKey, async () => {
                    const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: bytes });
                    if (type === 'pkmsg') {
                        shouldIncludeDeviceIdentity = true;
                    }
                    return {
                        tag: 'to',
                        attrs: { jid },
                        content: [
                            {
                                tag: 'enc',
                                attrs: { v: '2', type, ...(extraAttrs || {}) },
                                content: ciphertext
                            }
                        ]
                    };
                });
                return node;
            }
            catch (err) {
                logger.error({ jid, err }, 'Failed to encrypt for recipient');
                return null;
            }
        });
        const nodes = (await Promise.all(encryptionPromises)).filter(node => node !== null);
        if (recipientJids.length > 0 && nodes.length === 0) {
            throw new Boom('All encryptions failed', { statusCode: 500 });
        }
        return { nodes, shouldIncludeDeviceIdentity };
    };
    const relayMessage = async (jid, message, { messageId: msgId, participant, additionalAttributes, additionalNodes, useUserDevicesCache, useCachedGroupMetadata, addBizAttributes, statusJidList, statusPrivacy, mediaType: forcedMediaType, messageType: forcedMessageType, groupDirectReceivers, awaitServerAck }) => {
        try {
        const meId = assertMeId(authState.creds);
        const meLid = authState.creds.me?.lid;
        const isRetryResend = Boolean(participant?.jid);
        let shouldIncludeDeviceIdentity = isRetryResend;
        const statusJid = 'status@broadcast';
        const { user, server } = jidDecode(jid);
        const isGroup = server === 'g.us';
        const isStatus = jid === statusJid;
        // status@broadcast or a broadcast list (<id>@broadcast): both fan out over a sender key
        // to a caller-supplied recipient list (statusJidList) instead of group metadata.
        const isBroadcast = server === 'broadcast';
        const isLid = server === 'lid';
        const isNewsletter = server === 'newsletter';
        const isGroupOrStatus = isGroup || isBroadcast;
        const finalJid = jid;
        msgId = msgId || generateMessageIDV2(meId);
        if (messageSecretStore) {
            messageSecretStore.remember({ remoteJid: jid, fromMe: true, id: msgId }, message);
        }
        if (!isRetryResend) {
            // keep the routing options too: a status resend without statusJidList reaches nobody
            rememberOutboundMessage(msgId, jid, message, { additionalAttributes, additionalNodes, addBizAttributes, statusJidList, statusPrivacy, mediaType: forcedMediaType, messageType: forcedMessageType });
        }
        useUserDevicesCache = useUserDevicesCache !== false;
        useCachedGroupMetadata = useCachedGroupMetadata !== false && !isBroadcast;
        const participants = [];
        const destinationJid = !isStatus ? finalJid : statusJid;
        const binaryNodeContent = [];
        const devices = [];
        let reportingMessage;
        const meMsg = {
            deviceSentMessage: {
                destinationJid,
                message
            },
            messageContextInfo: message.messageContextInfo
        };
        const extraAttrs = {};
        if (participant) {
            if (!isGroup && !isBroadcast) {
                additionalAttributes = { ...additionalAttributes, device_fanout: 'false' };
            }
            // a retry is encrypted once in the retry block below, not also in the fan-out
        }
        // Lia@Changes 02-02-26 --- Normalize message first to extract the original message and valid media type
        const innerMessage = normalizeMessageContent(message);
        const mediaType = forcedMediaType ?? getEncMediaType(message);
        const stanzaType = forcedMessageType ?? getMessageType(innerMessage);
        if (mediaType) {
            extraAttrs['mediatype'] = mediaType;
        }
        if (isNewsletter) {
            const patched = patchMessageBeforeSending ? await patchMessageBeforeSending(message, []) : message;
            const bytes = encodeNewsletterMessage(patched);
            // Lia@Changes 08-02-26 --- Add "additionalNodes" for newsletter too (⁠っ⁠˘̩⁠╭⁠╮⁠˘̩⁠)⁠っ
            if (additionalNodes && additionalNodes.length > 0) {
                ;
                binaryNodeContent.push(...additionalNodes);
            }
            binaryNodeContent.push({
                tag: 'plaintext',
                attrs: extraAttrs, // Lia@Changes 02-02-26 --- Add extraAttrs to fix media being rejected when sending to newsletter (⁠◠⁠‿⁠◕⁠)
                content: bytes
            });
            const stanza = {
                tag: 'message',
                attrs: {
                    to: jid,
                    id: msgId,
                    type: stanzaType,
                    ...(additionalAttributes || {})
                },
                content: binaryNodeContent
            };
            logger.debug({ msgId }, `sending newsletter message to ${jid}`);
            await sendNode(stanza);
            return msgId;
        }
        // Lia@Changes 02-02-26 --- Add keepInChat, editedMessage, mediaNotifyMessage and pollUpdateMessage
        const isNeedMetaAttrs = innerMessage?.pinInChatMessage || innerMessage?.keepInChatMessage || innerMessage?.reactionMessage;
        // Lia@Changes 29-09-26 --- Group status messages do NOT carry a meta attr (aligned with moessze/baileyz)
        const isPollUpdate = innerMessage?.pollUpdateMessage;
        if (isNeedMetaAttrs || isPollUpdate) {
            const metaAttrs = {};
            if (isNeedMetaAttrs) {
                metaAttrs.content_type = 'add_on';
            }
            if (isPollUpdate) {
                metaAttrs.polltype = 'vote';
            }
            binaryNodeContent.push({
                tag: 'meta',
                attrs: metaAttrs,
                content: undefined
            });
        }
        // status audience privacy: 'contacts' | 'allowlist' | 'denylist'
        if (isStatus && statusPrivacy && !additionalAttributes?.edit) {
            binaryNodeContent.push({
                tag: 'meta',
                attrs: { status_setting: statusPrivacy, session_scope: 'status' }
            });
        }
        if (isViewOnceMedia(message)) {
            binaryNodeContent.push({
                tag: 'meta',
                attrs: { view_once: 'true' },
                content: undefined
            });
        }
        if (shouldHideDecryptFail(message)) {
            extraAttrs['decrypt-fail'] = 'hide';
        }
        // Lia@Changes 02-02-26 --- Add native_flow_name to extraAttrs when sending interactiveResponseMessage
        if (innerMessage?.interactiveResponseMessage?.nativeFlowResponseMessage) {
            extraAttrs['native_flow_name'] = innerMessage.interactiveResponseMessage.nativeFlowResponseMessage.name;
        }
        let senderKeyMap;
        if (isGroupOrStatus && !isRetryResend) {
            const [groupData, skm] = await Promise.all([
                (async () => {
                    let groupData = !groupDirectReceivers && useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined; // todo: should we rely on the cache specially if the cache is outdated and the metadata has new fields?
                    if (groupData && Array.isArray(groupData?.participants)) {
                        logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata');
                    }
                    else if (!isBroadcast) {
                        groupData = await groupMetadata(jid); // TODO: start storing group participant list + addr mode in Signal & stop relying on this
                    }
                    return groupData;
                })(),
                (async () => {
                    if (!participant && !isStatus) {
                        // what if sender memory is less accurate than the cached metadata
                        // on participant change in group, we should do sender memory manipulation
                        const result = await authState.keys.get('sender-key-memory', [jid]); // keyed by device jid: LID devices missing here just get the key sent again
                        return result[jid] || {};
                    }
                    return {};
                })()
            ]);
            senderKeyMap = { ...skm };
            const participantsList = groupData ? groupData.participants.map(p => p.id) : [];
            if (groupData?.ephemeralDuration && groupData.ephemeralDuration > 0) {
                additionalAttributes = {
                    ...additionalAttributes,
                    expiration: groupData.ephemeralDuration.toString()
                };
            }
            if (isBroadcast && statusJidList) {
                participantsList.push(...statusJidList);
            }
            if (isGroup && groupDirectReceivers) {
                const groupAddressingMode = additionalAttributes?.['addressing_mode'] || 'lid';
                const meForGroup = jidNormalizedUser(groupAddressingMode === 'lid' && meLid ? meLid : meId);
                const groupParticipants = groupData?.participants || [];
                // the bundle and its notice already name every receiver, so one that left in the meantime fails the send
                const departed = groupDirectReceivers.filter(receiver => !resolveGroupDirectRecipients([receiver], groupParticipants).length);
                if (departed.length) {
                    throw new Boom('some receivers are no longer participants of the group', {
                        statusCode: 409,
                        data: { receivers: departed }
                    });
                }
                const recipients = resolveGroupDirectRecipients(groupDirectReceivers, groupParticipants);
                if (!recipients.length) {
                    throw new Boom('no receivers given for a group direct send', { statusCode: 400 });
                }
                const groupDevices = await getUSyncDevices([...recipients, meForGroup], !!useUserDevicesCache, false);
                const { user: mePnUser } = jidDecode(meId);
                const meLidUser = meLid ? jidDecode(meLid).user : undefined;
                const meRecipients = [];
                const otherRecipients = [];
                for (const device of groupDevices) {
                    if (device.jid === meId || device.jid === meLid || isJidBot(device.jid)) {
                        continue;
                    }
                    if (device.user === mePnUser || device.user === meLidUser) {
                        meRecipients.push(device.jid);
                    }
                    else {
                        otherRecipients.push(device.jid);
                    }
                }
                const sessionError = await assertSessionsForSend([...meRecipients, ...otherRecipients]);
                const [meResult, otherResult] = await Promise.all([
                    createParticipantNodes(meRecipients, meMsg, extraAttrs),
                    createParticipantNodes(otherRecipients, message, extraAttrs)
                ]).catch((err) => {
                    throw sessionError ?? err;
                });
                // every receiver needs at least one device node, or the bundle would name a receiver it never reached
                const deliveredUsers = new Set(otherResult.nodes.map(node => jidDecode(node.attrs.jid)?.user));
                const undelivered = recipients.filter(recipient => {
                    const recipientUser = jidDecode(recipient)?.user;
                    return recipientUser !== mePnUser && recipientUser !== meLidUser && !deliveredUsers.has(recipientUser);
                });
                if (undelivered.length) {
                    throw new Boom('could not encrypt the message for every receiver', {
                        statusCode: 500,
                        data: { receivers: undelivered }
                    });
                }
                participants.push(...meResult.nodes, ...otherResult.nodes);
                shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity ||
                    meResult.shouldIncludeDeviceIdentity ||
                    otherResult.shouldIncludeDeviceIdentity;
                // a bundle carries per-message reporting tokens instead
                reportingMessage = undefined;
                // WAWebSendMsgCreateFanoutStanza adds an empty skmsg <enc> to group direct sends
                binaryNodeContent.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg', ...extraAttrs } });
            }
            else {
            const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false);
            devices.push(...additionalDevices);
            if (isGroup) {
                additionalAttributes = {
                    ...additionalAttributes,
                    addressing_mode: groupData?.addressingMode || 'lid'
                };
            }
            const patched = await patchMessageBeforeSending(message);
            if (Array.isArray(patched)) {
                throw new Boom('Per-jid patching is not supported in groups');
            }
            const bytes = encodeWAMessage(patched);
            reportingMessage = patched;
            const groupAddressingMode = additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid';
            const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId;
            const { ciphertext, senderKeyDistributionMessage } = await signalRepository.encryptGroupMessage({
                group: destinationJid,
                data: bytes,
                meId: groupSenderIdentity
            });
            const senderKeyRecipients = [];
            const anyDeviceHasKey = devices.some(device => !!senderKeyMap[device.jid]);
            for (const device of devices) {
                const deviceJid = device.jid;
                const hasKey = !!senderKeyMap[deviceJid];
                if ((!hasKey || !!participant) &&
                    !isHostedLidUser(deviceJid) &&
                    !isHostedPnUser(deviceJid) &&
                    device.device !== 99) {
                    //todo: revamp all this logic
                    // the goal is to follow with what I said above for each group, and instead of a true false map of ids, we can set an array full of those the app has already sent pkmsgs
                    senderKeyRecipients.push(deviceJid);
                }
            }
            if (senderKeyRecipients.length) {
                logger.debug({ senderKeyJids: senderKeyRecipients }, 'sending new sender key');
                const senderKeyMsg = {
                    senderKeyDistributionMessage: {
                        axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
                        groupId: destinationJid
                    }
                };
                const senderKeySessionTargets = senderKeyRecipients;
                const sessionError = await assertSessionsForSend(senderKeySessionTargets);
                const result = await createParticipantNodes(senderKeyRecipients, senderKeyMsg, extraAttrs).catch((err) => {
                    // with no device able to decrypt the skmsg, the send has failed
                    if (!anyDeviceHasKey) {
                        throw sessionError ?? err;
                    }
                    logger.warn({ err, count: senderKeyRecipients.length }, 'could not send the sender key to any new device');
                    return { nodes: [], shouldIncludeDeviceIdentity: false };
                });
                shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity;
                participants.push(...result.nodes);
                for (const node of result.nodes) {
                    senderKeyMap[node.attrs.jid] = true;
                }
            }
            binaryNodeContent.push({
                tag: 'enc',
                attrs: { v: '2', type: 'skmsg', ...extraAttrs },
                content: ciphertext
            });
            }
        }
        else {
            // ADDRESSING CONSISTENCY: Match own identity to conversation context
            // same rule as whatsmeow: own LID for LID chats, own PN otherwise
            let ownId = meId;
            if (isLid && meLid) {
                ownId = meLid;
                logger.debug({ to: jid, ownId }, 'Using LID identity for @lid conversation');
            }
            else {
                logger.debug({ to: jid, ownId }, 'Using PN identity for @s.whatsapp.net conversation');
            }
            const { user: ownUser } = jidDecode(ownId);
            if (!participant) {
                const patchedForReporting = await patchMessageBeforeSending(message, [jid]);
                reportingMessage = Array.isArray(patchedForReporting)
                    ? patchedForReporting.find(item => item.recipientJid === jid) || patchedForReporting[0]
                    : patchedForReporting;
            }
            if (!isRetryResend) {
                const targetUserServer = isLid ? 'lid' : 's.whatsapp.net';
                devices.push({
                    user,
                    device: 0,
                    jid: jidEncode(user, targetUserServer, 0) // rajeh, todo: this entire logic is convoluted and weird.
                });
                if (user !== ownUser) {
                    const ownUserServer = isLid ? 'lid' : 's.whatsapp.net';
                    const ownUserForAddressing = isLid && meLid ? jidDecode(meLid).user : jidDecode(meId).user;
                    devices.push({
                        user: ownUserForAddressing,
                        device: 0,
                        jid: jidEncode(ownUserForAddressing, ownUserServer, 0)
                    });
                }
                if (additionalAttributes?.['category'] !== 'peer') {
                    // Clear placeholders and enumerate actual devices
                    devices.length = 0;
                    // Use conversation-appropriate sender identity
                    const senderIdentity = isLid && meLid
                        ? jidEncode(jidDecode(meLid)?.user, 'lid', undefined)
                        : jidEncode(jidDecode(meId)?.user, 's.whatsapp.net', undefined);
                    // Enumerate devices for sender and target with consistent addressing
                    const sessionDevices = await getUSyncDevices([senderIdentity, jid], useUserDevicesCache, false);
                    devices.push(...sessionDevices);
                    logger.debug({
                        deviceCount: devices.length,
                        devices: devices.map(d => `${d.user}:${d.device}@${jidDecode(d.jid)?.server}`)
                    }, 'Device enumeration complete with unified addressing');
                }
            }
            const allRecipients = [];
            const meRecipients = [];
            const otherRecipients = [];
            const { user: mePnUser } = jidDecode(meId);
            const { user: meLidUser } = meLid ? jidDecode(meLid) : { user: null };
            for (const { user, jid } of devices) {
                const isExactSenderDevice = jid === meId || (meLid && jid === meLid);
                if (isExactSenderDevice) {
                    logger.debug({ jid, meId, meLid }, 'Skipping exact sender device (whatsmeow pattern)');
                    continue;
                }
                // Check if this is our device (could match either PN or LID user)
                const isMe = user === mePnUser || user === meLidUser;
                if (isMe) {
                    meRecipients.push(jid);
                }
                else {
                    otherRecipients.push(jid);
                }
                allRecipients.push(jid);
            }
            const sessionError = await assertSessionsForSend(allRecipients);
            const [{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 }, { nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }] = await Promise.all([
                // For own devices: use DSM if available (1:1 chats only)
                createParticipantNodes(meRecipients, meMsg || message, extraAttrs),
                createParticipantNodes(otherRecipients, message, extraAttrs, meMsg)
            ]).catch((err) => {
                throw sessionError ?? err;
            });
            participants.push(...meNodes);
            participants.push(...otherNodes);
            if (meRecipients.length > 0 || otherRecipients.length > 0) {
                extraAttrs['phash'] = generateParticipantHashV2([...meRecipients, ...otherRecipients]);
            }
            shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2;
        }
        if (isRetryResend) {
            const isParticipantLid = isLidUser(participant.jid);
            const isMe = areJidsSameUser(participant.jid, isParticipantLid ? meLid : meId);
            let messageToSend = message;
            if (isGroupOrStatus) {
                let groupSenderIdentity;
                if (meLid && (await signalRepository.hasSenderKey({ group: destinationJid, meId: meLid }))) {
                    groupSenderIdentity = meLid;
                }
                else if (await signalRepository.hasSenderKey({ group: destinationJid, meId })) {
                    groupSenderIdentity = meId;
                }
                if (groupSenderIdentity) {
                    try {
                        const skdm = await signalRepository.getSenderKeyDistributionMessage({
                            group: destinationJid,
                            meId: groupSenderIdentity
                        });
                        messageToSend = {
                            ...message,
                            senderKeyDistributionMessage: {
                                groupId: destinationJid,
                                axolotlSenderKeyDistributionMessage: skdm
                            }
                        };
                    }
                    catch (err) {
                        logger.warn({ err, jid: destinationJid }, 'failed to build SKDM for retry, sending without it');
                    }
                }
            }
            await assertSessions([participant.jid]);
            const encodedMessageToSend = isMe
                ? encodeWAMessage({
                    deviceSentMessage: {
                        destinationJid,
                        message: messageToSend
                    }
                })
                : encodeWAMessage(messageToSend);
            const { type, ciphertext: encryptedContent } = await signalRepository.encryptMessage({
                data: encodedMessageToSend,
                jid: participant.jid
            });
            binaryNodeContent.push({
                tag: 'enc',
                attrs: {
                    v: '2',
                    type,
                    count: (participant.count || 0).toString()
                },
                content: encryptedContent
            });
        }
        if (participants.length) {
            if (additionalAttributes?.['category'] === 'peer') {
                const peerNode = participants[0]?.content?.[0];
                if (peerNode) {
                    binaryNodeContent.push(peerNode); // push only enc
                }
            }
            else {
                binaryNodeContent.push({
                    tag: 'participants',
                    attrs: {},
                    content: participants
                });
            }
        }
        const stanza = {
            tag: 'message',
            attrs: {
                id: msgId,
                to: destinationJid,
                type: stanzaType,
                ...(additionalAttributes || {})
            },
            content: binaryNodeContent
        };
        // if the participant to send to is explicitly specified (generally retry recp)
        // ensure the message is only sent to that person
        // if a retry receipt is sent to everyone -- it'll fail decryption for everyone else who received the msg
        if (participant) {
            if (isJidGroup(destinationJid)) {
                stanza.attrs.to = destinationJid;
                stanza.attrs.participant = participant.jid;
            }
            else if (areJidsSameUser(participant.jid, meId)) {
                stanza.attrs.to = participant.jid;
                stanza.attrs.recipient = destinationJid;
            }
            else {
                stanza.attrs.to = participant.jid;
            }
        }
        else {
            stanza.attrs.to = destinationJid;
        }
        if (shouldIncludeDeviceIdentity) {
            ;
            stanza.content.push({
                tag: 'device-identity',
                attrs: {},
                content: encodeSignedDeviceIdentity(authState.creds.account, true)
            });
            logger.debug({ jid }, 'adding device identity');
        }
        if (!isNewsletter &&
            !isRetryResend &&
            reportingMessage?.messageContextInfo?.messageSecret &&
            shouldIncludeReportingToken(reportingMessage)) {
            try {
                const encoded = encodeWAMessage(reportingMessage);
                const reportingKey = {
                    id: msgId,
                    fromMe: true,
                    remoteJid: destinationJid,
                    participant: participant?.jid
                };
                const reportingNode = await getMessageReportingToken(encoded, reportingMessage, reportingKey);
                if (reportingNode) {
                    ;
                    stanza.content.push(reportingNode);
                    logger.trace({ jid }, 'added reporting token to message');
                }
            }
            catch (error) {
                logger.warn({ jid, trace: error?.stack }, 'failed to attach reporting token');
            }
        }
        // WA Web never attaches tctoken to peer (AppStateSync) messages — server rejects with 479
        const isPeerMessage = additionalAttributes?.['category'] === 'peer';
        const is1on1Send = !isGroup && !isRetryResend && !isBroadcast && !isNewsletter && !isPeerMessage;
        // Resolve destination to LID for tctoken storage — matches Signal session key pattern
        const tcTokenJid = is1on1Send ? await resolveTcTokenJid(destinationJid, getLIDForPN) : destinationJid;
        const contactTcTokenData = is1on1Send ? await authState.keys.get('tctoken', [tcTokenJid]) : {};
        const existingTokenEntry = contactTcTokenData[tcTokenJid];
        let tcTokenBuffer = existingTokenEntry?.token;
        // Treat expired tokens the same as missing — clear from cache
        let clearedTokenEntry = null;
        if (tcTokenBuffer?.length && isTcTokenExpired(existingTokenEntry?.timestamp)) {
            logger.debug({ jid: destinationJid, timestamp: existingTokenEntry?.timestamp }, 'tctoken expired, clearing');
            tcTokenBuffer = undefined;
            // Preserve senderTimestamp so the fire-and-forget issuance dedupe survives cleanup.
            clearedTokenEntry = existingTokenEntry?.senderTimestamp !== undefined
                ? { token: Buffer.alloc(0), senderTimestamp: existingTokenEntry.senderTimestamp }
                : null;
        }
        if (tcTokenBuffer?.length && sock.serverProps.privacyTokenOn1to1) {
            ;
            stanza.content.push({
                tag: 'tctoken',
                attrs: {},
                content: tcTokenBuffer
            });
        }
        let alreadyHasBizNode = false;
        if (additionalNodes && additionalNodes.length > 0) {
            ;
            stanza.content.push(...additionalNodes);
            alreadyHasBizNode = !addBizAttributes &&
                additionalNodes.some(node => node.tag === 'biz');
        }
        // Lia@Changes 30-01-26 --- Add Biz Binary Node to support button messages
        if ((!alreadyHasBizNode && shouldIncludeBizBinaryNode(innerMessage)) || addBizAttributes) {
            const bizNode = getBizBinaryNode(innerMessage);
            stanza.content.push(bizNode);
        }
        logger.debug({ msgId }, `sending message to ${participants.length} devices`);
        if (awaitServerAck) {
            await sendNodeAndWaitForAck(stanza);
        }
        else {
            await sendNode(stanza);
        }
        // Register the messageSecret at send time so an msmsg reply can be decrypted even if
        // it arrives before our own message echo comes back.
        if (message.messageContextInfo?.messageSecret) {
            setBotMessageSecret(msgId, message.messageContextInfo.messageSecret, destinationJid);
        }
        // Phase 2: Only key storage mutations inside transaction
        await authState.keys.transaction(async () => {
            if (isGroupOrStatus && !isRetryResend && senderKeyMap && !groupDirectReceivers) {
                await authState.keys.set({ 'sender-key-memory': { [jid]: senderKeyMap } });
            }
            if (clearedTokenEntry) {
                try {
                    await authState.keys.set({ tctoken: { [tcTokenJid]: clearedTokenEntry } });
                }
                catch (err) {
                    logger.debug({ jid: destinationJid, err: err?.message }, 'failed to persist tctoken expiry cleanup');
                }
            }
        }, meId);
        // Start detached work outside the transaction so its later writes use their own context.
        {
            // Fire-and-forget: issue our token to the contact AFTER message send.
            // WA Web skips protocol messages and PSA/bot contacts (TcTokenChatAction: isRegularUser)
            const isProtocolMsg = !!innerMessage?.protocolMessage;
            const isBotOrPSA = destinationJid === PSA_WID || isJidBot(destinationJid) || isJidMetaAI(destinationJid);
            if (is1on1Send &&
                !isProtocolMsg &&
                !isBotOrPSA &&
                shouldSendNewTcToken(existingTokenEntry?.senderTimestamp) &&
                !inFlightTcTokenIssuance.has(tcTokenJid)) {
                inFlightTcTokenIssuance.add(tcTokenJid);
                const issueTimestamp = unixTimestampSeconds();
                const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
                resolveIssuanceJid(destinationJid, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID)
                    .then(issueJid => issuePrivacyTokens([issueJid], issueTimestamp))
                    .then(async (result) => {
                    await storeTcTokensFromIqResult({
                        result,
                        fallbackJid: tcTokenJid,
                        keys: authState.keys,
                        getLIDForPN
                    });
                    const currentData = await authState.keys.get('tctoken', [tcTokenJid]);
                    const currentEntry = currentData[tcTokenJid];
                    const indexWrite = await buildMergedTcTokenIndexWrite(authState.keys, [tcTokenJid]);
                    await authState.keys.set({
                        tctoken: {
                            [tcTokenJid]: {
                                token: Buffer.alloc(0),
                                ...currentEntry,
                                senderTimestamp: issueTimestamp
                            },
                            ...indexWrite
                        }
                    });
                })
                    .catch(err => {
                    logger.debug({ jid: destinationJid, err: err?.message }, 'fire-and-forget tctoken issuance failed');
                })
                    .finally(() => {
                    inFlightTcTokenIssuance.delete(tcTokenJid);
                });
            }
            // Add message to retry cache if enabled
            if (messageRetryManager && !participant) {
                messageRetryManager.addRecentMessage(destinationJid, msgId, message);
            }
        }
        return msgId;
        } catch (err) {
            logger.error({ jid, msgId, err: err?.message }, 'relayMessage failed');
            throw err;
        }
    };
    /**
     * Uploads one image per poll option and returns the hashed options for the parent poll
     * alongside the prepared media the children will carry. The hash covers the uploaded
     * media's `fileSha256`, so the upload has to happen before the parent is built.
     */
    const prepareImagePollOptions = async (imagePoll, genOptions) => {
        if (!Array.isArray(imagePoll.options) || !imagePoll.options.length) {
            throw new Boom('Invalid imagePoll options', { statusCode: 400 });
        }
        const optionMedia = [];
        const options = [];
        for (const option of imagePoll.options) {
            if (!option?.image) {
                throw new Boom('every imagePoll option needs an image', { statusCode: 400 });
            }
            const media = await prepareWAMessageMedia({ image: option.image }, genOptions);
            optionMedia.push(media);
            options.push({
                optionName: option.name,
                optionHash: hashImagePollOption(option.name, media.imageMessage?.fileSha256)
            });
        }
        return { optionMedia, options };
    };
    /**
     * Picks the single group member an exclusive message is addressed to.
     *
     * `exclusive: true` reads the author of the quoted message, which is why a quote is required:
     * it is the only place the recipient can come from, and it already carries the group's own
     * addressing mode (a LID-addressed group quotes `@lid`, a PN one quotes `@s.whatsapp.net`),
     * so no mapping is needed. Pass a jid instead to address someone else — in the group's mode.
     */
    const resolveExclusiveTarget = (options) => {
        if (typeof options.exclusive === 'string') {
            return options.exclusive;
        }
        const quoted = options.quoted;
        return quoted?.key?.participant || quoted?.participant || undefined;
    };
    /**
     * Sends into a group but addressed to one member: the stanza goes out as
     * `to=<group> participant=<member>`, so the server routes it to that member's devices and no
     * other member receives anything at all. Reuses the retry-resend path — per-device pkmsg/msg
     * instead of the group sender key, which is what makes the targeting possible: a `skmsg`
     * stanza is fanned out to the whole group by the server.
     *
     * One stanza per device of the recipient, all sharing the message id, because a group
     * `participant` attribute addresses a device and not an account.
     */
    const relayExclusive = async (jid, message, options, relayOpts) => {
        if (!isJidGroup(jid)) {
            throw new Boom('exclusive messages are only supported in groups', { statusCode: 400 });
        }
        const target = resolveExclusiveTarget(options);
        if (!target) {
            throw new Boom('exclusive requires a quoted message to pick the recipient, or an explicit jid', { statusCode: 400 });
        }
        const targetUser = jidNormalizedUser(target);
        const deviceJids = (await getUSyncDevices([targetUser], relayOpts.useUserDevicesCache !== false, false))
            .map(device => device.jid)
            .filter(Boolean);
        // No device list means the member is unknown to usync; addressing the bare jid still
        // reaches their primary device rather than failing the send outright.
        const targets = deviceJids.length ? deviceJids : [targetUser];
        logger.debug({ jid, target: targetUser, devices: targets.length }, 'sending exclusive group message');
        for (const deviceJid of targets) {
            await relayMessage(jid, message, {
                ...relayOpts,
                participant: { jid: deviceJid, count: 0 }
            });
        }
        return targets;
    };
    const getMessageType = (message) => {
        if (!message)
            return 'text';
        if (message.reactionMessage || message.encReactionMessage) {
            return 'reaction';
        }
        if (message.pollCreationMessage ||
            message.pollCreationMessageV2 ||
            message.pollCreationMessageV3 ||
            message.pollCreationMessageV5 ||
            message.pollCreationMessageV6 ||
            message.pollUpdateMessage) {
            return 'poll';
        }
        // An event response and an EVENT_EDIT secret both belong to the event thread. Only
        // `eventMessage` was matched here, so those two went out as `media`/`text`; the server
        // validates stanza shape, which is a pairing a real client never sends.
        if (message.eventMessage ||
            message.encEventResponseMessage ||
            message.secretEncryptedMessage?.secretEncType === proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT) {
            return 'event';
        }
        if (getMediaType(message) !== '') {
            return 'media';
        }
        return 'text';
    };
    const getMediaType = (message) => {
        if (message.imageMessage) {
            return 'image';
        }
        else if (message.videoMessage) {
            return message.videoMessage.gifPlayback ? 'gif' : 'video';
        }
        else if (message.stickerMessage) {
            return message.stickerMessage.isLottie ? '1p_sticker' : message.stickerMessage.isAvatar ? 'avatar_sticker' : 'sticker';
        }
        else if (message.audioMessage) {
            return message.audioMessage.ptt ? 'ptt' : 'audio';
        }
        else if (message.albumMessage) {
            return 'collection';
        }
        else if (message.contactMessage) {
            return 'vcard';
        }
        else if (message.documentMessage) {
            return 'document';
        }
        else if (message.contactsArrayMessage) {
            return 'contact_array';
        }
        else if (message.liveLocationMessage) {
            return 'livelocation';
        }
        else if (message.stickerPackMessage) {
            return 'sticker_pack';
        }
        else if (message.listMessage) {
            return 'list';
        }
        else if (message.listResponseMessage) {
            return 'list_response';
        }
        else if (message.buttonsResponseMessage) {
            return 'buttons_response';
        }
        else if (message.orderMessage) {
            return 'order';
        }
        else if (message.productMessage) {
            return 'product';
        }
        else if (message.interactiveResponseMessage) {
            return 'native_flow_response';
        }
        else if (message.extendedTextMessage?.matchedText || message.groupInviteMessage) {
            return 'url';
        }
        else if (message.messageHistoryBundle) {
            return 'group_history';
        }
        // Lia@Note 02-02-26 --- Add more message type here
        else if ((message.extendedTextMessage?.text || message.conversation || '').includes('://wa.me/c/')) {
            return 'cataloglink';
        }
        else if ((message.extendedTextMessage?.text || message.conversation || '').includes('://wa.me/p/')) {
            return 'productlink';
        }
        return '';
    };
    const issuePrivacyTokens = async (jids, timestamp) => {
        const t = (timestamp ?? unixTimestampSeconds()).toString();
        const result = await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'privacy'
            },
            content: [
                {
                    tag: 'tokens',
                    attrs: {},
                    content: jids.map(jid => ({
                        tag: 'token',
                        attrs: {
                            jid: jidNormalizedUser(jid),
                            t,
                            type: 'trusted_contact'
                        }
                    }))
                }
            ]
        });
        return result;
    };
    const waUploadToServer = getWAUploadToServer(config, refreshMediaConn);
    const waitForMsgMediaUpdate = bindWaitForEvent(ev, 'messages.media-update');
    registerSocketEndHandler(() => {
        if (!config.userDevicesCache && userDevicesCache.close) {
            userDevicesCache.close();
        }
        mediaConn = undefined;
        if (messageRetryManager) {
            messageRetryManager.clear();
        }
    });
    const sendHD = async (jid, content, options = {}) => {
        const userJid = authState.creds.me.id;
        const isVideo = !!content.video;
        const media = isVideo ? content.video : content.image;
        if (!media) {
            throw new Boom('sendHD needs { image } or { video }', { statusCode: 400 });
        }
        let hdSource = (content.hd && content.hd !== true) ? content.hd : media;
        const parentContent = { ...content };
        delete parentContent.hd;
        // one source for both: the parent has to be the SD copy, or the pair is two identical uploads.
        // Read it once, a stream can only be consumed by one upload.
        // ponytail: videos keep the source as parent, transcoding an SD copy needs ffmpeg
        if (hdSource === media) {
            const source = Buffer.isBuffer(media) ? media : await toBuffer((await getStream(media)).stream);
            hdSource = source;
            if (isVideo) {
                parentContent.video = source;
            }
            else {
                parentContent.image = await toSdImage(source);
            }
        }
        const mediaKey = isVideo ? 'videoMessage' : 'imageMessage';
        const parentPaired = isVideo ? proto.ContextInfo.PairedMediaType.SD_VIDEO_PARENT : proto.ContextInfo.PairedMediaType.SD_IMAGE_PARENT;
        const genOpts = {
            logger,
            userJid,
            upload: waUploadToServer,
            mediaCache: config.mediaCache,
            options: config.options,
            ...options
        };
        const relayOpts = {
            useCachedGroupMetadata: options.useCachedGroupMetadata,
            statusJidList: options.statusJidList,
            additionalAttributes: options.additionalAttributes,
            additionalNodes: options.additionalNodes
        };
        const emit = (message) => {
            if (config.emitOwnEvents) {
                process.nextTick(() => emitOwnUpsert(message));
            }
        };
        const parent = await generateWAMessage(jid, parentContent, { ...genOpts, messageId: generateMessageIDV2(userJid) });
        const parentInner = normalizeMessageContent(parent.message) ?? parent.message;
        parentInner[mediaKey].contextInfo = { ...(parentInner[mediaKey].contextInfo || {}), pairedMediaType: parentPaired };
        await relayMessage(jid, parent.message, { messageId: parent.key.id, ...relayOpts });
        emit(parent);
        const child = await generateWAMessage(jid, isVideo ? { video: hdSource } : { image: hdSource }, { ...genOpts, messageId: generateMessageIDV2(userJid) });
        child.message = buildHdChildMessage(child.message, parent.key, isVideo);
        await relayMessage(jid, child.message, { messageId: child.key.id, ...relayOpts });
        emit(child);
        return parent;
    };
    const sendImgVid = async (jid, content, options = {}) => {
        const userJid = authState.creds.me.id;
        const { image, video, caption } = content;
        if (!image || !video) {
            throw new Boom('sendImgVid needs { image, video }', { statusCode: 400 });
        }
        const genOpts = {
            logger,
            userJid,
            upload: waUploadToServer,
            mediaCache: config.mediaCache,
            options: config.options,
            ...options
        };
        const relayOpts = {
            useCachedGroupMetadata: options.useCachedGroupMetadata,
            statusJidList: options.statusJidList,
            additionalAttributes: options.additionalAttributes,
            additionalNodes: options.additionalNodes
        };
        const emit = (message) => {
            if (config.emitOwnEvents) {
                process.nextTick(() => emitOwnUpsert(message));
            }
        };
        const parent = await generateWAMessage(jid, { image, caption }, { ...genOpts, messageId: generateMessageIDV2(userJid) });
        await relayMessage(jid, parent.message, { messageId: parent.key.id, ...relayOpts });
        emit(parent);
        const child = await generateWAMessage(jid, { video }, { ...genOpts, messageId: generateMessageIDV2(userJid) });
        child.message.messageContextInfo = { ...(child.message.messageContextInfo || {}), messageAssociation: { associationType: AssociationType.MOTION_PHOTO, parentMessageKey: parent.key } };
        await relayMessage(jid, child.message, { messageId: child.key.id, ...relayOpts });
        emit(child);
        return parent;
    };
    const sendStAudioMessage = async (jid, content, options = {}) => {
        const userJid = authState.creds.me.id;
        const genOpts = {
            logger,
            userJid,
            upload: waUploadToServer,
            mediaCache: config.mediaCache,
            options: config.options,
            ...options,
            jid
        };
        const message = await prepareAudioStickerMessage(content, genOpts);
        const fullMsg = generateWAMessageFromContent(jid, message, {
            ...genOpts,
            messageId: generateMessageIDV2(userJid)
        });
        await relayMessage(jid, fullMsg.message, {
            messageId: fullMsg.key.id,
            useCachedGroupMetadata: options.useCachedGroupMetadata,
            statusJidList: options.statusJidList,
            additionalAttributes: options.additionalAttributes,
            additionalNodes: options.additionalNodes
        });
        if (config.emitOwnEvents) {
            process.nextTick(() => emitOwnUpsert(fullMsg));
        }
        return fullMsg;
    };
    const setThemeGroup = async (jid, content, options = {}) => {
        if (!isJidGroup(jid)) {
            throw new Boom('setThemeGroup only accepts a group jid', { statusCode: 400, data: { jid } });
        }
        if (isChatThemeExample(content)) {
            return getChatThemeExamples();
        }
        const userJid = authState.creds.me.id;
        const genOpts = {
            logger,
            userJid,
            upload: waUploadToServer,
            mediaCache: config.mediaCache,
            options: config.options,
            ...options,
            jid
        };
        const messages = await prepareChatThemeMessages(content, genOpts);
        let fullMsg;
        for (const message of messages) {
            const currentMsg = generateWAMessageFromContent(jid, message, {
                ...genOpts,
                messageId: generateMessageIDV2(userJid)
            });
            fullMsg = currentMsg;
            await relayMessage(jid, currentMsg.message, {
                messageId: currentMsg.key.id,
                mediaType: 'chat_theme',
                messageType: 'media',
                useCachedGroupMetadata: options.useCachedGroupMetadata,
                statusJidList: options.statusJidList,
                additionalAttributes: options.additionalAttributes,
                additionalNodes: options.additionalNodes
            });
            if (config.emitOwnEvents) {
                process.nextTick(() => emitOwnUpsert(currentMsg));
            }
        }
        return fullMsg;
    };
    /**
     * Sends recent group messages to new members, like WhatsApp's "Send message history".
     *
     * Baileys keeps no message store, so the app passes the messages it has for the group.
     * The ones WA Web would share are picked (last 30 days, at most 100, supported types),
     * packed into a GroupHistory bundle, zlib compressed, encrypted and uploaded as
     * `group-history` media. The MessageHistoryBundle message goes to the receivers and my
     * other devices only, with pairwise sessions. After the server acknowledges it, a
     * MessageHistoryNotice goes to the whole group.
     *
     * WhatsApp only lets admins send history, or every member when the group's
     * `memberShareGroupHistoryMode` is `all_member_share`.
     */
    const sendGroupHistory = async (groupJid, receivers, messages, options = {}) => {
        if (!isJidGroup(groupJid)) {
            throw new Boom('group history can only be sent to a group', { statusCode: 400 });
        }
        if (!receivers.length) {
            throw new Boom('no history receivers given', { statusCode: 400 });
        }
        // WA Web names the receivers by their participant id, so a LID group gets LIDs
        const cachedMeta = cachedGroupMetadata ? await cachedGroupMetadata(groupJid) : undefined;
        const resolvesAll = (participants) => receivers.every(receiver => resolveGroupDirectRecipients([receiver], participants).length > 0);
        // a cache from before a receiver joined must not reject them, so an incomplete match reads the live roster
        const groupData = Array.isArray(cachedMeta?.participants) && resolvesAll(cachedMeta.participants)
            ? cachedMeta
            : await groupMetadata(groupJid);
        const historyReceivers = resolveGroupDirectRecipients(receivers, groupData?.participants || []);
        if (!historyReceivers.length) {
            throw new Boom('none of the receivers is a participant of the group', { statusCode: 400 });
        }
        if (options.timeLimitSeconds !== undefined &&
            !(Number.isFinite(options.timeLimitSeconds) && options.timeLimitSeconds > 0)) {
            throw new Boom('timeLimitSeconds must be a positive number', { statusCode: 400 });
        }
        // a longer window than WA Web's 30 days is not allowed; shorter ones share less
        const timeLimitSeconds = Math.min(options.timeLimitSeconds ?? GROUP_HISTORY_TIME_LIMIT_SECONDS, GROUP_HISTORY_TIME_LIMIT_SECONDS);
        const selectionNow = unixTimestampSeconds();
        const selected = selectGroupHistoryMessages(groupJid, messages, {
            now: selectionNow,
            limit: options.limit,
            timeLimitSeconds
        });
        if (!selected.length) {
            throw new Boom('none of the messages can be shared as group history', { statusCode: 400 });
        }
        const pins = selectOutOfWindowPinnedMessages(groupJid, options.pinnedMessages || [], selected, {
            now: selectionNow,
            timeLimitSeconds
        });
        // only comments on bundled messages (in-window or pinned), so every imported comment has its parent
        const bundledById = new Map();
        for (const { key } of [...selected, ...pins]) {
            if (!key.id)
                continue;
            const sameId = bundledById.get(key.id);
            if (sameId)
                sameId.push(key);
            else
                bundledById.set(key.id, [key]);
        }
        const sameAuthor = (a, b) => a.fromMe || b.fromMe
            ? !!a.fromMe === !!b.fromMe
            : !!a.participant && areJidsSameUser(a.participant, b.participant || undefined);
        const hasBundledParent = (parent) => {
            const candidates = parent?.id ? bundledById.get(parent.id) : undefined;
            if (!parent || !candidates)
                return false;
            // a parent that names its author must match it; an ID-only parent may use the only candidate
            if (parent.fromMe || parent.participant)
                return candidates.some(key => sameAuthor(key, parent));
            return candidates.length === 1;
        };
        const comments = (options.commentMessages || []).filter(msg => !!msg.key?.id &&
            !!msg.key.remoteJid &&
            jidNormalizedUser(msg.key.remoteJid) === jidNormalizedUser(groupJid) &&
            !isExpiredDisappearingMessage(msg, selectionNow) &&
            hasBundledParent(msg.commentMetadata?.commentParentKey));
        // like the other inputs, the theme must belong to this group
        const theme = options.themeMessage?.key?.remoteJid &&
            jidNormalizedUser(options.themeMessage.key.remoteJid) === jidNormalizedUser(groupJid) &&
            !isExpiredDisappearingMessage(options.themeMessage, selectionNow)
            ? options.themeMessage
            : undefined;
        const pollLists = buildPollAddOptionLists(selected, options.pollAddOptionMessages || [], selectionNow);
        // receivers stop decoding past this many records, so a larger bundle would import nothing
        const recordCount = selected.length +
            pins.length +
            comments.length +
            (theme ? 1 : 0) +
            pollLists.reduce((total, list) => total + 1 + list.messages.length, 0);
        if (recordCount > GROUP_HISTORY_MAX_RECORDS) {
            throw new Boom('group history bundle has too many records', { statusCode: 413 });
        }
        const encodedHistory = encodeGroupHistory({
            messages: selected.map(toGroupHistoryWebMessageInfo),
            ...(pins.length ? { outOfWindowPinnedMessages: pins.map(toGroupHistoryWebMessageInfo) } : {}),
            ...(comments.length ? { commentMessages: comments.map(toGroupHistoryWebMessageInfo) } : {}),
            ...(theme ? { themeMessage: toGroupHistoryWebMessageInfo(theme) } : {}),
            ...(pollLists.length ? { uncountedAssociatedMessageLists: pollLists } : {})
        });
        // receivers refuse bundles past these limits, so an oversized one is not uploaded at all
        if (encodedHistory.length > GROUP_HISTORY_MAX_INFLATED_BYTES) {
            throw new Boom('group history bundle is too large', { statusCode: 413 });
        }
        const plaintext = compressGroupHistory(encodedHistory);
        // AES-CBC padding adds up to 16 bytes and the MAC 10
        if (plaintext.length + 26 > GROUP_HISTORY_MAX_DOWNLOAD_BYTES) {
            throw new Boom('group history bundle is too large', { statusCode: 413 });
        }
        const { mediaKey, encFilePath, fileSha256, fileEncSha256 } = await encryptedStream(plaintext, 'group-history', {
            logger
        });
        let directPath;
        try {
            // a message whose timer ran out while the bundle was built must not be uploaded
            const uploadNow = unixTimestampSeconds();
            const bundledRecords = [
                ...selected,
                ...pins,
                ...comments,
                ...(theme ? [theme] : []),
                ...pollLists.flatMap(list => list.messages)
            ];
            if (bundledRecords.some(msg => isExpiredDisappearingMessage(msg, uploadNow))) {
                throw new Boom('a bundled message expired while the bundle was built', { statusCode: 409 });
            }
            const uploaded = await waUploadToServer(encFilePath, {
                mediaType: 'group-history',
                fileEncSha256B64: fileEncSha256.toString('base64'),
                timeoutMs: options.mediaUploadTimeoutMs
            });
            directPath = uploaded?.directPath;
        }
        finally {
            await unlink(encFilePath).catch(() => { });
        }
        // the bundle has no field for a full URL, so an upload without a direct path cannot be downloaded
        if (!directPath) {
            throw new Boom('group history upload returned no direct path', { statusCode: 502 });
        }
        const metadata = {
            historyReceivers,
            // the timestamp of the oldest bundled message
            oldestMessageTimestampInWindow: toNumber(selected[selected.length - 1].messageTimestamp),
            messageCount: selected.length
        };
        const userJid = authState.creds.me.id;
        const bundleSecret = randomBytes(32);
        const reportingNode = buildGroupHistoryReportingNode(generateGroupHistoryReportingTokens(encodedHistory, bundleSecret, jidNormalizedUser(authState.creds.me?.lid || userJid), groupJid));
        const bundle = generateWAMessageFromContent(groupJid, {
            messageHistoryBundle: {
                mimetype: GROUP_HISTORY_MIMETYPE,
                fileSha256,
                fileEncSha256,
                mediaKey,
                directPath,
                mediaKeyTimestamp: unixTimestampSeconds(),
                messageHistoryMetadata: metadata
            },
            messageContextInfo: { messageSecret: bundleSecret }
        }, { userJid });
        const sendNotice = options.sendNotice !== false;
        // WA Web sends the notice only after the server acked the bundle
        await relayMessage(groupJid, bundle.message, {
            messageId: bundle.key.id,
            groupDirectReceivers: historyReceivers,
            additionalNodes: reportingNode ? [reportingNode] : undefined,
            awaitServerAck: sendNotice
        });
        if (sendNotice) {
            bundle.status = proto.WebMessageInfo.Status.SERVER_ACK;
        }
        if (config.emitOwnEvents) {
            process.nextTick(() => emitOwnUpsert(bundle));
        }
        const result = { bundle, sharedMessageKeys: selected.map(msg => msg.key) };
        if (!sendNotice) {
            return result;
        }
        const notice = generateWAMessageFromContent(groupJid, { messageHistoryNotice: { messageHistoryMetadata: metadata } }, { userJid });
        try {
            // the notice is a sender-key group send, so it takes the group relay lock like any other
            await relayMessage(groupJid, notice.message, { messageId: notice.key.id });
        }
        catch (err) {
            // the bundle is already delivered; report the notice failure without losing the result
            logger.warn({ err, group: groupJid, bundle: bundle.key.id }, 'failed to send the group history notice');
            result.noticeError = err instanceof Error ? err : new Error(String(err));
            return result;
        }
        if (config.emitOwnEvents) {
            process.nextTick(() => emitOwnUpsert(notice));
        }
        result.notice = notice;
        return result;
    };
    const socket = {
        ...sock,
        userDevicesCache,
        devicesMutex,
        issuePrivacyTokens,
        assertSessions,
        relayMessage,
        sendGroupHistory,
        sendReceipt,
        sendReceipts,
        readMessages,
        refreshMediaConn,
        // Function (not getter) so the spread in chats.ts preserves the live closure binding.
        getMediaHost: () => mediaHost,
        waUploadToServer,
        fetchPrivacySettings,
        sendPeerDataOperationMessage,
        createParticipantNodes,
        getUSyncDevices,
        messageRetryManager,
        outboundResendCache,
        updateMemberLabel,
        removeMemberLabel,
        resetGroupSenderKey: async (jid) => {
            if (!isJidGroup(jid)) {
                throw new Boom('resetGroupSenderKey needs a group jid', { statusCode: 400 });
            }
            const stored = await authState.keys.get('sender-key-memory', [jid]);
            const summary = senderKeyResetSummary(stored, jid);
            await authState.keys.set({ 'sender-key-memory': { [jid]: null } });
            logger.info(summary, 'cleared sender key memory, the next send redistributes the key');
            return summary;
        },
        label: updateMemberLabel,
        sendHD,
        sendImgVid,
        sendStAudioMessage,
        setThemeGroup,
        setThemGroup: setThemeGroup,
        setTgemGroup: setThemeGroup,
        updateMediaMessage: async (message) => {
            const content = assertMediaContent(message.message);
            const mediaKey = content.mediaKey;
            const meId = authState.creds.me.id;
            const node = encryptMediaRetryRequest(message.key, mediaKey, meId);
            let error = undefined;
            await Promise.all([
                sendNode(node),
                waitForMsgMediaUpdate(async (update) => {
                    const result = update.find(c => c.key.id === message.key.id);
                    if (result) {
                        if (result.error) {
                            error = result.error;
                        }
                        else {
                            try {
                                const media = decryptMediaRetryData(result.media, mediaKey, result.key.id);
                                if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS) {
                                    const resultStr = proto.MediaRetryNotification.ResultType[media.result];
                                    throw new Boom(`Media re-upload failed by device (${resultStr})`, {
                                        data: media,
                                        statusCode: getStatusCodeForMediaRetry(media.result) || 404
                                    });
                                }
                                content.directPath = media.directPath;
                                content.url = getUrlFromDirectPath(content.directPath, mediaHost);
                                logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful');
                            }
                            catch (err) {
                                error = err;
                            }
                        }
                        return true;
                    }
                })
            ]);
            if (error) {
                throw error;
            }
            ev.emit('messages.update', [{ key: message.key, update: { message: message.message } }]);
            return message;
        },
        // Lia@Changes 30-01-26 --- Add support for modifying additionalNodes and additionalAttributes using "options" in sendMessage()
        sendMessage: async (jid, content, options = {}) => {
            const userJid = authState.creds.me.id;
            if (content?.hd && (content.image || content.video) && !Array.isArray(jid)) {
                return sendHD(jid, content, options);
            }
            if (content?.image && content?.video && !Array.isArray(jid)) {
                return sendImgVid(jid, content, options);
            }
            // Lia@Changes 13-03-26 --- Add status mentions!
            if (Array.isArray(jid)) {
                const { delayMs = 1500 } = options;
                const allUsers = new Set();
                const fullMsg = await generateWAMessage('status@broadcast', content, {
                    logger,
                    userJid,
                    upload: waUploadToServer,
                    mediaCache: config.mediaCache,
                    options: config.options,
                    ...options,
                    messageId: generateMessageIDV2(userJid)
                });
                for (const id of jid) {
                    if (isJidGroup(id)) {
                        try {
                            const groupData = (cachedGroupMetadata ? await cachedGroupMetadata(id) : null) || await groupMetadata(id);
                            for (const participant of groupData.participants) {
                                if (allUsers.has(participant.id))
                                    continue;
                                allUsers.add(participant.id);
                            }
                        }
                        catch (error) {
                            logger.error(`Error getting metadata group from ${id}: ${error}`);
                        }
                    }
                    else if (!allUsers.has(id)) {
                        allUsers.add(id);
                    }
                }
                await relayMessage('status@broadcast', fullMsg.message, {
                    messageId: fullMsg.key.id,
                    statusJidList: Array.from(allUsers),
                    additionalNodes: [
                        {
                            tag: 'meta',
                            attrs: {},
                            content: [
                                {
                                    tag: 'mentioned_users',
                                    attrs: {},
                                    content: jid.map(id => ({
                                        tag: 'to',
                                        attrs: { jid: id },
                                        content: undefined
                                    }))
                                }
                            ]
                        }
                    ]
                });
                if (config.emitOwnEvents) {
                    setImmediate(() => emitOwnUpsert(fullMsg));
                }
                for (const id of jid) {
                    const isGroup = isJidGroup(id);
                    const sendType = isGroup ? 'groupStatusMentionMessage' : 'statusMentionMessage';
                    const mentionMsg = generateWAMessageFromContent(id, {
                        messageContextInfo: {
                            messageSecret: randomBytes(32)
                        },
                        [sendType]: {
                            message: {
                                protocolMessage: {
                                    key: fullMsg.key,
                                    type: 25
                                }
                            }
                        }
                    }, {
                        userJid
                    });
                    await relayMessage(id, mentionMsg.message, {
                        additionalNodes: [
                            {
                                tag: 'meta',
                                attrs: isGroup ?
                                    { is_group_status_mention: 'true' } :
                                    { is_status_mention: 'true' },
                                content: undefined
                            }
                        ]
                    });
                    if (config.emitOwnEvents) {
                        process.nextTick(() => emitOwnUpsert(mentionMsg));
                    }
                    await delay(delayMs);
                }
                return fullMsg;
            }
            else if ('disappearingMessagesInChat' in content && isJidGroup(jid)) {
                const { disappearingMessagesInChat } = content;
                const value = typeof disappearingMessagesInChat === 'boolean'
                    ? disappearingMessagesInChat
                        ? WA_DEFAULT_EPHEMERAL
                        : 0
                    : disappearingMessagesInChat;
                await groupToggleEphemeral(jid, value);
            }
            else {
                // An image poll uploads one image per option before the parent is built: the
                // parent only carries each option's hash, and the hash covers the uploaded
                // media's fileSha256. The images follow as children once the parent has a key.
                let imagePollOptionMedia;
                let sendContent = content;
                if ('imagePoll' in content && content.imagePoll) {
                    const prepared = await prepareImagePollOptions(content.imagePoll, {
                        logger,
                        upload: waUploadToServer,
                        mediaCache: config.mediaCache,
                        options: config.options,
                        ...options,
                        jid
                    });
                    imagePollOptionMedia = prepared.optionMedia;
                    sendContent = { ...content, imagePoll: { ...content.imagePoll, options: prepared.options } };
                }
                const fullMsg = await generateWAMessage(jid, sendContent, {
                    logger,
                    userJid,
                    getUrlInfo: text => getUrlInfo(text, {
                        thumbnailWidth: linkPreviewImageThumbnailWidth,
                        fetchOpts: {
                            timeout: 3000,
                            ...(httpRequestOptions || {})
                        },
                        logger,
                        uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
                    }),
                    //TODO: CACHE
                    getProfilePicUrl: sock.profilePictureUrl,
                    getCallLink: sock.createCallLink,
                    upload: waUploadToServer,
                    mediaCache: config.mediaCache,
                    options: config.options,
                    ...options,
                    messageId: generateMessageIDV2(userJid)
                });
                const isNewsletter = isJidNewsletter(jid);
                const isEventMsg = 'event' in content && !!content.event;
                const isDeleteMsg = 'delete' in content && !!content.delete;
                const isEditMsg = 'edit' in content && !!content.edit;
                const isPinMsg = 'pin' in content && !!content.pin;
                const isKeepMsg = 'keep' in content && !!content.keep;
                const isPollMsg = ('poll' in content && !!content.poll) || !!imagePollOptionMedia;
                const isQuizMsg = 'poll' in content && !!content.poll?.pollType;
                const isAiMsg = 'ai' in content && !!content.ai;
                const isNeedBizAttrs = 'secureMetaServiceLabel' in content && !!content.secureMetaServiceLabel;
                // copies: these get .edit / meta / bot added below, which must not leak into the
                // caller's reused options object (stacked nodes, stray edit turning sends into deletes)
                const additionalAttributes = { ...options.additionalAttributes };
                const additionalNodes = [...(options.additionalNodes || [])];
                // required for delete
                if (isDeleteMsg || isKeepMsg) {
                    // if the chat is a group, and I am not the author, then delete the message as an admin
                    if (isJidGroup(content.delete?.remoteJid) && !content.delete?.fromMe) {
                        additionalAttributes.edit = '8';
                    }
                    else {
                        additionalAttributes.edit = '7';
                    }
                }
                else if (isEditMsg) {
                    additionalAttributes.edit = isNewsletter ? '3' : '1';
                }
                else if (isPinMsg) {
                    additionalAttributes.edit = '2';
                }
                else if (isPollMsg) {
                    if (!isNewsletter && isQuizMsg) {
                        throw new Boom('Quiz are only allowed for newsletter', { statusCode: 400 });
                    }
                    additionalNodes.push({
                        tag: 'meta',
                        attrs: {
                            // Lia@Note 08-02-26 --- Still a hypothesis regarding PollResult ༎ຶ⁠‿⁠༎ຶ
                            polltype: isQuizMsg ? 'quiz_creation' : 'creation',
                            contenttype: isPollMsg && isNewsletter ? 'text' : undefined
                        },
                        content: undefined
                    });
                }
                else if (isEventMsg) {
                    additionalNodes.push({
                        tag: 'meta',
                        attrs: {
                            event_type: 'creation'
                        },
                        content: undefined
                    });
                }
                // Lia@Changes 30-01-26 --- Add support for AI label in message when "ai" is true, but works only in private chat
                else if (isAiMsg) {
                    if (!(isPnUser(jid) || isLidUser(jid))) {
                        throw new Boom('AI icon on message are only allowed in private chat', { statusCode: 400 });
                    }
                    if ('messageContextInfo' in fullMsg.message && !!fullMsg.message.messageContextInfo) {
                        fullMsg.message.messageContextInfo.supportPayload = BIZ_BOT_SUPPORT_PAYLOAD;
                    }
                    ;
                    additionalNodes.push({
                        tag: 'bot',
                        attrs: {
                            biz_bot: '1'
                        },
                        content: undefined
                    });
                }
                const relayOpts = {
                    messageId: fullMsg.key.id,
                    useCachedGroupMetadata: options.useCachedGroupMetadata,
                    addBizAttributes: isNeedBizAttrs,
                    statusJidList: options.statusJidList,
                    statusPrivacy: options.statusPrivacy,
                    additionalAttributes,
                    additionalNodes
                };
                // children (poll option images, album items) must honour `exclusive` too
                const relay = (message, opts) => options.exclusive
                    ? relayExclusive(jid, message, options, opts)
                    : relayMessage(jid, message, opts);
                await relay(fullMsg.message, relayOpts);
                if (config.emitOwnEvents) {
                    setImmediate(() => emitOwnUpsert(fullMsg));
                }
                // The option images follow the parent, each pointing back at it. Same shape as
                // the album loop below, with MEDIA_POLL instead of MEDIA_ALBUM.
                if (imagePollOptionMedia?.length) {
                    for (const media of imagePollOptionMedia) {
                        const optionMsg = generateWAMessageFromContent(jid, {
                            pollCreationOptionImageMessage: { message: media },
                            messageContextInfo: {
                                messageAssociation: {
                                    parentMessageKey: fullMsg.key,
                                    associationType: AssociationType.MEDIA_POLL
                                }
                            }
                        }, {
                            userJid,
                            messageId: generateMessageIDV2(userJid)
                        });
                        await relay(optionMsg.message, {
                            messageId: optionMsg.key.id,
                            useCachedGroupMetadata: options.useCachedGroupMetadata,
                            additionalAttributes,
                            additionalNodes: []
                        });
                        if (config.emitOwnEvents) {
                            process.nextTick(() => emitOwnUpsert(optionMsg));
                        }
                    }
                }
                // Lia@Changes 31-01-26 --- Add support for album messages
                // Lia@Note 06-02-26 --- Refactored to reduce high RSS usage (⁠╥⁠﹏⁠╥⁠)
                if ('album' in content) {
                    const { delayMs = 1500 } = options;
                    for (const albumMedia of content.album) {
                        const albumMsg = await generateWAMessage(jid, albumMedia, {
                            logger,
                            userJid,
                            upload: waUploadToServer,
                            mediaCache: config.mediaCache,
                            options: config.options,
                            ...options,
                            messageId: generateMessageIDV2(userJid)
                        });
                        if (!hasValidAlbumMedia(normalizeMessageContent(albumMsg.message))) {
                            throw new Boom('Invalid message type for album', { statusCode: 400 });
                        }
                        albumMsg.message.messageContextInfo ||= {};
                        albumMsg.message.messageContextInfo.messageAssociation = {
                            parentMessageKey: fullMsg.key,
                            associationType: AssociationType.MEDIA_ALBUM
                        };
                        await relay(albumMsg.message, {
                            messageId: albumMsg.key.id,
                            useCachedGroupMetadata: options.useCachedGroupMetadata,
                            addBizAttributes: isNeedBizAttrs,
                            statusJidList: options.statusJidList,
                            statusPrivacy: options.statusPrivacy,
                            additionalAttributes,
                            additionalNodes
                        });
                        if (config.emitOwnEvents) {
                            process.nextTick(() => emitOwnUpsert(albumMsg));
                        }
                        await delay(delayMs);
                    }
                }
                return fullMsg;
            }
        },
        // Lia@Changes 08-09-26 --- Add "groupStatus" socket method to post a status/story into a group
        // Lia@Note 08-09-26 --- Content: { text, background|color } | { media, caption, background } | { image|video|audio, caption }
        groupStatus: async (jid, content = {}, options = {}) => {
            const { background, color, media, caption, ...rest } = content;
            const sendOptions = { ...options };
            if (background) {
                sendOptions.backgroundColor = background;
            }
            if (color) {
                sendOptions.textColorArgb = color;
            }
            if (media && !rest.image && !rest.video && !rest.audio && !rest.sticker) {
                const mediaType = getMediaTypeForGroupStatus(media);
                if (!mediaType) {
                    throw new Boom('Invalid media type for group status, expected image, video or audio', { statusCode: 400 });
                }
                rest[mediaType] = typeof media === 'string' ? { url: media } : media;
                if (mediaType === 'audio' && rest.ptt === undefined) {
                    rest.ptt = true;
                }
            }
            if (caption !== undefined && (rest.image || rest.video || rest.audio)) {
                rest.caption = caption;
            }
            return socket.sendMessage(jid, { ...rest, groupStatus: true }, sendOptions);
        }
    };
    return socket;
};
//# sourceMappingURL=messages-send.js.map
