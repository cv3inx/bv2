import assert from 'node:assert/strict';
import test from 'node:test';
import RelayRtcTransport from '../lib/Voip/relay-transport.js';

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('a failed relay connection does not become an unhandled rejection', async () => {
    const transport = new RelayRtcTransport({ onTransportMessage() {}, onIceRtt() {} });
    transport._loadWrtc = async () => {
        throw new Error('wrtc unavailable');
    };
    const rejections = [];
    const onRejection = reason => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
        transport.updateRelayList({
            relays: [{
                relay_id: 1,
                token_id: 0,
                addresses: [{ protocol: 0, ipv4: '1.2.3.4', port: 3478 }]
            }],
            relay_tokens: ['token'],
            relay_key: 'key',
            relay_name: 'test'
        });
        await nextTurn();
        await nextTurn();
    }
    finally {
        process.off('unhandledRejection', onRejection);
    }
    assert.deepEqual(rejections, []);
    const connection = [...transport._connections.values()][0];
    assert.equal(connection.state, 'failed');
});

test('an ICE restart arms a timeout for a replacement channel that never opens', async () => {
    const transport = new RelayRtcTransport({ onTransportMessage() {}, onIceRtt() {} });
    transport._loadWrtc = async () => ({
        RTCPeerConnection: class {
            constructor() {
                this.iceConnectionState = 'new';
            }
            createDataChannel() {
                return {};
            }
            async createOffer() {
                return { sdp: '' };
            }
            async setLocalDescription() {}
            async setRemoteDescription() {}
            close() {}
        }
    });
    const info = { id: '1.2.3.4:3478', ip: '1.2.3.4', port: 3478, originalPort: 3478, isIPv6: false };
    const connection = transport._getOrCreateConnection(info);
    connection.hasNonStunPacketSent = true;
    await transport._restartIce(connection);
    assert.equal(connection.state, 'connecting');
    assert.ok(connection.connectionTimeout, 'a replacement channel must have a timeout');
    clearTimeout(connection.connectionTimeout);
});