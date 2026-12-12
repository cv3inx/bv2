export declare const canCarryStickerSound: (jid: string | undefined) => boolean;
export declare const readStickerSound: (sound: any, opts?: any) => Promise<{
    audio: Buffer;
    mimetype: string;
    seconds: number;
}>;
export declare const wrapSoundSticker: (content: any) => any;
