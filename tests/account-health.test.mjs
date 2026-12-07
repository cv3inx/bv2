import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { QueryIds } from '../lib/Types/Mex.js';
import { normalizeNewChatMessageCap } from '../lib/Utils/account-health.js';

test('new chat message cap uses the WA Web thread-cap query', () => {
    assert.equal(QueryIds.MESSAGE_CAPPING_INFO, '27910975521856601');
    const socketSource = readFileSync(new URL('../lib/Socket/socket.js', import.meta.url), 'utf8');
    assert.match(socketSource, /type: 'INDIVIDUAL_NEW_CHAT_THREAD'/);
    assert.doesNotMatch(socketSource, /INDIVIDUAL_NEW_CHAT_MSG/);
});

test('new chat message cap normalises quota strings and cycle timestamps', () => {
    const response = {
        total_quota: '100',
        used_quota: '25',
        capping_status: 'FIRST_WARNING',
        cycle_start_timestamp: '1700000000',
        cycle_end_timestamp: '1700086400',
        server_sent_timestamp: '1700000123',
        ote_status: 'ELIGIBLE',
        mv_status: 'NOT_ACTIVE',
        subscription_status: 'ACTIVE'
    };
    const cap = normalizeNewChatMessageCap(response);
    assert.deepEqual(
        {
            status: cap.status,
            capped: cap.capped,
            warned: cap.warned,
            unlimited: cap.unlimited,
            totalQuota: cap.totalQuota,
            usedQuota: cap.usedQuota,
            remaining: cap.remaining,
            cycleStart: cap.cycleStart,
            cycleEnd: cap.cycleEnd,
            serverTime: cap.serverTime,
            oteStatus: cap.oteStatus,
            mvStatus: cap.mvStatus,
            subscriptionStatus: cap.subscriptionStatus
        },
        {
            status: 'FIRST_WARNING',
            capped: false,
            warned: true,
            unlimited: false,
            totalQuota: 100,
            usedQuota: 25,
            remaining: 75,
            cycleStart: 1700000000,
            cycleEnd: 1700086400,
            serverTime: 1700000123,
            oteStatus: 'ELIGIBLE',
            mvStatus: 'NOT_ACTIVE',
            subscriptionStatus: 'ACTIVE'
        }
    );
    assert.equal(cap.response, response, 'the raw response stays available');
    assert.equal(cap.total_quota, '100', 'legacy raw fields stay on the result');
});

test('new chat message cap handles capped, exhausted and unlimited quotas', () => {
    const capped = normalizeNewChatMessageCap({ total_quota: '10', used_quota: '20', capping_status: 'CAPPED' });
    assert.equal(capped.capped, true);
    assert.equal(capped.warned, false);
    assert.equal(capped.remaining, 0);
    const warning = normalizeNewChatMessageCap({ capping_status: 'SECOND_WARNING' });
    assert.equal(warning.warned, true);
    const unlimited = normalizeNewChatMessageCap({ total_quota: '-1', used_quota: '100' });
    assert.equal(unlimited.unlimited, true);
    assert.equal(unlimited.remaining, null);
    const missing = normalizeNewChatMessageCap({});
    assert.equal(missing.status, 'NONE');
    assert.equal(missing.unlimited, true);
    assert.equal(missing.remaining, null);
});