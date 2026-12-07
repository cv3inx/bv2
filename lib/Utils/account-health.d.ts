import type { NewChatMessageCapInfo, NewChatMessageCapState } from '../Types/State.js';
/**
 * Normalises the response of the new-chat message capping MEX query.
 * Quota strings become numbers, `remaining` never goes below zero, and an
 * absent or negative `total_quota` is reported as `unlimited`.
 */
export declare const normalizeNewChatMessageCap: (response?: NewChatMessageCapInfo | Record<string, unknown>) => NewChatMessageCapState;