import assert from 'node:assert/strict';
import test from 'node:test';
import { participantLidPairs } from '../lib/Socket/groups.js';
import { WAMessageStubType } from '../lib/Types/index.js';
import { isRealMessage } from '../lib/Utils/process-message.js';

test('participantLidPairs keeps only participants that carry both addresses', () => {
    assert.deepEqual(participantLidPairs([
        { id: '1@lid', phoneNumber: '62811@s.whatsapp.net' },
        { id: '62822@s.whatsapp.net', lid: '2@lid' },
        { id: '3@lid' }
    ]), [
        { lid: '1@lid', pn: '62811@s.whatsapp.net' },
        { lid: '2@lid', pn: '62822@s.whatsapp.net' }
    ]);
    assert.deepEqual(participantLidPairs(undefined), []);
});

test('isRealMessage counts missed calls and being added, not other stubs', () => {
    const key = { remoteJid: '123@g.us', id: 'x' };
    assert.equal(isRealMessage({ key, messageStubType: WAMessageStubType.CALL_MISSED_VOICE }), true);
    const added = { key, messageStubType: WAMessageStubType.GROUP_PARTICIPANT_ADD, messageStubParameters: [JSON.stringify({ id: '9@lid', phoneNumber: '62811@s.whatsapp.net' })] };
    assert.equal(isRealMessage(added, ['62811:3@s.whatsapp.net']), true);
    assert.equal(isRealMessage(added, ['62899@s.whatsapp.net']), false);
    assert.equal(isRealMessage(added), false);
    assert.equal(isRealMessage({ key, messageStubType: WAMessageStubType.GROUP_CHANGE_SUBJECT, messageStubParameters: ['x'] }), false);
    assert.equal(isRealMessage({ key, message: { conversation: 'hi' } }), true);
    assert.equal(isRealMessage({ key, message: { reactionMessage: { text: '👍' } } }), false);
});
