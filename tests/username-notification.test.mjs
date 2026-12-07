import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeUsernameJid, parseUsernameNotification } from '../lib/Utils/username-notification.js';

test('username notification jids accept a bare lid', () => {
    assert.equal(normalizeUsernameJid('123456'), '123456@lid');
    assert.equal(normalizeUsernameJid('123456@lid'), '123456@lid');
    assert.equal(normalizeUsernameJid(''), null);
    assert.equal(normalizeUsernameJid(undefined), null);
});

test('username set and delete notifications are parsed', () => {
    const set = parseUsernameNotification('UsernameSetNotification', {
        xwa2_notify_username_on_change: { username: 'elaina', lid: '123456@lid' }
    });
    assert.equal(set.id, '123456@lid');
    assert.equal(set.username, 'elaina');
    assert.equal(set.self, false);
    assert.equal(set.hasInfo, true);
    const del = parseUsernameNotification('UsernameDeleteNotification', {
        xwa2_notify_username_delete: { lid: '123456@lid', display_name: 'Elaina' }
    });
    assert.equal(del.username, null);
    assert.equal(del.displayName, 'Elaina');
});

test('username side-subscription and account-sync notifications are parsed', () => {
    const sideSub = parseUsernameNotification('UsernameUpdateNotification', {
        xwa2_notify_username_on_update_side_sub: { hash: 'abc123' }
    });
    assert.equal(sideSub.id, null);
    assert.equal(sideSub.hash, 'abc123');
    const sync = parseUsernameNotification('AccountSyncUsernameNotification', {
        xwa2_notify_wa_user: {
            lid_jid: '999@lid',
            username_info: { username: 'elaina', state: 'ACTIVE', pin: '1234', context: 'USER_INPUT' }
        }
    });
    assert.equal(sync.id, '999@lid');
    assert.equal(sync.username, 'elaina');
    assert.equal(sync.state, 'ACTIVE');
    assert.equal(sync.pin, '1234');
    assert.equal(sync.self, true);
    assert.equal(sync.hasInfo, true);
});

test('malformed username notifications are rejected', () => {
    const badPin = parseUsernameNotification('AccountSyncUsernameNotification', {
        xwa2_notify_wa_user: { lid_jid: '999@lid', username_info: { username: 'elaina', pin: '12' } }
    });
    assert.equal(badPin.pin, null);
    assert.equal(parseUsernameNotification('UsernameSetNotification', {}), null);
    assert.equal(parseUsernameNotification('UnknownNotification', {}), null);
});