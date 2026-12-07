import { NewChatMessageCappingStatusType } from '../Types/index.js';

const toInteger = (value) => {
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    const parsed = Number.parseInt(String(value), 10);
    return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * Normalises the response of the new-chat message capping MEX query.
 *
 * WhatsApp returns quota values as decimal strings and uses -1 for an
 * unlimited quota. Keeping the raw response under `response` means callers can
 * still read fields that are not mapped here.
 */
export const normalizeNewChatMessageCap = (response) => {
    const totalQuota = toInteger(response?.total_quota);
    const usedQuota = toInteger(response?.used_quota);
    const status = response?.capping_status ?? NewChatMessageCappingStatusType.NONE;
    const unlimited = totalQuota === undefined || totalQuota < 0;
    return {
        ...response,
        status,
        capped: status === NewChatMessageCappingStatusType.CAPPED,
        warned: status === NewChatMessageCappingStatusType.FIRST_WARNING ||
            status === NewChatMessageCappingStatusType.SECOND_WARNING,
        unlimited,
        totalQuota,
        usedQuota,
        remaining: unlimited ? null : Math.max(totalQuota - (usedQuota ?? 0), 0),
        cycleStart: toInteger(response?.cycle_start_timestamp),
        cycleEnd: toInteger(response?.cycle_end_timestamp),
        serverTime: toInteger(response?.server_sent_timestamp),
        oteStatus: response?.ote_status,
        mvStatus: response?.mv_status,
        subscriptionStatus: response?.subscription_status,
        response
    };
};