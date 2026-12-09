export interface WACallEvent {
    id: string;
    from: string;
    chatId?: string;
    date: Date;
    offline: boolean;
    status: string;
    isVideo?: boolean;
    isGroup?: boolean;
    callKey?: Uint8Array;
    audioCodecs?: unknown[];
    audioCodec?: unknown;
    videoCodec?: unknown;
    isLightweight?: boolean;
    silenceReason?: string;
    peerJid?: string;
    participants?: unknown[];
    muted?: boolean;
    enabled?: boolean;
    state?: string;
    latencyMs?: number;
}
export type CallStanzaAck = 'baileys' | 'handled';
export type CallStanzaDecision = {
    ack: CallStanzaAck;
};
export type CallStanzaHandler = (node: import('../WABinary/index.js').BinaryNode) => CallStanzaDecision | undefined | void | Promise<CallStanzaDecision | undefined | void>;
