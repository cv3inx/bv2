export function makeLibSignalRepository(auth: any, logger: any, pnToLIDFunc: any): {
    /** Declare only when scoped decrypt and the full status-session lifecycle are supported. */
    supportsStatusSessions?: boolean;
    decryptGroupMessage({ group, authorJid, msg }: {
        group: any;
        authorJid: any;
        msg: any;
    }): any;
    processSenderKeyDistributionMessage({ item, authorJid }: {
        item: any;
        authorJid: any;
    }): Promise<any>;
    decryptMessage({ jid, type, ciphertext, sessionScope }: {
        jid: any;
        type: any;
        ciphertext: any;
        sessionScope?: 'status';
    }): Promise<any>;
    encryptMessage({ jid, data }: {
        jid: any;
        data: any;
    }): Promise<any>;
    encryptGroupMessage({ group, meId, data }: {
        group: any;
        meId: any;
        data: any;
    }): Promise<any>;
    getSenderKeyDistributionMessage({ group, meId }: {
        group: any;
        meId: any;
    }): Promise<any>;
    hasSenderKey({ group, meId }: {
        group: any;
        meId: any;
    }): Promise<boolean>;
    getSessionInfo(jid: any): Promise<{
        baseKey: Uint8Array<any>;
        registrationId: number;
    } | null>;
    injectE2ESession({ jid, session }: {
        jid: any;
        session: any;
    }): Promise<any>;
    jidToSignalProtocolAddress(jid: any): any;
    lidMapping: LIDMappingStore;
    usernameMapping: import('./username-mapping.js').UsernameMappingStore;
    validateSession(jid: any, sessionScope?: 'status'): Promise<{
        exists: boolean;
        reason: string;
        error?: any;
    } | {
        exists: boolean;
        reason?: undefined;
        error?: undefined;
    }>;
    deleteSession(jids: any, sessionScope?: 'default' | 'status'): Promise<any>;
    close(): void;
    migrateSession(fromJid: any, toJid: any): Promise<any>;
};
import { LIDMappingStore } from './lid-mapping.js';
//# sourceMappingURL=libsignal.d.ts.map