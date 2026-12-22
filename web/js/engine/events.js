// The connection on which the server says that something changed.

import { clientName } from './api.js';

const SILENCE = 75_000;
/** A connection quiet for longer than a heartbeat may have died while the app slept. */
const DOUBTFUL = 35_000;
const FIRST_WAIT = 1_000;
const LONGEST_WAIT = 60_000;

export const CLOSED_REVOKED = 4001;
export const CLOSED_SIGNED_OUT = 4002;
export const CLOSED_TOO_OLD = 4003;
const CLOSED_REPLACED = 4004;

export class EventStream {
    /** onRefused gets the close code of a connection that shouldn't be tried again. */
    constructor({ onConnected, onLost, onMessage, onRefused }) {
        Object.assign(this, { onConnected, onLost, onMessage, onRefused });
        this.running = false;
        this.socket = null;
        this.wait = FIRST_WAIT;
    }

    start() {
        if (this.running) return;
        this.running = true;
        this.wait = FIRST_WAIT;
        this.connect();
    }

    stop() {
        this.running = false;
        this.disconnect();
    }

    /** The person is back, or the network is: don't wait any longer. */
    wake() {
        if (!this.running) return;
        if (this.socket && Date.now() - this.lastHeard < DOUBTFUL) return;
        this.wait = FIRST_WAIT;
        this.connect();
    }

    connect() {
        this.disconnect();
        const url = new URL('/api/v1/events', location.href);
        url.protocol = url.protocol.replace('http', 'ws');
        url.searchParams.set('client', clientName());
        const socket = new WebSocket(url);
        this.socket = socket;
        this.heard();
        socket.onmessage = (e) => {
            if (socket !== this.socket) return;
            this.heard();
            const message = JSON.parse(e.data);
            if (message.type === 'hello') {
                this.wait = FIRST_WAIT;
                this.onConnected();
            } else if (message.type !== 'ping') {
                this.onMessage(message);
            }
        };
        socket.onclose = (e) => {
            if (socket !== this.socket) return;
            this.disconnect();
            if (e.code === CLOSED_REPLACED) return; // another tab has it until this one is used again
            if (e.code === CLOSED_REVOKED || e.code === CLOSED_SIGNED_OUT || e.code === CLOSED_TOO_OLD) {
                this.running = false;
                this.onRefused(e.code);
                return;
            }
            this.reconnectLater();
        };
    }

    disconnect() {
        clearTimeout(this.silence);
        clearTimeout(this.retry);
        const socket = this.socket;
        this.socket = null;
        if (!socket) return;
        socket.close();
        this.onLost();
    }

    heard() {
        this.lastHeard = Date.now();
        clearTimeout(this.silence);
        this.silence = setTimeout(() => {
            this.disconnect();
            this.reconnectLater();
        }, SILENCE);
    }

    reconnectLater() {
        this.retry = setTimeout(() => this.connect(), this.wait * (1 + Math.random() / 2));
        this.wait = Math.min(this.wait * 2, LONGEST_WAIT);
    }
}
