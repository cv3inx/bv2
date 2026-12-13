import NodeCache from '@cacheable/node-cache';
import { Boom } from '@hapi/boom';
import { proto } from '../../WAProto/index.js';
import { DEFAULT_CACHE_TTLS, HISTORY_SYNC_PAUSED_TIMEOUT_MS, PROCESSABLE_HISTORY_TYPES } from '../Defaults/index.js';
import { ALL_WA_PATCH_NAMES, QueryIds, SPAM_FLOWS, XWAPaths } from '../Types/index.js';
import { SyncState } from '../Types/State.js';
import { chatModificationToAppPatch, decodePatches, decodeSyncdSnapshot, encodeSyncdPatch, ensureLTHashStateVersion, extractSyncdPatches, generateProfilePicture, getHistoryMsg, isAppStateSyncIrrecoverable, isMissingKeyError, MAX_SYNC_ATTEMPTS, MessageSecretStore, newLTHashState, processSyncAction } from '../Utils/index.js';
import { makeMutex } from '../Utils/make-mutex.js';
import { isUsernamePin, stripUsernamePrefix, validateUsername } from '../Utils/username.js';
import { executeWMexQuery as genericExecuteWMexQuery } from './mex.js';
import processMessage from '../Utils/process-message.js';
import { buildTcTokenFromJid } from '../Utils/tc-token-utils.js';
import { getBinaryNodeChild, getBinaryNodeChildren, isHostedLidUser, isHostedPnUser, isJidGroup, isLidUser, isPnUser, jidDecode, jidNormalizedUser, reduceBinaryNodeToDictionary, S_WHATSAPP_NET } from '../WABinary/index.js';
import { USyncQuery, USyncUser } from '../WAUSync/index.js';
import { makeSocket } from './socket.js';
import { buildContactDiscoveryInput, buildContactsDeltaSyncInput, buildGroupEmailInviteRemindInput, buildGroupEmailInvitesCreateInput, buildGroupEmailInvitesQueryInput, buildMembershipApprovalRequestsVariables, buildMembershipFormVariables, parseOrgMemberPnLidChange } from './mex-jobs.js';
import { buildSharableEventCreateInput, buildSharableEventGetInput, buildSharableEventIdInput, buildSharableEventInvitationsInput, buildSharableEventInviteLinkInput, buildSharableEventListInput, buildSharableEventPlaceSearchInput, buildSharableEventReconcileInput, buildSharableEventRsvpInput, buildSharableEventUpdateInput } from './sharable-events.js';
export const buildProfilePictureQueryContent = (type, tcTokenContent) => {
    const picture = { tag: 'picture', attrs: { type, query: 'url' } };
    if (tcTokenContent?.length) {
        picture.content = tcTokenContent;
    }
    return [picture];
};
/**
 * Builds the `spam_list` node a report sends: which chat, which UI flow started it and,
 * optionally, who/what it was reported alongside.
 */
export const buildSpamListNode = (jid, options = {}) => {
    if (typeof jid !== 'string' || !jid.includes('@')) {
        throw new Boom(`${JSON.stringify(jid)} is not a jid to report`, { statusCode: 400, data: { jid } });
    }
    const flow = options.flow ?? SPAM_FLOWS.OverflowMenuReport;
    if (typeof flow !== 'string' || !flow.length) {
        throw new Boom('spam flow must be a non-empty string, see SPAM_FLOWS', { statusCode: 400, data: { flow } });
    }
    const attrs = {
        jid: isJidGroup(jid) ? jid : jidNormalizedUser(jid),
        spam_flow: flow
    };
    if (options.source) {
        attrs.source = jidNormalizedUser(options.source);
    }
    if (options.subject) {
        attrs.subject = options.subject;
    }
    if (typeof options.isKnownChat === 'boolean') {
        attrs.is_known_chat = options.isKnownChat ? 'true' : 'false';
    }
    return { tag: 'spam_list', attrs };
};
/** Turns the server's reply to a spam report into a result, or throws with its reason. */
export const readSpamReportResult = (sent, result) => {
    const error = getBinaryNodeChild(result, 'error');
    if (error) {
        throw new Boom('reportSpam was rejected by the server', {
            statusCode: Number(error.attrs?.code) || 400,
            data: { jid: sent.attrs.jid, flow: sent.attrs.spam_flow, text: error.attrs?.text }
        });
    }
    return {
        jid: sent.attrs.jid,
        flow: sent.attrs.spam_flow,
        reported: true,
        node: result
    };
};
export const makeChatsSocket = (config) => {
    const { logger, markOnlineOnConnect, fireInitQueries, appStateMacVerification, shouldIgnoreJid, shouldSyncHistoryMessage, getMessage } = config;
    const sock = makeSocket(config);
    const { ev, ws, authState, generateMessageTag, sendNode, query, signalRepository, onUnexpectedError, sendUnifiedSession, registerSocketEndHandler } = sock;
    const messageSecretStore = new MessageSecretStore(authState.keys, () => authState.creds.me?.id, logger, signalRepository.lidMapping);
    registerSocketEndHandler(() => messageSecretStore.close());
    const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
    let privacySettings;
    /** Server-assigned AB props for protocol behavior. */
    const serverProps = {
        /** AB prop 10518: gate tctoken on 1:1 messages. Default true (safe: avoids 463). */
        privacyTokenOn1to1: true,
        /** AB prop 9666: gate tctoken on profile picture IQs. WA Web default: true. */
        profilePicPrivacyToken: true,
        /** AB prop 14303: issue tctokens to LID instead of PN. WA Web default: false. */
        lidTrustedTokenIssueToLid: false
    };
    /** Last AB props dictionary received from the server, used by getServerProps. */
    let lastServerProps = {};
    let syncState = SyncState.Connecting;
    /** this mutex ensures that messages are processed in order */
    const messageMutex = makeMutex();
    /** this mutex ensures that receipts are processed in order */
    const receiptMutex = makeMutex();
    /** this mutex ensures that app state patches are processed in order */
    const appStatePatchMutex = makeMutex();
    /** this mutex ensures that notifications are processed in order */
    const notificationMutex = makeMutex();
    // Timeout for AwaitingInitialSync state
    let awaitingSyncTimeout;
    // In-memory history sync completion tracking (resets on reconnection)
    const historySyncStatus = {
        initialBootstrapComplete: false,
        recentSyncComplete: false
    };
    let historySyncPausedTimeout;
    // Collections blocked on missing app state sync keys (mirrors WA Web's "Blocked" state).
    // When a key arrives via APP_STATE_SYNC_KEY_SHARE, these are re-synced.
    const blockedCollections = new Set();
    const placeholderResendCache = config.placeholderResendCache ||
        new NodeCache({
            stdTTL: DEFAULT_CACHE_TTLS.MSG_RETRY, // 1 hour
            useClones: false
        });
    /** helper function to fetch the given app state sync key */
    const getAppStateSyncKey = async (keyId) => {
        const { [keyId]: key } = await authState.keys.get('app-state-sync-key', [keyId]);
        return key;
    };
    const fetchPrivacySettings = async (force = false) => {
        if (!privacySettings || force) {
            const { content } = await query({
                tag: 'iq',
                attrs: {
                    xmlns: 'privacy',
                    to: S_WHATSAPP_NET,
                    type: 'get'
                },
                content: [{ tag: 'privacy', attrs: {} }]
            });
            privacySettings = reduceBinaryNodeToDictionary(content?.[0], 'category');
        }
        return privacySettings;
    };
    /** helper function to run a privacy IQ query */
    const privacyQuery = async (name, value) => {
        await query({
            tag: 'iq',
            attrs: {
                xmlns: 'privacy',
                to: S_WHATSAPP_NET,
                type: 'set'
            },
            content: [
                {
                    tag: 'privacy',
                    attrs: {},
                    content: [
                        {
                            tag: 'category',
                            attrs: { name, value }
                        }
                    ]
                }
            ]
        });
    };
    const updateMessagesPrivacy = async (value) => {
        await privacyQuery('messages', value);
    };
    const updateCallPrivacy = async (value) => {
        await privacyQuery('calladd', value);
    };
    const updateLastSeenPrivacy = async (value) => {
        await privacyQuery('last', value);
    };
    const updateOnlinePrivacy = async (value) => {
        await privacyQuery('online', value);
    };
    const updateProfilePicturePrivacy = async (value) => {
        await privacyQuery('profile', value);
    };
    const updateStatusPrivacy = async (value) => {
        await privacyQuery('status', value);
    };
    const updateReadReceiptsPrivacy = async (value) => {
        await privacyQuery('readreceipts', value);
    };
    const updateGroupsAddPrivacy = async (value) => {
        await privacyQuery('groupadd', value);
    };
    const updateDefaultDisappearingMode = async (duration) => {
        await query({
            tag: 'iq',
            attrs: {
                xmlns: 'disappearing_mode',
                to: S_WHATSAPP_NET,
                type: 'set'
            },
            content: [
                {
                    tag: 'disappearing_mode',
                    attrs: {
                        duration: duration.toString()
                    }
                }
            ]
        });
    };
    const getBotListV2 = async () => {
        const resp = await query({
            tag: 'iq',
            attrs: {
                xmlns: 'bot',
                to: S_WHATSAPP_NET,
                type: 'get'
            },
            content: [
                {
                    tag: 'bot',
                    attrs: {
                        v: '2'
                    }
                }
            ]
        });
        const botNode = getBinaryNodeChild(resp, 'bot');
        const botList = [];
        for (const section of getBinaryNodeChildren(botNode, 'section')) {
            if (section.attrs.type === 'all') {
                for (const bot of getBinaryNodeChildren(section, 'bot')) {
                    botList.push({
                        jid: bot.attrs.jid,
                        personaId: bot.attrs['persona_id']
                    });
                }
            }
        }
        return botList;
    };
    const fetchStatus = async (...jids) => {
        const usyncQuery = new USyncQuery().withStatusProtocol();
        for (const jid of jids) {
            usyncQuery.withUser(new USyncUser().withId(jid));
        }
        const result = await sock.executeUSyncQuery(usyncQuery);
        if (result) {
            return result.list;
        }
    };
    const fetchDisappearingDuration = async (...jids) => {
        const usyncQuery = new USyncQuery().withDisappearingModeProtocol();
        for (const jid of jids) {
            usyncQuery.withUser(new USyncUser().withId(jid));
        }
        const result = await sock.executeUSyncQuery(usyncQuery);
        if (result) {
            return result.list;
        }
    };
    // Lia@Note 06-02-26 --- Quick helper only. This function exists solely for faster lookup with caching.
    const findUserId = async (pnLid) => {
        const normalizedJid = jidNormalizedUser(pnLid);
        const userId = {
            lid: undefined,
            phoneNumber: undefined
        };
        if (isPnUser(normalizedJid) || isHostedPnUser(normalizedJid)) {
            userId.phoneNumber = normalizedJid;
            userId.lid = jidNormalizedUser((await signalRepository.lidMapping.getLIDsForPNs([normalizedJid]))?.[0]?.lid);
        }
        else if (isLidUser(normalizedJid) || isHostedLidUser(normalizedJid)) {
            userId.lid = normalizedJid;
            userId.phoneNumber = jidNormalizedUser((await signalRepository.lidMapping.getPNsForLIDs([normalizedJid]))?.[0]?.pn);
        }
        else {
            throw new Boom('Invalid id input to find user ids', { statusCode: 400 });
        }
        return userId;
    };
    /** update the profile picture for yourself or a group */
    const updateProfilePicture = async (jid, content, dimensions) => {
        let targetJid;
        if (!jid) {
            throw new Boom('Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update');
        }
        if (jidNormalizedUser(jid) !== jidNormalizedUser(authState.creds.me.id)) {
            targetJid = jidNormalizedUser(jid); // in case it is someone other than us
        }
        else {
            targetJid = undefined;
        }
        const { img } = await generateProfilePicture(content, dimensions);
        await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'w:profile:picture',
                ...(targetJid ? { target: targetJid } : {})
            },
            content: [
                {
                    tag: 'picture',
                    attrs: { type: 'image' },
                    content: img
                }
            ]
        });
    };
    /** remove the profile picture for yourself or a group */
    const removeProfilePicture = async (jid) => {
        let targetJid;
        if (!jid) {
            throw new Boom('Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update');
        }
        if (jidNormalizedUser(jid) !== jidNormalizedUser(authState.creds.me.id)) {
            targetJid = jidNormalizedUser(jid); // in case it is someone other than us
        }
        else {
            targetJid = undefined;
        }
        await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'w:profile:picture',
                ...(targetJid ? { target: targetJid } : {})
            }
        });
    };
    /** update the profile status for yourself */
    const updateProfileStatus = async (status) => {
        await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'status'
            },
            content: [
                {
                    tag: 'status',
                    attrs: {},
                    content: Buffer.from(status, 'utf-8')
                }
            ]
        });
    };
    const updateProfileName = async (name) => {
        await chatModify({ pushNameSetting: name }, '');
    };
    const fetchBlocklist = async () => {
        const result = await query({
            tag: 'iq',
            attrs: {
                xmlns: 'blocklist',
                to: S_WHATSAPP_NET,
                type: 'get'
            }
        });
        const listNode = getBinaryNodeChild(result, 'list');
        return getBinaryNodeChildren(listNode, 'item').map(n => n.attrs.jid);
    };
    const updateBlockStatus = async (jid, action) => {
        const normalizedJid = jidNormalizedUser(jid);
        let lid;
        let pn_jid;
        if (isLidUser(normalizedJid) || isHostedLidUser(normalizedJid)) {
            lid = normalizedJid;
            if (action === 'block') {
                const pn = (await findUserId(normalizedJid)).phoneNumber;
                if (!pn) {
                    throw new Boom(`Unable to resolve PN JID for LID: ${jid}`, { statusCode: 400 });
                }
                pn_jid = jidNormalizedUser(pn);
            }
        }
        else if (isPnUser(normalizedJid) || isHostedPnUser(normalizedJid)) {
            const mapped = (await findUserId(normalizedJid)).lid;
            if (!mapped) {
                throw new Boom(`Unable to resolve LID for PN JID: ${jid}`, { statusCode: 400 });
            }
            lid = mapped;
            if (action === 'block') {
                pn_jid = jidNormalizedUser(normalizedJid);
            }
        }
        else {
            throw new Boom(`Invalid jid: ${jid}`, { statusCode: 400 });
        }
        const itemAttrs = {
            action,
            jid: lid
        };
        if (action === 'block') {
            if (!pn_jid) {
                throw new Boom(`pn_jid required for block: ${jid}`, { statusCode: 400 });
            }
            itemAttrs.pn_jid = pn_jid;
        }
        await query({
            tag: 'iq',
            attrs: {
                xmlns: 'blocklist',
                to: S_WHATSAPP_NET,
                type: 'set'
            },
            content: [
                {
                    tag: 'item',
                    attrs: itemAttrs
                }
            ]
        });
    };
    const getBusinessProfile = async (jid) => {
        const results = await query({
            tag: 'iq',
            attrs: {
                to: 's.whatsapp.net',
                xmlns: 'w:biz',
                type: 'get'
            },
            content: [
                {
                    tag: 'business_profile',
                    attrs: { v: '244' },
                    content: [
                        {
                            tag: 'profile',
                            attrs: { jid }
                        }
                    ]
                }
            ]
        });
        const profileNode = getBinaryNodeChild(results, 'business_profile');
        const profiles = getBinaryNodeChild(profileNode, 'profile');
        if (profiles) {
            const address = getBinaryNodeChild(profiles, 'address');
            const description = getBinaryNodeChild(profiles, 'description');
            const websites = getBinaryNodeChildren(profiles, 'website');
            const email = getBinaryNodeChild(profiles, 'email');
            const category = getBinaryNodeChild(getBinaryNodeChild(profiles, 'categories'), 'category');
            const businessHours = getBinaryNodeChild(profiles, 'business_hours');
            const businessHoursConfig = businessHours
                ? getBinaryNodeChildren(businessHours, 'business_hours_config')
                : undefined;
            const websiteList = websites.map(node => node?.content?.toString()).filter(Boolean);
            return {
                wid: profiles.attrs?.jid,
                address: address?.content?.toString(),
                description: description?.content?.toString() || '',
                website: websiteList,
                email: email?.content?.toString(),
                category: category?.content?.toString(),
                business_hours: {
                    timezone: businessHours?.attrs?.timezone,
                    business_config: businessHoursConfig?.map(({ attrs }) => attrs)
                }
            };
        }
    };
    const cleanDirtyBits = async (type, fromTimestamp) => {
        logger.info({ fromTimestamp }, 'clean dirty bits ' + type);
        await sendNode({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'urn:xmpp:whatsapp:dirty',
                id: generateMessageTag()
            },
            content: [
                {
                    tag: 'clean',
                    attrs: {
                        type,
                        ...(fromTimestamp ? { timestamp: fromTimestamp.toString() } : null)
                    }
                }
            ]
        });
    };
    const newAppStateChunkHandler = (isInitialSync) => {
        return {
            onMutation(mutation) {
                processSyncAction(mutation, ev, authState.creds.me, isInitialSync ? { accountSettings: authState.creds.accountSettings } : undefined, logger);
            }
        };
    };
    const resyncAppState = ev.createBufferedFunction(async (collections, isInitialSync) => {
        const appStateSyncKeyCache = new Map();
        const getCachedAppStateSyncKey = async (keyId) => {
            if (appStateSyncKeyCache.has(keyId)) {
                return appStateSyncKeyCache.get(keyId) ?? undefined;
            }
            const key = await getAppStateSyncKey(keyId);
            appStateSyncKeyCache.set(keyId, key ?? null);
            return key;
        };
        // we use this to determine which events to fire
        // otherwise when we resync from scratch -- all notifications will fire
        const initialVersionMap = {};
        const globalMutationMap = {};
        await authState.keys.transaction(async () => {
            const collectionsToHandle = new Set(collections);
            // in case something goes wrong -- ensure we don't enter a loop that cannot be exited from
            const attemptsMap = {};
            // collections that failed and need a full snapshot on retry
            // mirrors WA Web's ErrorFatal -> force snapshot behavior
            const forceSnapshotCollections = new Set();
            // keep executing till all collections are done
            // sometimes a single patch request will not return all the patches (God knows why)
            // so we fetch till they're all done (this is determined by the "has_more_patches" flag)
            while (collectionsToHandle.size) {
                const states = {};
                const nodes = [];
                for (const name of collectionsToHandle) {
                    const result = await authState.keys.get('app-state-sync-version', [name]);
                    let state = result[name];
                    if (state) {
                        state = ensureLTHashStateVersion(state);
                        if (typeof initialVersionMap[name] === 'undefined') {
                            initialVersionMap[name] = state.version;
                        }
                    }
                    else {
                        state = newLTHashState();
                    }
                    states[name] = state;
                    const shouldForceSnapshot = forceSnapshotCollections.has(name);
                    if (shouldForceSnapshot) {
                        forceSnapshotCollections.delete(name);
                    }
                    logger.info(`resyncing ${name} from v${state.version}${shouldForceSnapshot ? ' (forcing snapshot)' : ''}`);
                    nodes.push({
                        tag: 'collection',
                        attrs: {
                            name,
                            version: state.version.toString(),
                            // return snapshot if syncing from scratch or forcing after a failed attempt
                            return_snapshot: (shouldForceSnapshot || !state.version).toString()
                        }
                    });
                }
                const result = await query({
                    tag: 'iq',
                    attrs: {
                        to: S_WHATSAPP_NET,
                        xmlns: 'w:sync:app:state',
                        type: 'set'
                    },
                    content: [
                        {
                            tag: 'sync',
                            attrs: {},
                            content: nodes
                        }
                    ]
                });
                // extract from binary node
                const decoded = await extractSyncdPatches(result, config?.options);
                for (const key in decoded) {
                    const name = key;
                    const { patches, hasMorePatches, snapshot } = decoded[name];
                    try {
                        if (snapshot) {
                            const { state: newState, mutationMap } = await decodeSyncdSnapshot(name, snapshot, getCachedAppStateSyncKey, initialVersionMap[name], appStateMacVerification.snapshot, logger);
                            states[name] = newState;
                            Object.assign(globalMutationMap, mutationMap);
                            logger.info(`restored state of ${name} from snapshot to v${newState.version} with mutations`);
                            await authState.keys.set({ 'app-state-sync-version': { [name]: newState } });
                            for (const mutation of Object.values(mutationMap)) {
                                void messageSecretStore.applySyncAction(mutation);
                            }
                        }
                        // only process if there are syncd patches
                        if (patches.length) {
                            const { state: newState, mutationMap } = await decodePatches(name, patches, states[name], getCachedAppStateSyncKey, config.options, initialVersionMap[name], logger, appStateMacVerification.patch);
                            await authState.keys.set({ 'app-state-sync-version': { [name]: newState } });
                            logger.info(`synced ${name} to v${newState.version}`);
                            initialVersionMap[name] = newState.version;
                            Object.assign(globalMutationMap, mutationMap);
                            for (const mutation of Object.values(mutationMap)) {
                                void messageSecretStore.applySyncAction(mutation);
                            }
                        }
                        if (hasMorePatches) {
                            logger.info(`${name} has more patches...`);
                        }
                        else {
                            // collection is done with sync
                            collectionsToHandle.delete(name);
                        }
                    }
                    catch (error) {
                        attemptsMap[name] = (attemptsMap[name] || 0) + 1;
                        const logData = {
                            name,
                            attempt: attemptsMap[name],
                            version: states[name].version,
                            statusCode: error.output?.statusCode,
                            errorType: error.name,
                            error: error.stack
                        };
                        if (isMissingKeyError(error) && attemptsMap[name] >= MAX_SYNC_ATTEMPTS) {
                            // WA Web treats missing keys as "Blocked" — park the collection
                            // until the key arrives via APP_STATE_SYNC_KEY_SHARE.
                            logger.warn(logData, `${name} blocked on missing key from v${states[name].version}, parking after ${attemptsMap[name]} attempts`);
                            blockedCollections.add(name);
                            collectionsToHandle.delete(name);
                        }
                        else if (isMissingKeyError(error)) {
                            // Retry with a snapshot which may use a different key.
                            logger.info(logData, `${name} blocked on missing key from v${states[name].version}, retrying with snapshot`);
                            forceSnapshotCollections.add(name);
                        }
                        else if (isAppStateSyncIrrecoverable(error, attemptsMap[name])) {
                            logger.warn(logData, `failed to sync ${name} from v${states[name].version}, giving up`);
                            collectionsToHandle.delete(name);
                        }
                        else {
                            logger.info(logData, `failed to sync ${name} from v${states[name].version}, forcing snapshot retry`);
                            // force a full snapshot on retry to recover from
                            // corrupted local state (e.g. LTHash MAC mismatch)
                            forceSnapshotCollections.add(name);
                        }
                    }
                }
            }
        }, authState?.creds?.me?.id || 'resync-app-state');
        const { onMutation } = newAppStateChunkHandler(isInitialSync);
        for (const key in globalMutationMap) {
            onMutation(globalMutationMap[key]);
        }
    });
    /**
     * fetch the profile picture of a user/group
     * type = "preview" for a low res picture
     * type = "image for the high res picture"
     */
    const profilePictureUrl = async (jid, type = 'image', timeoutMs = 5000, shouldIncludeTcToken = true) => {
        // WA Web only includes tctoken for user JIDs (not groups/newsletters)
        // and never for own profile pic (Chat model for self has no tcToken).
        // Including tctoken for own JID causes the server to never respond.
        const normalizedJid = jidNormalizedUser(jid);
        const isUserJid = isPnUser(normalizedJid) || isLidUser(normalizedJid);
        const me = authState.creds.me;
        const isSelf = me && (normalizedJid === jidNormalizedUser(me.id) || (me.lid && normalizedJid === jidNormalizedUser(me.lid)));
        let tcTokenContent;
        if (shouldIncludeTcToken && serverProps.profilePicPrivacyToken && isUserJid && !isSelf) {
            tcTokenContent = await buildTcTokenFromJid({
                authState,
                jid: normalizedJid,
                getLIDForPN
            });
        }
        jid = jidNormalizedUser(jid);
        const result = await query({
            tag: 'iq',
            attrs: {
                target: jid,
                to: S_WHATSAPP_NET,
                type: 'get',
                xmlns: 'w:profile:picture'
            },
            content: buildProfilePictureQueryContent(type, tcTokenContent)
        }, timeoutMs);
        const child = getBinaryNodeChild(result, 'picture');
        return child?.attrs?.url;
    };
    const createCallLink = async (type, event, timeoutMs) => {
        const result = await query({
            tag: 'call',
            attrs: {
                id: generateMessageTag(),
                to: '@call'
            },
            content: [
                {
                    tag: 'link_create',
                    attrs: { media: type },
                    content: event ? [{ tag: 'event', attrs: { start_time: String(event.startTime) } }] : undefined
                }
            ]
        }, timeoutMs);
        const child = getBinaryNodeChild(result, 'link_create');
        return child?.attrs?.token;
    };
    const sendPresenceUpdate = async (type, toJid) => {
        const me = authState.creds.me;
        // `me` is absent until pairing completes, and a presence update is one of the first things a
        // host sends on connect. Reading me.name off undefined throws a TypeError out of an async
        // path most callers do not await, which is an unhandled rejection and a dead process.
        if (!me) {
            logger.warn({ type }, 'not authenticated yet, ignoring presence update request...');
            return;
        }
        const isAvailableType = type === 'available';
        if (isAvailableType || type === 'unavailable') {
            if (!me.name) {
                logger.warn('no name present, ignoring presence update request...');
                return;
            }
            ev.emit('connection.update', { isOnline: isAvailableType });
            if (isAvailableType) {
                void sendUnifiedSession();
            }
            await sendNode({
                tag: 'presence',
                attrs: {
                    name: me.name.replace(/@/g, ''),
                    type
                }
            });
        }
        else {
            // Every chatstate type needs a target. jidDecode returns undefined for a missing or
            // malformed jid, and destructuring that throws - so a caller that forgot the second
            // argument gets a clear refusal instead of a crash on a shared host.
            if (!toJid) {
                logger.warn({ type }, 'no jid given for chatstate presence update, ignoring...');
                return;
            }
            const decoded = jidDecode(toJid);
            if (!decoded) {
                logger.warn({ type, toJid }, 'could not decode jid for chatstate presence update, ignoring...');
                return;
            }
            const { server } = decoded;
            const isLid = server === 'lid';
            await sendNode({
                tag: 'chatstate',
                attrs: {
                    from: isLid ? me.lid : me.id,
                    to: toJid
                },
                content: [
                    {
                        tag: type === 'recording' ? 'composing' : type,
                        attrs: type === 'recording' ? { media: 'audio' } : {}
                    }
                ]
            });
        }
    };
    /**
     * @param toJid the jid to subscribe to
     * @param tcToken token for subscription, use if present
     */
    const presenceSubscribe = async (toJid) => {
        // Only include tctoken for user JIDs — groups/newsletters don't use tctokens
        const normalizedToJid = jidNormalizedUser(toJid);
        const isUserJid = isPnUser(normalizedToJid) || isLidUser(normalizedToJid);
        const tcTokenContent = isUserJid
            ? await buildTcTokenFromJid({ authState, jid: normalizedToJid, getLIDForPN })
            : undefined;
        return sendNode({
            tag: 'presence',
            attrs: {
                to: toJid,
                id: generateMessageTag(),
                type: 'subscribe'
            },
            content: tcTokenContent
        });
    };
    const handlePresenceUpdate = ({ tag, attrs, content }) => {
        let presence;
        const jid = attrs.from;
        const participant = attrs.participant || attrs.from;
        if (shouldIgnoreJid(jid) && jid !== S_WHATSAPP_NET) {
            return;
        }
        if (tag === 'presence') {
            presence = {
                lastKnownPresence: attrs.type === 'unavailable' ? 'unavailable' : 'available',
                lastSeen: attrs.last && attrs.last !== 'deny' ? +attrs.last : undefined,
                groupOnlineCount: attrs.count ? +attrs.count : undefined
            };
        }
        else if (Array.isArray(content)) {
            const [firstChild] = content;
            let type = firstChild.tag;
            if (type === 'paused') {
                type = 'available';
            }
            if (firstChild.attrs?.media === 'audio') {
                type = 'recording';
            }
            presence = { lastKnownPresence: type };
        }
        else {
            logger.error({ tag, attrs, content }, 'recv invalid presence node');
        }
        if (presence) {
            ev.emit('presence.update', { id: jid, presences: { [participant]: presence } });
        }
    };
    const appPatch = async (patchCreate) => {
        const name = patchCreate.type;
        const myAppStateKeyId = authState.creds.myAppStateKeyId;
        if (!myAppStateKeyId) {
            throw new Boom('App state key not present!', { statusCode: 400 });
        }
        let initial;
        let encodeResult;
        await appStatePatchMutex.mutex(async () => {
            await authState.keys.transaction(async () => {
                logger.debug({ patch: patchCreate }, 'applying app patch');
                await resyncAppState([name], false);
                const { [name]: currentSyncVersion } = await authState.keys.get('app-state-sync-version', [name]);
                initial = currentSyncVersion ? ensureLTHashStateVersion(currentSyncVersion) : newLTHashState();
                encodeResult = await encodeSyncdPatch(patchCreate, myAppStateKeyId, initial, getAppStateSyncKey);
                const { patch, state } = encodeResult;
                const node = {
                    tag: 'iq',
                    attrs: {
                        to: S_WHATSAPP_NET,
                        type: 'set',
                        xmlns: 'w:sync:app:state'
                    },
                    content: [
                        {
                            tag: 'sync',
                            attrs: {},
                            content: [
                                {
                                    tag: 'collection',
                                    attrs: {
                                        name,
                                        version: (state.version - 1).toString(),
                                        return_snapshot: 'false'
                                    },
                                    content: [
                                        {
                                            tag: 'patch',
                                            attrs: {},
                                            content: proto.SyncdPatch.encode(patch).finish()
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                };
                await query(node);
                await authState.keys.set({ 'app-state-sync-version': { [name]: state } });
            }, authState?.creds?.me?.id || 'app-patch');
        });
        if (config.emitOwnEvents) {
            const { onMutation } = newAppStateChunkHandler(false);
            const { mutationMap } = await decodePatches(name, [{ ...encodeResult.patch, version: { version: encodeResult.state.version } }], initial, getAppStateSyncKey, config.options, undefined, logger);
            for (const key in mutationMap) {
                onMutation(mutationMap[key]);
                void messageSecretStore.applySyncAction(mutationMap[key]);
            }
        }
    };
    /** fetch AB props */
    const fetchProps = async () => {
        const resultNode = await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                xmlns: 'abt',
                type: 'get'
            },
            content: [
                {
                    tag: 'props',
                    attrs: {
                        protocol: '1',
                        ...(authState?.creds?.lastPropHash ? { hash: authState.creds.lastPropHash } : {})
                    }
                }
            ]
        });
        const propsNode = getBinaryNodeChild(resultNode, 'props');
        let props = {};
        if (propsNode) {
            if (propsNode.attrs?.hash) {
                // on some clients, the hash is returning as undefined
                authState.creds.lastPropHash = propsNode?.attrs?.hash;
                ev.emit('creds.update', authState.creds);
            }
            props = reduceBinaryNodeToDictionary(propsNode, 'prop');
        }
        // Extract protocol-relevant AB props (only the ones we need)
        const privacyTokenProp = props['10518'] ?? props['privacy_token_sending_on_all_1_on_1_messages'];
        if (privacyTokenProp !== undefined) {
            serverProps.privacyTokenOn1to1 = privacyTokenProp === 'true' || privacyTokenProp === '1';
        }
        const profilePicProp = props['9666'] ?? props['profile_scraping_privacy_token_in_photo_iq'];
        if (profilePicProp !== undefined) {
            serverProps.profilePicPrivacyToken = profilePicProp === 'true' || profilePicProp === '1';
        }
        const lidIssueProp = props['14303'] ?? props['lid_trusted_token_issue_to_lid'];
        if (lidIssueProp !== undefined) {
            serverProps.lidTrustedTokenIssueToLid = lidIssueProp === 'true' || lidIssueProp === '1';
        }
        logger.debug({ serverProps }, 'fetched props');
        lastServerProps = props;
        return props;
    };
    const getServerProps = async ({ refresh = false } = {}) => {
        if (refresh) {
            return fetchProps();
        }
        if (!Object.keys(lastServerProps).length) {
            await fetchProps();
        }
        return { ...lastServerProps };
    };
    /**
     * modify a chat -- mark unread, read etc.
     * lastMessages must be sorted in reverse chronologically
     * requires the last messages till the last message received; required for archive & unread
     */
    const chatModify = (mod, jid) => {
        const patch = chatModificationToAppPatch(mod, jid);
        return appPatch(patch);
    };
    /**
     * Enable/Disable link preview privacy, not related to baileys link preview generation
     */
    const updateDisableLinkPreviewsPrivacy = (isPreviewsDisabled) => {
        return chatModify({
            disableLinkPreviews: { isPreviewsDisabled }
        }, '');
    };
    /**
     * Star or Unstar a message
     */
    const star = (jid, messages, star) => {
        return chatModify({
            star: {
                messages,
                star
            }
        }, jid);
    };
    /**
     * Add or Edit Contact
     */
    const addOrEditContact = (jid, contact) => {
        return chatModify({
            contact
        }, jid);
    };
    /**
     * Remove Contact
     */
    const removeContact = (jid) => {
        return chatModify({
            contact: null
        }, jid);
    };
    /**
     * Adds label
     */
    const addLabel = (jid, labels) => {
        return chatModify({
            addLabel: {
                ...labels
            }
        }, jid);
    };
    /**
     * Adds label for the chats
     */
    const addChatLabel = (jid, labelId) => {
        return chatModify({
            addChatLabel: {
                labelId
            }
        }, jid);
    };
    /**
     * Removes label for the chat
     */
    const removeChatLabel = (jid, labelId) => {
        return chatModify({
            removeChatLabel: {
                labelId
            }
        }, jid);
    };
    /**
     * Adds label for the message
     */
    const addMessageLabel = (jid, messageId, labelId) => {
        return chatModify({
            addMessageLabel: {
                messageId,
                labelId
            }
        }, jid);
    };
    /**
     * Removes label for the message
     */
    const removeMessageLabel = (jid, messageId, labelId) => {
        return chatModify({
            removeMessageLabel: {
                messageId,
                labelId
            }
        }, jid);
    };
    /**
     * Add or Edit Quick Reply
     */
    const addOrEditQuickReply = (quickReply) => {
        return chatModify({
            quickReply
        }, '');
    };
    /**
     * Remove Quick Reply
     */
    const removeQuickReply = (timestamp) => {
        return chatModify({
            quickReply: { timestamp, deleted: true }
        }, '');
    };
    /**
     * queries need to be fired on connection open
     * help ensure parity with WA Web
     * */
    const executeInitQueries = async () => {
        await Promise.all([fetchProps(), fetchBlocklist(), fetchPrivacySettings()]);
    };
    const upsertMessage = ev.createBufferedFunction(async (msg, type) => {
        messageSecretStore.rememberMessages([msg]);
        const protocolMsg = msg.message?.protocolMessage;
        if (protocolMsg?.type === proto.Message.ProtocolMessage.Type.REVOKE && protocolMsg.key?.id) {
            void messageSecretStore.forget([{
                ...msg.key,
                id: protocolMsg.key.id,
                fromMe: protocolMsg.key.fromMe ?? msg.key.fromMe,
                participant: protocolMsg.key.participant ?? msg.key.participant
            }]);
        }
        ev.emit('messages.upsert', { messages: [msg], type });
        const usernameMappings = [];
        if (msg.key.participantUsername) {
            usernameMappings.push({ username: msg.key.participantUsername, jids: [msg.key.participant, msg.key.participantAlt] });
        }
        if (msg.key.remoteJidUsername) {
            usernameMappings.push({ username: msg.key.remoteJidUsername, jids: [msg.key.remoteJid, msg.key.remoteJidAlt] });
        }
        for (const mapping of usernameMappings) {
            const lid = mapping.jids.find(candidate => isLidUser(candidate));
            if (lid) {
                ev.emit('username-mapping.update', { lid, username: mapping.username });
            }
        }
        if (!!msg.pushName) {
            let jid = msg.key.fromMe ? authState.creds.me.id : msg.key.participant || msg.key.remoteJid;
            jid = jidNormalizedUser(jid);
            if (!msg.key.fromMe) {
                ev.emit('contacts.update', [{ id: jid, notify: msg.pushName, verifiedName: msg.verifiedBizName }]);
            }
            // update our pushname too
            if (msg.key.fromMe && msg.pushName && authState.creds.me?.name !== msg.pushName) {
                ev.emit('creds.update', { me: { ...authState.creds.me, name: msg.pushName } });
            }
        }
        const historyMsg = getHistoryMsg(msg.message);
        const shouldProcessHistoryMsg = historyMsg
            ? shouldSyncHistoryMessage(historyMsg) &&
                PROCESSABLE_HISTORY_TYPES.includes(historyMsg.syncType)
            : false;
        if (historyMsg && shouldProcessHistoryMsg) {
            const syncType = historyMsg.syncType;
            // INITIAL_BOOTSTRAP — fire immediately, no progress check (same as WA Web K function)
            if (syncType === proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP &&
                !historySyncStatus.initialBootstrapComplete) {
                historySyncStatus.initialBootstrapComplete = true;
                ev.emit('messaging-history.status', {
                    syncType,
                    status: 'complete',
                    explicit: true
                });
            }
            // RECENT with progress === 100 — explicit completion
            if (syncType === proto.HistorySync.HistorySyncType.RECENT &&
                historyMsg.progress === 100 &&
                !historySyncStatus.recentSyncComplete) {
                historySyncStatus.recentSyncComplete = true;
                clearTimeout(historySyncPausedTimeout);
                historySyncPausedTimeout = undefined;
                ev.emit('messaging-history.status', {
                    syncType,
                    status: 'complete',
                    explicit: true
                });
            }
            // Reset 120s paused timeout on any RECENT chunk (like WA Web's handleChunkProgress)
            if (syncType === proto.HistorySync.HistorySyncType.RECENT && !historySyncStatus.recentSyncComplete) {
                clearTimeout(historySyncPausedTimeout);
                historySyncPausedTimeout = setTimeout(() => {
                    if (!historySyncStatus.recentSyncComplete) {
                        historySyncStatus.recentSyncComplete = true;
                        ev.emit('messaging-history.status', {
                            syncType: proto.HistorySync.HistorySyncType.RECENT,
                            status: 'paused',
                            explicit: false
                        });
                    }
                    historySyncPausedTimeout = undefined;
                }, HISTORY_SYNC_PAUSED_TIMEOUT_MS);
            }
        }
        // State machine: decide on sync and flush
        if (historyMsg && syncState === SyncState.AwaitingInitialSync) {
            if (awaitingSyncTimeout) {
                clearTimeout(awaitingSyncTimeout);
                awaitingSyncTimeout = undefined;
            }
            if (shouldProcessHistoryMsg) {
                syncState = SyncState.Syncing;
                logger.info('Transitioned to Syncing state');
                // Let doAppStateSync handle the final flush after it's done
            }
            else {
                syncState = SyncState.Online;
                logger.info('History sync skipped, transitioning to Online state and flushing buffer');
                ev.flush();
            }
        }
        const doAppStateSync = async () => {
            if (syncState === SyncState.Syncing) {
                // All collections will be synced, so clear any blocked ones
                blockedCollections.clear();
                logger.info('Doing app state sync');
                await resyncAppState(ALL_WA_PATCH_NAMES, true);
                // Sync is complete, go online and flush everything
                syncState = SyncState.Online;
                logger.info('App state sync complete, transitioning to Online state and flushing buffer');
                ev.flush();
                const accountSyncCounter = (authState.creds.accountSyncCounter || 0) + 1;
                ev.emit('creds.update', { accountSyncCounter });
            }
        };
        await Promise.all([
            (async () => {
                if (shouldProcessHistoryMsg) {
                    await doAppStateSync();
                }
            })(),
            processMessage(msg, {
                signalRepository,
                shouldProcessHistoryMsg,
                placeholderResendCache,
                ev,
                creds: authState.creds,
                keyStore: authState.keys,
                logger,
                options: config.options,
                getMessage,
                messageSecretStore
            })
        ]);
        // If the app state key arrives and we are waiting to sync, trigger the sync now.
        if (msg.message?.protocolMessage?.appStateSyncKeyShare && syncState === SyncState.Syncing) {
            logger.info('App state sync key arrived, triggering app state sync');
            await doAppStateSync();
        }
    });
    ws.on('CB:presence', handlePresenceUpdate);
    ws.on('CB:chatstate', handlePresenceUpdate);
    ws.on('CB:ib,,dirty', async (node) => {
        const dirtyNode = getBinaryNodeChild(node, 'dirty');
        if (!dirtyNode) {
            return;
        }
        const { attrs } = dirtyNode;
        const type = attrs.type;
        switch (type) {
            case 'account_sync':
                if (attrs.timestamp) {
                    let { lastAccountSyncTimestamp } = authState.creds;
                    if (lastAccountSyncTimestamp) {
                        // async ws handler: a rejection here would be unhandled and kill the process
                        await cleanDirtyBits('account_sync', lastAccountSyncTimestamp)
                            .catch(error => logger.warn({ error }, 'failed to clean account_sync dirty bits'));
                    }
                    lastAccountSyncTimestamp = +attrs.timestamp;
                    ev.emit('creds.update', { lastAccountSyncTimestamp });
                }
                break;
            case 'groups':
                // handled in groups.ts
                break;
            default:
                logger.info({ node }, 'received unknown sync');
                break;
        }
    });
    ev.on('connection.update', ({ connection, receivedPendingNotifications }) => {
        if (connection === 'close') {
            blockedCollections.clear();
            clearTimeout(historySyncPausedTimeout);
            historySyncPausedTimeout = undefined;
        }
        if (connection === 'open') {
            if (fireInitQueries) {
                executeInitQueries().catch(error => onUnexpectedError(error, 'init queries'));
            }
            sendPresenceUpdate(markOnlineOnConnect ? 'available' : 'unavailable').catch(error => onUnexpectedError(error, 'presence update requests'));
        }
        if (!receivedPendingNotifications || syncState !== SyncState.Connecting) {
            return;
        }
        historySyncStatus.initialBootstrapComplete = false;
        historySyncStatus.recentSyncComplete = false;
        clearTimeout(historySyncPausedTimeout);
        historySyncPausedTimeout = undefined;
        syncState = SyncState.AwaitingInitialSync;
        logger.info('Connection is now AwaitingInitialSync, buffering events');
        ev.buffer();
        const willSyncHistory = shouldSyncHistoryMessage(proto.Message.HistorySyncNotification.create({
            syncType: proto.HistorySync.HistorySyncType.RECENT
        }));
        if (!willSyncHistory) {
            logger.info('History sync is disabled by config, not waiting for notification. Transitioning to Online.');
            syncState = SyncState.Online;
            setTimeout(() => ev.flush(), 0);
            return;
        }
        // On reconnection (accountSyncCounter > 0), the server does not push
        // history sync notifications — the device already has its data.
        // Skip the 20s wait and go online immediately.
        if (authState.creds.accountSyncCounter > 0) {
            logger.info('Reconnection with existing sync data, skipping history sync wait. Transitioning to Online.');
            syncState = SyncState.Online;
            setTimeout(() => ev.flush(), 0);
            return;
        }
        logger.info('First connection, awaiting history sync notification with a 20s timeout.');
        if (awaitingSyncTimeout) {
            clearTimeout(awaitingSyncTimeout);
        }
        awaitingSyncTimeout = setTimeout(() => {
            if (syncState === SyncState.AwaitingInitialSync) {
                logger.warn('Timeout in AwaitingInitialSync, forcing state to Online and flushing buffer');
                syncState = SyncState.Online;
                ev.flush();
                // Increment so subsequent reconnections skip the 20s wait.
                // Late-arriving history is still processed via processMessage
                // regardless of the state machine phase.
                const accountSyncCounter = (authState.creds.accountSyncCounter || 0) + 1;
                ev.emit('creds.update', { accountSyncCounter });
            }
        }, 20000);
    });
    // When an app state sync key arrives (myAppStateKeyId is set) and there are
    // collections blocked on a missing key, trigger a re-sync for just those collections.
    // This mirrors WA Web's Blocked → retry-on-key-arrival behavior.
    ev.on('creds.update', ({ myAppStateKeyId }) => {
        if (!myAppStateKeyId || blockedCollections.size === 0) {
            return;
        }
        // If we're in the middle of a full sync, doAppStateSync handles all collections
        if (syncState === SyncState.Syncing) {
            blockedCollections.clear();
            return;
        }
        const collections = [...blockedCollections];
        blockedCollections.clear();
        logger.info({ collections }, 'app state sync key arrived, re-syncing blocked collections');
        resyncAppState(collections, false).catch(error => onUnexpectedError(error, 'blocked collections resync'));
    });
    ev.on('username-mapping.update', async ({ lid, username }) => {
        try {
            if (username) {
                await signalRepository.usernameMapping.storeUsernameMappings([{ lid, username }]);
            }
            else {
                await signalRepository.usernameMapping.removeUsernameMappings([lid]);
            }
        }
        catch (error) {
            logger.warn({ lid, username, error }, 'Failed to store username mapping');
        }
    });
    ev.on('lid-mapping.update', async ({ lid, pn }) => {
        try {
            await signalRepository.lidMapping.storeLIDPNMappings([{ lid, pn }]);
        }
        catch (error) {
            logger.warn({ lid, pn, error }, 'Failed to store LID-PN mapping');
        }
    });
    registerSocketEndHandler(() => {
        if (awaitingSyncTimeout) {
            clearTimeout(awaitingSyncTimeout);
            awaitingSyncTimeout = undefined;
        }
        if (!config.placeholderResendCache && placeholderResendCache.close) {
            placeholderResendCache.close();
        }
        syncState = SyncState.Connecting;
        privacySettings = undefined;
    });
    const reportSpam = async (jid, options = {}) => {
        const node = buildSpamListNode(jid, options);
        const result = await query({
            tag: 'iq',
            attrs: {
                xmlns: 'spam',
                to: S_WHATSAPP_NET,
                type: 'set'
            },
            content: [node]
        });
        return readSpamReportResult(node, result);
    };
    const executeWMexQuery = (variables, queryId, dataPath) => {
        return genericExecuteWMexQuery(variables, queryId, dataPath, query, generateMessageTag);
    };
    const getUsername = async () => {
        const response = await executeWMexQuery({}, QueryIds.USERNAME_GET, XWAPaths.xwa2_username_get);
        const info = response?.username_info;
        return {
            username: info?.username ?? null,
            state: info?.state ?? null,
            pin: info?.pin ?? null
        };
    };
    const assertUsername = (username) => {
        const value = stripUsernamePrefix(username);
        const { isValid, errorType } = validateUsername(value);
        if (!isValid) {
            throw new Boom(`username is not accepted by WhatsApp: ${errorType}`, { statusCode: 400, data: { username: value, errorType } });
        }
        return value;
    };
    const setUsername = async (username, options = {}) => {
        const variables = username
            ? {
                input: assertUsername(username),
                reserved: options.reserved ?? false,
                session_id: options.sessionId ?? generateMessageTag(),
                source: options.source ?? 'USER_INPUT'
            }
            : {};
        const response = await executeWMexQuery(variables, QueryIds.USERNAME_SET, XWAPaths.xwa2_username_set);
        return response?.result === 'SUCCESS';
    };
    const removeUsername = async () => {
        return setUsername(undefined);
    };
    const checkUsernameAvailability = async (username, options = {}) => {
        const response = await executeWMexQuery({
            input: assertUsername(username),
            session_id: options.sessionId ?? generateMessageTag(),
            source: options.source ?? 'USER_INPUT'
        }, QueryIds.USERNAME_CHECK, XWAPaths.xwa2_username_check);
        return {
            available: response?.result === 'SUCCESS',
            suggestions: response?.suggestions ?? [],
            response
        };
    };
    const setUsernamePin = async (pin) => {
        const value = String(pin ?? '');
        if (!isUsernamePin(value)) {
            throw new Boom('username pin must be exactly 4 digits', { statusCode: 400, data: { pin: value } });
        }
        const response = await executeWMexQuery({ pin: value }, QueryIds.USERNAME_PIN_SET, XWAPaths.xwa2_username_pin_set);
        return response?.result === 'SUCCESS';
    };
    const removeUsernamePin = async () => {
        const response = await executeWMexQuery({ pin: null }, QueryIds.USERNAME_PIN_SET, XWAPaths.xwa2_username_pin_set);
        return response?.result === 'SUCCESS';
    };
    const updateTextStatus = async (text, options = {}) => {
        const input = {
            text: text === '' ? null : text ?? null,
            ephemeral_duration_sec: options.ephemeralDurationSec ?? 0
        };
        if (options.emoji) {
            input.emoji = { content: options.emoji };
        }
        return executeWMexQuery({ input }, QueryIds.UPDATE_TEXT_STATUS, XWAPaths.xwa2_update_text_status);
    };
    const fetchTextStatus = async (jids) => {
        const list = (Array.isArray(jids) ? jids : [jids]).map(jid => ({ jid: jidNormalizedUser(jid) }));
        return executeWMexQuery({ input: list }, QueryIds.TEXT_STATUS_LIST, XWAPaths.xwa2_text_status_list);
    };
    const contactDiscovery = async (contacts, options = {}) => {
        const input = buildContactDiscoveryInput(contacts, options.context);
        return executeWMexQuery({ input }, QueryIds.CONTACT_DISCOVERY, XWAPaths.xwa2_contact_discovery);
    };
    const contactsDeltaSync = async (options = {}) => {
        const input = buildContactsDeltaSyncInput(options);
        return executeWMexQuery({ input }, QueryIds.CONTACTS_DELTA_SYNC, XWAPaths.xwa2_contacts_delta_sync);
    };
    const fetchMembershipApprovalRequests = async (groupId, options = {}) => {
        const variables = buildMembershipApprovalRequestsVariables(groupId, options);
        const response = await executeWMexQuery(variables, QueryIds.GROUP_MEMBERSHIP_APPROVAL_REQUESTS, XWAPaths.xwa2_group_query_by_id);
        return response?.membership_approval_requests?.edges ?? [];
    };
    const fetchGroupMembershipFormForJoin = async (surface) => {
        const { queryId, variables } = buildMembershipFormVariables(surface);
        return executeWMexQuery(variables, queryId, XWAPaths.xwa2_group_query_by_id);
    };
    const createGroupEmailInvites = async (groupId, emails) => {
        return executeWMexQuery({ input: buildGroupEmailInvitesCreateInput(groupId, emails) }, QueryIds.GROUP_EMAIL_INVITES_CREATE, XWAPaths.xwa2_group_create_email_invites);
    };
    const fetchGroupEmailInvites = async (groupId) => {
        return executeWMexQuery({ input: buildGroupEmailInvitesQueryInput(groupId) }, QueryIds.GROUP_EMAIL_INVITES_QUERY, XWAPaths.xwa2_group_query_email_invites);
    };
    const remindGroupEmailInvite = async (groupId, inviteId) => {
        return executeWMexQuery({ input: buildGroupEmailInviteRemindInput(groupId, inviteId) }, QueryIds.GROUP_EMAIL_INVITES_REMIND, XWAPaths.xwa2_group_remind_email_invite);
    };
    const handleOrgMemberPnLidChange = (notification) => parseOrgMemberPnLidChange(notification);
    const getSharableEvent = async (eventId, options = {}) => {
        return executeWMexQuery({ input: buildSharableEventGetInput(eventId, options) }, QueryIds.SHARABLE_EVENT_GET, 'xwa_event_get');
    };
    const listSharableEvents = async (options = {}) => {
        return executeWMexQuery({ input: buildSharableEventListInput(options) }, QueryIds.SHARABLE_EVENT_LIST, 'xwa_event_list');
    };
    const createSharableEvent = async (input = {}) => {
        return executeWMexQuery({ input: buildSharableEventCreateInput(input) }, QueryIds.SHARABLE_EVENT_CREATE, 'xwa_event_create');
    };
    const updateSharableEvent = async (input = {}) => {
        return executeWMexQuery({ input: buildSharableEventUpdateInput(input) }, QueryIds.SHARABLE_EVENT_UPDATE, 'xwa_event_update');
    };
    const deleteSharableEvent = async (eventId) => {
        const response = await executeWMexQuery({ input: buildSharableEventIdInput(eventId) }, QueryIds.SHARABLE_EVENT_DELETE, 'xwa_event_delete');
        return response?.success === true;
    };
    const leaveSharableEvent = async (eventId) => {
        const response = await executeWMexQuery({ input: buildSharableEventIdInput(eventId) }, QueryIds.SHARABLE_EVENT_LEAVE, 'xwa_event_remove_self_invitation');
        return response?.success === true;
    };
    const joinSharableEventViaLink = async (linkToken, rsvp = 'going', extraGuestCount) => {
        return executeWMexQuery({ input: { link_token: linkToken, ...buildSharableEventRsvpInput(rsvp, extraGuestCount) } }, QueryIds.SHARABLE_EVENT_JOIN_VIA_LINK, 'xwa_event_join_via_link');
    };
    const updateSharableEventRsvp = async (eventId, rsvp = 'going', extraGuestCount) => {
        return executeWMexQuery({ input: { event_id: eventId, ...buildSharableEventRsvpInput(rsvp, extraGuestCount) } }, QueryIds.SHARABLE_EVENT_UPDATE_RSVP, 'event_update_rsvp');
    };
    const getOrCreateSharableEventInviteLink = async (eventId, pushname = '') => {
        const response = await executeWMexQuery({ input: buildSharableEventInviteLinkInput(eventId, pushname) }, QueryIds.SHARABLE_EVENT_INVITE_LINK_GET, 'xwa_event_get_or_create_invite_link');
        return { linkToken: response?.link_token ?? null };
    };
    const rotateSharableEventInviteLink = async (eventId, pushname = '') => {
        const response = await executeWMexQuery({ input: buildSharableEventInviteLinkInput(eventId, pushname) }, QueryIds.SHARABLE_EVENT_INVITE_LINK_ROTATE, 'xwa_event_rotate_invite_link');
        return { linkToken: response?.link_token ?? null };
    };
    const invalidateSharableEventInviteLink = async (eventId) => {
        const response = await executeWMexQuery({ input: buildSharableEventIdInput(eventId) }, QueryIds.SHARABLE_EVENT_INVITE_LINK_INVALIDATE, 'xwa_event_invalidate_invite_link');
        return response?.success === true;
    };
    const addSharableEventInvitations = async (eventId, userIds) => {
        return executeWMexQuery({ input: buildSharableEventInvitationsInput(eventId, userIds) }, QueryIds.SHARABLE_EVENT_ADD_INVITATIONS, 'event_add_invitations');
    };
    const removeSharableEventInvitations = async (eventId, userIds) => {
        return executeWMexQuery({ input: buildSharableEventInvitationsInput(eventId, userIds) }, QueryIds.SHARABLE_EVENT_REMOVE_INVITATIONS, 'xwa_event_remove_invitations');
    };
    const previewSharableEventLink = async (linkToken) => {
        return executeWMexQuery({ input: { link_token: linkToken } }, QueryIds.SHARABLE_EVENT_LINK_PREVIEW, 'xwa_event_get_link_preview');
    };
    const listSharableEventPresetCovers = async () => {
        return executeWMexQuery({ input: {} }, QueryIds.SHARABLE_EVENT_PRESET_COVERS, 'xwa_event_list_preset_cover_images');
    };
    const searchSharableEventPlaces = async (query, center) => {
        return executeWMexQuery({ input: buildSharableEventPlaceSearchInput(query, center) }, QueryIds.SHARABLE_EVENT_PLACE_SEARCH, 'whatsapp_maps_typeahead');
    };
    const validateSharableEventIds = async (eventIds) => {
        return executeWMexQuery({ input: buildSharableEventReconcileInput(eventIds) }, QueryIds.SHARABLE_EVENT_RECONCILE, 'xwa_event_validate_cached_event_ids');
    };
    const fetchAbout = async (jid) => {
        const normalized = jidNormalizedUser(jid);
        const usyncQuery = new USyncQuery().withStatusProtocol();
        usyncQuery.withUser(new USyncUser().withId(normalized));
        const response = await sock.executeUSyncQuery(usyncQuery);
        const entry = response?.list?.find(item => item.id === normalized) ?? response?.list?.[0];
        return {
            jid: normalized,
            status: entry?.status?.status ?? null,
            response
        };
    };
    const fetchUserNotices = async (since = 0) => {
        const result = await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'get',
                xmlns: 'tos',
                id: generateMessageTag()
            },
            content: [{ tag: 'get_user_disclosures', attrs: { t: String(since) } }]
        });
        const notices = [];
        for (const node of getBinaryNodeChildren(result, 'notice')) {
            notices.push({
                id: node.attrs.id,
                stage: node.attrs.stage,
                t: node.attrs.t,
                version: node.attrs.version,
                type: node.attrs.type
            });
        }
        return notices;
    };
    const updateUserNoticeStage = async (noticeId, stage) => {
        await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'tos',
                id: generateMessageTag()
            },
            content: [{ tag: 'notice', attrs: { id: String(noticeId), stage: String(stage) } }]
        });
    };
    const fetchOptOutList = async (options = {}) => {
        const attrs = {
            to: S_WHATSAPP_NET,
            type: 'get',
            xmlns: 'optoutlist',
            id: generateMessageTag()
        };
        if (options.category) {
            attrs.category = options.category;
        }
        const content = options.dhash ? [{ tag: 'item', attrs: { dhash: options.dhash } }] : undefined;
        const result = await query({ tag: 'iq', attrs, content });
        return getBinaryNodeChildren(result, 'item').map(node => node.attrs);
    };
    const updateOptOut = async ({ jid, category, action, dhash, reason, entryPoint, signupId, duration }) => {
        const attrs = {
            jid: jidNormalizedUser(jid),
            category,
            action
        };
        if (dhash)
            attrs.dhash = dhash;
        if (reason)
            attrs.reason = reason;
        if (entryPoint)
            attrs.entry_point = entryPoint;
        if (signupId)
            attrs.signup_id = signupId;
        if (duration !== undefined && duration !== null)
            attrs.duration = String(duration);
        await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'optoutlist',
                id: generateMessageTag()
            },
            content: [{ tag: 'item', attrs }]
        });
    };
    const fetchPushSettings = async () => {
        const result = await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'get',
                xmlns: 'urn:xmpp:whatsapp:push',
                id: generateMessageTag()
            },
            content: [{ tag: 'settings', attrs: {} }]
        });
        return getBinaryNodeChild(result, 'settings')?.attrs ?? {};
    };
    const fetchServerLinkPreview = async (url) => {
        return executeWMexQuery({ input: { url } }, QueryIds.PLAINTEXT_LINK_PREVIEW, XWAPaths.xwa2_newsletter_link_preview);
    };
    const checkAccountHealth = async (jid) => {
        const number = String(jid).split('@')[0].split(':')[0];
        const info = {
            jid,
            exists: false,
            isBusiness: false,
            verifiedName: null,
            about: null,
            hasProfilePhoto: false,
            self: null,
            notes: []
        };
        const [onWa] = await sock.onWhatsApp(number).catch(() => []);
        info.exists = !!onWa?.exists;
        if (onWa?.jid) {
            info.jid = onWa.jid;
        }
        if (!info.exists) {
            info.notes.push('Nomor tidak terdaftar di WhatsApp');
            return info;
        }
        const biz = await getBusinessProfile(info.jid).catch(() => null);
        if (biz && Object.keys(biz).length) {
            info.isBusiness = true;
            info.verifiedName = biz.verifiedName || biz.business_name || biz.description || null;
        }
        const status = await fetchStatus(info.jid).catch(() => null);
        const entry = Array.isArray(status) ? status[0] : status;
        info.about = entry?.status?.status ?? entry?.status ?? null;
        const pic = await profilePictureUrl(info.jid, 'image').catch(() => null);
        info.hasProfilePhoto = !!pic;
        const meIds = [authState.creds.me?.id, authState.creds.me?.lid]
            .filter(Boolean)
            .map(jidNormalizedUser);
        if (meIds.includes(jidNormalizedUser(info.jid))) {
            const cap = await sock.fetchNewChatMessageCap().catch(() => null);
            if (cap) {
                info.self = {
                    capped: cap.capped,
                    warned: cap.warned,
                    unlimited: cap.unlimited,
                    remaining: cap.remaining
                };
                if (cap.capped) {
                    info.notes.push('Akunmu sedang di-cap untuk chat baru, rem dulu');
                }
                else if (cap.warned) {
                    info.notes.push('Akunmu sudah diperingatkan soal chat baru');
                }
                else {
                    info.notes.push('Akunmu sehat untuk chat baru');
                }
            }
        }
        info.notes.push('Profil dan status bersifat best-effort: server bisa menolak sebagian query.');
        return info;
    };
    return {
        ...sock,
        reportSpam,
        checkAccountHealth,
        fetchProps,
        getServerProps,
        getUsername,
        setUsername,
        removeUsername,
        setUsernamePin,
        removeUsernamePin,
        checkUsernameAvailability,
        updateTextStatus,
        fetchTextStatus,
        contactDiscovery,
        contactsDeltaSync,
        fetchMembershipApprovalRequests,
        fetchGroupMembershipFormForJoin,
        createGroupEmailInvites,
        fetchGroupEmailInvites,
        remindGroupEmailInvite,
        handleOrgMemberPnLidChange,
        getSharableEvent,
        listSharableEvents,
        createSharableEvent,
        updateSharableEvent,
        deleteSharableEvent,
        leaveSharableEvent,
        joinSharableEventViaLink,
        updateSharableEventRsvp,
        getOrCreateSharableEventInviteLink,
        rotateSharableEventInviteLink,
        invalidateSharableEventInviteLink,
        addSharableEventInvitations,
        removeSharableEventInvitations,
        previewSharableEventLink,
        listSharableEventPresetCovers,
        searchSharableEventPlaces,
        validateSharableEventIds,
        fetchAbout,
        fetchServerLinkPreview,
        fetchUserNotices,
        updateUserNoticeStage,
        fetchOptOutList,
        updateOptOut,
        fetchPushSettings,

        findUserId,
        serverProps,
        createCallLink,
        getBotListV2,
        messageMutex,
        receiptMutex,
        messageSecretStore,
        appStatePatchMutex,
        notificationMutex,
        fetchPrivacySettings,
        upsertMessage,
        appPatch,
        sendPresenceUpdate,
        presenceSubscribe,
        profilePictureUrl,
        fetchBlocklist,
        fetchStatus,
        fetchDisappearingDuration,
        updateProfilePicture,
        removeProfilePicture,
        updateProfileStatus,
        updateProfileName,
        updateBlockStatus,
        updateDisableLinkPreviewsPrivacy,
        updateCallPrivacy,
        updateMessagesPrivacy,
        updateLastSeenPrivacy,
        updateOnlinePrivacy,
        updateProfilePicturePrivacy,
        updateStatusPrivacy,
        updateReadReceiptsPrivacy,
        updateGroupsAddPrivacy,
        updateDefaultDisappearingMode,
        getBusinessProfile,
        resyncAppState,
        chatModify,
        cleanDirtyBits,
        addOrEditContact,
        removeContact,
        placeholderResendCache,
        addLabel,
        addChatLabel,
        removeChatLabel,
        addMessageLabel,
        removeMessageLabel,
        star,
        addOrEditQuickReply,
        removeQuickReply
    };
};
//# sourceMappingURL=chats.js.map