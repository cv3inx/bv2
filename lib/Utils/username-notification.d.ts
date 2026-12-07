export type UsernameNotification = {
    operation: 'UsernameSetNotification' | 'UsernameDeleteNotification' | 'UsernameUpdateNotification' | 'AccountSyncUsernameNotification';
    id: string | null;
    username: string | null;
    displayName: string | null;
    state: string | null;
    pin: string | null;
    context: string | null;
    hash: string | null;
    self: boolean;
    hasInfo: boolean;
};
export declare const normalizeUsernameJid: (jid: unknown) => string | null;
export declare const parseUsernameNotification: (operation: string, data: any) => UsernameNotification | null;