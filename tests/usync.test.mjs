import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOnWhatsAppResults } from '../lib/Socket/socket.js';
import { USyncBotProfileProtocol } from '../lib/WAUSync/Protocols/UsyncBotProfileProtocol.js';
import { USyncBusinessProtocol } from '../lib/WAUSync/Protocols/USyncBusinessProtocol.js';
import { USyncQuery } from '../lib/WAUSync/USyncQuery.js';

test('onWhatsApp keeps negative contact rows and treats a failed query as empty', () => {
    assert.deepEqual(
        parseOnWhatsAppResults({
            list: [
                { id: '111@s.whatsapp.net', contact: true },
                { id: '222@s.whatsapp.net', contact: false }
            ]
        }),
        [
            { jid: '111@s.whatsapp.net', exists: true },
            { jid: '222@s.whatsapp.net', exists: false }
        ]
    );
    assert.deepEqual(parseOnWhatsAppResults(undefined), []);
    assert.deepEqual(parseOnWhatsAppResults({ list: undefined }), []);

    const parsed = new USyncQuery().withContactProtocol().parseUSyncQueryResult({
        attrs: { type: 'result' },
        content: [{
            tag: 'usync',
            attrs: {},
            content: [{
                tag: 'list',
                attrs: {},
                content: [{
                    tag: 'user',
                    attrs: { jid: '222@s.whatsapp.net' },
                    content: [{ tag: 'contact', attrs: { type: 'out' } }]
                }]
            }]
        }]
    });
    assert.deepEqual(parseOnWhatsAppResults(parsed), [{ jid: '222@s.whatsapp.net', exists: false }]);
});

test('bot profile parser reads the bot node itself', () => {
    const protocol = new USyncBotProfileProtocol();
    const botNode = {
        tag: 'bot',
        attrs: { jid: 'bot@s.whatsapp.net' },
        content: [{
            tag: 'profile',
            attrs: { persona_id: 'persona-1' },
            content: [
                { tag: 'name', attrs: {}, content: 'Helper' },
                { tag: 'commands', attrs: {}, content: [{ tag: 'description', attrs: {}, content: 'Commands' }] }
            ]
        }]
    };
    const parsed = protocol.parser(botNode);
    assert.equal(parsed.personaId, 'persona-1');
    assert.equal(parsed.name, 'Helper');
    assert.equal(parsed.commandsDescription, 'Commands');
    assert.equal(protocol.parser({ tag: 'bot', attrs: {}, content: [] }), null);
});

test('USync query parsing keeps the bot profile in the result list', () => {
    const query = new USyncQuery().withBotProfileProtocol();
    const result = {
        attrs: { type: 'result' },
        content: [{
            tag: 'usync',
            attrs: {},
            content: [{
                tag: 'list',
                attrs: {},
                content: [{
                    tag: 'user',
                    attrs: { jid: 'bot@s.whatsapp.net' },
                    content: [{
                        tag: 'bot',
                        attrs: {},
                        content: [{
                            tag: 'profile',
                            attrs: { persona_id: 'persona-2' },
                            content: []
                        }]
                    }]
                }]
            }]
        }]
    };
    const parsed = query.parseUSyncQueryResult(result);
    assert.equal(parsed.list[0].bot.personaId, 'persona-2');
});

test('business protocol supports verified-name-only mode', () => {
    const protocol = new USyncBusinessProtocol(null);
    assert.deepEqual(protocol.getQueryElement().content, [{ tag: 'verified_name', attrs: {} }]);
});