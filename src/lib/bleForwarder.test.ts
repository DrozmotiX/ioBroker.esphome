import type { Client, DeviceInfoResponse } from '@2colors/esphome-native-api';
import { expect } from 'chai';
import { EventEmitter } from 'node:events';
import {
    BleForwarder,
    MAX_ADVERTISEMENTS_PER_MESSAGE,
    RADIO_ADVERTISEMENTS,
    RADIO_REGISTER,
    RADIO_UNREGISTER,
    bleTargetInstance,
    isBluetoothProxy,
    macFromAddress,
    radioId,
    supportsRawAdvertisements,
    toGatewayAdvertisement,
    type BleForwarderAdapter,
    type GatewayAdvertisement,
    type RawAdvertisement,
} from './bleForwarder';

// The protobuf classes of the client library, to build messages as the frame helper emits them
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the library has no types for this file
const { pb } = require('@2colors/esphome-native-api/lib/utils/messages') as {
    pb: Record<string, { new (): any; deserializeBinary(bytes: Uint8Array): unknown }>;
};

/** BTHome v2 thermometer: battery 100 %, 25.00 °C, 50.55 % */
const BTHOME_HEX = '0201060e16d2fc4000a5016402c40903bf13';
const BTHOME_BASE64 = Buffer.from(BTHOME_HEX, 'hex').toString('base64');

/** bluetoothProxyFeatureFlags of a current Bluetooth proxy: passive scan, active connections, ..., raw advertisements */
const PROXY_FLAGS = 0b1111111;
/** Flags of a proxy built before ESPHome 2023.6.0: no raw advertisements */
const OLD_PROXY_FLAGS = 0b0011111;

const HOST = '192.0.2.20';
const OTHER_HOST = '192.0.2.21';
const MAC = 'AA:BB:CC:00:00:01';
const ID = 'AABBCC000001';
const OTHER_MAC = 'AA:BB:CC:00:00:02';
const OTHER_ID = 'AABBCC000002';
const TARGET = 'ble-gateway.0';
const ALIVE = `system.adapter.${TARGET}.alive`;

function deviceInfo(name: string, bluetoothProxyFeatureFlags: number, macAddress = MAC): DeviceInfoResponse {
    return {
        name,
        bluetoothProxyFeatureFlags,
        macAddress,
        model: 'esp32-poe-iso',
        esphomeVersion: '2026.11.2',
    } as DeviceInfoResponse;
}

/** Lets pending promise callbacks run */
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/**
 * A batch of raw advertisements as it arrives from a device: built with the protobuf classes of the
 * client library, serialized and parsed again
 *
 * @param advertisements - The advertisements, data as hex string
 */
function rawAdvertisementsMessage(
    advertisements: { address: number; rssi: number; addressType?: number; hex: string }[],
): unknown {
    const message = new pb.BluetoothLERawAdvertisementsResponse();
    for (const { address, rssi, addressType = 0, hex } of advertisements) {
        const advertisement = new pb.BluetoothLERawAdvertisement();
        advertisement.setAddress(address);
        advertisement.setRssi(rssi);
        advertisement.setAddressType(addressType);
        advertisement.setData(Buffer.from(hex, 'hex'));
        message.addAdvertisements(advertisement);
    }
    return pb.BluetoothLERawAdvertisementsResponse.deserializeBinary(message.serializeBinary());
}

/** Stands in for the client of a device */
class FakeClient {
    public readonly connection = {
        frameHelper: new EventEmitter(),
        subscribed: 0,
        unsubscribed: 0,
        failSubscribe: false,
        subscribeBluetoothAdvertisementService(): void {
            if (this.failSubscribe) {
                throw new Error('Not connected');
            }
            this.subscribed++;
        },
        unsubscribeBluetoothAdvertisementService(): void {
            this.unsubscribed++;
        },
    };

    /**
     * The device sends a message
     *
     * @param message - The message as the frame helper emits it
     */
    public receive(message: unknown): void {
        this.connection.frameHelper.emit('message', message);
    }

    public asClient(): Client {
        return this as unknown as Client;
    }
}

/** A message sent to ioBroker.ble-gateway */
interface SentMessage {
    instance: string;
    command: string;
    message: any;
}

/** Stands in for the adapter and for ioBroker.ble-gateway: records what is sent, runs timers when the test says so */
class FakeAdapter implements BleForwarderAdapter {
    public readonly sent: SentMessage[] = [];
    public readonly warnings: string[] = [];
    public readonly infos: string[] = [];
    public readonly subscriptions: string[] = [];
    public readonly timeouts = new Map<number, { callback: () => void; ms: number }>();
    /** The native part of the device objects, survives a restart of the adapter */
    public objects: Record<string, Record<string, unknown>> = {};
    public failSendTo = false;
    public failObjects = false;
    // What ioBroker.ble-gateway answers; without an answer the timeout of the message is reported at once
    public answer: (command: string, message: any) => unknown = (command, message) =>
        command === RADIO_REGISTER ? this.accept(message) : { ok: true };
    /** Changes when ioBroker.ble-gateway is restarted */
    public tokenPrefix = 'token';
    private nextTimer = 1;

    public readonly log = {
        debug: (): void => {},
        info: (message: string): void => {
            this.infos.push(message);
        },
        warn: (message: string): void => {
            this.warnings.push(message);
        },
    };

    /**
     * How ioBroker.ble-gateway answers a registration
     *
     * @param hello - What the radio said
     */
    public accept(hello: any): Record<string, unknown> {
        const token = `${this.tokenPrefix}-${hello.id}`;
        return { accepted: true, heartbeat: 60000, token, radioId: hello.id, gattAllowed: false };
    }

    public sendTo(instance: string, command: string, message: unknown, callback?: (response?: unknown) => void): void {
        if (this.failSendTo) {
            throw new Error('States DB is not connected');
        }
        this.sent.push({ instance, command, message });
        if (callback) {
            const response = this.answer(command, message);
            queueMicrotask(() => callback(response ?? new Error('Timeout exceeded')));
        }
    }

    public setTimeout(callback: () => void, ms: number): number {
        this.timeouts.set(this.nextTimer, { callback, ms });
        return this.nextTimer++;
    }

    public clearTimeout(timer: unknown): void {
        this.timeouts.delete(timer as number);
    }

    public subscribeForeignStates(pattern: string): void {
        this.subscriptions.push(pattern);
    }

    public getObjectAsync(id: string): Promise<{ native?: Record<string, unknown> } | null> {
        if (this.failObjects) {
            return Promise.reject(new Error('Objects DB is not connected'));
        }
        return Promise.resolve(this.objects[id] ? { native: this.objects[id] } : null);
    }

    public extendObjectAsync(id: string, obj: { native: Record<string, unknown> }): Promise<void> {
        this.objects[id] = { ...this.objects[id], ...obj.native };
        return Promise.resolve();
    }

    public encrypt(value: string): string {
        return `encrypted:${value}`;
    }

    public decrypt(value: string): string {
        return value.replace('encrypted:', '');
    }

    /** The durations of the pending timers */
    public get timers(): number[] {
        return [...this.timeouts.values()].map(timer => timer.ms).sort((a, b) => a - b);
    }

    /**
     * Lets the pending timers of this duration expire
     *
     * @param ms - The duration
     */
    public expire(ms: number): void {
        for (const [id, timer] of [...this.timeouts]) {
            if (timer.ms === ms) {
                this.timeouts.delete(id);
                timer.callback();
            }
        }
    }

    /**
     * The payloads of the messages sent with this command
     *
     * @param command - The command, e.g. "radio:register"
     */
    public sentWith(command: string): any[] {
        return this.sent.filter(m => m.command === command).map(m => m.message);
    }

    /** The batches of advertisements sent so far */
    public get batches(): { token: string; items: GatewayAdvertisement[] }[] {
        return this.sentWith(RADIO_ADVERTISEMENTS);
    }
}

describe('lib/bleForwarder', () => {
    describe('bleTargetInstance()', () => {
        it('accepts an instance of ioBroker.ble-gateway', () => {
            expect(bleTargetInstance('ble-gateway.0')).to.equal('ble-gateway.0');
            expect(bleTargetInstance('ble-gateway.12')).to.equal('ble-gateway.12');
            expect(bleTargetInstance(' system.adapter.ble-gateway.1 ')).to.equal('ble-gateway.1');
        });

        it('treats everything else as "do not forward"', () => {
            // ble2.0 was only possible in development versions
            const values = ['', ' ', undefined, null, 0, {}, 'ble-gateway', 'ble-gateway.', 'ble-gateway.x', 'ble.0'];
            for (const value of [...values, 'ble2.0', 'ble-gateway.0.info', 'system.adapter.ble-gateway']) {
                expect(bleTargetInstance(value), JSON.stringify(value)).to.equal(null);
            }
        });
    });

    describe('supportsRawAdvertisements() / isBluetoothProxy()', () => {
        it('recognizes a current Bluetooth proxy', () => {
            expect(supportsRawAdvertisements({ bluetoothProxyFeatureFlags: PROXY_FLAGS })).to.equal(true);
            expect(isBluetoothProxy({ bluetoothProxyFeatureFlags: PROXY_FLAGS })).to.equal(true);
        });

        it('recognizes a proxy with a firmware too old for raw advertisements', () => {
            expect(supportsRawAdvertisements({ bluetoothProxyFeatureFlags: OLD_PROXY_FLAGS })).to.equal(false);
            expect(isBluetoothProxy({ bluetoothProxyFeatureFlags: OLD_PROXY_FLAGS })).to.equal(true);
            expect(isBluetoothProxy({ bluetoothProxyFeatureFlags: 0, legacyBluetoothProxyVersion: 5 })).to.equal(true);
        });

        it('recognizes a device without bluetooth_proxy', () => {
            expect(supportsRawAdvertisements({ bluetoothProxyFeatureFlags: 0 })).to.equal(false);
            expect(isBluetoothProxy({ bluetoothProxyFeatureFlags: 0, legacyBluetoothProxyVersion: 0 })).to.equal(false);
            expect(supportsRawAdvertisements(null)).to.equal(false);
            expect(isBluetoothProxy(undefined)).to.equal(false);
        });
    });

    describe('macFromAddress()', () => {
        it('returns the address in lowercase with colons', () => {
            expect(macFromAddress(0xa4c138123456)).to.equal('a4:c1:38:12:34:56');
            expect(macFromAddress(0xffffffffffff)).to.equal('ff:ff:ff:ff:ff:ff');
            // Leading zeros are kept
            expect(macFromAddress(0x0001020a0b0c)).to.equal('00:01:02:0a:0b:0c');
            expect(macFromAddress(0)).to.equal('00:00:00:00:00:00');
            // Large numbers may arrive as decimal string
            expect(macFromAddress('181149776360534')).to.equal('a4:c1:38:12:34:56');
        });

        it('rejects what is not a 48 bit address', () => {
            for (const address of [-1, 2 ** 48, 1.5, NaN, 'a4:c1:38:12:34:56', '', undefined, null, {}]) {
                expect(macFromAddress(address), JSON.stringify(address)).to.equal(null);
            }
        });
    });

    describe('toGatewayAdvertisement()', () => {
        const raw: RawAdvertisement = { address: 0xa4c138123456, rssi: -67, addressType: 0, data: BTHOME_BASE64 };

        it('keeps the payload untouched', () => {
            expect(toGatewayAdvertisement(raw)).to.deep.equal({
                address: 'a4:c1:38:12:34:56',
                addressType: 'public',
                rssi: -67,
                data: BTHOME_BASE64,
            });
        });

        it('maps the address types of the ESP32 Bluetooth stack', () => {
            const typeOf = (addressType: number | undefined): string | undefined =>
                toGatewayAdvertisement({ ...raw, addressType })?.addressType;
            expect(typeOf(0)).to.equal('public');
            expect(typeOf(1)).to.equal('random');
            // Resolvable private addresses with a public / random identity address
            expect(typeOf(2)).to.equal('public');
            expect(typeOf(3)).to.equal('random');
            expect(typeOf(7)).to.equal('unknown');
            expect(typeOf(undefined)).to.equal('unknown');
        });

        it('accepts an empty payload', () => {
            expect(toGatewayAdvertisement({ ...raw, data: '' })?.data).to.equal('');
        });

        it('drops advertisements that are not usable', () => {
            expect(toGatewayAdvertisement({ ...raw, address: undefined })).to.equal(null);
            expect(toGatewayAdvertisement({ ...raw, rssi: undefined })).to.equal(null);
            expect(toGatewayAdvertisement({ ...raw, data: undefined })).to.equal(null);
        });
    });

    describe('radioId()', () => {
        it('is the MAC address without colons, like the ID of the device object', () => {
            expect(radioId(MAC)).to.equal(ID);
        });

        it('rejects what is not a MAC address', () => {
            for (const value of ['', undefined, null, 'proxy-og', 'AA:BB:CC:00:00', 'AA:BB:CC:00:00:0G']) {
                expect(radioId(value), JSON.stringify(value)).to.equal(null);
            }
        });
    });

    describe('BleForwarder', () => {
        let adapter: FakeAdapter;
        let client: FakeClient;
        let forwarder: BleForwarder;
        let now: number;
        /** The proxies whose registration was lost, see onRegistrationLost */
        let lost: string[];

        const BTHOME = { address: 0xa4c138123456, rssi: -67, hex: BTHOME_HEX };

        function createForwarder(target: string | null = TARGET): BleForwarder {
            const result = new BleForwarder(adapter, target, { now: () => now });
            result.onRegistrationLost = host => lost.push(host);
            return result;
        }

        /**
         * Connects a proxy and waits until it is registered
         *
         * @param host - Its IP address
         * @param proxy - Its client
         * @param name - Its name
         * @param mac - Its MAC address
         */
        async function connectProxy(host = HOST, proxy = client, name = 'proxy-og', mac = MAC): Promise<void> {
            forwarder.attach(host, proxy.asClient());
            forwarder.initialized(host, deviceInfo(name, PROXY_FLAGS, mac));
            await tick();
        }

        /**
         * The device receives advertisements, and the batch interval passes
         *
         * @param advertisements - The advertisements
         */
        function receive(...advertisements: Parameters<typeof rawAdvertisementsMessage>[0]): void {
            client.receive(rawAdvertisementsMessage(advertisements));
            adapter.expire(250);
        }

        /**
         * ioBroker.ble-gateway starts or stops
         *
         * @param val - Whether it is alive
         */
        function alive(val: boolean): void {
            expect(forwarder.handleStateChange(ALIVE, { val } as ioBroker.State)).to.equal(true);
        }

        beforeEach(() => {
            adapter = new FakeAdapter();
            client = new FakeClient();
            now = 1_000_000;
            lost = [];
            forwarder = createForwarder();
        });

        it('does nothing while forwarding is disabled', async () => {
            adapter = new FakeAdapter();
            forwarder = createForwarder(null);
            expect(forwarder.enabled).to.equal(false);

            await connectProxy();
            receive(BTHOME);
            expect(forwarder.handleStateChange(ALIVE, { val: false } as ioBroker.State)).to.equal(false);
            forwarder.stop();

            expect(client.connection.frameHelper.listenerCount('message')).to.equal(0);
            expect(client.connection.subscribed).to.equal(0);
            expect(client.connection.unsubscribed).to.equal(0);
            expect(adapter.sent).to.deep.equal([]);
            expect(adapter.subscriptions).to.deep.equal([]);
            expect(adapter.objects).to.deep.equal({});
            expect(adapter.timeouts.size).to.equal(0);
        });

        it('asks a Bluetooth proxy for its advertisements and registers it as remote radio', async () => {
            forwarder.attach(HOST, client.asClient());
            expect(client.connection.subscribed, 'before the connection is initialized').to.equal(0);

            forwarder.initialized(HOST, deviceInfo('proxy-og', PROXY_FLAGS));
            await tick();

            expect(client.connection.subscribed).to.equal(1);
            expect(adapter.sent).to.have.length(1);
            const { instance, command, message } = adapter.sent[0];
            expect([instance, command]).to.deep.equal([TARGET, RADIO_REGISTER]);
            const { key, ...hello } = message;
            expect(hello).to.deep.equal({
                id: ID,
                name: 'proxy-og',
                device: 'esp32-poe-iso',
                app: 'ESPHome 2026.11.2',
            });
            expect(key).to.match(/^[A-Za-z0-9_-]{16,128}$/);
            expect(forwarder.findRadio(ID)?.token).to.equal(`token-${ID}`);
            expect(adapter.infos.join('\n')).to.include('proxy-og').and.to.include(TARGET);
            expect(adapter.warnings).to.deep.equal([]);
        });

        it('creates the key of a proxy once and keeps it encrypted in the device object', async () => {
            adapter.objects[ID] = { ip: HOST };
            await connectProxy();
            const { key } = adapter.sentWith(RADIO_REGISTER)[0];
            expect(adapter.objects[ID]).to.deep.equal({ ip: HOST, bleRadioKey: `encrypted:${key}` });

            // A new connection, and a new start of the adapter
            forwarder.disconnected(HOST);
            await connectProxy();
            forwarder = createForwarder();
            await connectProxy();
            expect(adapter.sentWith(RADIO_REGISTER).map(hello => hello.key)).to.deep.equal([key, key, key]);

            // Another proxy has another key
            await connectProxy(OTHER_HOST, new FakeClient(), 'proxy-keller', OTHER_MAC);
            expect(adapter.sentWith(RADIO_REGISTER).at(-1).key).not.to.equal(key);
        });

        it('makes up no key when the stored one cannot be read, and offers no connections then', async () => {
            adapter.failObjects = true;
            await connectProxy();
            forwarder.offerConnections(HOST, 3);
            await tick();

            for (const hello of adapter.sentWith(RADIO_REGISTER)) {
                expect(hello).not.to.have.any.keys('key', 'gatt', 'maxConnections');
            }
            expect(adapter.warnings).to.have.length(1);
            // The advertisements do not need it
            receive(BTHOME);
            expect(adapter.batches).to.have.length(1);
        });

        it('offers connections once the proxy told how many it holds', async () => {
            await connectProxy();
            forwarder.offerConnections(HOST, 3);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(2);
            expect(adapter.sentWith(RADIO_REGISTER)[1]).to.include({
                id: ID,
                gatt: true,
                maxConnections: 3,
                writeAndSubscribe: true,
            });
            expect(adapter.infos.at(-1)).to.include(`${TARGET}.radios.${ID}.allowGatt`);

            // The same again: nothing to tell
            forwarder.offerConnections(HOST, 3);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(2);
            // ioBroker.ble-gateway takes 1 to 16
            forwarder.offerConnections(HOST, 20);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER)[2].maxConnections).to.equal(16);
            forwarder.offerConnections(HOST, 0);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER)[3]).not.to.have.any.keys('gatt', 'maxConnections');
        });

        it('sends one registration at a time, what changed meanwhile goes into the next one', async () => {
            await connectProxy();
            forwarder.offerConnections(HOST, 3);
            forwarder.offerConnections(HOST, 4);
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(2);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER).map(hello => hello.maxConnections)).to.deep.equal([
                undefined,
                3,
                4,
            ]);
        });

        it('leaves devices without bluetooth_proxy alone', async () => {
            forwarder.attach(HOST, client.asClient());
            forwarder.initialized(HOST, deviceInfo('kitchen-light', 0));
            await tick();
            receive(BTHOME);

            expect(client.connection.subscribed).to.equal(0);
            expect(adapter.sent).to.deep.equal([]);
            expect(adapter.objects).to.deep.equal({});
            expect(adapter.warnings).to.deep.equal([]);
        });

        it('tells the user when the firmware of a proxy is too old', async () => {
            forwarder.attach(HOST, client.asClient());
            forwarder.initialized(HOST, deviceInfo('old-proxy', OLD_PROXY_FLAGS));
            await tick();

            expect(client.connection.subscribed).to.equal(0);
            expect(adapter.sent).to.deep.equal([]);
            expect(adapter.warnings).to.have.length(1);
            expect(adapter.warnings[0]).to.include('old-proxy').and.to.include('2023.6.0');
        });

        it('collects the advertisements and sends them in one message', async () => {
            await connectProxy();
            adapter.sent.length = 0;

            client.receive(
                rawAdvertisementsMessage([
                    { address: 0xa4c138123456, rssi: -67, addressType: 0, hex: BTHOME_HEX },
                    { address: 0xc0cd266001a0, rssi: -91, addressType: 1, hex: '020106' },
                ]),
            );
            client.receive(rawAdvertisementsMessage([{ address: 0xa4c138000001, rssi: -70, hex: '0201061aff4c00' }]));

            expect(adapter.sent, 'before the batch interval is over').to.deep.equal([]);
            adapter.expire(250);

            expect(adapter.sent).to.deep.equal([
                {
                    instance: TARGET,
                    command: RADIO_ADVERTISEMENTS,
                    message: {
                        token: `token-${ID}`,
                        items: [
                            { address: 'a4:c1:38:12:34:56', addressType: 'public', rssi: -67, data: BTHOME_BASE64 },
                            { address: 'c0:cd:26:60:01:a0', addressType: 'random', rssi: -91, data: 'AgEG' },
                            {
                                address: 'a4:c1:38:00:00:01',
                                addressType: 'public',
                                rssi: -70,
                                data: Buffer.from('0201061aff4c00', 'hex').toString('base64'),
                            },
                        ],
                    },
                },
            ]);

            // The next advertisement starts a new batch
            receive(BTHOME);
            expect(adapter.batches).to.have.length(2);
        });

        it('sends a repeated advertisement once per batch, with the signal strength measured last', async () => {
            await connectProxy();

            for (const rssi of [-70, -68, -66]) {
                client.receive(rawAdvertisementsMessage([{ address: 0xa4c138123456, rssi, hex: BTHOME_HEX }]));
            }
            // Other content of the same BLE device and the same content of another one are kept
            client.receive(rawAdvertisementsMessage([{ address: 0xa4c138123456, rssi: -66, hex: '020106' }]));
            receive({ address: 0xa4c138000001, rssi: -80, hex: BTHOME_HEX });

            expect(adapter.batches).to.have.length(1);
            expect(adapter.batches[0].items.map(item => `${item.address} ${item.rssi} ${item.data}`)).to.deep.equal([
                `a4:c1:38:12:34:56 -66 ${BTHOME_BASE64}`,
                'a4:c1:38:12:34:56 -66 AgEG',
                `a4:c1:38:00:00:01 -80 ${BTHOME_BASE64}`,
            ]);
        });

        it('never sends more advertisements in a message than ioBroker.ble-gateway accepts', async () => {
            await connectProxy();

            const advertisements = [];
            for (let i = 0; i < MAX_ADVERTISEMENTS_PER_MESSAGE + 20; i++) {
                advertisements.push({ address: 0xa4c138000000 + i, rssi: -70, hex: BTHOME_HEX });
            }
            // Devices send small batches
            for (let i = 0; i < advertisements.length; i += 16) {
                client.receive(rawAdvertisementsMessage(advertisements.slice(i, i + 16)));
            }
            adapter.expire(250);

            const sizes = adapter.batches.map(batch => batch.items.length);
            expect(Math.max(...sizes)).to.be.at.most(MAX_ADVERTISEMENTS_PER_MESSAGE);
            expect(sizes.reduce((sum, size) => sum + size, 0)).to.equal(advertisements.length);
        });

        it('ignores other messages of the device', async () => {
            await connectProxy();
            adapter.sent.length = 0;

            client.receive(new pb.PingResponse());
            client.receive(undefined);
            client.receive({});

            expect(adapter.timers, 'no batch is collected').to.deep.equal([20000]);
            expect(adapter.sent).to.deep.equal([]);
        });

        it('drops what was collected when the connection is lost and registers again after reconnecting', async () => {
            await connectProxy();
            adapter.sent.length = 0;
            client.receive(rawAdvertisementsMessage([BTHOME]));

            forwarder.disconnected(HOST);
            // Taken away at once, the user sees which proxies are there
            expect(adapter.sent).to.deep.equal([
                { instance: TARGET, command: RADIO_UNREGISTER, message: { token: `token-${ID}` } },
            ]);
            expect(adapter.timeouts.size).to.equal(0);

            // Reconnected: the subscription ended with the old connection
            forwarder.initialized(HOST, deviceInfo('proxy-og', PROXY_FLAGS));
            await tick();
            expect(client.connection.subscribed).to.equal(2);
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(1);

            receive(BTHOME);
            expect(adapter.batches).to.have.length(1);
        });

        it('takes a proxy away whose connection was lost while it was registered', async () => {
            forwarder.attach(HOST, client.asClient());
            forwarder.initialized(HOST, deviceInfo('proxy-og', PROXY_FLAGS));
            // The key is there, the registration is sent, its answer is under way
            while (adapter.sent.length === 0) {
                await Promise.resolve();
            }
            forwarder.disconnected(HOST);
            await tick();
            expect(adapter.sentWith(RADIO_UNREGISTER)).to.deep.equal([{ token: `token-${ID}` }]);
            expect(adapter.timeouts.size).to.equal(0);
        });

        it('renews the registration three times within the heartbeat, also without advertisements', async () => {
            await connectProxy();
            expect(adapter.timers).to.deep.equal([20000]);
            adapter.expire(20000);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(2);
            expect(adapter.sentWith(RADIO_REGISTER)[1]).to.deep.equal(adapter.sentWith(RADIO_REGISTER)[0]);
            expect(adapter.timers).to.deep.equal([20000]);
            // The same token: nothing was lost
            expect(lost).to.deep.equal([]);

            // Not for a proxy that is offline
            forwarder.disconnected(HOST);
            expect(adapter.timers).to.deep.equal([]);
        });

        it('registers again when ioBroker.ble-gateway does not know the token any more', async () => {
            await connectProxy();
            now += 10000;
            const { answer } = adapter;
            adapter.answer = (command, message) =>
                command === RADIO_ADVERTISEMENTS && message.token === `token-${ID}`
                    ? { error: 'Unknown radio', code: 'UNREGISTERED' }
                    : answer(command, message);
            adapter.tokenPrefix = 'new';

            receive(BTHOME);
            receive({ ...BTHOME, rssi: -70 });
            await tick();

            // Once, although two batches were refused
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(2);
            expect(lost).to.deep.equal([HOST]);
            receive(BTHOME);
            expect(adapter.batches.at(-1)?.token).to.equal(`new-${ID}`);
        });

        it('does not register again and again when every token is refused', async () => {
            adapter.answer = (command, message) =>
                command === RADIO_REGISTER ? adapter.accept(message) : { error: 'x', code: 'UNREGISTERED' };
            await connectProxy();
            receive(BTHOME);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(1);
            expect(adapter.timers).to.deep.equal([5000]);
            // Not registered: nothing is collected
            receive(BTHOME);
            expect(adapter.batches).to.have.length(1);
            adapter.expire(5000);
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(2);
        });

        it('tells once that ioBroker.ble-gateway does not answer and keeps trying', async () => {
            const { answer } = adapter;
            adapter.answer = () => undefined;
            await connectProxy();
            receive(BTHOME);
            expect(adapter.timers).to.deep.equal([30000]);
            adapter.expire(30000);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(2);
            expect(adapter.warnings).to.have.length(1);
            expect(adapter.warnings[0]).to.include(TARGET).and.to.include(RADIO_REGISTER);
            expect(adapter.batches).to.deep.equal([]);

            adapter.answer = answer;
            adapter.expire(30000);
            await tick();
            receive(BTHOME);
            expect(adapter.batches).to.have.length(1);
        });

        it('tells once why ioBroker.ble-gateway refuses a proxy', async () => {
            adapter.answer = () => ({ accepted: false, error: 'Too many radios' });
            await connectProxy();
            adapter.expire(30000);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(2);
            expect(adapter.warnings).to.have.length(1);
            expect(adapter.warnings[0]).to.include('proxy-og').and.to.include('Too many radios');
        });

        it('repeats a renewal without answer soon and keeps the registration', async () => {
            await connectProxy();
            const { answer } = adapter;
            adapter.answer = () => undefined;
            adapter.expire(20000);
            await tick();
            expect(adapter.timers).to.deep.equal([5000]);
            expect(forwarder.findRadio(ID)?.token).to.equal(`token-${ID}`);
            adapter.answer = answer;
            adapter.expire(5000);
            await tick();
            expect(adapter.timers).to.deep.equal([20000]);
            expect(lost).to.deep.equal([]);
        });

        it('registers the proxies again when ioBroker.ble-gateway was restarted', async () => {
            expect(adapter.subscriptions).to.deep.equal([ALIVE]);
            await connectProxy();
            alive(true);
            expect(adapter.sentWith(RADIO_REGISTER), 'registered already').to.have.length(1);

            alive(false);
            expect(lost).to.deep.equal([HOST]);
            expect(forwarder.findRadio(ID)?.token).to.equal(null);
            receive(BTHOME);
            expect(adapter.batches).to.deep.equal([]);

            alive(true);
            alive(true);
            expect(adapter.timers).to.deep.equal([2000]);
            adapter.expire(2000);
            await tick();
            expect(adapter.sentWith(RADIO_REGISTER)).to.have.length(2);
            expect(adapter.warnings).to.deep.equal([]);
            expect(forwarder.handleStateChange('system.adapter.ble.0.alive', null)).to.equal(false);
        });

        it('notices with the next renewal that ioBroker.ble-gateway was restarted', async () => {
            await connectProxy();
            adapter.tokenPrefix = 'new';
            adapter.expire(20000);
            await tick();
            expect(lost).to.deep.equal([HOST]);
            expect(forwarder.findRadio(ID)?.token).to.equal(`new-${ID}`);
        });

        it('registers proxies with the same name as different radios', async () => {
            const other = new FakeClient();
            await connectProxy();
            await connectProxy(OTHER_HOST, other, 'proxy-og', OTHER_MAC);

            expect(forwarder.listRadios().map(radio => [radio.host, radio.id])).to.deep.equal([
                [HOST, ID],
                [OTHER_HOST, OTHER_ID],
            ]);
            expect(forwarder.findRadio(OTHER_ID)?.host).to.equal(OTHER_HOST);
            expect(adapter.warnings).to.deep.equal([]);

            // The same proxy initialized again keeps its ID
            await connectProxy();
            expect(forwarder.findRadio(ID)?.host).to.equal(HOST);
        });

        it('uses a proxy that is connected under two addresses once', async () => {
            const other = new FakeClient();
            await connectProxy();
            await connectProxy(OTHER_HOST, other, 'proxy-og', MAC);

            expect(forwarder.listRadios().map(radio => radio.host)).to.deep.equal([OTHER_HOST]);
            expect(lost).to.deep.equal([HOST]);
            // The old connection is noticed to be dead later: the radio stays
            adapter.sent.length = 0;
            forwarder.disconnected(HOST);
            expect(adapter.sent).to.deep.equal([]);
        });

        it('keeps the devices apart', async () => {
            const other = new FakeClient();
            await connectProxy();
            await connectProxy(OTHER_HOST, other, 'proxy-keller', OTHER_MAC);

            // Both receive the same packet
            client.receive(rawAdvertisementsMessage([{ address: 0xa4c138123456, rssi: -55, hex: BTHOME_HEX }]));
            other.receive(rawAdvertisementsMessage([{ address: 0xa4c138123456, rssi: -85, hex: BTHOME_HEX }]));
            adapter.expire(250);

            expect(adapter.batches.map(batch => `${batch.token} ${batch.items[0].rssi}`).sort()).to.deep.equal([
                `token-${ID} -55`,
                `token-${OTHER_ID} -85`,
            ]);
        });

        it('listens to the new client when a device is connected again from scratch', async () => {
            await connectProxy();
            const replacement = new FakeClient();
            await connectProxy(HOST, replacement, 'proxy-og', MAC);

            receive(BTHOME);
            expect(adapter.batches, 'from the old client').to.deep.equal([]);

            replacement.receive(rawAdvertisementsMessage([BTHOME]));
            adapter.expire(250);
            expect(adapter.batches).to.have.length(1);
        });

        it('forgets a deleted device', async () => {
            await connectProxy();
            client.receive(rawAdvertisementsMessage([BTHOME]));

            forwarder.detach(HOST);
            receive(BTHOME);

            expect(adapter.batches).to.deep.equal([]);
            expect(adapter.sentWith(RADIO_UNREGISTER)).to.deep.equal([{ token: `token-${ID}` }]);
            expect(adapter.timeouts.size).to.equal(0);
        });

        it('survives a device that cannot be subscribed and a message that cannot be delivered', async () => {
            forwarder.attach(HOST, client.asClient());
            client.connection.failSubscribe = true;
            forwarder.initialized(HOST, deviceInfo('proxy-og', PROXY_FLAGS));
            await tick();
            expect(adapter.warnings).to.have.length(1);
            expect(adapter.sent).to.deep.equal([]);

            client.connection.failSubscribe = false;
            forwarder.initialized(HOST, deviceInfo('proxy-og', PROXY_FLAGS));
            await tick();
            adapter.failSendTo = true;
            expect(() => receive(BTHOME)).not.to.throw();
            expect(() => adapter.expire(20000)).not.to.throw();
            expect(() => forwarder.disconnected(HOST)).not.to.throw();
        });

        it('lists the proxies that forward advertisements', async () => {
            const other = new FakeClient();
            const passive = new FakeClient();
            await connectProxy();
            await connectProxy(OTHER_HOST, other, 'proxy-keller', OTHER_MAC);
            // A device without bluetooth_proxy is not subscribed, so it is no radio
            forwarder.attach('192.0.2.22', passive.asClient());
            forwarder.initialized('192.0.2.22', deviceInfo('kitchen-light', 0, 'AA:BB:CC:00:00:03'));

            expect(forwarder.listRadios()).to.deep.equal([
                { id: ID, name: 'proxy-og', host: HOST, client: client.asClient(), token: `token-${ID}` },
                {
                    id: OTHER_ID,
                    name: 'proxy-keller',
                    host: OTHER_HOST,
                    client: other.asClient(),
                    token: `token-${OTHER_ID}`,
                },
            ]);
            expect(forwarder.findRadio('AABBCC000003')).to.equal(undefined);
            expect(forwarder.findRadio(undefined)).to.equal(undefined);

            // Not while the connection to the proxy is lost
            forwarder.disconnected(OTHER_HOST);
            expect(forwarder.findRadio(OTHER_ID)).to.equal(undefined);
            expect(forwarder.listRadios().map(radio => radio.name)).to.deep.equal(['proxy-og']);
        });

        it('knows the address type of the BLE devices as the proxy reported it', async () => {
            const other = new FakeClient();
            await connectProxy();
            await connectProxy(OTHER_HOST, other, 'proxy-keller', OTHER_MAC);
            const device = 'c0:cd:26:60:01:a0';
            expect(forwarder.addressType(HOST, device)).to.equal(undefined);
            receive({ address: 0xc0cd266001a0, rssi: -91, addressType: 3, hex: '020106' });
            expect(forwarder.addressType(HOST, device)).to.equal(3);
            // Another proxy has heard it
            expect(forwarder.addressType(OTHER_HOST, device)).to.equal(3);

            // Forgotten after a while
            now += 11 * 60000;
            adapter.expire(20000);
            await tick();
            expect(forwarder.addressType(HOST, device)).to.equal(undefined);
        });

        it('tells the proxies to stop and takes the radios away when the adapter stops', async () => {
            await connectProxy();
            client.receive(rawAdvertisementsMessage([BTHOME]));
            adapter.sent.length = 0;

            forwarder.stop();

            expect(client.connection.unsubscribed).to.equal(1);
            expect(adapter.timeouts.size, 'pending timers').to.equal(0);
            receive(BTHOME);
            expect(adapter.sent).to.deep.equal([
                { instance: TARGET, command: RADIO_UNREGISTER, message: { token: `token-${ID}` } },
            ]);
        });
    });
});
