import { proto } from '../../WAProto/index.js';
import type { PollAddOptionMessage, WAMessage } from '../Types/index.js';
import type { BinaryNode } from '../WABinary/index.js';
import { type MediaDownloadOptions } from './messages-media.js';
/** mimetype of the encrypted bundle (WAWebMessageHistoryValidation) */
export declare const GROUP_HISTORY_MIMETYPE = "application/protobuf";
/** ABProp group_history_message_count_limit */
export declare const GROUP_HISTORY_MESSAGE_COUNT_LIMIT = 100;
/** ABProp group_history_messages_time_limit_secs: senders only share the last 30 days */
export declare const GROUP_HISTORY_TIME_LIMIT_SECONDS: number;
/** ABProp group_history_messages_time_limit_receiver_enforcement_secs (45 days) */
export declare const GROUP_HISTORY_RECEIVER_TIME_LIMIT_SECONDS: number;
/** ABProp group_history_bundle_time_limit_receiver_enforcement_secs: a bundle is only imported within 14 days */
export declare const GROUP_HISTORY_BUNDLE_TIME_LIMIT_SECONDS: number;
/** Largest encrypted bundle a receiver downloads */
export declare const GROUP_HISTORY_MAX_DOWNLOAD_BYTES: number;
/** Most records a receiver decodes from one bundle */
export declare const GROUP_HISTORY_MAX_RECORDS = 5000;
/** Largest inflated bundle a receiver decodes */
export declare const GROUP_HISTORY_MAX_INFLATED_BYTES: number;
/** a bundled message; `pollAddOption` holds Message field 121 */
export type GroupHistoryMessage = proto.IWebMessageInfo & {
    pollAddOption?: PollAddOptionMessage;
};
export type GroupHistoryAssociatedMessageList = {
    messages: GroupHistoryMessage[];
    parentMessage?: proto.IMessageKey;
    associationType?: proto.MessageAssociation.AssociationType;
};
/** The plaintext of a group history bundle, `GroupHistory` in WAWebProtobufsGroupHistory.pb */
export type GroupHistory = {
    /** messages in the time window, newest first */
    messages: proto.IWebMessageInfo[];
    uncountedAssociatedMessageLists?: GroupHistoryAssociatedMessageList[];
    commentMessages?: proto.IWebMessageInfo[];
    /** pinned messages older than the window */
    outOfWindowPinnedMessages?: proto.IWebMessageInfo[];
    themeMessage?: proto.IWebMessageInfo;
};
export declare const encodePollAddOptionMessage: ({ pollCreationMessageKey, addOption, metadata }: PollAddOptionMessage) => Buffer;
export declare const decodePollAddOptionMessage: (bytes: Uint8Array) => PollAddOptionMessage;
/** encodes a `GroupHistory` message (before compression) */
export declare const encodeGroupHistory: (history: GroupHistory) => Uint8Array;
/** decodes a `GroupHistory` message (after decompression); unknown fields are skipped */
export declare const decodeGroupHistory: (bytes: Uint8Array) => GroupHistory;
/** zlib (RFC 1950), as WA Web's `fflate.zlibSync` */
export declare const compressGroupHistory: (bytes: Uint8Array) => Buffer;
export declare const decompressGroupHistory: (bytes: Uint8Array, maxOutputLength?: number) => Buffer;
/** Whether a disappearing message has expired by `now` */
export declare const isExpiredDisappearingMessage: (msg: Pick<WAMessage, "message" | "messageTimestamp" | "ephemeralDuration" | "ephemeralStartTimestamp" | "keepInChat">, now: number) => boolean;
export declare const isGroupHistoryShareableMessage: (msg: Pick<WAMessage, "message" | "messageStubType"> & Partial<Pick<WAMessage, "isGroupStatus" | "statusKind">>) => boolean;
export type SelectGroupHistoryOptions = {
    /** unix seconds, defaults to now */
    now?: number;
    /** defaults to 100 */
    limit?: number;
    /** defaults to 30 days */
    timeLimitSeconds?: number;
};
/** Picks the messages WA Web would put in a bundle */
export declare const selectGroupHistoryMessages: (groupJid: string, messages: WAMessage[], { now, limit, timeLimitSeconds }?: SelectGroupHistoryOptions) => WAMessage[];
/** ABProp pinned_messages_m2_pin_max: how many current pins WA Web looks at */
export declare const GROUP_HISTORY_PIN_LIMIT = 1;
/** Picks pinned messages older than the window as `outOfWindowPinnedMessages` */
export declare const selectOutOfWindowPinnedMessages: (groupJid: string, pinned: WAMessage[], inWindow: WAMessage[], { now, timeLimitSeconds, limit }?: Omit<SelectGroupHistoryOptions, "limit"> & {
    limit?: number;
}) => WAMessage[];
/** Groups poll add-option messages into `uncountedAssociatedMessageLists`, one list per poll */
export declare const buildPollAddOptionLists: (shared: WAMessage[], pollAddOptions: WAMessage[], now?: number) => GroupHistoryAssociatedMessageList[];
/** Converts a stored message into the `WebMessageInfo` WA Web puts in a bundle */
export declare const toGroupHistoryWebMessageInfo: (msg: WAMessage) => proto.IWebMessageInfo;
/** WAWebMessageHistoryValidation.validateMessageHistoryBundle; throws a 400 Boom when invalid */
export declare const validateMessageHistoryBundle: (bundle: proto.Message.IMessageHistoryBundle) => void;
/** WAWebMessageHistoryValidation (shared by bundles and notices) */
export declare const validateMessageHistoryMetadata: (metadata: proto.Message.IMessageHistoryMetadata | null | undefined) => void;
/** whether one of my ids is in the bundle's historyReceivers */
export declare const isGroupHistoryReceiver: (metadata: proto.Message.IMessageHistoryMetadata | null | undefined, meIds: (string | undefined | null)[]) => boolean;
/** downloads, decrypts, inflates and decodes a bundle */
export declare const downloadGroupHistoryBundle: (bundle: proto.Message.IMessageHistoryBundle, opts?: MediaDownloadOptions) => Promise<GroupHistory>;
export type ProcessGroupHistoryOptions = {
    /** my PN jid (`creds.me.id`) */
    meId: string;
    /** my LID (`creds.me.lid`) */
    meLid?: string;
    /** unix seconds, defaults to now */
    now?: number;
};
/** Turns a decoded bundle into messages of the group, the way WA Web does */
export declare const processGroupHistoryBundle: (bundleMessage: Pick<WAMessage, "key" | "participant">, history: GroupHistory, { meId, meLid, now }: ProcessGroupHistoryOptions) => WAMessage[];
/** one entry of a bundle's `<reporting>` node */
export type GroupHistoryReportingToken = {
    /** id of the bundled message */
    stanzaId: string;
    /** 16-byte token, absent when the message has no reporting content */
    reportingToken?: Uint8Array;
    version?: number;
};
/** Reporting tokens for the messages of a bundle */
export declare const generateGroupHistoryReportingTokens: (encodedHistory: Uint8Array, bundleMessageSecret: Uint8Array, senderJid: string, groupJid: string) => GroupHistoryReportingToken[];
/** the `<reporting>` node of a bundle */
export declare const buildGroupHistoryReportingNode: (tokens: GroupHistoryReportingToken[]) => BinaryNode | undefined;