// Handlers of a device wait for the database. Meanwhile the connection can be lost, which drops the descriptors of the
// entities, or the device can be removed, which drops all its details. The handlers looked both up again afterwards and
// failed with "Cannot read properties of undefined". Closing a connection could also end the adapter: the library drops
// the error listeners of the connection, but the socket can still report an error.

import { expect } from 'chai';
import { EventEmitter } from 'node:events';

/** The part of the adapter these tests call */
interface TestAdapter {
    addOrUpdateDevice(ip: string, apiPassword: string | undefined, encryptionKey: string | undefined): Promise<void>;
    removeDevice(ip: string): Promise<unknown>;
    objectCleanup(ip: string): Promise<void>;
    deviceManagement: { refreshDeviceList(): Promise<void>; onConnectResult(): void };
    errorHandler(codepart: string, error: unknown): void;
    updateConnectionStatus(...args: unknown[]): Promise<void>;
    stateSetCreate(id: string, ...args: unknown[]): Promise<void>;
}

/** Let all pending handlers run */
async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

describe('adapter: events of a device that is gone', () => {
    const corePath = require.resolve('@iobroker/adapter-core');
    const apiPath = require.resolve('@2colors/esphome-native-api');
    const mainPath = require.resolve('../main');
    const saved: Record<string, NodeJS.Module | undefined> = {};
    let createAdapter: (options: object) => TestAdapter;
    let clients: FakeClient[] = [];
    let timers: (() => unknown)[] = [];
    let views = 0;

    /** Connection of the library: disconnect() removes all listeners, also those of its socket */
    class FakeConnection extends EventEmitter {
        public connected = true;
        public frameHelper = Object.assign(new EventEmitter(), { socket: new EventEmitter() });

        public subscribeStatesService(): void {}
    }

    /** Stands in for the library Client: no network, events are emitted by the test */
    class FakeClient extends EventEmitter {
        public connection = new FakeConnection();

        constructor() {
            super();
            clients.push(this);
        }

        public connect(): void {}

        public disconnect(): void {
            if (this.connection.connected) {
                this.connection.connected = false;
                this.emit('disconnected');
            }
            this.connection.removeAllListeners();
            this.connection.frameHelper.removeAllListeners();
            this.connection.frameHelper.socket.removeAllListeners();
        }
    }

    /** Stands in for utils.Adapter: no databases, timers are run by the test */
    class FakeAdapter extends EventEmitter {
        public log = { debug(): void {}, info(): void {}, warn(): void {}, error(): void {}, silly(): void {} };
        public namespace = 'esphome.0';
        public host = 'test-host';
        public config = {};

        public encrypt(value: string): string {
            return value;
        }

        public decrypt(value: string): string {
            return value;
        }

        public extendObjectAsync(): Promise<void> {
            return Promise.resolve();
        }

        public delObjectAsync(): Promise<void> {
            return Promise.resolve();
        }

        public getObjectAsync(): Promise<null> {
            return Promise.resolve(null);
        }

        public getStateAsync(): Promise<null> {
            return Promise.resolve(null);
        }

        public getObjectViewAsync(): Promise<{ rows: [] }> {
            views++;
            return Promise.resolve({ rows: [] });
        }

        public setStateAsync(): Promise<void> {
            return Promise.resolve();
        }

        public setState(): Promise<void> {
            return Promise.resolve();
        }

        public setTimeout(callback: () => unknown): () => unknown {
            timers.push(callback);
            return callback;
        }

        public clearTimeout(timer: () => unknown): undefined {
            timers = timers.filter(entry => entry !== timer);
            return undefined;
        }

        public subscribeStates(): void {}
    }

    /**
     * Replace a module in the require cache
     *
     * @param path - resolved module path
     * @param exports - exports of the stand-in
     */
    function stub(path: string, exports: object): void {
        saved[path] = require.cache[path];
        require.cache[path] = { id: path, filename: path, loaded: true, exports } as unknown as NodeJS.Module;
    }

    /** A connected device with one entity, and what the adapter reported and wrote since */
    interface Setup {
        adapter: TestAdapter;
        client: FakeClient;
        entity: EventEmitter;
        errors: string[];
        written: string[];
        /** Runs the action as soon as the adapter waits for the next write of a state */
        duringWrite(action: () => unknown): void;
        /** Runs the action while the adapter waits for the update of the connection status */
        duringStatusUpdate(action: () => unknown): void;
    }

    /**
     * Connect a device and announce an entity
     *
     * @param ip - address of the device, a different one for every test as the details are kept in the module
     * @param type - type of the entity
     */
    async function setup(ip: string, type: string): Promise<Setup> {
        const adapter = createAdapter({});
        adapter.deviceManagement = { refreshDeviceList: () => Promise.resolve(), onConnectResult: () => {} };
        const errors: string[] = [];
        const written: string[] = [];
        let onWrite: (() => unknown) | undefined;
        let onStatus: (() => unknown) | undefined;
        adapter.errorHandler = (codepart, error) => {
            errors.push(`${codepart} ${String(error)}`);
        };
        adapter.stateSetCreate = async id => {
            written.push(id.split('.').pop()!);
            const action = onWrite;
            onWrite = undefined;
            await action?.();
        };
        adapter.updateConnectionStatus = async () => {
            const action = onStatus;
            onStatus = undefined;
            await action?.();
        };

        await adapter.addOrUpdateDevice(ip, undefined, undefined);
        const client = clients[clients.length - 1];
        client.emit('connected');
        client.emit('deviceInfo', { name: 'device', friendlyName: 'Device', macAddress: '00:00:5E:00:53:01' });
        await settle();
        const entity = Object.assign(new EventEmitter(), {
            id: 1,
            type,
            name: 'Entity',
            config: { key: 1, name: 'Entity', objectId: 'entity' },
        });
        client.emit('newEntity', entity);
        await settle();
        expect(entity.listenerCount('state'), 'the entity is set up').to.equal(1);
        expect(errors).to.deep.equal([]);
        written.length = 0;

        return {
            adapter,
            client,
            entity,
            errors,
            written,
            duringWrite: action => (onWrite = action),
            duringStatusUpdate: action => (onStatus = action),
        };
    }

    before(() => {
        stub(corePath, { Adapter: FakeAdapter });
        stub(apiPath, { Client: FakeClient, Discovery: class {} });
        delete require.cache[mainPath];
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        createAdapter = require('../main') as (options: object) => TestAdapter;
    });

    after(() => {
        delete require.cache[mainPath];
        for (const path of [corePath, apiPath]) {
            if (saved[path]) {
                require.cache[path] = saved[path];
            } else {
                delete require.cache[path];
            }
        }
    });

    beforeEach(() => {
        clients = [];
        timers = [];
        views = 0;
    });

    const light = { key: 1, state: true, brightness: 1, red: 1, green: 0.5, blue: 0, white: 0 };

    it('writes all values of a connected device', async () => {
        const { entity, errors, written } = await setup('192.0.2.20', 'Light');
        entity.emit('state', light);
        await settle();
        expect(errors).to.deep.equal([]);
        expect(written).to.include.members(['brightness', 'red', 'green', 'blue', 'white', 'colorHEX']);
    });

    it('ignores a state when the connection is lost before it is processed', async () => {
        const { client, entity, errors, written, duringStatusUpdate } = await setup('192.0.2.21', 'Sensor');
        duringStatusUpdate(() => client.disconnect());
        entity.emit('state', { key: 1, state: 21.5 });
        await settle();
        expect(errors).to.deep.equal([]);
        expect(written).to.deep.equal([]);
    });

    for (const [type, state, ip] of [
        ['Light', light, '192.0.2.22'],
        ['Climate', { key: 1, mode: 1, currentTemperature: 20.123, targetTemperature: 21 }, '192.0.2.23'],
        ['Cover', { key: 1, position: 1, tilt: 0 }, '192.0.2.24'],
    ] as const) {
        it(`stops writing the values of a ${type} when the connection is lost`, async () => {
            const { client, entity, errors, written, duringWrite } = await setup(ip, type);
            duringWrite(() => client.disconnect());
            entity.emit('state', state);
            await settle();
            expect(errors).to.deep.equal([]);
            expect(written).to.have.length(1);
        });

        it(`does not create the states of a ${type} again when the device is removed`, async () => {
            const address = ip.replace('.2.2', '.2.12');
            const { adapter, entity, errors, written, duringWrite } = await setup(address, type);
            duringWrite(() => adapter.removeDevice(address));
            entity.emit('state', state);
            await settle();
            expect(errors).to.deep.equal([]);
            expect(written).to.have.length(1);
        });
    }

    it('ignores late events of the client of a removed device', async () => {
        const { adapter, client, entity, errors } = await setup('192.0.2.30', 'Sensor');
        await adapter.removeDevice('192.0.2.30');
        const rejections: unknown[] = [];
        const onRejection = (reason: unknown): void => void rejections.push(reason);
        const others = process.listeners('unhandledRejection');
        process.removeAllListeners('unhandledRejection');
        process.on('unhandledRejection', onRejection);
        try {
            client.emit('error', new Error('Not connected'));
            client.emit('deviceInfo', { name: 'device', macAddress: '00:00:5E:00:53:01' });
            client.emit('initialized');
            client.emit('disconnected');
            entity.emit('state', { key: 1, state: 1 });
            await settle();
        } finally {
            process.removeListener('unhandledRejection', onRejection);
            others.forEach(listener => process.on('unhandledRejection', listener));
        }
        expect(rejections.map(String)).to.deep.equal([]);
        expect(errors).to.deep.equal([]);
        expect(timers).to.have.length(0);
    });

    it('does not clean up the objects of a removed device', async () => {
        const { adapter, client, errors } = await setup('192.0.2.31', 'Sensor');
        client.emit('initialized');
        await settle();
        expect(timers).to.have.length(1);
        await adapter.removeDevice('192.0.2.31');
        expect(timers, 'the timer is stopped').to.have.length(0);
        await adapter.objectCleanup('192.0.2.31');
        expect(errors).to.deep.equal([]);
        expect(views).to.equal(0);
    });

    it('does not add a device again that is removed while it waits for its reconnect', async () => {
        const { adapter } = await setup('192.0.2.32', 'Sensor');
        await adapter.addOrUpdateDevice('192.0.2.32', undefined, undefined);
        expect(timers).to.have.length(1);
        await adapter.removeDevice('192.0.2.32');
        expect(timers).to.have.length(0);
        expect(clients).to.have.length(1);
    });

    it('survives errors of a connection after it was closed', async () => {
        const { adapter, client } = await setup('192.0.2.33', 'Sensor');
        await adapter.removeDevice('192.0.2.33');
        const { connection } = client;
        for (const emitter of [connection, connection.frameHelper, connection.frameHelper.socket]) {
            expect(() => emitter.emit('error', new Error('write after end'))).not.to.throw();
        }
    });
});
