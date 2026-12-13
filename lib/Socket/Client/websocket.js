import WebSocket from 'ws';
import { DEFAULT_ORIGIN } from '../../Defaults/index.js';
import { AbstractSocketClient } from './types.js';
export class WebSocketClient extends AbstractSocketClient {
    constructor() {
        super(...arguments);
        this.socket = null;
    }
    get isOpen() {
        return this.socket?.readyState === WebSocket.OPEN;
    }
    get isClosed() {
        return this.socket === null || this.socket?.readyState === WebSocket.CLOSED;
    }
    get isClosing() {
        return this.socket === null || this.socket?.readyState === WebSocket.CLOSING;
    }
    get isConnecting() {
        return this.socket?.readyState === WebSocket.CONNECTING;
    }
    connect() {
        if (this.socket) {
            return;
        }
        this.socket = new WebSocket(this.url, {
            origin: DEFAULT_ORIGIN,
            headers: this.config.options?.headers,
            handshakeTimeout: this.config.connectTimeoutMs,
            timeout: this.config.connectTimeoutMs,
            agent: this.config.agent
        });
        this.socket.setMaxListeners(0);
        const events = ['close', 'error', 'upgrade', 'message', 'open', 'ping', 'pong', 'unexpected-response'];
        for (const event of events) {
            this.socket?.on(event, (...args) => this.emit(event, ...args));
        }
    }
    async close(timeoutMs = 10_000) {
        const socket = this.socket;
        if (!socket) {
            return;
        }
        if (socket.readyState === WebSocket.CLOSED) {
            this.socket = null;
            return;
        }
        // A half-open TCP connection may never answer the closing handshake. Reconnect must not
        // wait forever for a socket that the old session has already abandoned.
        let timer;
        let onClosed;
        const closePromise = new Promise(resolve => {
            onClosed = resolve;
            socket.once('close', onClosed);
            socket.once('error', onClosed);
            timer = setTimeout(() => {
                // close() can wait forever for a half-open TCP socket. Abort it so the next
                // reconnect does not inherit its handle and forwarding listeners.
                try {
                    socket.terminate();
                } catch { }
                resolve();
            }, Math.max(0, timeoutMs));
        });
        try {
            socket.close();
        } catch { }
        await closePromise;
        clearTimeout(timer);
        socket.off('close', onClosed);
        socket.off('error', onClosed);
        if (this.socket === socket) {
            this.socket = null;
        }
    }
    send(str, cb) {
        this.socket?.send(str, cb);
        return Boolean(this.socket);
    }
}
//# sourceMappingURL=websocket.js.map