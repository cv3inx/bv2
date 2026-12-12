import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { MEDIA_HKDF_KEY_MAPPING, MEDIA_PATH_MAP } from '../lib/Defaults/index.js';
import { encryptedStream, getMediaKeys } from '../lib/Utils/messages-media.js';
import {
    CHAT_ANIMATED_WALLPAPER_PRESETS,
    CHAT_BUBBLE_PRESETS,
    CHAT_THEME_COLOR_PRESETS,
    CHAT_THEME_PRESETS,
    getChatThemeExamples,
    prepareChatThemeMessage
} from '../lib/Utils/chat-theme.js';

const logger = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(name => [name, () => {}]));
const settingOf = async content => (await prepareChatThemeMessage(content, { logger })).protocolMessage.chatThemeSetting;

test('chat theme solid color uses current proto fields', async () => {
    const setting = await settingOf('#ff69b4');
    assert.ok(setting.solidColor.backgroundLightArgb);
    assert.equal(setting.solidColor.backgroundLightArgb, 0xffff69b4);
    assert.equal(setting.solidColor.backgroundDarkArgb, 0xffff69b4);
    assert.equal(setting.clearTheme, null);
    assert.equal(setting.customImage, null);
});

test('chat theme presets and reset are accepted', async () => {
    const message = await prepareChatThemeMessage('pink', { logger });
    assert.equal(message.protocolMessage.chatThemeSetting.solidColor.backgroundLightArgb, 0xffff69b4);
    const reset = await prepareChatThemeMessage('reset', { logger });
    assert.equal(reset.protocolMessage.chatThemeSetting.clearTheme, true);
    assert.equal(CHAT_THEME_COLOR_PRESETS.pink, '#ff69b4');
});

test('animated wallpaper presets use native IDs without media upload', async () => {
    const expected = {
        gradient: 'gradient',
        iridescent: 'iridescent',
        aurora: 'aurora',
        'lava-lamp': 'lavaLamp'
    };
    assert.deepEqual(CHAT_ANIMATED_WALLPAPER_PRESETS, expected);
    for (const [alias, id] of Object.entries(expected)) {
        const message = await prepareChatThemeMessage({
            animatedWallpaper: alias,
            bubble: 'pink',
            dimLevel: 0.25
        }, {
            logger,
            upload() {
                assert.fail('animated wallpaper must not upload media');
            }
        });
        const setting = message.protocolMessage.chatThemeSetting;
        assert.equal(setting.animatedWallpaper.animatedWallpaperId, id);
        assert.equal(setting.animatedWallpaper.dimLevel, 0.25);
        assert.equal(setting.colorSchemeId, 'Pink');
        assert.equal(setting.customImage, null);
    }
    const direct = await prepareChatThemeMessage('lavaLamp', { logger });
    assert.equal(direct.protocolMessage.chatThemeSetting.animatedWallpaper.animatedWallpaperId, 'lavaLamp');
    const named = await prepareChatThemeMessage({ theme: 'aurora' }, { logger });
    assert.equal(named.protocolMessage.chatThemeSetting.animatedWallpaper.animatedWallpaperId, 'aurora');
    await assert.rejects(
        prepareChatThemeMessage({ animatedWallpaper: 'id-buatan-sendiri' }, { logger }),
        /animatedWallpaper must be/
    );
});

test('stock wallpaper IDs are available through theme without media upload', async () => {
    const catalog = getChatThemeExamples();
    const wallpapers = Object.entries(catalog.themes).filter(([, id]) => /^wallpaper(?:-|_)/.test(id));
    const ids = wallpapers.map(([, id]) => id);
    assert.equal(ids.length, 88);
    assert.equal(new Set(ids).size, 88);
    for (const [alias, id] of wallpapers) {
        assert.equal(alias, id.endsWith('_001') ? id.slice(0, -4) : id);
        const message = await prepareChatThemeMessage({
            theme: alias,
            bubble: 'pink',
            dimLevel: 0.25
        }, {
            logger,
            upload() {
                assert.fail('stock wallpaper must not upload media');
            }
        });
        const setting = message.protocolMessage.chatThemeSetting;
        assert.equal(setting.stockImage.stockImageId, id);
        assert.equal(setting.stockImage.dimLevel, 0.25);
        assert.equal(setting.colorSchemeId, 'Pink');
        assert.equal(setting.customImage, null);
        assert.equal(setting.animatedWallpaper, null);
    }
    const direct = await prepareChatThemeMessage('wallpaper_dusk_001', { logger });
    assert.equal(direct.protocolMessage.chatThemeSetting.stockImage.stockImageId, 'wallpaper_dusk_001');
});

test('chat theme rejects ambiguous or invalid input', async () => {
    await assert.rejects(prepareChatThemeMessage({}, { logger }), /exactly one/);
    await assert.rejects(prepareChatThemeMessage({ color: '#ff69b4', reset: true }, { logger }), /exactly one/);
    await assert.rejects(prepareChatThemeMessage('#xyz', { logger }), /#RRGGBB/);
    await assert.rejects(
        prepareChatThemeMessage({ bubble: 'warna-sembarangan' }, { logger }),
        /bubble is unknown/
    );
});

test('theme and bubble catalogs contain every WA Web scheme', () => {
    const catalog = getChatThemeExamples();
    assert.equal(Object.keys(CHAT_THEME_PRESETS).length, 49);
    assert.equal(Object.keys(catalog.themes).length, 137);
    assert.equal(CHAT_BUBBLE_PRESETS, CHAT_THEME_PRESETS);
    assert.equal(catalog.themes.pink, 'Pink');
    assert.equal(catalog.themes.wallpaper_bloom, 'wallpaper_bloom_001');
    assert.equal(catalog.themes.wallpaper_lion_HP, 'wallpaper_lion_HP_001');
    assert.equal(catalog.themes.wallpaper_happy_new_year_2027, 'wallpaper_happy_new_year_2027_001');
    assert.equal(catalog.themes.wallpaper_midnight_2027, 'wallpaper_midnight_2027_001');
    assert.equal(catalog.themes['wallpaper-00001'], 'wallpaper-00001');
    assert.equal(catalog.themes.wallpaper_bloom_001, undefined);
    assert.equal(catalog.bubbles['royal-blue-tonal'], 'Royal-Blue@Tonal');
    assert.equal(catalog.bubbles['default-blue-minimal'], 'Default-Blue@Minimal');
    assert.equal(catalog.bubbles['sunset-orange'], 'Sunset-Orange');
    assert.deepEqual(catalog.animatedWallpapers, CHAT_ANIMATED_WALLPAPER_PRESETS);
    assert.equal(catalog.animatedWallpapers['lava-lamp'], 'lavaLamp');
});

test('chat wallpaper uploads use the WhatsApp Chat Wallpaper HKDF info and wallpaper path', async () => {
    const plaintext = Buffer.from('wallpaper-pixels');
    const uploaded = await encryptedStream(plaintext, 'chat-wallpaper', {}, 'WhatsApp Chat Wallpaper Keys');
    try {
        const bytes = await fs.readFile(uploaded.encFilePath);
        const keys = await getMediaKeys(uploaded.mediaKey, 'chat-wallpaper', 'WhatsApp Chat Wallpaper Keys');
        const decipher = createDecipheriv('aes-256-cbc', keys.cipherKey, keys.iv);
        const decrypted = Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - 10)), decipher.final()]);
        assert.deepEqual(decrypted, plaintext);
        assert.equal(MEDIA_PATH_MAP['chat-wallpaper'], '/mms/chat-wallpaper-image');
        // WA wraps the mapped wallpaper type as `WhatsApp Chat Wallpaper Keys`.
        assert.equal(MEDIA_HKDF_KEY_MAPPING['chat-wallpaper'], 'Chat Wallpaper');
        assert.deepEqual(await getMediaKeys(uploaded.mediaKey, 'chat-wallpaper'), keys);
    }
    finally {
        await fs.rm(uploaded.encFilePath, { force: true });
    }
});
