import type makeWASocket from '../Socket/index.js';
import { proto } from '../../WAProto/index.js';
import type { DEFAULT_CONNECTION_CONFIG } from '../Defaults/index.js';
import type { AuthenticationState, Awaitable } from './Auth.js';
import type { GroupMetadata } from './GroupMetadata.js';
import type { WAMessageContent, WAMessageKey } from './Message.js';
import type { ReachoutTimelockState } from './State.js';
export type WAVersion = [number, number, number];
export type WABrowserDescription = [string, string, string];
export type SocketConfig = Omit<Partial<typeof DEFAULT_CONNECTION_CONFIG>,
    'auth' | 'version' | 'getMessage' | 'cachedGroupMetadata' | 'shouldIgnoreJid' | 'customUploadHosts' | 'patchMessageBeforeSending'> & {
    auth: AuthenticationState;
    /** override platform config */
    platform?: keyof typeof proto.ClientPayload.UserAgent.Platform;
    /** options for the VoIP client behind sock.callUser/callGroup/joinGroupCall (wasmPath, wasmBinary, ...) */
    voip?: Omit<import('../Voip/index.js').VoipClientOptions, 'socket'>;
    version?: WAVersion | (() => Awaitable<WAVersion>);
    getMessage?: (key: WAMessageKey) => Promise<WAMessageContent | undefined>;
    cachedGroupMetadata?: (jid: string) => Promise<GroupMetadata | undefined>;
    shouldIgnoreJid?: (jid: string) => boolean;
    customUploadHosts?: { hostname: string; maxContentLengthBytes?: number }[];
    /** Retry-receipt cache size and optional TTL (default 256, no TTL). */
    recentMessageCache?: { maxMessages?: number; ttlMs?: number };
    /** Automatically import group history bundles addressed to this account (default false). */
    autoImportGroupHistory?: boolean;
    patchMessageBeforeSending?: (message: WAMessageContent, recipientJids?: string[]) => Awaitable<
        WAMessageContent | { recipientJid: string; message: WAMessageContent }[]
    >;
    /** Preserve socket extensions that are not part of the default config. */
    [option: string]: unknown;
};
export type UserFacingSocketConfig = SocketConfig;
export type WASocket = ReturnType<typeof makeWASocket>;
export interface ConnectionState {
    connection: 'open' | 'connecting' | 'close';
    lastDisconnect?: { error?: Error; date: Date };
    qr?: string;
    receivedPendingNotifications?: boolean;
    isNewLogin?: boolean;
    isOnline?: boolean;
    passkeyRequired?: boolean;
    pairingCodeExpired?: boolean;
    /** WhatsApp is currently blocking this account from contacting new people. */
    reachoutTimeLock?: ReachoutTimelockState;
}
