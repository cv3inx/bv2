export declare enum SyncState {
    Connecting = 0,
    AwaitingInitialSync = 1,
    Syncing = 2,
    Online = 3
}
export type ReachoutTimelockState = {
    isActive?: boolean;
    timeEnforcementEnds?: Date;
    enforcementType?: ReachoutTimelockEnforcementType;
};
export declare enum ReachoutTimelockEnforcementType {
    BIZ_COMMERCE_VIOLATION_ALCOHOL = "BIZ_COMMERCE_VIOLATION_ALCOHOL",
    BIZ_COMMERCE_VIOLATION_ADULT = "BIZ_COMMERCE_VIOLATION_ADULT",
    BIZ_COMMERCE_VIOLATION_ANIMALS = "BIZ_COMMERCE_VIOLATION_ANIMALS",
    BIZ_COMMERCE_VIOLATION_BODY_PARTS_FLUIDS = "BIZ_COMMERCE_VIOLATION_BODY_PARTS_FLUIDS",
    BIZ_COMMERCE_VIOLATION_DATING = "BIZ_COMMERCE_VIOLATION_DATING",
    BIZ_COMMERCE_VIOLATION_DIGITAL_SERVICES_PRODUCTS = "BIZ_COMMERCE_VIOLATION_DIGITAL_SERVICES_PRODUCTS",
    BIZ_COMMERCE_VIOLATION_DRUGS = "BIZ_COMMERCE_VIOLATION_DRUGS",
    BIZ_COMMERCE_VIOLATION_DRUGS_ONLY_OTC = "BIZ_COMMERCE_VIOLATION_DRUGS_ONLY_OTC",
    BIZ_COMMERCE_VIOLATION_GAMBLING = "BIZ_COMMERCE_VIOLATION_GAMBLING",
    BIZ_COMMERCE_VIOLATION_HEALTHCARE = "BIZ_COMMERCE_VIOLATION_HEALTHCARE",
    BIZ_COMMERCE_VIOLATION_REAL_FAKE_CURRENCY = "BIZ_COMMERCE_VIOLATION_REAL_FAKE_CURRENCY",
    BIZ_COMMERCE_VIOLATION_SUPPLEMENTS = "BIZ_COMMERCE_VIOLATION_SUPPLEMENTS",
    BIZ_COMMERCE_VIOLATION_TOBACCO = "BIZ_COMMERCE_VIOLATION_TOBACCO",
    BIZ_COMMERCE_VIOLATION_VIOLENT_CONTENT = "BIZ_COMMERCE_VIOLATION_VIOLENT_CONTENT",
    BIZ_COMMERCE_VIOLATION_WEAPONS = "BIZ_COMMERCE_VIOLATION_WEAPONS",
    BIZ_QUALITY = "BIZ_QUALITY",
    /** This means there is no restriction. */
    DEFAULT = "DEFAULT",
    WEB_COMPANION_ONLY = "WEB_COMPANION_ONLY"
}
export declare enum NewChatMessageCappingStatusType {
    NONE = "NONE",
    FIRST_WARNING = "FIRST_WARNING",
    SECOND_WARNING = "SECOND_WARNING",
    CAPPED = "CAPPED"
}
export declare enum NewChatMessageCappingMVStatusType {
    NOT_ELIGIBLE = "NOT_ELIGIBLE",
    NOT_ACTIVE = "NOT_ACTIVE",
    ACTIVE = "ACTIVE",
    ACTIVE_UPGRADE_AVAILABLE = "ACTIVE_UPGRADE_AVAILABLE"
}
export declare enum NewChatMessageCappingOTEStatusType {
    NOT_ELIGIBLE = "NOT_ELIGIBLE",
    ELIGIBLE = "ELIGIBLE",
    ACTIVE_IN_CURRENT_CYCLE = "ACTIVE_IN_CURRENT_CYCLE",
    EXHAUSTED = "EXHAUSTED"
}
/** Raw shape sent by WhatsApp over MEX. Numeric fields may arrive as strings. */
export type NewChatMessageCapInfo = {
    total_quota?: number | string;
    used_quota?: number | string;
    cycle_start_timestamp?: number | string;
    cycle_end_timestamp?: number | string;
    server_sent_timestamp?: number | string;
    ote_status?: NewChatMessageCappingOTEStatusType;
    mv_status?: NewChatMessageCappingMVStatusType;
    capping_status?: NewChatMessageCappingStatusType;
    subscription_status?: string;
};
/** Normalised result of `sock.fetchNewChatMessageCap()`. Raw server fields remain on it. */
export type NewChatMessageCapState = NewChatMessageCapInfo & {
    status: NewChatMessageCappingStatusType;
    capped: boolean;
    warned: boolean;
    /** true when the server omits the quota or sends a negative quota */
    unlimited: boolean;
    totalQuota?: number;
    usedQuota?: number;
    /** null when unlimited; never negative otherwise */
    remaining: number | null;
    /** unix seconds */
    cycleStart?: number;
    /** unix seconds */
    cycleEnd?: number;
    /** unix seconds */
    serverTime?: number;
    oteStatus?: NewChatMessageCappingOTEStatusType;
    mvStatus?: NewChatMessageCappingMVStatusType;
    subscriptionStatus?: string;
    /** raw MEX response, for fields not mapped above */
    response: any;
};