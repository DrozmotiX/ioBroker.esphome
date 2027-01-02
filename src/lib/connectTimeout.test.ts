import { Client } from '@2colors/esphome-native-api';
import { expect } from 'chai';
import { EventEmitter, once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { CONNECT_TIMEOUT_MS, limitConnectTime } from './connectTimeout';

/** Stands in for the timers of the adapter, the test runs them */
class FakeTimers {
    public pending = new Map<number, { callback: () => void; ms: number }>();
    public started = 0;

    public setTimeout(callback: () => void, ms: number): ioBroker.Timeout {
        this.pending.set(++this.started, { callback, ms });
        return this.started as unknown as ioBroker.Timeout;
    }

    public clearTimeout(timer: ioBroker.Timeout | undefined): void {
        this.pending.delete(timer as unknown as number);
    }

    public run(): void {
        const timers = [...this.pending.values()];
        this.pending.clear();
        timers.forEach(({ callback }) => callback());
    }
}

/** Stands in for the socket of the library */
class FakeSocket extends EventEmitter {
    public errors: (Error & { code?: string })[] = [];

    public destroy(error: Error): void {
        this.errors.push(error);
        this.emit('close');
    }
}

describe('connectTimeout', () => {
    let timers: FakeTimers;
    let socket: FakeSocket;

    beforeEach(() => {
        timers = new FakeTimers();
        socket = new FakeSocket();
        limitConnectTime(socket, '192.168.0.10', timers);
    });

    it('ends an attempt without an answer with the error of the operating system', () => {
        socket.emit('connectionAttempt');
        expect([...timers.pending.values()].map(({ ms }) => ms)).to.deep.equal([CONNECT_TIMEOUT_MS]);
        timers.run();
        expect(socket.errors).to.have.lengthOf(1);
        expect(socket.errors[0].code).to.equal('ETIMEDOUT');
        expect(socket.errors[0].message).to.equal('connect ETIMEDOUT 192.168.0.10');
    });

    it('limits every further attempt as well', () => {
        for (let attempt = 1; attempt <= 3; attempt++) {
            socket.emit('connectionAttempt');
            timers.run();
            expect(socket.errors).to.have.lengthOf(attempt);
        }
    });

    it('leaves a connection alone once it is established', () => {
        socket.emit('connectionAttempt');
        socket.emit('connect');
        expect(timers.pending.size).to.equal(0);
    });

    it('does not wait any longer when the attempt fails on its own', () => {
        socket.emit('connectionAttempt');
        socket.emit('close');
        expect(timers.pending.size).to.equal(0);
    });

    it('sees the first attempt and the reconnects of the library', async function () {
        this.timeout(20000);
        // A port nobody listens on any more: every attempt fails and the library tries again
        const server = createServer().listen(0, '127.0.0.1');
        await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        server.close();
        await once(server, 'close');
        const client = new Client({ host: '127.0.0.1', port, reconnect: true, reconnectInterval: 10 });
        client.on('error', () => {});
        const { connection } = client;
        const clientTimers = new FakeTimers();
        limitConnectTime(connection.frameHelper.socket, '127.0.0.1', clientTimers);
        let attempts = 0;
        const secondFailed = new Promise<void>(resolve => {
            connection.frameHelper.on('close', () => ++attempts === 2 && resolve());
        });
        client.connect();
        await secondFailed;
        client.disconnect();
        expect(clientTimers.started).to.equal(2);
        expect(clientTimers.pending.size).to.equal(0);
    });
});
