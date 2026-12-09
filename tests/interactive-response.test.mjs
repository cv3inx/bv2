import assert from 'node:assert/strict';
import test from 'node:test';
import { getInteractiveResponse } from '../lib/index.js';

test('getInteractiveResponse reads buttons, lists and native flow replies', () => {
    assert.deepEqual(getInteractiveResponse({
        key: { id: '1', remoteJid: '123@s.whatsapp.net' },
        message: {
            buttonsResponseMessage: {
                selectedButtonId: 'yes',
                selectedDisplayText: 'Yes',
                contextInfo: { stanzaId: 'q1', participant: '1@s.whatsapp.net' }
            }
        }
    }), { type: 'buttons', id: 'yes', text: 'Yes', quotedId: 'q1', quotedParticipant: '1@s.whatsapp.net' });
    assert.deepEqual(getInteractiveResponse({
        listResponseMessage: {
            title: 'Pick',
            singleSelectReply: { selectedRowId: 'row-1' },
            contextInfo: {}
        }
    }), { type: 'list', id: 'row-1', title: 'Pick', description: undefined, quotedId: undefined, quotedParticipant: undefined });
    const native = getInteractiveResponse({
        viewOnceMessage: {
            message: {
                interactiveResponseMessage: {
                    nativeFlowResponseMessage: { name: 'flow', paramsJson: '{"id":"p1"}' },
                    body: { text: 'Picked' },
                    contextInfo: {}
                }
            }
        }
    });
    assert.equal(native.type, 'native_flow');
    assert.equal(native.id, 'p1');
    assert.deepEqual(native.params, { id: 'p1' });
    assert.equal(native.text, 'Picked');
    assert.equal(getInteractiveResponse({ conversation: 'plain' }), undefined);
});