import type { SignalKeyStore, WAMessage, WAMessageKey } from '../Types/index.js';

export declare const getEphemeralExpiration: (message: any) => number | undefined;
export declare const getMessageSecretKeyId: (key: WAMessageKey, meId: string | undefined) => string | undefined;

export declare class MessageSecretStore {
    constructor(keys: SignalKeyStore, getMeId: () => string | undefined, logger?: any, lidMapping?: any);
    remember(key: WAMessageKey, message: any, timestampS?: number, ephemeralS?: number): void;
    rememberMessages(messages: Iterable<WAMessage>): void;
    get(key: WAMessageKey): Promise<{ messageSecret: Uint8Array; timestampS?: number } | undefined>;
    flush(): Promise<void>;
    close(): void;
    forget(keys: WAMessageKey[]): Promise<void>;
    forgetChat(jid: string, untilS?: number): Promise<void>;
    applySyncAction(mutation: any): Promise<void>;
}