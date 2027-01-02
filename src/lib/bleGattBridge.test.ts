import { expect } from 'chai';
import type { Client, DeviceInfoResponse } from '@2colors/esphome-native-api';
import { EventEmitter } from 'node:events';
import { BleForwarder } from './bleForwarder';
import { ANNOUNCE_INTERVAL_MS, BleGattBridge, type BleGattBridgeAdapter, expandUuid } from './bleGattBridge';

// The protobuf classes and the message mapping of the client library, to build messages as the library emits them
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the library has no types for these files
const { pb } = require('@2colors/esphome-native-api/lib/utils/messages') as {
    pb: Record<string, any>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the library has no types for these files
const { mapMessageByType } = require('@2colors/esphome-native-api/lib/utils/mapMessageByType') as {
    mapMessageByType: (type: string, obj: unknown) => Record<string, unknown>;
};

/** Flags of a proxy: passive scan, active connections, ..., raw advertisements */
const ACTIVE_PROXY_FLAGS = 0b1111111;
/** Like above, but without active connections (bit 1) */
const PASSIVE_PROXY_FLAGS = ACTIVE_PROXY_FLAGS & ~(1 << 1);

function deviceInfo(name: string, bluetoothProxyFeatureFlags: number): DeviceInfoResponse {
    return { name, bluetoothProxyFeatureFlags } as DeviceInfoResponse;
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
    callback?: unknown;
    options?: { timeout?: number };
}

/** Stands in for the adapter */
class FakeAdapter implements BleGattBridgeAdapter {
    public readonly sent: SentMessage[] = [];
    public readonly timeouts = new Map<number, () => void>();
    public readonly intervals = new Map<number, { callback: () => void; ms: number }>();
    public readonly subscriptions: string[] = [];
    private nextTimer = 1;
    public readonly log = {
        debug: (): void => {},
        info: (): void => {},
        warn: (): void => {},
    };

    public sendTo(
        instance: string,
        command: string,
        message: unknown,
        callback?: unknown,
        options?: { timeout?: number },
    ): void {
        this.sent.push({ instance, command, message, callback, options });
    }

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

    public setInterval(callback: () => void, ms: number): number {
        const id = this.nextTimer++;
        this.intervals.set(id, { callback, ms });
        return id;
    }

    public clearInterval(timer: unknown): void {
        this.intervals.delete(timer as number);
    }

    public subscribeForeignStates(pattern: string): void {
        this.subscriptions.push(pattern);
    }

    public expireTimeouts(): void {
        for (const [id, callback] of [...this.timeouts]) {
            this.timeouts.delete(id);
            callback();
        }
    }

    /**
     * The messages sent with this command
     *
     * @param command - The command, e.g. "radio:announce"
     */
    public sentWith(command: string): SentMessage[] {
        return this.sent.filter(m => m.command === command);
    }
}

/** Lets pending promise callbacks run */
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

const HOST = '192.0.2.20';
const DEVICE = 'c4:c1:38:12:34:56';
const DEVICE_ADDRESS = 0xc4c138123456;
const OTHER = 'a4:c1:38:00:00:01';
const OTHER_ADDRESS = 0xa4c138000001;
const GATEWAY = 'system.adapter.ble-gateway.0';
const CONNECT_TIMEOUT_MS = 15000;

/**
 * The 128 bit form of a UUID
 *
 * @param short - 4 hex digits
 */
const long = (short: string): string => `0000${short}-0000-1000-8000-00805f9b34fb`;

/** A proxy that answers the requests like ESPHome, for a device with the characteristics below */
class AnsweringProxy extends FakeProxyClient {
    /** Request types that are not answered */
    public readonly silent = new Set<string>();
    /** Handle whose requests fail, with its error */
    public readonly errors = new Map<number, number>();

    /** Service, characteristic, handle, properties, whether it has a CCCD (handle + 1) */
    private static readonly characteristics: [number, number, number, number, boolean][] = [
        [0x1800, 0x2a00, 3, 0x02, false],
        [0xfff0, 0xfff1, 32, 0x12, true],
        [0xfff0, 0xfff2, 42, 0x0c, false],
        [0xfff0, 0xfff3, 52, 0x20, true],
        [0xfff0, 0xfff4, 62, 0x10, false],
        [0xffe0, 0xfff1, 72, 0x12, true],
    ];

    public constructor() {
        super();
        const send = this.connection.sendMessage;
        this.connection.sendMessage = (message: unknown): void => {
            send(message);
            setImmediate(() => this.answer(message));
        };
    }

    private answer(message: any): void {
        const type = message.constructor.type as string;
        if (this.silent.has(type)) {
            return;
        }
        const { address, handle, response } = message.toObject();
        const error = this.errors.get(handle);
        if (error) {
            this.receive('BluetoothGATTErrorResponse', m => {
                m.setAddress(address);
                m.setHandle(handle);
                m.setError(error);
            });
            return;
        }
        const reply = (name: string, fill?: (m: any) => void): void =>
            this.receive(name, m => {
                m.setAddress(address);
                m.setHandle?.(handle);
                fill?.(m);
            });
        switch (type) {
            case 'BluetoothDeviceRequest':
                if (
                    message.getRequestType() === pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT
                ) {
                    this.closed(address);
                } else {
                    this.slots(2, 3, [address]);
                    this.connectionResponse(address, true, 185);
                }
                break;
            case 'BluetoothGATTGetServicesRequest':
                for (const [service, uuid, characteristicHandle, properties, cccd] of AnsweringProxy.characteristics) {
                    reply('BluetoothGATTGetServicesResponse', m => {
                        const characteristic = new pb.BluetoothGATTCharacteristic();
                        characteristic.setShortUuid(uuid);
                        characteristic.setHandle(characteristicHandle);
                        characteristic.setProperties(properties);
                        if (cccd) {
                            const descriptor = new pb.BluetoothGATTDescriptor();
                            descriptor.setShortUuid(0x2902);
                            descriptor.setHandle(characteristicHandle + 1);
                            characteristic.addDescriptors(descriptor);
                        }
                        const entry = new pb.BluetoothGATTService();
                        entry.setShortUuid(service);
                        entry.setHandle(1);
                        entry.addCharacteristics(characteristic);
                        m.addServices(entry);
                    });
                }
                reply('BluetoothGATTGetServicesDoneResponse');
                break;
            case 'BluetoothGATTReadRequest':
            case 'BluetoothGATTReadDescriptorRequest':
                reply('BluetoothGATTReadResponse', m => m.setData(Buffer.from([handle, 0xff])));
                break;
            case 'BluetoothGATTWriteRequest':
                if (response) {
                    reply('BluetoothGATTWriteResponse');
                }
                break;
            case 'BluetoothGATTWriteDescriptorRequest':
                reply('BluetoothGATTWriteResponse');
                break;
            case 'BluetoothGATTNotifyRequest':
                reply('BluetoothGATTNotifyResponse');
                break;
        }
    }

    /** The GATT requests sent since the last call, e.g. "Write 42 01ff" */
    public takeRequests(): string[] {
        return this.sent
            .splice(0)
            .filter(m => m.constructor.type.startsWith('BluetoothGATT'))
            .map(m => {
                const { handle, data, enable, response } = m.toObject();
                const name = m.constructor.type.replace(/^BluetoothGATT(.*)Request$/, '$1');
                const value = data === undefined ? enable : Buffer.from(m.getData_asU8()).toString('hex');
                return [name, handle, value, response === false ? 'without response' : undefined]
                    .filter(part => part !== undefined)
                    .join(' ');
            });
    }
}

describe('lib/bleGattBridge', () => {
    let adapter: FakeAdapter;
    let client: AnsweringProxy;
    let forwarder: BleForwarder;
    let bridge: BleGattBridge;
    let lastReq: number;
    /** Current time of the bridge */
    let now: number;

    /**
     * Sends a command like ioBroker.ble-gateway and returns its result, without gatewayId and req
     *
     * @param message - The command, gatewayId and req are added
     */
    async function radio(message: Record<string, unknown>): Promise<any> {
        const req = ++lastReq;
        const full = { gatewayId: 'proxy-og', req, ...message };
        await bridge.handleMessage({ command: 'radio', message: full, from: GATEWAY } as unknown as ioBroker.Message);
        const answers = adapter.sentWith('radio:result').filter(m => m.message.req === req);
        expect(answers, 'one result').to.have.length(1);
        expect(answers[0].instance).to.equal('ble-gateway.0');
        expect(answers[0].message.gatewayId).to.equal(full.gatewayId);
        const { gatewayId: _gatewayId, req: _req, ...result } = answers[0].message;
        return result;
    }

    const connect = (address = DEVICE): Promise<any> =>
        radio({ op: 'connect', address, connectTimeoutMs: CONNECT_TIMEOUT_MS });
    const payloads = (command: string): any[] => adapter.sentWith(command).map(m => m.message);

    /**
     * The proxy receives an advertisement
     *
     * @param address - Address of the BLE device
     * @param addressType - 0 = public, 1 = random
     */
    function heard(address: number, addressType: number): void {
        const advertisement = new pb.BluetoothLERawAdvertisement();
        advertisement.setAddress(address);
        advertisement.setRssi(-60);
        advertisement.setAddressType(addressType);
        const message = new pb.BluetoothLERawAdvertisementsResponse();
        message.addAdvertisements(advertisement);
        client.connection.frameHelper.emit('message', message);
    }

    function addProxy(host: string, proxy: FakeProxyClient, name: string, flags: number): void {
        forwarder.attach(host, proxy.asClient());
        forwarder.initialized(host, deviceInfo(name, flags));
        bridge.initialized(host, deviceInfo(name, flags));
    }

    beforeEach(() => {
        lastReq = 0;
        now = 1_000_000;
        adapter = new FakeAdapter();
        client = new AnsweringProxy();
        forwarder = new BleForwarder(adapter, 'ble-gateway.0');
        bridge = new BleGattBridge(adapter, forwarder, () => now);
        addProxy(HOST, client, 'proxy-og', ACTIVE_PROXY_FLAGS);
        heard(DEVICE_ADDRESS, 1);
    });

    afterEach(() => bridge.stop());

    it('does nothing while forwarding is disabled', async () => {
        const disabledAdapter = new FakeAdapter();
        const disabled = new BleGattBridge(disabledAdapter, new BleForwarder(disabledAdapter, null));
        disabled.initialized(HOST, deviceInfo('proxy-og', ACTIVE_PROXY_FLAGS));
        expect(disabled.handleStateChange(`${GATEWAY}.alive`, { val: false } as ioBroker.State)).to.equal(false);
        await disabled.handleMessage({ command: 'radio', message: {}, from: GATEWAY } as ioBroker.Message);
        expect(disabledAdapter.sent).to.deep.equal([]);
        expect(disabledAdapter.subscriptions).to.deep.equal([]);
    });

    it('expands UUIDs', () => {
        expect(expandUuid('FFF1')).to.equal(long('fff1'));
        expect(expandUuid('0000fff1')).to.equal(long('fff1'));
        expect(expandUuid('0000FFF1-0000-1000-8000-00805F9B34FB')).to.equal(long('fff1'));
        expect(expandUuid('ebe0ccb07a0a4b0c8a1a6ff2997da3a6')).to.equal('ebe0ccb0-7a0a-4b0c-8a1a-6ff2997da3a6');
        for (const wrong of ['', 'fff', 'xyz1', undefined, 5]) {
            expect(expandUuid(wrong)).to.equal('');
        }
    });

    it('announces every proxy with the connections it has left', () => {
        addProxy('192.0.2.21', new FakeProxyClient(), 'proxy-passive', PASSIVE_PROXY_FLAGS);
        adapter.sent.length = 0;
        client.slots(2, 3);
        expect(adapter.sent).to.deep.equal(
            [
                {
                    gatewayId: 'proxy-og',
                    gatt: true,
                    writeAndSubscribe: true,
                    maxConnections: 3,
                    freeConnections: 2,
                },
                { gatewayId: 'proxy-passive', gatt: false },
            ].map(message => ({
                instance: 'ble-gateway.0',
                command: 'radio:announce',
                message,
                callback: undefined,
                options: undefined,
            })),
        );
    });

    it('announces changed connections at once, the same values not, and everything again in an interval', () => {
        const announced = (action: () => void): number => {
            const before = payloads('radio:announce').length;
            action();
            return payloads('radio:announce').length - before;
        };
        expect(announced(() => client.slots(3, 3))).to.equal(1);
        expect(announced(() => client.slots(3, 3))).to.equal(0);
        expect(announced(() => client.slots(2, 3))).to.equal(1);
        const interval = [...adapter.intervals.values()].find(i => i.ms === ANNOUNCE_INTERVAL_MS)!;
        expect(announced(interval.callback)).to.equal(1);
        bridge.stop();
        expect([...adapter.intervals.values()]).to.not.include(interval);
    });

    it('connects with the type of the address it received and lists the characteristics', async () => {
        const result = await connect();
        expect(result).to.deep.equal({
            ok: true,
            conn: 1,
            mtu: 185,
            characteristics: [
                { serviceUuid: long('1800'), uuid: long('2a00'), properties: ['read'] },
                { serviceUuid: long('fff0'), uuid: long('fff1'), properties: ['read', 'notify'] },
                { serviceUuid: long('fff0'), uuid: long('fff2'), properties: ['writeWithoutResponse', 'write'] },
                { serviceUuid: long('fff0'), uuid: long('fff3'), properties: ['indicate'] },
                { serviceUuid: long('fff0'), uuid: long('fff4'), properties: ['notify'] },
                { serviceUuid: long('ffe0'), uuid: long('fff1'), properties: ['read', 'notify'] },
            ],
        });
        expect(client.sentOf('BluetoothDeviceRequest')[0]).to.include({ address: DEVICE_ADDRESS, addressType: 1 });
        expect(adapter.timeoutMs).to.include(CONNECT_TIMEOUT_MS);
    });

    it('does not connect to a device whose type of address is not known', async () => {
        const result = await radio({ op: 'connect', address: OTHER, connectTimeoutMs: CONNECT_TIMEOUT_MS });
        expect(result.error).to.include('No proxy received a4:c1:38:00:00:01 yet');
        expect(client.sentOf('BluetoothDeviceRequest')).to.deep.equal([]);
    });

    it('carries the operations out', async () => {
        const { conn } = await connect();
        client.takeRequests();
        const on = { conn, characteristic: 'fff1' };
        const ok = { ok: true };
        for (const [message, result, expected] of [
            [{ op: 'read', ...on }, { ok: true, data: '20ff' }, ['Read 32']],
            [{ op: 'read', ...on, service: 'ffe0' }, { ok: true, data: '48ff' }, ['Read 72']],
            [{ op: 'write', ...on, characteristic: 'fff2', data: '01FF' }, ok, ['Write 42 01ff']],
            [
                { op: 'write', ...on, characteristic: 'fff2', data: '', withoutResponse: true },
                ok,
                ['Write 42  without response'],
            ],
            [{ op: 'subscribe', ...on, passive: false }, ok, ['Notify 32 true', 'WriteDescriptor 33 0100']],
            [{ op: 'unsubscribe', ...on }, ok, ['Notify 32 false', 'WriteDescriptor 33 0000']],
            [{ op: 'subscribe', ...on, characteristic: 'fff3' }, ok, ['Notify 52 true', 'WriteDescriptor 53 0200']],
            [{ op: 'subscribe', ...on, characteristic: 'fff4', passive: true }, ok, ['Notify 62 true']],
            [{ op: 'unsubscribe', ...on, characteristic: 'fff4' }, ok, ['Notify 62 false']],
            [{ op: 'descriptors', ...on }, { ok: true, descriptors: [long('2902')] }, []],
            [{ op: 'readDescriptor', ...on, descriptor: '2902' }, { ok: true, data: '21ff' }, ['ReadDescriptor 33']],
            [{ op: 'writeDescriptor', ...on, descriptor: '2902', data: '0100' }, ok, ['WriteDescriptor 33 0100']],
            [
                {
                    op: 'writeAndSubscribe',
                    ...on,
                    characteristic: 'fff2',
                    data: '65',
                    subscribeCharacteristic: 'fff3',
                    subscribeService: 'fff0',
                },
                ok,
                ['Notify 52 true', 'Write 42 65', 'WriteDescriptor 53 0200'],
            ],
        ] as [Record<string, unknown>, unknown, string[]][]) {
            expect(await radio(message), JSON.stringify(message)).to.deep.equal(result);
            expect(client.takeRequests(), JSON.stringify(message)).to.deep.equal(expected);
        }
    });

    it('refuses what it cannot carry out, without asking the proxy', async () => {
        const { conn } = await connect();
        client.takeRequests();
        const on = { conn, characteristic: 'fff1' };
        for (const [message, error] of [
            [{ op: 'read', ...on, conn: 99 }, 'proxy-og has no connection 99'],
            [{ op: 'read', ...on, gatewayId: 'other' }, 'other has no connection 1'],
            [{ op: 'read', ...on, characteristic: 'abcd' }, 'Characteristic abcd not found'],
            [{ op: 'read', ...on, service: '1800' }, 'Characteristic fff1 not found'],
            [{ op: 'write', ...on, data: '123' }, '"data" must be a hex string'],
            [{ op: 'subscribe', ...on, characteristic: 'fff2' }, 'neither notifications nor indications'],
            [{ op: 'subscribe', ...on, characteristic: 'fff4' }, '2902-0000-1000-8000-00805f9b34fb not found'],
            [{ op: 'readDescriptor', ...on, descriptor: '2901' }, 'Descriptor 2901 not found'],
            [{ op: 'dance', ...on }, 'Unknown operation "dance"'],
            [{ op: 'connect', address: 'x' }, '"address" must be a MAC address'],
            [{ op: 'connect', address: DEVICE, gatewayId: 'other' }, 'other is not a Bluetooth proxy'],
        ] as [Record<string, unknown>, string][]) {
            const result = await radio(message);
            expect(result, JSON.stringify(message)).to.have.all.keys('error');
            expect(result.error).to.include(error);
        }
        expect(client.takeRequests()).to.deep.equal([]);
    });

    it('passes errors of the device and timeouts on', async () => {
        const { conn } = await connect();
        client.errors.set(32, 2);
        const read = { op: 'read', conn, characteristic: 'fff1' };
        expect(await radio(read)).to.deep.equal({ error: 'The Bluetooth proxy reported error 2' });

        client.errors.clear();
        client.silent.add('BluetoothGATTReadRequest');
        const answer = radio(read);
        adapter.expireTimeouts();
        expect(await answer).to.deep.equal({ error: 'The Bluetooth proxy did not answer within 7000 ms' });
    });

    it('closes the connection when the services cannot be listed', async () => {
        client.silent.add('BluetoothGATTGetServicesRequest');
        const answer = connect();
        for (let i = 0; i < 5; i++) {
            await tick();
        }
        adapter.expireTimeouts();
        expect((await answer).error).to.include('did not answer within 10000 ms');
        expect(client.sentOf('BluetoothDeviceRequest')).to.have.length(2);
        expect(adapter.sentWith('radio:disconnected')).to.deep.equal([]);
    });

    it('sends notifications with the UUIDs of the characteristic', async () => {
        const { conn } = await connect();
        client.receive('BluetoothGATTNotifyDataResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            m.setHandle(72);
            m.setData(Buffer.from('beef', 'hex'));
        });
        expect(payloads('radio:notify')).to.deep.equal([
            { gatewayId: 'proxy-og', conn, service: long('ffe0'), characteristic: long('fff1'), data: 'beef' },
        ]);
    });

    it('reports a connection the device ended, and numbers the next one anew', async () => {
        const { conn } = await connect();
        client.connectionResponse(DEVICE_ADDRESS, false, 0, 8);
        client.closed(DEVICE_ADDRESS);
        expect(payloads('radio:disconnected')).to.deep.equal([
            { gatewayId: 'proxy-og', conn, reason: `The connection to ${DEVICE} ended (error 8)` },
        ]);
        expect((await connect()).conn).to.equal(conn + 1);
        expect((await radio({ op: 'read', conn, characteristic: 'fff1' })).error).to.include('has no connection');
    });

    it('disconnects when asked to, also if the connection ended already', async () => {
        const { conn } = await connect();
        expect(await radio({ op: 'disconnect', conn })).to.deep.equal({ ok: true });
        expect(client.sentOf('BluetoothDeviceRequest')).to.have.length(2);
        expect(await radio({ op: 'disconnect', conn })).to.deep.equal({ ok: true });
        expect(client.sentOf('BluetoothDeviceRequest')).to.have.length(2);
        expect(adapter.sentWith('radio:disconnected')).to.deep.equal([]);
    });

    it('closes a connection ioBroker.ble-gateway does not wait for any more', async () => {
        for (const [answer, disconnects] of [
            [{ ok: true }, 0],
            [{ error: 'Unknown request', code: 'STALE' }, 1],
        ] as const) {
            await connect();
            client.sent.length = 0;
            const { callback } = adapter.sentWith('radio:result').at(-1)!;
            (callback as (response: unknown) => void)(answer);
            await tick();
            expect(client.sentOf('BluetoothDeviceRequest')).to.have.length(disconnects);
            await radio({ op: 'disconnect', conn: 1 });
        }
    });

    it('tells at once that a lost proxy takes no connections, then that its connections ended', async () => {
        const { conn } = await connect();
        adapter.sent.length = 0;
        forwarder.disconnected(HOST);
        bridge.disconnected(HOST);
        expect(adapter.sent.map(m => [m.command, m.message])).to.deep.equal([
            ['radio:announce', { gatewayId: 'proxy-og', gatt: false }],
            [
                'radio:disconnected',
                { gatewayId: 'proxy-og', conn, reason: 'The connection to the Bluetooth proxy proxy-og was lost' },
            ],
        ]);
        expect((await connect()).error).to.include('proxy-og is not a Bluetooth proxy that can connect');
    });

    it('closes the connections when ioBroker.ble-gateway stops', async () => {
        expect(adapter.subscriptions).to.deep.equal([`${GATEWAY}.alive`]);
        await connect();
        client.sent.length = 0;
        expect(bridge.handleStateChange(`${GATEWAY}.alive`, { val: false } as ioBroker.State)).to.equal(true);
        expect(client.sentOf('BluetoothDeviceRequest')).to.have.length(1);
        expect(adapter.sentWith('radio:disconnected')).to.deep.equal([]);
    });

    it('takes commands only from ioBroker.ble-gateway', async () => {
        const message = { gatewayId: 'proxy-og', req: 1, op: 'connect', address: DEVICE };
        for (const [from, command] of [
            ['system.adapter.test.0', 'radio'],
            [GATEWAY, 'connect'],
        ]) {
            await bridge.handleMessage({ command, message, from } as unknown as ioBroker.Message);
        }
        expect(client.sentOf('BluetoothDeviceRequest')).to.deep.equal([]);
        expect(adapter.sentWith('radio:result')).to.deep.equal([]);
    });

    it('gives every request the answer of its own device and handle', async () => {
        heard(OTHER_ADDRESS, 0);
        const first = (await connect()).conn;
        const second = (await connect(OTHER)).conn;
        client.silent.add('BluetoothGATTReadRequest');
        const answers = [first, second].map(conn => radio({ op: 'read', conn, characteristic: 'fff1' }));
        // In the opposite order, and one for another handle
        for (const [address, handle, hex] of [
            [OTHER_ADDRESS, 32, '0202'],
            [DEVICE_ADDRESS, 72, '0303'],
            [DEVICE_ADDRESS, 32, '0101'],
        ] as const) {
            client.receive('BluetoothGATTReadResponse', m => {
                m.setAddress(address);
                m.setHandle(handle);
                m.setData(Buffer.from(hex, 'hex'));
            });
        }
        expect(await Promise.all(answers)).to.deep.equal([
            { ok: true, data: '0101' },
            { ok: true, data: '0202' },
        ]);
    });

    it('waits for the confirmation of a write with response', async () => {
        const { conn } = await connect();
        client.silent.add('BluetoothGATTWriteRequest');
        let answered = false;
        const answer = radio({ op: 'write', conn, characteristic: 'fff2', data: '01' }).then(result => {
            answered = true;
            return result;
        });
        await tick();
        expect(answered).to.equal(false);
        client.receive('BluetoothGATTWriteResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            m.setHandle(42);
        });
        expect(await answer).to.deep.equal({ ok: true });
    });

    // ESPHome sends connected:false before it frees the slot, and ignores a connect to the address until then. The
    // tests answer the connects and disconnects themselves.
    describe('connection slots of the proxy', () => {
        const CONNECT = pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_CONNECT_V3_WITHOUT_CACHE;
        const DISCONNECT = pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT;
        const CONNECTED = { ok: true, mtu: 185 };
        /** The device requests sent to the proxy as [address, request type] */
        const requests = (): unknown[][] =>
            client.sentOf('BluetoothDeviceRequest').map(r => [r.address, r.requestType]);
        const stopGateway = (): unknown =>
            bridge.handleStateChange(`${GATEWAY}.alive`, { val: false } as ioBroker.State);

        // Connects DEVICE, the answer comes at once
        async function connected(address = DEVICE, numeric = DEVICE_ADDRESS): Promise<number> {
            const answer = connect(address);
            client.connectionResponse(numeric, true, 185);
            const result = await answer;
            expect(result).to.include(CONNECTED);
            return result.conn;
        }

        // Disconnects DEVICE without waiting for the proxy, the release of the slot stays open
        async function disconnectUnconfirmed(conn: number): Promise<void> {
            const closed = radio({ op: 'disconnect', conn });
            adapter.expireTimeouts();
            expect(await closed).to.deep.equal({ ok: true });
        }

        beforeEach(() => {
            heard(OTHER_ADDRESS, 0);
            client.silent.add('BluetoothDeviceRequest');
        });

        it('reports a failed connection', async () => {
            const answer = connect();
            // An answer for another device does not belong to this request
            client.connectionResponse(OTHER_ADDRESS, true, 100);
            client.connectionResponse(DEVICE_ADDRESS, false, 0, 133);
            expect(await answer).to.deep.equal({ error: `proxy-og could not connect to ${DEVICE} (error 133)` });
        });

        it('gives up connecting after the timeout and does not leave a half open connection', async () => {
            const answer = connect();
            adapter.expireTimeouts();
            expect((await answer).error).to.be.a('string');
            expect(requests()).to.deep.equal([
                [DEVICE_ADDRESS, CONNECT],
                [DEVICE_ADDRESS, DISCONNECT],
            ]);
        });

        it('refuses to connect without a free slot', async () => {
            client.slots(0, 3);
            expect(await connect()).to.deep.equal({ error: 'proxy-og has no free connection slot' });
            expect(requests()).to.deep.equal([]);
        });

        it('fails the waiting requests of a connection that ends', async () => {
            const conn = await connected();
            client.silent.add('BluetoothGATTReadRequest');
            const pending = radio({ op: 'read', conn, characteristic: 'fff1' });
            client.connectionResponse(DEVICE_ADDRESS, false, 0, 19);
            expect(await pending).to.deep.equal({ error: `The connection to ${DEVICE} ended (error 19)` });
        });

        it('replaces a connection ioBroker.ble-gateway does not know any more', async () => {
            await connected();
            client.sent.length = 0;
            const answer = connect();
            await tick();
            expect(requests()).to.deep.equal([[DEVICE_ADDRESS, DISCONNECT]]);
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
            client.connectionResponse(DEVICE_ADDRESS, true, 185);
            expect(await answer).to.include(CONNECTED);
            expect(payloads('radio:disconnected')).to.deep.equal([]);
        });

        describe('firmware without the list of allocated slots', () => {
            it('connects again only after the slot report that follows the disconnect', async () => {
                const closed = radio({ op: 'disconnect', conn: await connected() });
                const answer = connect();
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
                client.connectionResponse(DEVICE_ADDRESS, true, 185);
                expect(await answer).to.include(CONNECTED);
            });

            it('never repeats a disconnect, so no second confirmation can come', async () => {
                await disconnectUnconfirmed(await connected());
                client.sent.length = 0;
                now += 10000;
                const answer = connect();
                await tick();
                expect(requests()).to.deep.equal([]);
                client.closed(DEVICE_ADDRESS);
                await tick();
                expect(requests()).to.deep.equal([[DEVICE_ADDRESS, CONNECT]]);
                client.connectionResponse(DEVICE_ADDRESS, true, 185);
                expect(await answer).to.include(CONNECTED);
            });

            it('fails a connect when the release of the previous connection is never confirmed', async () => {
                await disconnectUnconfirmed(await connected());
                client.sent.length = 0;
                const answer = connect();
                await tick();
                now += CONNECT_TIMEOUT_MS;
                adapter.expireTimeouts();
                expect((await answer).error).to.include('has not confirmed yet');
                expect(requests().filter(r => r[1] === CONNECT)).to.deep.equal([]);
            });

            it('reports a failed connect after a confirmed cleanup', async () => {
                await connected();
                stopGateway();
                client.closed(DEVICE_ADDRESS);

                const answer = connect();
                await tick();
                client.connectionResponse(DEVICE_ADDRESS, false, 0, 133);
                expect((await answer).error).to.include('error 133');
            });
        });

        describe('firmware with the list of allocated slots', () => {
            /** Connects DEVICE, the proxy reports its slot allocated */
            async function connectedReported(): Promise<number> {
                const conn = await connected();
                client.slots(2, 3, [DEVICE_ADDRESS]);
                return conn;
            }

            it('waits for the release of the slot after the device ended the connection (early false)', async () => {
                await connectedReported();
                client.sent.length = 0;
                // DISCONNECT_EVT: connected:false, the slot is still in use
                client.connectionResponse(DEVICE_ADDRESS, false, 0, 19);
                expect(payloads('radio:disconnected')).to.have.length(1);
                expect(client.sentOf('SubscribeBluetoothConnectionsFreeRequest')).to.have.length(1);
                client.slots(2, 3, [DEVICE_ADDRESS]);

                const answer = connect();
                await tick();
                expect(requests()).to.deep.equal([]);

                // CLOSE_EVT: the second connected:false is not taken for the answer to the connect, the slot report
                // frees it
                client.closed(DEVICE_ADDRESS);
                await tick();
                expect(requests()).to.deep.equal([[DEVICE_ADDRESS, CONNECT]]);
                client.connectionResponse(DEVICE_ADDRESS, true, 185);
                expect(await answer).to.include(CONNECTED);
            });

            it('never repeats a disconnect, so no second false and slot report can come', async () => {
                await disconnectUnconfirmed(await connectedReported());
                client.sent.length = 0;
                now += 10000;
                const answer = connect();
                await tick();
                // Only the slots are asked for, the disconnect is not sent again
                expect(requests()).to.deep.equal([]);
                expect(client.sentOf('SubscribeBluetoothConnectionsFreeRequest')).to.have.length(1);
                client.closed(DEVICE_ADDRESS);
                await tick();
                expect(requests()).to.deep.equal([[DEVICE_ADDRESS, CONNECT]]);
                client.slots(2, 3, [DEVICE_ADDRESS]);
                client.connectionResponse(DEVICE_ADDRESS, true, 185);
                expect(await answer).to.include(CONNECTED);
            });

            it('ignores a false and a free slot report still queued from earlier, before the connect was taken', async () => {
                const closed = radio({ op: 'disconnect', conn: await connectedReported() });
                client.closed(DEVICE_ADDRESS);
                await closed;

                const answer = connect();
                await tick();
                expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
                // An old false and free report arrive after the connect was sent, before the proxy took it
                client.connectionResponse(DEVICE_ADDRESS, false);
                client.slots(3, 3);
                await tick();
                // Then the proxy reserves the slot for this connect, and it succeeds
                client.slots(2, 3, [DEVICE_ADDRESS]);
                client.connectionResponse(DEVICE_ADDRESS, true, 185);
                expect(await answer).to.include(CONNECTED);
            });

            it('takes connected:false for a failed connect after the allocation, once the slot is reported free', async () => {
                const closed = radio({ op: 'disconnect', conn: await connectedReported() });
                client.closed(DEVICE_ADDRESS);
                await closed;

                const answer = connect();
                await tick();
                client.slots(2, 3, [DEVICE_ADDRESS]);
                client.connectionResponse(DEVICE_ADDRESS, false, 0, 133);
                client.slots(3, 3);
                expect((await answer).error).to.include('error 133');
            });
        });

        it('cancels a connect in flight when ioBroker.ble-gateway stops and closes it if the proxy completes it', async () => {
            const answer = connect();
            client.sent.length = 0;
            stopGateway();
            expect((await answer).error).to.include('was cancelled');
            // The request already went to the proxy: it is disconnected right away
            expect(requests()).to.deep.equal([[DEVICE_ADDRESS, DISCONNECT]]);

            // The proxy connects anyway: disconnected again, the connection must not occupy a slot
            client.connectionResponse(DEVICE_ADDRESS, true, 185);
            expect(requests()).to.deep.equal([
                [DEVICE_ADDRESS, DISCONNECT],
                [DEVICE_ADDRESS, DISCONNECT],
            ]);
            // A new connect waits for the release of the slot
            const again = connect();
            await tick();
            expect(requests()).to.have.length(2);
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
            client.connectionResponse(DEVICE_ADDRESS, true, 185);
            expect(await again).to.include(CONNECTED);
        });

        it('connects after a restart of ioBroker.ble-gateway once the slots of all its connections are free', async () => {
            await connected();
            await connected(OTHER, OTHER_ADDRESS);
            client.sent.length = 0;
            stopGateway();
            const answer = connect();
            await tick();
            expect(requests()).to.deep.equal([
                [DEVICE_ADDRESS, DISCONNECT],
                [OTHER_ADDRESS, DISCONNECT],
            ]);
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests()).to.have.length(2);
            client.closed(OTHER_ADDRESS);
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
            client.connectionResponse(DEVICE_ADDRESS, true, 185);
            expect(await answer).to.include(CONNECTED);
            // Closed on purpose: not reported
            expect(payloads('radio:disconnected')).to.deep.equal([]);
        });

        it('keeps waiting for the release and connecting within one deadline', async () => {
            await disconnectUnconfirmed(await connected());
            const answer = connect();
            await tick();
            // The release takes long: only the rest of the deadline is left for the connect
            now += CONNECT_TIMEOUT_MS - 3000;
            adapter.timeoutMs.length = 0;
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
            expect(Math.max(...adapter.timeoutMs)).to.be.at.most(3000);
            client.connectionResponse(DEVICE_ADDRESS, true, 185);

            // Too little time left: no connect is started
            await disconnectUnconfirmed((await answer).conn);
            const late = connect();
            await tick();
            now += CONNECT_TIMEOUT_MS - 1000;
            client.closed(DEVICE_ADDRESS);
            expect((await late).error).to.include('No time left');
        });

        it('cancels a connect in flight when the proxy is initialized again', async () => {
            const answer = connect();
            bridge.initialized(HOST, deviceInfo('proxy-og', ACTIVE_PROXY_FLAGS));
            expect((await answer).error).to.include('was initialized again');
        });

        it('closes all connections on stop()', async () => {
            await connected();
            client.sent.length = 0;
            bridge.stop();
            expect(requests()).to.deep.equal([[DEVICE_ADDRESS, DISCONNECT]]);
        });
    });
});
