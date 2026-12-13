export { proto as WAProto };
export type WAMessage = proto.IWebMessageInfo & {
    key: WAMessageKey;
    /** A publication audience, never inferred from a quoted status or mention. */
    statusKind?: 'personal' | 'group' | 'channel';
    /** Set when the message is a group status post, or an addon flagged as group status. */
    isGroupStatus?: boolean;
    /** the added poll option of a poll add-option message imported from a group history bundle */
    pollAddOption?: PollAddOptionMessage;
};
export type WAMessageKey = proto.IMessageKey & {
    remoteJidAlt?: string;
    participantAlt?: string;
    remoteJidUsername?: string;
};
/** `Message.PollAddOptionMessage` (Message field 121): an option added after poll creation. */
export type PollAddOptionMessage = {
    pollCreationMessageKey?: proto.IMessageKey;
    addOption?: { optionName?: string; optionHash?: string; optionDatetime?: number };
    metadata?: { pollNameHash?: Uint8Array; lastEditStanzaId?: string };
};
export type WAMessageContent = proto.IMessage;
export type MessageUpsertType = 'append' | 'notify';
export type WAMessageUpdate = { key: WAMessageKey; update: Partial<WAMessage> };
export type WAMediaUpload = Buffer | { url: string | URL } | { stream: import('node:stream').Readable };
/** optional seconds for audio/video media content (duration in seconds) */
export type MediaDurationOptions = {
    seconds?: number;
};

/** options for `sock.sendGroupHistory` */
export type SendGroupHistoryOptions = {
    /** send the MessageHistoryNotice to the whole group after the bundle is acknowledged (default true) */
    sendNotice?: boolean;
    /** maximum number of messages in the bundle (default and WA Web limit: 100; larger values are capped) */
    limit?: number;
    /** only share messages newer than this many seconds (default and WA Web limit: 30 days; larger values are capped) */
    timeLimitSeconds?: number;
    /** timeout for the bundle upload */
    mediaUploadTimeoutMs?: number;
    /** messages currently pinned in the group, most recently pinned first */
    pinnedMessages?: WAMessage[];
    /** comments on the shared messages, sent in the bundle's `commentMessages` */
    commentMessages?: WAMessage[];
    /** the chat theme message, sent as the bundle's `themeMessage` */
    themeMessage?: WAMessage;
    /** options added to shared polls: messages with `pollAddOption` and a parentMessageKey */
    pollAddOptionMessages?: WAMessage[];
};
/** result of `sock.sendGroupHistory` */
export type SendGroupHistoryResult = {
    /** the MessageHistoryBundle message, sent only to the receivers and my other devices */
    bundle: WAMessage;
    /** the MessageHistoryNotice message sent to the group, unless `sendNotice` was false or it failed */
    notice?: WAMessage;
    /** set when the server accepted the bundle but relaying the notice failed */
    noticeError?: Error;
    /** keys of the in-window messages that went into the bundle, newest first */
    sharedMessageKeys: WAMessageKey[];
};
export const AssociationType: typeof proto.MessageAssociation.AssociationType;
export const ButtonHeaderType: typeof proto.Message.ButtonsMessage.HeaderType;
export const ButtonType: typeof proto.Message.ButtonsMessage.Button.Type;
export const CarouselCardType: typeof proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType;
export const ListType: typeof proto.Message.ListMessage.ListType;

export const StatusFont: typeof proto.Message.ExtendedTextMessage.FontType;
export const StatusNotificationType: Record<string, number> & { STATUS_GROUP_STATUS_REPLY: 4 };export const ProtocolType: typeof proto.Message.ProtocolMessage.Type;
export const WAMessageStubType: typeof proto.WebMessageInfo.StubType;
export const WAMessageStatus: typeof proto.WebMessageInfo.Status;
export const WAMessageAddressingMode: any;
import { proto } from '../../WAProto/index.js';
//# sourceMappingURL=Message.d.ts.map
