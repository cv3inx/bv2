export function shouldIncludeReportingToken(message: any): boolean;
export function getReportingTokenContent(messageBytes: Uint8Array): Buffer | null;
export function getReportingTokenKey(messageSecret: Uint8Array, stanzaId: string, senderJid: string, remoteJid: string): Buffer;
export function getMessageReportingToken(msgProtobuf: any, message: any, key: any): Promise<{
    tag: string;
    attrs: {};
    content: {
        tag: string;
        attrs: {
            v: string;
        };
        content: any;
    }[];
} | null>;
//# sourceMappingURL=reporting-utils.d.ts.map