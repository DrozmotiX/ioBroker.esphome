// The 'error' handler of a device connection logs a known error once per outage: the first error sets
// clientDetails[host].connectionError, reconnect attempts that fail the same way stay silent until the device was
// connected again. #586: the "Invalid password" branch checked clientDetails.connectionError (always undefined), so
// the error was logged on every reconnect.

import { expect } from 'chai';
import { EventEmitter } from 'node:events';

/** The part of the adapter these tests call */
interface ErrorAdapter {
    addOrUpdateDevice(ip: string, apiPassword: string | undefined, encryptionKey: string | undefined): Promise<void>;
}

describe('adapter: connection errors are logged once per outage', () => {
    const corePath = require.resolve('@iobroker/adapter-core');
    const apiPath = require.resolve('@2colors/esphome-native-api');
    const mainPath = require.resolve('../main');
    const saved: Record<string, NodeJS.Module | undefined> = {};
    let createAdapter: (options: object) => ErrorAdapter;
    let errors: string[] = [];
    let warnings: string[] = [];
    let clients: FakeClient[] = [];

    /** Stands in for the library Client: no network, errors are emitted by the test */
    class FakeClient extends EventEmitter {
        public connection = Object.assign(new EventEmitter(), { frameHelper: { socket: new EventEmitter() } });

        constructor() {
            super();
            clients.push(this);
        }

        public connect(): void {}

        public disconnect(): void {}
    }

    /** Stands in for utils.Adapter: no databases, error log lines are recorded */
    class FakeAdapter extends EventEmitter {
        public log = {
            debug(): void {},
            info(): void {},
            warn(message: string): void {
                warnings.push(message);
            },
            error(message: string): void {
                errors.push(message);
            },
        };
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

        public setStateAsync(): Promise<void> {
            return Promise.resolve();
        }

        public setState(): Promise<void> {
            return Promise.resolve();
        }

        public clearTimeout(): undefined {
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

    /**
     * Emit an error on the device client and wait for the async handler
     *
     * @param client - fake client of the device
     * @param message - error message
     */
    async function emitError(client: FakeClient, message: string): Promise<void> {
        client.emit('error', new Error(message));
        await new Promise(resolve => setImmediate(resolve));
    }

    before(() => {
        stub(corePath, { Adapter: FakeAdapter });
        stub(apiPath, { Client: FakeClient, Discovery: class {} });
        delete require.cache[mainPath];
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        createAdapter = require('../main') as (options: object) => ErrorAdapter;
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
        errors = [];
        warnings = [];
        clients = [];
    });

    for (const [name, message, ip] of [
        ['a wrong API password', 'Invalid password', '192.0.2.10'],
        ['a missing encryption key', 'Encryption expected', '192.0.2.11'],
        ['an unreachable device', 'connect EHOSTUNREACH 192.0.2.12:6053', '192.0.2.12'],
    ]) {
        it(`${name} is logged once, not on every reconnect`, async () => {
            const adapter = createAdapter({});
            await adapter.addOrUpdateDevice(ip, 'secret', undefined);
            expect(clients).to.have.length(1);

            await emitError(clients[0], message);
            await emitError(clients[0], message);
            await emitError(clients[0], message);

            expect(errors.filter(line => line.includes(ip))).to.have.length(1);
        });
    }

    for (const [message, ip] of [
        ['Invalid wire type', '192.0.2.13'],
        ["Cannot read properties of undefined (reading 'deserializeBinary')", '192.0.2.14'],
    ]) {
        it(`explains ${message} once per outage`, async () => {
            const adapter = createAdapter({});
            await adapter.addOrUpdateDevice(ip, undefined, undefined);
            await emitError(clients[0], message);
            await emitError(clients[0], message);
            expect(warnings).to.have.length(1);
            expect(warnings[0]).to.include(ip).and.to.include('encryption').and.to.include('ESPHome version');
            expect(errors.filter(line => line.includes(ip))).to.deep.equal([]);
            clients[0].emit('connected');
            await new Promise(resolve => setImmediate(resolve));
            await emitError(clients[0], message);
            expect(warnings).to.have.length(2);
        });
    }
});
