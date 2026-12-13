export function useSingleFileAuthState(fileName: any, logger?: any): Promise<{
    state: {
        creds: any;
        keys: {
            get: (type: any, ids: any) => {};
            set: (data: any) => void;
        };
    };
    saveCreds: () => void;
    _flushCreds: () => Promise<void>;
    _destroy: () => void;
}>;
//# sourceMappingURL=use-single-file-auth-state.d.ts.map