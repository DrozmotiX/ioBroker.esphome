import type { Client, DeviceInfoResponse } from '@2colors/esphome-native-api';
import { expect } from 'chai';
import { EventEmitter } from 'node:events';
import { BleForwarder, type BleForwarderAdapter } from './bleForwarder';
import {
    BleGattBridge,
    RADIO_COMMAND,
    RADIO_DISCONNECTED,
    RADIO_NOTIFY,
    RADIO_RESULT,
    TIMEOUTS_MS,
    canonicalUuid,
    gattErrorText,
    normalizeUuid,
    type BleGattBridgeAdapter,
} from './bleGattBridge';

// The protobuf classes and the message mapping of the client library, to build messages as the library emits them
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the library has no types for these files
const { pb } = require('@2colors/esphome-native-api/lib/utils/messages') as {
    pb: Record<string, any>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the library has no types for these files
const { mapMessageByType } = require('@2colors/esphome-native-api/lib/utils/mapMessageByType') as {
    mapMessageByType: (type: string, obj: unknown) => Record<string, unknown>;
};

const HOST = '192.0.2.20';
const DEVICE = 'a4:c1:38:12:34:56';
const DEVICE_ADDRESS = 0xa4c138123456;
const OTHER = 'a4:c1:38:00:00:01';
const OTHER_ADDRESS = 0xa4c138000001;
const TARGET = 'ble-gateway.0';
const GATEWAY = `system.adapter.${TARGET}`;
const RADIO = 'AABBCC000001';
const MAC = 'AA:BB:CC:00:00:01';

/** Passive scan, active connections, ..., raw advertisements */
const ACTIVE_PROXY_FLAGS = 0b1111111;
/** Like above, but without active connections (bit 1) */
const PASSIVE_PROXY_FLAGS = ACTIVE_PROXY_FLAGS & ~(1 << 1);

function deviceInfo(bluetoothProxyFeatureFlags: number, macAddress = MAC): DeviceInfoResponse {
    return { name: 'proxy-og', macAddress, bluetoothProxyFeatureFlags } as DeviceInfoResponse;
}

/**
 * A message of the native API as the library emits it: built with the protobuf classes and mapped
 *
 * @param type - Name of the message type, e.g. "BluetoothGATTReadResponse"
 * @param fill - Sets the fields of the message
 * @param extra - Encoded fields appended to the message, see unpackedUint64()
 */
function apiMessage(type: string, fill: (message: any) => void, extra?: Buffer): Record<string, unknown> {
    const message = new pb[type]();
    fill(message);
    const bytes = Buffer.concat([Buffer.from(message.serializeBinary()), extra ?? Buffer.alloc(0)]);
    const parsed = pb[type].deserializeBinary(new Uint8Array(bytes));
    return mapMessageByType(type, parsed.toObject());
}

/**
 * A repeated uint64 field as ESPHome encodes it: one varint field per value, not packed. google-protobuf 4 cannot
 * read the packed form setAllocatedList() would write.
 *
 * @param field - Field number
 * @param values - The values
 */
function unpackedUint64(field: number, values: number[]): Buffer {
    const bytes: number[] = [];
    for (const value of values) {
        bytes.push(field << 3);
        let rest = value;
        while (rest >= 0x80) {
            bytes.push((rest % 0x80) | 0x80);
            rest = Math.floor(rest / 0x80);
        }
        bytes.push(rest);
    }
    return Buffer.from(bytes);
}

/** Services of the BLE devices: [UUID, characteristics as [UUID, handle, properties, descriptors as [UUID, handle]]] */
const SERVICES: [number, [number, number, number, [number, number][]][]][] = [
    [
        0x1f10,
        [
            // read, write without response, write, notify
            [
                0x1f1f,
                32,
                0x1e,
                [
                    [0x2902, 33],
                    [0x2901, 34],
                ],
            ],
            // indicate
            [0x1f20, 40, 0x20, [[0x2902, 41]]],
            // notify, but no CCCD
            [0x1f21, 50, 0x10, []],
            // read
            [0x1f22, 55, 0x02, []],
        ],
    ],
    // A characteristic with the same UUID in another service
    [0x1f11, [[0x1f1f, 60, 0x02, []]]],
];

/** Stands in for the client of a Bluetooth proxy */
class FakeProxyClient {
    public readonly sent: any[] = [];
    public readonly connection = Object.assign(new EventEmitter(), {
        frameHelper: new EventEmitter(),
        sendMessage: (message: unknown): void => {
            this.sent.push(message);
        },
        subscribeBluetoothAdvertisementService: (): void => {},
        unsubscribeBluetoothAdvertisementService: (): void => {},
    });

    public asClient(): Client {
        return this as unknown as Client;
    }

    /**
     * The proxy sends a message
     *
     * @param type - Name of the message type, e.g. "BluetoothGATTReadResponse"
     * @param fill - Sets the fields of the message
     * @param extra - Encoded fields appended to the message, see unpackedUint64()
     */
    public receive(type: string, fill: (message: any) => void, extra?: Buffer): void {
        this.connection.emit(`message.${type}`, apiMessage(type, fill, extra));
    }

    public connectionResponse(address: number, connected: boolean, mtu = 0, error = 0): void {
        this.receive('BluetoothDeviceConnectionResponse', m => {
            m.setAddress(address);
            m.setConnected(connected);
            m.setMtu(mtu);
            m.setError(error);
        });
    }

    /**
     * A report of the connection slots, as ESPHome sends it on every change and on request
     *
     * @param free - Free slots
     * @param limit - All slots
     * @param allocated - Addresses in use; firmware that does not report them sends an empty list
     */
    public slots(free: number, limit: number, allocated: number[] = []): void {
        this.receive(
            'BluetoothConnectionsFreeResponse',
            m => {
                m.setFree(free);
                m.setLimit(limit);
            },
            unpackedUint64(3, allocated),
        );
    }

    /**
     * The proxy frees the slot of an address (CLOSE_EVT): connected:false, then the report without it
     *
     * @param address - Address of the BLE device
     * @param allocated - The addresses still in use
     */
    public closed(address: number, allocated: number[] = []): void {
        this.connectionResponse(address, false);
        this.slots(3 - allocated.length, 3, allocated);
    }

    /**
     * The proxy receives an advertisement of a BLE device
     *
     * @param address - Address of the BLE device
     * @param addressType - Its type: 0 = public, 1 = random
     */
    public advertisement(address: number, addressType: number): void {
        const message = new pb.BluetoothLERawAdvertisementsResponse();
        const advertisement = new pb.BluetoothLERawAdvertisement();
        advertisement.setAddress(address);
        advertisement.setAddressType(addressType);
        advertisement.setRssi(-60);
        advertisement.setData(Buffer.from('020106', 'hex'));
        message.addAdvertisements(advertisement);
        this.connection.frameHelper.emit('message', message);
    }

    /**
     * The proxy answers a request about a handle
     *
     * @param type - Name of the message type, e.g. "BluetoothGATTReadResponse"
     * @param handle - The handle
     * @param value - The value as HEX for a read, the error code for an error
     * @param address - Address of the BLE device
     */
    public answer(type: string, handle: number, value?: string | number, address = DEVICE_ADDRESS): void {
        this.receive(type, m => {
            m.setAddress(address);
            m.setHandle(handle);
            if (typeof value === 'string') {
                m.setData(Buffer.from(value, 'hex'));
            } else if (typeof value === 'number') {
                m.setError(value);
            }
        });
    }

    /**
     * The proxy answers BluetoothGATTGetServicesRequest with SERVICES, one message per service
     *
     * @param address - Address of the BLE device
     */
    public services(address: number): void {
        for (const [uuid, characteristics] of SERVICES) {
            this.receive('BluetoothGATTGetServicesResponse', m => {
                m.setAddress(address);
                const service = new pb.BluetoothGATTService();
                service.setShortUuid(uuid);
                for (const [charUuid, handle, properties, descriptors] of characteristics) {
                    const characteristic = new pb.BluetoothGATTCharacteristic();
                    characteristic.setShortUuid(charUuid);
                    characteristic.setHandle(handle);
                    characteristic.setProperties(properties);
                    for (const [descriptorUuid, descriptorHandle] of descriptors) {
                        const descriptor = new pb.BluetoothGATTDescriptor();
                        descriptor.setShortUuid(descriptorUuid);
                        descriptor.setHandle(descriptorHandle);
                        characteristic.addDescriptors(descriptor);
                    }
                    service.addCharacteristics(characteristic);
                }
                m.addServices(service);
            });
        }
        this.receive('BluetoothGATTGetServicesDoneResponse', m => m.setAddress(address));
    }

    /** The messages sent to the proxy as "<type> <fields as JSON>" */
    public get log(): string[] {
        return this.sent.map(m => `${m.constructor.type} ${JSON.stringify(m.toObject())}`);
    }

    /**
     * The messages of one type, as objects
     *
     * @param type - Name of the message type, e.g. "BluetoothGATTReadResponse"
     */
    public sentOf(type: string): Record<string, unknown>[] {
        return this.sent.filter(m => m.constructor.type === type).map(m => m.toObject());
    }
}

interface SentMessage {
    instance: string;
    command: string;
    message: any;
}

/** Stands in for the adapter, for the bridge: timers that expire when the test says so */
class FakeAdapter implements BleGattBridgeAdapter {
    public readonly timeouts = new Map<number, () => void>();
    private nextTimer = 1;
    public readonly warnings: string[] = [];
    public readonly log = {
        debug: (): void => {},
        info: (): void => {},
        warn: (message: string): void => {
            this.warnings.push(message);
        },
    };

    /** The durations of the timers started, in order */
    public readonly timeoutMs: number[] = [];

    public setTimeout(callback: () => void, ms = 0): number {
        this.timeoutMs.push(ms);
        const id = this.nextTimer++;
        this.timeouts.set(id, callback);
        return id;
    }

    public clearTimeout(timer: unknown): void {
        this.timeouts.delete(timer as number);
    }

    public expireTimeouts(): void {
        for (const [id, callback] of [...this.timeouts]) {
            this.timeouts.delete(id);
            callback();
        }
    }
}

/** Stands in for the adapter, for the forwarder: plays ioBroker.ble-gateway and records what is sent to it */
class FakeGateway extends FakeAdapter implements BleForwarderAdapter {
    public readonly sent: SentMessage[] = [];
    /** Changes when ioBroker.ble-gateway is restarted */
    public token = 'token-1';
    // What ioBroker.ble-gateway answers to a radio:result, undefined for no answer
    public answerResult: () => unknown = () => ({ ok: true });

    public sendTo(instance: string, command: string, message: unknown, callback?: (response?: unknown) => void): void {
        this.sent.push({ instance, command, message });
        const answer =
            command === RADIO_RESULT
                ? this.answerResult()
                : { accepted: true, token: this.token, heartbeat: 60000, gattAllowed: true };
        queueMicrotask(() => callback?.(answer ?? new Error('Timeout exceeded')));
    }

    public subscribeForeignStates(): void {}

    public getObjectAsync(): Promise<null> {
        return Promise.resolve(null);
    }

    public extendObjectAsync(): Promise<void> {
        return Promise.resolve();
    }

    public encrypt(value: string): string {
        return value;
    }

    public decrypt(value: string): string {
        return value;
    }

    /**
     * The payloads of the messages sent with this command, without the token
     *
     * @param command - The command, e.g. "radio:notify"
     */
    public sentWith(command: string): any[] {
        return this.sent
            .filter(m => m.command === command)
            .map(({ message: { token: _token, ...message } }) => message as Record<string, unknown>);
    }
}

/** Lets pending promise callbacks run */
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

describe('lib/bleGattBridge', () => {
    describe('normalizeUuid()', () => {
        it('returns the form ioBroker.ble-gateway compares', () => {
            expect(normalizeUuid('0000FFF1-0000-1000-8000-00805F9B34FB')).to.equal('fff1');
            expect(normalizeUuid('FFF1')).to.equal('fff1');
            expect(normalizeUuid('ff')).to.equal('00ff');
            expect(normalizeUuid('18EE2EF5-263D-4559-959F-4F9C429F9D11')).to.equal('18ee2ef5263d4559959f4f9c429f9d11');
            expect(normalizeUuid(undefined)).to.equal('');
        });

        it('knows both notations of the client library', () => {
            expect(normalizeUuid(canonicalUuid({ uuid: '', shortUuid: 0x2902 }))).to.equal('2902');
            expect(normalizeUuid(canonicalUuid({ uuid: '00002902-0000-1000-8000-00805f9b34fb' }))).to.equal('2902');
            // 32 bit
            expect(normalizeUuid(canonicalUuid({ shortUuid: 0x12345678 }))).to.equal(
                '1234567800001000800000805f9b34fb',
            );
        });
    });

    describe('gattErrorText()', () => {
        it('names the errors of the BLE device like ioBroker.ble-gateway', () => {
            expect(gattErrorText(10, 'fff1')).to.equal('ATT error 0x0a (attribute not found) on fff1');
            expect(gattErrorText(133, 'fff1')).to.include('133').and.to.include('fff1');
        });
    });
});

describe('lib/bleGattBridge => BleGattBridge', () => {
    let adapter: FakeAdapter;
    let gateway: FakeGateway;
    let client: FakeProxyClient;
    let forwarder: BleForwarder;
    let bridge: BleGattBridge;
    let requestNumber = 0;

    /**
     * Sends a command like ioBroker.ble-gateway and returns the promise of its result, without the request number
     *
     * @param op - The operation
     * @param payload - Its parameters
     */
    async function command(op: string, payload: Record<string, unknown> = {}): Promise<any> {
        const req = ++requestNumber;
        const message = { radioId: RADIO, op, req, ...payload };
        await bridge.handleCommand({ command: RADIO_COMMAND, message, from: GATEWAY } as ioBroker.Message);
        const results = gateway.sentWith(RADIO_RESULT).filter(m => m.req === req);
        expect(results.length, 'results of the request').to.be.at.most(1);
        if (results.length === 0) {
            return undefined;
        }
        const { req: _req, ...result } = results[0];
        return result;
    }

    /** Current time of the bridge */
    let now = 0;
    const CONNECT = pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_CONNECT_V3_WITHOUT_CACHE;
    const DISCONNECT = pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT;
    const CONNECT_MS = 15000;
    /** The device requests sent to the proxy as [address, request type] */
    const requests = (): unknown[][] => client.sentOf('BluetoothDeviceRequest').map(r => [r.address, r.requestType]);
    /** The requests to the BLE devices sent to the proxy, without the ones for connections and slots */
    const gattRequests = (): string[] => client.log.filter(line => line.startsWith('BluetoothGATT'));

    /**
     * Sends a connect
     *
     * @param address - Address of the BLE device
     */
    const startConnect = (address = DEVICE): Promise<any> =>
        command('connect', { address, connectTimeoutMs: CONNECT_MS });

    /**
     * The proxy completes a connection: it answers the connect and lists the services
     *
     * @param numeric - Address of the BLE device
     */
    async function completeConnect(numeric = DEVICE_ADDRESS): Promise<void> {
        client.connectionResponse(numeric, true, 185);
        await tick();
        client.services(numeric);
    }

    /**
     * Connects to a BLE device
     *
     * @param address - Its address
     * @param numeric - The same as number
     * @returns The number of the connection
     */
    async function connect(address = DEVICE, numeric = DEVICE_ADDRESS): Promise<number> {
        const answer = startConnect(address);
        await completeConnect(numeric);
        const { ok, conn } = await answer;
        expect(ok).to.equal(true);
        return conn as number;
    }

    /** ioBroker.ble-gateway stops */
    const gatewayStops = (): boolean =>
        forwarder.handleStateChange(`${GATEWAY}.alive`, { val: false } as ioBroker.State);
    /** ioBroker.ble-gateway is there again, the proxy registers after a while */
    async function gatewayStarts(): Promise<void> {
        gateway.token = 'token-2';
        forwarder.handleStateChange(`${GATEWAY}.alive`, { val: true } as ioBroker.State);
        gateway.expireTimeouts();
        await tick();
    }

    async function addProxy(flags: number): Promise<void> {
        forwarder.attach(HOST, client.asClient());
        forwarder.initialized(HOST, deviceInfo(flags));
        bridge.initialized(HOST, deviceInfo(flags));
        await tick();
        client.advertisement(DEVICE_ADDRESS, 0);
        client.advertisement(OTHER_ADDRESS, 1);
    }

    beforeEach(async () => {
        adapter = new FakeAdapter();
        gateway = new FakeGateway();
        client = new FakeProxyClient();
        now = 1_000_000;
        forwarder = new BleForwarder(gateway, TARGET, { now: () => now });
        bridge = new BleGattBridge(adapter, forwarder, () => now);
        await addProxy(ACTIVE_PROXY_FLAGS);
    });

    afterEach(() => bridge.stop());

    it('does nothing while forwarding is disabled', async () => {
        client = new FakeProxyClient();
        gateway = new FakeGateway();
        forwarder = new BleForwarder(gateway, null);
        bridge = new BleGattBridge(adapter, forwarder);
        await addProxy(ACTIVE_PROXY_FLAGS);
        expect(await startConnect()).to.equal(undefined);
        expect(gateway.sent).to.deep.equal([]);
        expect(client.sent).to.deep.equal([]);
    });

    it('offers connections with the number of slots the proxy reports', async () => {
        const registrations = (): any[] => gateway.sentWith('radio:register');
        expect(registrations()).to.have.length(1);
        expect(registrations()[0]).not.to.have.any.keys('gatt', 'maxConnections');
        expect(client.sentOf('SubscribeBluetoothConnectionsFreeRequest')).to.have.length(1);

        client.slots(3, 3);
        await tick();
        expect(registrations()).to.have.length(2);
        expect(registrations()[1]).to.include({ gatt: true, maxConnections: 3, writeAndSubscribe: true });

        // Only the number of all slots matters, ioBroker.ble-gateway counts the used ones itself
        client.slots(2, 3);
        await tick();
        expect(registrations()).to.have.length(2);
    });

    it('offers no connections for a proxy that cannot connect', async () => {
        client = new FakeProxyClient();
        await addProxy(PASSIVE_PROXY_FLAGS);
        // It is not asked for its slots
        expect(client.sent).to.deep.equal([]);
        client.slots(3, 3);
        await tick();
        expect(gateway.sentWith('radio:register').some(hello => hello.gatt)).to.equal(false);
        expect((await startConnect()).error).to.include('cannot connect');
    });

    it('connects to a BLE device and lists its characteristics', async () => {
        client.sent.length = 0;
        const answer = startConnect(OTHER);
        expect(client.sent[0].constructor.type).to.equal('BluetoothDeviceRequest');
        expect(client.sent[0].toObject()).to.deep.equal({
            address: OTHER_ADDRESS,
            requestType: CONNECT,
            hasAddressType: true,
            // As the proxy received it with the advertisement
            addressType: 1,
        });
        // An answer for another device does not belong to this request
        client.connectionResponse(DEVICE_ADDRESS, true, 100);
        client.connectionResponse(OTHER_ADDRESS, true, 185);
        await tick();
        expect(client.sentOf('BluetoothGATTGetServicesRequest')).to.deep.equal([{ address: OTHER_ADDRESS }]);
        // Another device: not part of the answer
        client.receive('BluetoothGATTGetServicesResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            const service = new pb.BluetoothGATTService();
            service.setShortUuid(0x180f);
            service.addCharacteristics(new pb.BluetoothGATTCharacteristic());
            m.addServices(service);
        });
        client.services(OTHER_ADDRESS);
        const { conn, ...result } = await answer;
        expect(conn).to.be.a('number');
        // The services came in several answers
        expect(result).to.deep.equal({
            ok: true,
            mtu: 185,
            characteristics: [
                {
                    serviceUuid: '1f10',
                    uuid: '1f1f',
                    properties: ['read', 'writeWithoutResponse', 'write', 'notify'],
                },
                { serviceUuid: '1f10', uuid: '1f20', properties: ['indicate'] },
                { serviceUuid: '1f10', uuid: '1f21', properties: ['notify'] },
                { serviceUuid: '1f10', uuid: '1f22', properties: ['read'] },
                { serviceUuid: '1f11', uuid: '1f1f', properties: ['read'] },
            ],
        });
        expect(gateway.sent.at(-1)!.instance).to.equal(TARGET);
        expect(gateway.sent.at(-1)!.message.token).to.equal('token-1');
        expect(adapter.timeouts.size, 'no timer left').to.equal(0);
    });

    it('does not connect to a device it has not received: its address type is not known', async () => {
        client.sent.length = 0;
        expect((await startConnect('a4:c1:38:00:00:99')).error).to.include('has not received a4:c1:38:00:00:99');
        expect((await startConnect('proxy-og')).error).to.include('MAC address');
        expect(client.sent).to.deep.equal([]);
    });

    it('reports a failed connection', async () => {
        const answer = startConnect();
        client.connectionResponse(DEVICE_ADDRESS, false, 0, 133);
        expect((await answer).error)
            .to.include('could not connect')
            .and.to.include('133');
    });

    it('gives up connecting after the timeout and does not leave a half open connection', async () => {
        client.sent.length = 0;
        adapter.timeoutMs.length = 0;
        const answer = startConnect();
        expect(adapter.timeoutMs).to.deep.equal([CONNECT_MS]);
        adapter.expireTimeouts();
        expect((await answer).error).to.include('did not answer');
        expect(requests()).to.deep.equal([
            [DEVICE_ADDRESS, CONNECT],
            [DEVICE_ADDRESS, DISCONNECT],
        ]);
    });

    it('closes the connection when its services cannot be read', async () => {
        const answer = startConnect();
        client.connectionResponse(DEVICE_ADDRESS, true, 185);
        await tick();
        adapter.expireTimeouts();
        expect((await answer).error).to.include('services');
        expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, DISCONNECT]);

        // Or when the device ends the connection meanwhile: it was never reported, so its end is not either
        const other = startConnect(OTHER);
        await tick();
        adapter.expireTimeouts();
        await tick();
        client.connectionResponse(OTHER_ADDRESS, true, 185);
        await tick();
        client.connectionResponse(OTHER_ADDRESS, false, 0, 19);
        expect((await other).error).to.include('ended');
        expect(gateway.sentWith(RADIO_DISCONNECTED)).to.deep.equal([]);
    });

    it('closes a connection nobody waits for any more', async () => {
        for (const answer of [{ error: 'Unknown request', code: 'STALE' }, undefined]) {
            gateway.answerResult = () => answer;
            client.sent.length = 0;
            await connect();
            await tick();
            expect(requests().at(-1), JSON.stringify(answer)).to.deep.equal([DEVICE_ADDRESS, DISCONNECT]);
            client.closed(DEVICE_ADDRESS);
        }
    });

    it('refuses to connect without a free slot', async () => {
        client.slots(0, 3);
        client.sent.length = 0;
        expect((await startConnect()).error).to.include('no free connection slot');
        expect(client.sent).to.deep.equal([]);
    });

    it('gives every request the answer of its own device', async () => {
        const first = command('read', { conn: await connect(DEVICE, DEVICE_ADDRESS), characteristic: '1f1f' });
        const second = connect(OTHER, OTHER_ADDRESS).then(conn => command('read', { conn, characteristic: '1f1f' }));
        await tick();
        await tick();
        expect(client.sentOf('BluetoothGATTReadRequest')).to.have.length(2);
        // The answers come in the opposite order
        client.answer('BluetoothGATTReadResponse', 32, '0202', OTHER_ADDRESS);
        client.answer('BluetoothGATTReadResponse', 32, '0101', DEVICE_ADDRESS);
        expect(await first).to.deep.equal({ ok: true, data: '0101' });
        expect(await second).to.deep.equal({ ok: true, data: '0202' });
    });

    it('finds a characteristic by its UUID, with the service if one is named', async () => {
        const conn = await connect();
        const read = async (payload: Record<string, unknown>, handle: number): Promise<void> => {
            client.sent.length = 0;
            const answer = command('read', { conn, ...payload });
            expect(client.sentOf('BluetoothGATTReadRequest')).to.deep.equal([{ address: DEVICE_ADDRESS, handle }]);
            client.answer('BluetoothGATTReadResponse', handle, '');
            expect(await answer).to.deep.equal({ ok: true, data: '' });
        };
        await read({ characteristic: '1f1f' }, 32);
        await read({ characteristic: '1f1f', service: '1f11' }, 60);
        await read({ characteristic: '00001F1F-0000-1000-8000-00805F9B34FB', service: '1f10' }, 32);

        expect((await command('read', { conn, characteristic: '1f22', service: '1f11' })).error).to.include(
            '1f11/1f22 not found',
        );
        expect((await command('read', { conn })).error).to.include('not found');
    });

    it('fails a read at once when the proxy reports an error for it', async () => {
        const conn = await connect();
        const answer = command('read', { conn, characteristic: '1f1f' });
        // An error for another handle does not belong to this request
        client.answer('BluetoothGATTErrorResponse', 40, 5);
        client.answer('BluetoothGATTErrorResponse', 32, 5);
        expect(await answer).to.deep.equal({ error: 'ATT error 0x05 (insufficient authentication) on 1f1f' });
        expect(adapter.timeouts.size, 'no timer left').to.equal(0);
    });

    it('ends an operation before ioBroker.ble-gateway gives up', async () => {
        const conn = await connect();
        adapter.timeoutMs.length = 0;
        const answer = command('read', { conn, characteristic: '1f1f' });
        // It waits 8 s
        expect(adapter.timeoutMs).to.deep.equal([TIMEOUTS_MS.operation]);
        expect(TIMEOUTS_MS.operation).to.be.below(8000);
        adapter.expireTimeouts();
        expect((await answer).error).to.include('did not answer within 7000 ms on 1f1f');
    });

    it('waits for the confirmation of a write with response only', async () => {
        const conn = await connect();
        client.sent.length = 0;
        const withResponse = command('write', { conn, characteristic: '1f1f', data: '5501' });
        let answered = false;
        void withResponse.then(() => (answered = true));
        await tick();
        expect(answered).to.equal(false);
        client.answer('BluetoothGATTWriteResponse', 32);
        expect(await withResponse).to.deep.equal({ ok: true });

        const withoutResponse = { conn, characteristic: '1f1f', data: '23', withoutResponse: true };
        expect(await command('write', withoutResponse)).to.deep.equal({ ok: true });
        expect(client.sentOf('BluetoothGATTWriteRequest')).to.deep.equal([
            { address: DEVICE_ADDRESS, handle: 32, response: true, data: 'VQE=' },
            { address: DEVICE_ADDRESS, handle: 32, response: false, data: 'Iw==' },
        ]);
    });

    it('gives a value that needs several packets more time', async () => {
        const conn = await connect();
        adapter.timeoutMs.length = 0;
        const answer = command('write', { conn, characteristic: '1f1f', data: '00'.repeat(512) });
        // 512 bytes in parts of 180 (MTU 185)
        expect(adapter.timeoutMs).to.deep.equal([TIMEOUTS_MS.operation + 3 * 200]);
        client.answer('BluetoothGATTWriteResponse', 32);
        expect(await answer).to.deep.equal({ ok: true });
    });

    it('rejects data that is not HEX', async () => {
        const conn = await connect();
        client.sent.length = 0;
        for (const data of ['5', 'xx', '0x01', '01 02', undefined, 1]) {
            for (const payload of [{ op: 'write' }, { op: 'writeDescriptor', descriptor: '2902' }]) {
                const { op, ...rest } = payload;
                const { error } = await command(op, { conn, characteristic: '1f1f', data, ...rest });
                expect(error, `${op} ${data}`).to.include('HEX');
            }
        }
        expect(client.sent).to.deep.equal([]);
    });

    describe('subscribe', () => {
        const NOTIFY_ON = `BluetoothGATTNotifyRequest {"address":${DEVICE_ADDRESS},"handle":32,"enable":true}`;
        const NOTIFY_OFF = `BluetoothGATTNotifyRequest {"address":${DEVICE_ADDRESS},"handle":32,"enable":false}`;
        const cccd = (handle: number, value: string): string =>
            `BluetoothGATTWriteDescriptorRequest {"address":${DEVICE_ADDRESS},"handle":${handle},"data":"${Buffer.from(value, 'hex').toString('base64')}"}`;
        let conn: number;

        beforeEach(async () => {
            conn = await connect();
            client.sent.length = 0;
        });

        /**
         * Subscribes to a characteristic, the proxy confirms every step
         *
         * @param characteristic - Its UUID
         * @param handle - Its handle
         */
        async function subscribe(characteristic = '1f1f', handle = 32): Promise<any> {
            const answer = command('subscribe', { conn, characteristic, passive: false });
            await tick();
            client.answer('BluetoothGATTNotifyResponse', handle);
            await tick();
            client.answer('BluetoothGATTWriteResponse', handle + 1);
            return answer;
        }

        it('lets the proxy pass notifications on, then writes the CCCD', async () => {
            const answer = command('subscribe', { conn, characteristic: '1f1f' });
            await tick();
            expect(gattRequests()).to.deep.equal([NOTIFY_ON]);
            client.answer('BluetoothGATTNotifyResponse', 32);
            await tick();
            expect(gattRequests()).to.deep.equal([NOTIFY_ON, cccd(33, '0100')]);
            expect(gateway.sentWith(RADIO_RESULT)).to.have.length(1);
            client.answer('BluetoothGATTWriteResponse', 33);
            expect(await answer).to.deep.equal({ ok: true });
        });

        it('switches indications on for a characteristic without notifications', async () => {
            expect(await subscribe('1f20', 40)).to.deep.equal({ ok: true });
            expect(gattRequests().at(-1)).to.equal(cccd(41, '0200'));
        });

        it('leaves the CCCD alone with passive: true', async () => {
            const answer = command('subscribe', { conn, characteristic: '1f1f', passive: true });
            await tick();
            client.answer('BluetoothGATTNotifyResponse', 32);
            expect(await answer).to.deep.equal({ ok: true });
            expect(gattRequests()).to.deep.equal([NOTIFY_ON]);

            const end = command('unsubscribe', { conn, characteristic: '1f1f' });
            await tick();
            client.answer('BluetoothGATTNotifyResponse', 32);
            expect(await end).to.deep.equal({ ok: true });
            expect(gattRequests()).to.deep.equal([NOTIFY_ON, NOTIFY_OFF]);
        });

        it('reports a missing CCCD like the BLE device would, adapters then try it with passive: true', async () => {
            const { error } = await command('subscribe', { conn, characteristic: '1f21' });
            expect(error).to.include('ATT error 0x0a (attribute not found)');
            expect(gattRequests()).to.deep.equal([]);
            const answer = command('subscribe', { conn, characteristic: '1f21', passive: true });
            client.answer('BluetoothGATTNotifyResponse', 50);
            expect(await answer).to.deep.equal({ ok: true });

            const { error: unable } = await command('subscribe', { conn, characteristic: '1f22' });
            expect(unable).to.include('neither notifications nor indications');
        });

        it('takes the registration at the proxy back when the CCCD cannot be written', async () => {
            const answer = command('subscribe', { conn, characteristic: '1f1f' });
            await tick();
            client.answer('BluetoothGATTNotifyResponse', 32);
            await tick();
            client.answer('BluetoothGATTErrorResponse', 33, 3);
            expect(await answer).to.deep.equal({ error: 'ATT error 0x03 (write not permitted) on 2902' });
            expect(gattRequests().at(-1)).to.equal(NOTIFY_OFF);
        });

        it('switches the CCCD off before the proxy, and does not wait long for the proxy', async () => {
            await subscribe();
            client.sent.length = 0;
            const answer = command('unsubscribe', { conn, characteristic: '1f1f' });
            await tick();
            expect(gattRequests()).to.deep.equal([cccd(33, '0000')]);
            client.answer('BluetoothGATTWriteResponse', 33);
            await tick();
            expect(gattRequests()).to.deep.equal([cccd(33, '0000'), NOTIFY_OFF]);
            adapter.expireTimeouts();
            expect(await answer).to.deep.equal({ ok: true });

            // Not subscribed any more: nothing to do
            client.sent.length = 0;
            expect(await command('unsubscribe', { conn, characteristic: '1f1f' })).to.deep.equal({ ok: true });
            expect(gattRequests()).to.deep.equal([]);
        });

        it('passes notifications of connected devices on', async () => {
            await subscribe();
            client.answer('BluetoothGATTNotifyDataResponse', 32, '55AB');
            // Another device, and a handle that is no characteristic
            client.answer('BluetoothGATTNotifyDataResponse', 32, '01', OTHER_ADDRESS);
            client.answer('BluetoothGATTNotifyDataResponse', 99, '01');
            expect(gateway.sentWith(RADIO_NOTIFY)).to.deep.equal([
                { conn, service: '1f10', characteristic: '1f1f', data: '55ab' },
            ]);
        });

        describe('writeAndSubscribe', () => {
            const payload = { characteristic: '1f1f', data: '6500', subscribeCharacteristic: '1f20' };
            const PREPARE = `BluetoothGATTNotifyRequest {"address":${DEVICE_ADDRESS},"handle":40,"enable":true}`;
            const WRITE = `BluetoothGATTWriteRequest {"address":${DEVICE_ADDRESS},"handle":32,"response":true,"data":"ZQA="}`;

            it('writes the CCCD right after the confirmation of the write', async () => {
                const answer = command('writeAndSubscribe', { conn, ...payload });
                await tick();
                expect(gattRequests()).to.deep.equal([PREPARE]);
                client.answer('BluetoothGATTNotifyResponse', 40);
                await tick();
                expect(gattRequests()).to.deep.equal([PREPARE, WRITE]);
                const { length } = gateway.sent;
                client.answer('BluetoothGATTWriteResponse', 32);
                await tick();
                // Without ioBroker.ble-gateway in between
                expect(gateway.sent).to.have.length(length);
                expect(gattRequests()).to.deep.equal([PREPARE, WRITE, cccd(41, '0200')]);
                client.answer('BluetoothGATTWriteResponse', 41);
                expect(await answer).to.deep.equal({ ok: true });
            });

            it('does not subscribe when the write fails', async () => {
                const answer = command('writeAndSubscribe', { conn, ...payload });
                await tick();
                client.answer('BluetoothGATTNotifyResponse', 40);
                await tick();
                client.answer('BluetoothGATTErrorResponse', 32, 13);
                expect((await answer).error).to.equal('ATT error 0x0d (invalid attribute value length) on 1f1f');
                expect(gattRequests()).to.deep.equal([PREPARE, WRITE, PREPARE.replace('true', 'false')]);
            });

            it('writes nothing when it cannot subscribe afterwards', async () => {
                for (const subscribeCharacteristic of ['1f21', '1f22', 'ffff', undefined]) {
                    const answer = await command('writeAndSubscribe', { conn, ...payload, subscribeCharacteristic });
                    expect(answer.error, subscribeCharacteristic).to.be.a('string');
                }
                expect(gattRequests()).to.deep.equal([]);
            });
        });
    });

    it('lists, reads and writes descriptors', async () => {
        const conn = await connect();
        client.sent.length = 0;
        const target = { conn, characteristic: '1f1f' };
        expect(await command('descriptors', target)).to.deep.equal({ ok: true, descriptors: ['2902', '2901'] });
        expect(client.sent, 'known since the connect').to.deep.equal([]);

        const read = command('readDescriptor', { ...target, descriptor: '2901' });
        client.answer('BluetoothGATTReadResponse', 34, '4c');
        expect(await read).to.deep.equal({ ok: true, data: '4c' });

        let answered = false;
        const write = command('writeDescriptor', { ...target, descriptor: '2902', data: '0100' }).then(result => {
            answered = true;
            return result;
        });
        await tick();
        expect(answered).to.equal(false);
        client.answer('BluetoothGATTWriteResponse', 33);
        expect(await write).to.deep.equal({ ok: true });
        expect(client.log).to.deep.equal([
            `BluetoothGATTReadDescriptorRequest {"address":${DEVICE_ADDRESS},"handle":34}`,
            `BluetoothGATTWriteDescriptorRequest {"address":${DEVICE_ADDRESS},"handle":33,"data":"AQA="}`,
        ]);

        expect((await command('readDescriptor', { ...target, descriptor: '2904' })).error).to.include('ATT error 0x0a');
    });

    it('reports a connection the device ended and fails its waiting requests', async () => {
        const conn = await connect();
        const pending = command('read', { conn, characteristic: '1f1f' });
        client.connectionResponse(DEVICE_ADDRESS, false, 0, 19);

        expect((await pending).error).to.include('ended');
        expect(gateway.sentWith(RADIO_DISCONNECTED)).to.deep.equal([{ conn, reason: 'disconnected (error 19)' }]);
        expect((await command('read', { conn, characteristic: '1f1f' })).error).to.include('has no connection');
    });

    it('does not report a connection ioBroker.ble-gateway closed itself', async () => {
        const conn = await connect();
        const answer = command('disconnect', { conn });
        client.closed(DEVICE_ADDRESS);
        expect(await answer).to.deep.equal({ ok: true });
        expect(gateway.sentWith(RADIO_DISCONNECTED)).to.deep.equal([]);
        expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, DISCONNECT]);
        // Gone already
        expect(await command('disconnect', { conn })).to.deep.equal({ ok: true });
    });

    it('answers a disconnect even without confirmation', async () => {
        const answer = command('disconnect', { conn: await connect() });
        adapter.expireTimeouts();
        expect(await answer).to.deep.equal({ ok: true });
    });

    describe('firmware without the list of allocated slots', () => {
        it('connects again only after the slot report that follows the disconnect', async () => {
            const closed = command('disconnect', { conn: await connect() });
            const answer = startConnect();
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, DISCONNECT]);

            // connected:false alone does not free the slot
            client.connectionResponse(DEVICE_ADDRESS, false);
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, DISCONNECT]);
            // The report after it does
            client.slots(3, 3);
            expect(await closed).to.deep.equal({ ok: true });
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
            await completeConnect();
            expect((await answer).ok).to.equal(true);
        });

        it('never repeats a disconnect, so no second confirmation can come', async () => {
            const closed = command('disconnect', { conn: await connect() });
            adapter.expireTimeouts();
            await closed;
            client.sent.length = 0;
            now += 10000;
            const answer = startConnect();
            await tick();
            expect(requests()).to.deep.equal([]);
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests()).to.deep.equal([[DEVICE_ADDRESS, CONNECT]]);
            await completeConnect();
            expect((await answer).ok).to.equal(true);
        });

        it('fails a connect when the release of the previous connection is never confirmed', async () => {
            const closed = command('disconnect', { conn: await connect() });
            adapter.expireTimeouts();
            await closed;

            client.sent.length = 0;
            const answer = startConnect();
            await tick();
            now += CONNECT_MS;
            adapter.expireTimeouts();
            expect((await answer).error).to.include('not confirmed');
            expect(requests().filter(r => r[1] === CONNECT)).to.deep.equal([]);
        });

        it('reports a failed connect after a confirmed cleanup', async () => {
            await connect();
            gatewayStops();
            client.closed(DEVICE_ADDRESS);
            await gatewayStarts();

            const answer = startConnect();
            await tick();
            client.connectionResponse(DEVICE_ADDRESS, false, 0, 133);
            expect((await answer).error)
                .to.include('could not connect')
                .and.to.include('133');
        });
    });

    describe('firmware with the list of allocated slots', () => {
        /** Connects DEVICE, the proxy reports its slot allocated */
        async function connectReported(): Promise<number> {
            const conn = await connect();
            client.slots(2, 3, [DEVICE_ADDRESS]);
            return conn;
        }

        it('waits for the release of the slot after the device ended the connection (early false)', async () => {
            await connectReported();
            client.sent.length = 0;
            // DISCONNECT_EVT: connected:false, the slot is still in use
            client.connectionResponse(DEVICE_ADDRESS, false, 0, 19);
            expect(gateway.sentWith(RADIO_DISCONNECTED)).to.have.length(1);
            expect(client.sentOf('SubscribeBluetoothConnectionsFreeRequest')).to.have.length(1);
            client.slots(2, 3, [DEVICE_ADDRESS]);

            const answer = startConnect();
            await tick();
            expect(requests()).to.deep.equal([]);

            // CLOSE_EVT: the second connected:false is not taken for the answer to the connect, the slot report frees it
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests()).to.deep.equal([[DEVICE_ADDRESS, CONNECT]]);
            await completeConnect();
            expect((await answer).ok).to.equal(true);
        });

        it('never repeats a disconnect, so no second false and slot report can come', async () => {
            const closed = command('disconnect', { conn: await connectReported() });
            adapter.expireTimeouts();
            await closed;

            client.sent.length = 0;
            now += 10000;
            const answer = startConnect();
            await tick();
            // Only the slots are asked for, the disconnect is not sent again
            expect(requests()).to.deep.equal([]);
            expect(client.sentOf('SubscribeBluetoothConnectionsFreeRequest')).to.have.length(1);
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests()).to.deep.equal([[DEVICE_ADDRESS, CONNECT]]);
            client.slots(2, 3, [DEVICE_ADDRESS]);
            await completeConnect();
            expect((await answer).ok).to.equal(true);
        });

        it('ignores a false and a free slot report still queued from earlier, before the connect was taken', async () => {
            const closed = command('disconnect', { conn: await connectReported() });
            client.closed(DEVICE_ADDRESS);
            await closed;

            const answer = startConnect();
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
            // An old false and free report arrive after the connect was sent, before the proxy took it
            client.connectionResponse(DEVICE_ADDRESS, false);
            client.slots(3, 3);
            await tick();
            // Then the proxy reserves the slot for this connect, and it succeeds
            client.slots(2, 3, [DEVICE_ADDRESS]);
            await completeConnect();
            expect((await answer).ok).to.equal(true);
        });

        it('takes connected:false for a failed connect after the allocation, once the slot is reported free', async () => {
            const closed = command('disconnect', { conn: await connectReported() });
            client.closed(DEVICE_ADDRESS);
            await closed;

            const answer = startConnect();
            await tick();
            client.slots(2, 3, [DEVICE_ADDRESS]);
            client.connectionResponse(DEVICE_ADDRESS, false, 0, 133);
            client.slots(3, 3);
            expect((await answer).error)
                .to.include('could not connect')
                .and.to.include('133');
        });

        it('waits for a slot another device is about to release', async () => {
            const closed = command('disconnect', { conn: await connectReported() });
            adapter.expireTimeouts();
            await closed;
            client.sent.length = 0;
            const answer = startConnect(OTHER);
            await tick();
            expect(requests()).to.deep.equal([]);
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests()).to.deep.equal([[OTHER_ADDRESS, CONNECT]]);
            await completeConnect(OTHER_ADDRESS);
            expect((await answer).ok).to.equal(true);
        });
    });

    it('cancels a connect in flight when ioBroker.ble-gateway stops and closes it if the proxy completes it', async () => {
        const answer = startConnect();
        client.sent.length = 0;
        expect(gatewayStops()).to.equal(true);
        // Nobody to tell
        expect(await answer).to.equal(undefined);
        // The request already went to the proxy: it is disconnected right away
        expect(requests()).to.deep.equal([[DEVICE_ADDRESS, DISCONNECT]]);

        // The proxy connects anyway: disconnected again, the connection must not occupy a slot
        client.connectionResponse(DEVICE_ADDRESS, true, 185);
        expect(requests()).to.deep.equal([
            [DEVICE_ADDRESS, DISCONNECT],
            [DEVICE_ADDRESS, DISCONNECT],
        ]);
        // A new connect waits for the release of the slot
        await gatewayStarts();
        const again = startConnect();
        await tick();
        expect(requests()).to.have.length(2);
        client.closed(DEVICE_ADDRESS);
        await tick();
        expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
        await completeConnect();
        expect((await again).ok).to.equal(true);
    });

    it('lets a restarted ioBroker.ble-gateway connect to the same device only after the old attempt was released', async () => {
        const old = startConnect();
        client.sent.length = 0;
        // Its restart is noticed with the next registration: it hands out another token
        gateway.token = 'token-2';
        gateway.expireTimeouts();
        await tick();
        // The result of the old request would be taken for the one of a new request with the same number
        expect(await old).to.equal(undefined);
        const fresh = startConnect();
        await tick();
        // Only the disconnect of the old attempt, no new connect yet
        expect(requests()).to.deep.equal([[DEVICE_ADDRESS, DISCONNECT]]);

        // The late answer of the old attempt is not taken for the new one
        client.connectionResponse(DEVICE_ADDRESS, true, 100);
        await tick();
        expect(requests().filter(r => r[1] === CONNECT)).to.deep.equal([]);

        // The release of the slot lets the new connect go out
        client.closed(DEVICE_ADDRESS);
        await tick();
        expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
        await completeConnect();
        expect((await fresh).ok).to.equal(true);
    });

    it('keeps waiting for the release and connecting within one deadline', async () => {
        const closed = command('disconnect', { conn: await connect() });
        adapter.expireTimeouts();
        await closed;

        const answer = startConnect();
        await tick();
        // The release takes long: only the rest of the deadline is left for the connect
        now += CONNECT_MS - 3000;
        adapter.timeoutMs.length = 0;
        client.closed(DEVICE_ADDRESS);
        await tick();
        expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
        expect(Math.max(...adapter.timeoutMs)).to.be.at.most(3000);
        await completeConnect();
        const { conn } = await answer;

        // Too little time left: no connect is started
        const closedAgain = command('disconnect', { conn });
        adapter.expireTimeouts();
        await closedAgain;
        const late = startConnect();
        await tick();
        now += CONNECT_MS - 1000;
        client.closed(DEVICE_ADDRESS);
        expect((await late).error).to.include('No time left');
    });

    it('replaces a connection ioBroker.ble-gateway does not know any more', async () => {
        const conn = await connect();
        client.sent.length = 0;
        const answer = startConnect();
        await tick();
        expect(requests()).to.deep.equal([[DEVICE_ADDRESS, DISCONNECT]]);
        client.closed(DEVICE_ADDRESS);
        await tick();
        await completeConnect();
        expect((await answer).conn).to.be.above(conn);
        expect(gateway.sentWith(RADIO_DISCONNECTED)).to.deep.equal([]);
    });

    it('cancels a connect in flight when the proxy is initialized again', async () => {
        const answer = startConnect();
        bridge.initialized(HOST, deviceInfo(ACTIVE_PROXY_FLAGS));
        expect((await answer).error).to.include('initialized again');
    });

    it('refuses commands of other instances', async () => {
        client.sent.length = 0;
        const { length } = gateway.sent;
        const message = { radioId: RADIO, op: 'connect', req: 1, address: DEVICE };
        for (const from of ['system.adapter.javascript.0', 'system.adapter.ble-gateway.1', 'system.adapter.admin.0']) {
            await bridge.handleCommand({ command: RADIO_COMMAND, message, from } as ioBroker.Message);
        }
        expect(client.sent).to.deep.equal([]);
        expect(gateway.sent).to.have.length(length);
        expect(adapter.warnings).to.have.length(3);
    });

    it('rejects missing connections and unknown operations, ignores unknown radios and invalid commands', async () => {
        const conn = await connect();
        client.sent.length = 0;
        expect((await command('read', { conn: conn + 1, characteristic: '1f1f' })).error).to.include(
            'has no connection',
        );
        expect((await command('read', { characteristic: '1f1f' })).error).to.include('has no connection');
        expect((await command('writeSequence', { conn, characteristic: '1f1f' })).error).to.include(
            'Unknown operation',
        );
        expect(await command('read', { conn, characteristic: '1f1f', radioId: 'unknown' })).to.equal(undefined);
        const { length } = gateway.sent;
        for (const message of [undefined, null, 'read', {}, { radioId: RADIO, op: 'read' }]) {
            await bridge.handleCommand({ command: RADIO_COMMAND, message, from: GATEWAY } as ioBroker.Message);
        }
        expect(gateway.sent).to.have.length(length);
        expect(client.sent).to.deep.equal([]);
    });

    it('closes the connections when ioBroker.ble-gateway was restarted', async () => {
        await connect();
        client.sent.length = 0;
        gateway.token = 'token-2';
        gateway.expireTimeouts();
        await tick();
        expect(requests()).to.deep.equal([[DEVICE_ADDRESS, DISCONNECT]]);
        // It does not know them
        expect(gateway.sentWith(RADIO_DISCONNECTED)).to.deep.equal([]);
    });

    it('closes all connections when ioBroker.ble-gateway stops', async () => {
        for (const stops of [
            gatewayStops,
            () =>
                bridge.handleCommand({
                    command: RADIO_COMMAND,
                    message: { radioId: RADIO, op: 'bye', reason: 'stopping' },
                    from: GATEWAY,
                } as ioBroker.Message),
        ]) {
            await connect(DEVICE, DEVICE_ADDRESS);
            await connect(OTHER, OTHER_ADDRESS);
            client.sent.length = 0;
            void stops();
            expect(requests()).to.deep.equal([
                [DEVICE_ADDRESS, DISCONNECT],
                [OTHER_ADDRESS, DISCONNECT],
            ]);
            client.closed(DEVICE_ADDRESS, [OTHER_ADDRESS]);
            client.closed(OTHER_ADDRESS);
            await gatewayStarts();
        }
        expect(gateway.sentWith(RADIO_DISCONNECTED)).to.deep.equal([]);
    });

    it('takes the message whether connections are allowed without an answer', async () => {
        const { length } = gateway.sent;
        for (const allowed of [true, false]) {
            const message = { radioId: RADIO, op: 'gatt', allowed };
            await bridge.handleCommand({ command: RADIO_COMMAND, message, from: GATEWAY } as ioBroker.Message);
        }
        expect(gateway.sent).to.have.length(length);
    });

    it('reports every open connection when the proxy is lost', async () => {
        const first = await connect(DEVICE, DEVICE_ADDRESS);
        const second = await connect(OTHER, OTHER_ADDRESS);
        const pending = command('read', { conn: first, characteristic: '1f1f' });
        // In the order of main.ts
        bridge.disconnected(HOST);
        forwarder.disconnected(HOST);

        const ended = gateway.sentWith(RADIO_DISCONNECTED);
        expect(ended.map(m => m.conn)).to.deep.equal([first, second]);
        expect(ended[0].reason).to.include('proxy-og').and.to.include('lost');
        // The radio is gone, and with it what ioBroker.ble-gateway waits for
        expect(await pending).to.equal(undefined);
        expect(gateway.sent.at(-1)!.command).to.equal('radio:unregister');
        expect(adapter.timeouts.size, 'no timer left').to.equal(0);
    });

    it('closes everything on stop(), then the radio is taken away', async () => {
        await connect();
        client.sent.length = 0;
        // In the order of main.ts
        bridge.stop();
        forwarder.stop();
        expect(requests()).to.deep.equal([[DEVICE_ADDRESS, DISCONNECT]]);
        expect(gateway.sent.at(-1)!.command).to.equal('radio:unregister');
        expect(adapter.timeouts.size + gateway.timeouts.size, 'no timer left').to.equal(0);
    });
});
