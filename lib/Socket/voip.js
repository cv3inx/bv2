import { Boom } from '@hapi/boom';
/** ActiveCall controls, exposed on the socket as callPlay, callEnqueue, callSkip, ... */
const ACTIVE_CALL_METHODS = [
    'mute',
    'waitForEnd',
    'play',
    'enqueue',
    'skip',
    'queued',
    'nowPlaying',
    'playVideo',
    'enqueueVideo',
    'skipVideo',
    'queuedVideo',
    'nowPlayingVideo',
    'isVideo',
    'startScreenShare',
    'stopScreenShare',
    'isScreenShare'
];
/**
 * Puts the VoIP client on the socket, so calls need no separate import.
 * The WASM engine only loads on the first call: a socket that never calls pays nothing.
 */
export const makeVoipSocket = (sock, voipConfig = {}) => {
    let client;
    let voip;
    const getVoipClient = () => {
        client ??= import('../Voip/index.js')
            .then(({ makeVoipClient }) => makeVoipClient(sock, voipConfig))
            .then(started => (voip = started))
            .catch(error => {
                client = undefined;
                throw error;
            });
        return client;
    };
    // the engine keeps one call at a time, so "the call" is always this one
    const getActiveCall = () => voip?._activeCall ?? null;
    const requireActiveCall = () => {
        const call = getActiveCall();
        if (!call) {
            throw new Boom('no active call; start one with callUser, callGroup or joinGroupCall', { statusCode: 404 });
        }
        return call;
    };
    // a reconnect builds a new socket, and the old engine must not outlive this one
    sock.ev.on('connection.update', ({ connection }) => {
        if (connection === 'close' && client) {
            const closing = client;
            client = undefined;
            voip = undefined;
            closing.then(engine => engine.disconnect()).catch(() => { });
        }
    });
    const controls = Object.fromEntries(ACTIVE_CALL_METHODS.map(name => [
        `call${name[0].toUpperCase()}${name.slice(1)}`,
        (...args) => requireActiveCall()[name](...args)
    ]));
    // every layer below spreads the socket, which freezes `user` at its value from creation (undefined on a fresh login);
    // this is the outermost layer, so restore it as a live getter here
    Object.defineProperty(sock, 'user', { get: () => sock.authState?.creds?.me, enumerable: true, configurable: true });
    // mutate instead of spreading, so VoIP and callers share one object
    return Object.assign(sock, {
        ...controls,
        getVoipClient,
        getActiveCall,
        // VoipClient.call wants a phone number, so drop the server and device parts of a jid
        callUser: async (jid, options) => (await getVoipClient()).call(String(jid).split('@')[0].split(':')[0], options),
        callGroup: async (groupJid, options) => (await getVoipClient()).callGroup(groupJid, options),
        joinGroupCall: async (invite, options) => (await getVoipClient()).joinGroupCall(invite, options),
        acceptCall: async (isMicEnabled = true) => (await getVoipClient()).acceptCall(isMicEnabled),
        endCall: () => getActiveCall()?.end(),
        resetCallState: () => voip?.resetCallState()
    });
};
//# sourceMappingURL=voip.js.map
