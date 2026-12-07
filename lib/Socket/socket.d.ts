import type { NewChatMessageCapState, ReachoutTimelockState } from '../Types/State.js';
export function parseOnWhatsAppResults(results: any): { jid: string; exists: boolean }[];
export function makeSocket(config: any): {
    type: string;
    ws: WebSocketClient;
    ev: {
        process(handler: any): () => void;
        emit(event: any, evData: any): any;
        isBuffering(): boolean;
        buffer: () => void;
        flush: () => boolean;
        createBufferedFunction(work: any): (...args: any[]) => Promise<any>;
        on: (...args: any[]) => any;
        off: (...args: any[]) => any;
        removeAllListeners: (...args: any[]) => any;
        destroy(): void;
    };
    authState: {
        creds: any;
        keys: {
            get: (type: any, ids: any) => Promise<any>;
            set: (data: any) => Promise<void>;
            isInTransaction: () => boolean;
            transaction: (work: any, key: any) => Promise<any>;
        };
    };
    signalRepository: any;
    readonly user: any;
    generateMessageTag: () => string;
    /**
     * Drops matching inbound stanzas before any handler — including the decryption and
     * persistence paths — sees them. The ack is still sent so the server stops re-delivering.
     * Returns an unregister function.
     */
    ignoreKey: (input: import('../Utils/ignore-key.js').WaIgnoreKeyInput) => () => void;
    query: (node: any, timeoutMs: any) => Promise<any>;
    waitForMessage: (msgId: any, timeoutMs?: any) => Promise<any>;
    waitForSocketOpen: () => Promise<void>;
    sendRawMessage: (data: any) => Promise<void>;
    sendNode: (frame: any) => Promise<void>;
    logout: (msg: any) => Promise<void>;
    end: (error: any) => Promise<void>;
    registerSocketEndHandler: (handler: any) => void;
    onUnexpectedError: (err: any, msg: any) => void;
    uploadPreKeys: (count?: number) => Promise<void>;
    uploadPreKeysToServerIfRequired: () => Promise<void>;
    digestKeyBundle: () => Promise<void>;
    rotateSignedPreKey: () => Promise<void>;
    requestPairingCode: (phoneNumber: any, customPairingCode: any) => Promise<any>;
    updateServerTimeOffset: ({ attrs }: {
        attrs: any;
    }) => void;
    sendUnifiedSession: () => Promise<void>;
    wamBuffer: BinaryInfo;
    /** Waits for the connection to WA to reach a state */
    waitForConnectionUpdate: (check: any, timeoutMs: any) => Promise<void>;
    sendWAMBuffer: (wamBuffer: any) => Promise<any>;
    executeUSyncQuery: (usyncQuery: any) => Promise<any>;
    onWhatsApp: (...phoneNumber: any[]) => Promise<any>;
    onWhatsAppUsername: (...queries: (string | {
        username: string;
        usernameKey?: string;
        lid?: string;
    })[]) => Promise<{
        username: string;
        jid: any;
        exists: boolean;
        keyRequired: boolean;
        isBusiness: boolean;
        pnJid: string | undefined;
    }[]>;
    fetchUsername: (...jids: any[]) => Promise<{
        jid: any;
        username: string | undefined;
    }[]>;
    getUsernames: (...jids: any[]) => Promise<{
        jid: any;
        username: string;
    }[]>;
    cancelPairingCode: () => boolean;
    checkUsername: (username: string, includeSuggestions?: boolean, sessionId?: string) => Promise<{
        available: boolean;
        username: string;
        session_id: string;
        suggestions?: string[];
        rejectionReasons?: string[];
        suggestionsEligible?: boolean;
    }>;
    setUsername: (username: string, options?: {
        source?: string;
        sessionId?: string;
        pin?: string;
    }) => Promise<any>;
    deleteUsername: () => Promise<any>;
    getMyUsername: () => Promise<any>;
    setUsernamePin: (pin: string | null) => Promise<any>;
    fetchAccountReachoutTimelock: () => Promise<ReachoutTimelockState>;
    fetchNewChatMessageCap: () => Promise<NewChatMessageCapState>;
};
import { WebSocketClient } from './Client/index.js';
import { BinaryInfo } from '../WAM/BinaryInfo.js';
//# sourceMappingURL=socket.d.ts.map
