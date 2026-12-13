export function makeEventBuffer(logger: any, maxListeners?: number): {
    process(handler: any): () => void;
    emit(event: any, evData: any): any;
    isBuffering(): boolean;
    buffer: () => void;
    flush: () => boolean;
    createBufferedFunction(work: any): (...args: any[]) => Promise<any>;
    on: (...args: any[]) => any;
    off: (...args: any[]) => any;
    removeAllListeners: (...args: any[]) => any;
    removeTrackedListeners(): void;
    destroy(): void;
};
export const DEFAULT_MAX_EVENT_LISTENERS: 64;
//# sourceMappingURL=event-buffer.d.ts.map