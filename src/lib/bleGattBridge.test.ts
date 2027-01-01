import type { Client, DeviceInfoResponse } from '@2colors/esphome-native-api';
import { expect } from 'chai';
import { EventEmitter } from 'node:events';
import { BleForwarder } from './bleForwarder';
import {
    ANNOUNCE_INTERVAL_MS,
    BleGattBridge,
    CONNECT_DEADLINE_MS,
    WRITE_SEQUENCE_DEADLINE_MS,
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
const BLE = 'system.adapter.ble.0';

/** Passive scan, active connections, ..., raw advertisements */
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
    public readonly warnings: string[] = [];
    public readonly infos: string[] = [];
    public readonly log = {
        debug: (): void => {},
        info: (message: string): void => {
            this.infos.push(message);
        },
        warn: (message: string): void => {
            this.warnings.push(message);
        },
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
     * @param command - The command, e.g. "gateway:announce"
     */
    public sentWith(command: string): SentMessage[] {
        return this.sent.filter(m => m.command === command);
    }

    /**
     * ioBroker.ble answers the last "gateway:announce"
     *
     * @param answer - The answer of ioBroker.ble
     */
    public answerAnnounce(answer: unknown): void {
        const announce = this.sentWith('gateway:announce').at(-1);
        (announce?.callback as (response: unknown) => void)(answer);
    }
}

/** Lets pending promise callbacks run */
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

describe('lib/bleGattBridge => BleGattBridge', () => {
    let adapter: FakeAdapter;
    let client: FakeProxyClient;
    let forwarder: BleForwarder;
    let bridge: BleGattBridge;

    /**
     * Sends a gatt:* command like ioBroker.ble and returns the promise of the answer
     *
     * @param name - The gatt:* command
     * @param message - Its payload
     * @param from - The sending instance
     */
    function command(name: string, message: unknown, from = BLE): Promise<any> {
        const callback = { message, id: 7, ack: false, time: 0 };
        const done = bridge.handleMessage({ command: name, message, from, callback } as unknown as ioBroker.Message);
        return done.then(() => {
            // The answer goes back to the sender, with the callback of the request
            const answer = adapter.sent.find(m => m.callback === callback);
            expect(answer?.instance, 'the answer of the request').to.equal(from);
            return answer?.message;
        });
    }

    /** Current time of the bridge, see WRITE_SEQUENCE_DEADLINE_MS */
    let now = 0;
    const CONNECT = pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_CONNECT_V3_WITHOUT_CACHE;
    const DISCONNECT = pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT;
    /** The device requests sent to the proxy as [address, request type] */
    const requests = (): unknown[][] => client.sentOf('BluetoothDeviceRequest').map(r => [r.address, r.requestType]);

    async function connect(address = DEVICE, numeric = DEVICE_ADDRESS, epoch = 1000): Promise<any> {
        const answer = command('gatt:connect', { gatewayId: 'proxy-og', address, addressType: 'public', epoch });
        client.connectionResponse(numeric, true, 185);
        return answer;
    }

    function addProxy(host: string, proxy: FakeProxyClient, name: string, flags: number): void {
        forwarder.attach(host, proxy.asClient());
        forwarder.initialized(host, deviceInfo(name, flags));
        bridge.initialized(host, deviceInfo(name, flags));
    }

    beforeEach(() => {
        adapter = new FakeAdapter();
        client = new FakeProxyClient();
        forwarder = new BleForwarder(adapter, 'ble.0');
        now = 1_000_000;
        bridge = new BleGattBridge(adapter, forwarder, () => now);
        addProxy(HOST, client, 'proxy-og', ACTIVE_PROXY_FLAGS);
    });

    afterEach(() => bridge.stop());

    it('does nothing while forwarding is disabled', async () => {
        const disabledAdapter = new FakeAdapter();
        const disabled = new BleGattBridge(disabledAdapter, new BleForwarder(disabledAdapter, null));
        disabled.initialized(HOST, deviceInfo('proxy-og', ACTIVE_PROXY_FLAGS));
        expect(disabled.handleStateChange('system.adapter.ble.0.alive', { val: false } as ioBroker.State)).to.equal(
            false,
        );
        await disabled.handleMessage({ command: 'gatt:connect', message: {}, from: BLE } as ioBroker.Message);
        expect(disabledAdapter.sent).to.deep.equal([]);
        expect(disabledAdapter.subscriptions).to.deep.equal([]);
    });

    describe('targets', () => {
        /**
         * A bridge with a proxy that can connect, and a gatt:connect of the target
         *
         * @param target - The target instance
         */
        async function run(target: string): Promise<{ adapter: FakeAdapter; client: FakeProxyClient; answer: any }> {
            const targetAdapter = new FakeAdapter();
            const targetClient = new FakeProxyClient();
            const targetForwarder = new BleForwarder(targetAdapter, target);
            const targetBridge = new BleGattBridge(targetAdapter, targetForwarder);
            targetForwarder.attach(HOST, targetClient.asClient());
            const info = deviceInfo('proxy-og', ACTIVE_PROXY_FLAGS);
            targetForwarder.initialized(HOST, info);
            targetBridge.initialized(HOST, info);

            const from = `system.adapter.${target}`;
            const alive = targetBridge.handleStateChange(`${from}.alive`, { val: true } as ioBroker.State);
            expect(alive, 'the state alive belongs to the bridge').to.equal(targetAdapter.subscriptions.length > 0);

            const message = { gatewayId: 'proxy-og', address: DEVICE, addressType: 'public', epoch: 1 };
            const callback = { message, id: 7, ack: false, time: 0 };
            const done = targetBridge.handleMessage({
                command: 'gatt:connect',
                message,
                from,
                callback,
            } as unknown as ioBroker.Message);
            targetClient.connectionResponse(DEVICE_ADDRESS, true, 185);
            await done;
            targetBridge.disconnected(HOST);
            targetBridge.stop();
            const answer = targetAdapter.sent.find(m => m.callback === callback)?.message;
            return { adapter: targetAdapter, client: targetClient, answer };
        }

        it('is inactive with ioBroker.ble-gateway, which only takes advertisements', async () => {
            const { adapter: gateway, client: proxy, answer } = await run('ble-gateway.0');

            expect(gateway.sentWith('gateway:announce')).to.deep.equal([]);
            expect(gateway.subscriptions).to.deep.equal([]);
            // Only the interval of the forwarder
            expect([...gateway.intervals.values()].map(i => i.ms)).to.deep.equal([10000]);
            expect(gateway.timeouts.size).to.equal(0);
            expect(gateway.infos.join('\n')).not.to.include('can connect to BLE devices');
            expect(gateway.warnings).to.deep.equal([]);
            // Neither asked for its free slots nor for a connection
            expect(proxy.sent).to.deep.equal([]);
            expect(answer.error.code).to.equal('INVALID_PAYLOAD');
            // Apart from that answer only what the forwarder sends
            expect(gateway.sent.map(m => m.command)).to.deep.equal(['gateway:advertisements', 'gatt:connect']);
        });

        it('is active with ioBroker.ble2', async () => {
            const { adapter: ble2, client: proxy, answer } = await run('ble2.0');

            expect(ble2.sentWith('gateway:announce')).to.have.length(1);
            expect(ble2.sentWith('gateway:announce')[0].instance).to.equal('ble2.0');
            expect(ble2.subscriptions).to.deep.equal(['system.adapter.ble2.0.alive']);
            expect(ble2.infos.join('\n')).to.include('can connect to BLE devices for ble2.0');
            expect(proxy.sentOf('SubscribeBluetoothConnectionsFreeRequest')).to.have.length(1);
            expect(answer).to.deep.equal({ error: null, result: { mtu: 185 } });
        });
    });

    it('watches whether ioBroker.ble is alive', () => {
        expect(adapter.subscriptions).to.deep.equal(['system.adapter.ble.0.alive']);
    });

    it('announces the proxies, the ones that can connect with connect: true', () => {
        const passive = new FakeProxyClient();
        addProxy('192.0.2.21', passive, 'proxy-passive', PASSIVE_PROXY_FLAGS);
        // A passive proxy is not asked for its free slots
        expect(passive.sent).to.deep.equal([]);
        expect(client.log).to.deep.equal(['SubscribeBluetoothConnectionsFreeRequest {}']);

        // Announced again with the active proxy once more information is known
        client.receive('BluetoothConnectionsFreeResponse', m => {
            m.setFree(3);
            m.setLimit(3);
        });
        const announce = adapter.sentWith('gateway:announce').at(-1)!;
        expect(announce.instance).to.equal('ble.0');
        expect(announce.options).to.deep.equal({ timeout: 10000 });
        expect(announce.message).to.deep.equal({
            protocol: 'ble-gateway/1',
            gateways: [
                { gatewayId: 'proxy-og', connect: true, freeSlots: 3, slotLimit: 3, features: ['writeSequence'] },
                { gatewayId: 'proxy-passive', connect: false },
            ],
        });
    });

    it('announces changed free slots at once, the same values not', () => {
        const before = adapter.sentWith('gateway:announce').length;
        client.receive('BluetoothConnectionsFreeResponse', m => {
            m.setFree(3);
            m.setLimit(3);
        });
        expect(adapter.sentWith('gateway:announce')).to.have.length(before + 1);
        client.receive('BluetoothConnectionsFreeResponse', m => {
            m.setFree(3);
            m.setLimit(3);
        });
        expect(adapter.sentWith('gateway:announce')).to.have.length(before + 1);
        client.receive('BluetoothConnectionsFreeResponse', m => {
            m.setFree(2);
            m.setLimit(3);
        });
        expect(adapter.sentWith('gateway:announce')).to.have.length(before + 2);
        expect(adapter.sentWith('gateway:announce').at(-1)!.message.gateways[0]).to.include({
            freeSlots: 2,
            slotLimit: 3,
        });
    });

    /** Lets every interval fire once and returns how many announcements that sent */
    function fireIntervals(): number {
        const before = adapter.sentWith('gateway:announce').length;
        for (const { callback } of [...adapter.intervals.values()]) {
            callback();
        }
        return adapter.sentWith('gateway:announce').length - before;
    }

    it('announces again in an interval', () => {
        expect([...adapter.intervals.values()].map(i => i.ms)).to.include(ANNOUNCE_INTERVAL_MS);
        expect(fireIntervals()).to.equal(1);
    });

    it('warns once when ioBroker.ble does not know the protocol', () => {
        const unsupported = { error: { code: 'UNSUPPORTED_PROTOCOL', message: 'no' } };
        adapter.answerAnnounce(unsupported);
        adapter.answerAnnounce(unsupported);
        expect(adapter.warnings).to.have.length(1);
        expect(adapter.warnings[0]).to.include('ble-gateway/1');
    });

    it('connects to a BLE device', async () => {
        client.sent.length = 0;
        const answer = command('gatt:connect', {
            gatewayId: 'proxy-og',
            address: DEVICE,
            addressType: 'random',
            epoch: 1000,
        });
        expect(client.sent[0].constructor.type).to.equal('BluetoothDeviceRequest');
        expect(client.sent[0].toObject()).to.deep.equal({
            address: DEVICE_ADDRESS,
            requestType: pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_CONNECT_V3_WITHOUT_CACHE,
            hasAddressType: true,
            addressType: 1,
        });
        // An answer for another device does not belong to this request
        client.connectionResponse(OTHER_ADDRESS, true, 100);
        client.connectionResponse(DEVICE_ADDRESS, true, 185);
        expect(await answer).to.deep.equal({ error: null, result: { mtu: 185 } });
    });

    it('reports a failed connection', async () => {
        const answer = command('gatt:connect', {
            gatewayId: 'proxy-og',
            address: DEVICE,
            addressType: 'public',
            epoch: 1000,
        });
        client.connectionResponse(DEVICE_ADDRESS, false, 0, 133);
        const { error } = await answer;
        expect(error.code).to.equal('CONNECT_FAILED');
        expect(error.message).to.include('133');
    });

    it('gives up connecting after the timeout and does not leave a half open connection', async () => {
        client.sent.length = 0;
        const answer = command('gatt:connect', {
            gatewayId: 'proxy-og',
            address: DEVICE,
            addressType: 'public',
            epoch: 1000,
        });
        adapter.expireTimeouts();
        expect((await answer).error.code).to.equal('TIMEOUT');
        expect(client.sentOf('BluetoothDeviceRequest').map(r => r.requestType)).to.deep.equal([
            pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_CONNECT_V3_WITHOUT_CACHE,
            pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT,
        ]);
    });

    it('refuses to connect without a free slot', async () => {
        client.receive('BluetoothConnectionsFreeResponse', m => {
            m.setFree(0);
            m.setLimit(3);
        });
        client.sent.length = 0;
        const answer = await command('gatt:connect', {
            gatewayId: 'proxy-og',
            address: DEVICE,
            addressType: 'public',
            epoch: 1000,
        });
        expect(answer.error.code).to.equal('NO_FREE_SLOT');
        expect(client.sent).to.deep.equal([]);
    });

    it('gives every request the answer of its own device', async () => {
        await connect(DEVICE, DEVICE_ADDRESS);
        await connect(OTHER, OTHER_ADDRESS);

        const first = command('gatt:read', { gatewayId: 'proxy-og', address: DEVICE, handle: 32 });
        const second = command('gatt:read', { gatewayId: 'proxy-og', address: OTHER, handle: 32 });
        // The answers come in the opposite order
        client.receive('BluetoothGATTReadResponse', m => {
            m.setAddress(OTHER_ADDRESS);
            m.setHandle(32);
            m.setData(Buffer.from('0202', 'hex'));
        });
        client.receive('BluetoothGATTReadResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            m.setHandle(32);
            m.setData(Buffer.from('0101', 'hex'));
        });
        expect(await first).to.deep.equal({ error: null, result: { data: 'AQE=' } });
        expect(await second).to.deep.equal({ error: null, result: { data: 'AgI=' } });
    });

    it('fails a read at once when the proxy reports an error for it', async () => {
        await connect();
        const answer = command('gatt:read', { gatewayId: 'proxy-og', address: DEVICE, handle: 32 });
        // An error for another handle does not belong to this request
        client.receive('BluetoothGATTErrorResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            m.setHandle(40);
            m.setError(5);
        });
        client.receive('BluetoothGATTErrorResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            m.setHandle(32);
            m.setError(5);
        });
        const { error } = await answer;
        expect(error.code).to.equal('GATT_ERROR');
        expect(error.message).to.include('5');
        expect(adapter.timeouts.size, 'no timer left').to.equal(0);
    });

    it('waits for the confirmation of a write with response only', async () => {
        await connect();
        client.sent.length = 0;
        const withResponse = command('gatt:write', {
            gatewayId: 'proxy-og',
            address: DEVICE,
            handle: 32,
            data: 'VQE=',
            withResponse: true,
        });
        let answered = false;
        void withResponse.then(() => (answered = true));
        await tick();
        expect(answered).to.equal(false);
        client.receive('BluetoothGATTWriteResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            m.setHandle(32);
        });
        expect(await withResponse).to.deep.equal({ error: null, result: {} });

        const withoutResponse = await command('gatt:write', {
            gatewayId: 'proxy-og',
            address: DEVICE,
            handle: 32,
            data: 'Iw==',
            withResponse: false,
        });
        expect(withoutResponse).to.deep.equal({ error: null, result: {} });
        expect(client.sentOf('BluetoothGATTWriteRequest')).to.deep.equal([
            { address: DEVICE_ADDRESS, handle: 32, response: true, data: 'VQE=' },
            { address: DEVICE_ADDRESS, handle: 32, response: false, data: 'Iw==' },
        ]);
    });

    describe('gatt:writeSequence', () => {
        const sequence = (data: string[], withResponse: boolean, readAfter: boolean): Promise<any> =>
            command('gatt:writeSequence', {
                gatewayId: 'proxy-og',
                address: DEVICE,
                handle: 42,
                data,
                withResponse,
                readAfter,
            });
        const writeResponse = (): void =>
            client.receive('BluetoothGATTWriteResponse', m => {
                m.setAddress(DEVICE_ADDRESS);
                m.setHandle(42);
            });

        it('writes the values in order without response and reads afterwards', async () => {
            await connect();
            const answer = sequence(['AQ==', 'Ag==', 'Aw=='], false, true);
            await tick();
            expect(client.sentOf('BluetoothGATTWriteRequest')).to.deep.equal([
                { address: DEVICE_ADDRESS, handle: 42, response: false, data: 'AQ==' },
                { address: DEVICE_ADDRESS, handle: 42, response: false, data: 'Ag==' },
                { address: DEVICE_ADDRESS, handle: 42, response: false, data: 'Aw==' },
            ]);
            expect(client.sentOf('BluetoothGATTReadRequest')).to.deep.equal([{ address: DEVICE_ADDRESS, handle: 42 }]);
            client.receive('BluetoothGATTReadResponse', m => {
                m.setAddress(DEVICE_ADDRESS);
                m.setHandle(42);
                m.setData(Buffer.from([0]));
            });
            expect(await answer).to.deep.equal({ error: null, result: { written: 3, data: 'AA==' } });
        });

        it('does not read without readAfter', async () => {
            await connect();
            expect(await sequence(['AQ=='], false, false)).to.deep.equal({ error: null, result: { written: 1 } });
            expect(client.sentOf('BluetoothGATTReadRequest')).to.deep.equal([]);
        });

        it('stops a write sequence at its deadline, before ioBroker.ble gives up', async () => {
            await connect();
            const answer = sequence(['AQ==', 'Ag==', 'Aw=='], true, true);
            await tick();
            writeResponse();
            await tick();
            // The second write is slow: when it is confirmed, the time is up
            now += WRITE_SEQUENCE_DEADLINE_MS;
            writeResponse();
            const result = await answer;
            expect(result.error.code).to.equal('TIMEOUT');
            expect(result.error.message).to.include('after 2 of 3 writes');
            expect(client.sentOf('BluetoothGATTWriteRequest').map(m => m.data)).to.deep.equal(['AQ==', 'Ag==']);
            expect(client.sentOf('BluetoothGATTReadRequest')).to.deep.equal([]);
        });

        it('waits for the confirmation of each write with response', async () => {
            await connect();
            const answer = sequence(['AQ==', 'Ag=='], true, false);
            await tick();
            expect(client.sentOf('BluetoothGATTWriteRequest').map(m => m.data)).to.deep.equal(['AQ==']);
            writeResponse();
            await tick();
            expect(client.sentOf('BluetoothGATTWriteRequest').map(m => m.data)).to.deep.equal(['AQ==', 'Ag==']);
            writeResponse();
            expect(await answer).to.deep.equal({ error: null, result: { written: 2 } });
        });

        it('stops at the first failed write', async () => {
            await connect();
            const answer = sequence(['AQ==', 'Ag==', 'Aw=='], true, false);
            await tick();
            writeResponse();
            await tick();
            client.receive('BluetoothGATTErrorResponse', m => {
                m.setAddress(DEVICE_ADDRESS);
                m.setHandle(42);
                m.setError(133);
            });
            const result = await answer;
            expect(result.error.code).to.equal('GATT_ERROR');
            expect(result.error.message).to.match(/after 1 of 3 writes$/);
            expect(client.sentOf('BluetoothGATTWriteRequest')).to.have.lengthOf(2);
        });

        it('fails with NOT_CONNECTED when the connection ends in between', async () => {
            await connect();
            const answer = sequence(['AQ==', 'Ag=='], true, false);
            await tick();
            client.connectionResponse(DEVICE_ADDRESS, false, 0, 19);
            const result = await answer;
            expect(result.error.code).to.equal('NOT_CONNECTED');
            expect(client.sentOf('BluetoothGATTWriteRequest')).to.have.lengthOf(1);
        });

        it('rejects invalid sequences', async () => {
            await connect();
            for (const [data, readAfter] of [
                [[], false],
                [new Array(65).fill('AQ=='), false],
                ['AQ==', false],
                [['A!=='], false],
                [[''], false],
                [['AQ=='], undefined],
            ] as const) {
                const result = await command('gatt:writeSequence', {
                    gatewayId: 'proxy-og',
                    address: DEVICE,
                    handle: 42,
                    data,
                    withResponse: false,
                    readAfter,
                });
                expect(result.error?.code, JSON.stringify(data)).to.equal('INVALID_PAYLOAD');
            }
            expect(client.sentOf('BluetoothGATTWriteRequest')).to.deep.equal([]);
        });
    });

    it('collects the services of several answers', async () => {
        await connect();
        const answer = command('gatt:getServices', { gatewayId: 'proxy-og', address: DEVICE });
        client.receive('BluetoothGATTGetServicesResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            const service = new pb.BluetoothGATTService();
            service.setShortUuid(0x1f10);
            service.setHandle(30);
            const characteristic = new pb.BluetoothGATTCharacteristic();
            characteristic.setShortUuid(0x1f1f);
            characteristic.setHandle(32);
            characteristic.setProperties(0x16);
            const descriptor = new pb.BluetoothGATTDescriptor();
            descriptor.setShortUuid(0x2902);
            descriptor.setHandle(33);
            characteristic.addDescriptors(descriptor);
            service.addCharacteristics(characteristic);
            m.addServices(service);
        });
        // Another device: not part of the answer
        client.receive('BluetoothGATTGetServicesResponse', m => {
            m.setAddress(OTHER_ADDRESS);
            const service = new pb.BluetoothGATTService();
            service.setShortUuid(0x180f);
            m.addServices(service);
        });
        client.receive('BluetoothGATTGetServicesResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            const service = new pb.BluetoothGATTService();
            service.setShortUuid(0x180a);
            service.setHandle(1);
            m.addServices(service);
        });
        client.receive('BluetoothGATTGetServicesDoneResponse', m => m.setAddress(DEVICE_ADDRESS));

        expect(await answer).to.deep.equal({
            error: null,
            result: {
                services: [
                    {
                        uuid: '00001f10-0000-1000-8000-00805f9b34fb',
                        handle: 30,
                        characteristics: [
                            {
                                uuid: '00001f1f-0000-1000-8000-00805f9b34fb',
                                handle: 32,
                                properties: 0x16,
                                descriptors: [{ uuid: '00002902-0000-1000-8000-00805f9b34fb', handle: 33 }],
                            },
                        ],
                    },
                    { uuid: '0000180a-0000-1000-8000-00805f9b34fb', handle: 1, characteristics: [] },
                ],
            },
        });
    });

    it('lets the proxy pass notifications on without writing the CCCD', async () => {
        await connect();
        client.sent.length = 0;
        const answer = command('gatt:subscribe', { gatewayId: 'proxy-og', address: DEVICE, handle: 32 });
        await tick();
        client.receive('BluetoothGATTNotifyResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            m.setHandle(32);
        });
        expect(await answer).to.deep.equal({ error: null, result: {} });
        expect(client.sentOf('BluetoothGATTNotifyRequest')).to.deep.equal([
            { address: DEVICE_ADDRESS, handle: 32, enable: true },
        ]);
        // ioBroker.ble2 switches the CCCD on with gatt:writeDescriptor
        expect(client.sentOf('BluetoothGATTWriteDescriptorRequest')).to.deep.equal([]);
        expect(client.sentOf('BluetoothGATTGetServicesRequest')).to.deep.equal([]);
    });

    it('writes a descriptor and answers once the proxy confirmed it', async () => {
        await connect();
        client.sent.length = 0;
        let answered = false;
        const answer = command('gatt:writeDescriptor', {
            gatewayId: 'proxy-og',
            address: DEVICE,
            handle: 33,
            data: 'AQA=',
        }).then((result: unknown) => {
            answered = true;
            return result;
        });
        await tick();
        expect(client.sentOf('BluetoothGATTWriteDescriptorRequest')).to.deep.equal([
            { address: DEVICE_ADDRESS, handle: 33, data: 'AQA=' },
        ]);
        expect(answered).to.equal(false);
        client.receive('BluetoothGATTWriteResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            m.setHandle(33);
        });
        expect(await answer).to.deep.equal({ error: null, result: {} });
    });

    it('rejects data that is not strict base64', async () => {
        await connect();
        client.sent.length = 0;
        // "A" and "==" would decode to zero bytes and be written as an empty value
        for (const data of ['%%%', 'A', '==', 'AQ=', 'AQ==AQ==', 'A Q==']) {
            for (const name of ['gatt:write', 'gatt:writeDescriptor']) {
                const answer = await command(name, {
                    gatewayId: 'proxy-og',
                    address: DEVICE,
                    handle: 33,
                    data,
                    withResponse: true,
                });
                expect(answer.error?.code, `${name} ${data}`).to.equal('INVALID_PAYLOAD');
            }
        }
        expect(client.sentOf('BluetoothGATTWriteRequest')).to.deep.equal([]);
        expect(client.sentOf('BluetoothGATTWriteDescriptorRequest')).to.deep.equal([]);
    });

    it('passes notifications of connected devices on', async () => {
        await connect();
        client.receive('BluetoothGATTNotifyDataResponse', m => {
            m.setAddress(DEVICE_ADDRESS);
            m.setHandle(32);
            m.setData(Buffer.from('5501', 'hex'));
        });
        client.receive('BluetoothGATTNotifyDataResponse', m => {
            m.setAddress(OTHER_ADDRESS);
            m.setHandle(32);
            m.setData(Buffer.from('01', 'hex'));
        });
        expect(adapter.sentWith('gateway:notification').map(m => [m.instance, m.message, m.callback])).to.deep.equal([
            ['ble.0', { gatewayId: 'proxy-og', address: DEVICE, handle: 32, data: 'VQE=' }, undefined],
        ]);
    });

    it('reports a connection the device ended and fails its waiting requests', async () => {
        await connect();
        const pending = command('gatt:read', { gatewayId: 'proxy-og', address: DEVICE, handle: 32 });
        client.connectionResponse(DEVICE_ADDRESS, false, 0, 19);

        expect((await pending).error.code).to.equal('NOT_CONNECTED');
        expect(adapter.sentWith('gateway:connectionState').map(m => m.message)).to.deep.equal([
            { gatewayId: 'proxy-og', address: DEVICE, connected: false, error: 19 },
        ]);
        expect(
            (await command('gatt:read', { gatewayId: 'proxy-og', address: DEVICE, handle: 32 })).error.code,
        ).to.equal('NOT_CONNECTED');
    });

    it('does not report a connection ioBroker.ble closed itself', async () => {
        await connect();
        const answer = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
        client.closed(DEVICE_ADDRESS);
        expect(await answer).to.deep.equal({ error: null, result: {} });
        expect(adapter.sentWith('gateway:connectionState')).to.deep.equal([]);
        expect(client.sentOf('BluetoothDeviceRequest').at(-1)!.requestType).to.equal(DISCONNECT);
    });

    it('answers a disconnect even without confirmation', async () => {
        await connect();
        const answer = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
        adapter.expireTimeouts();
        expect(await answer).to.deep.equal({ error: null, result: {} });
    });

    /**
     * Starts gatt:connect for DEVICE
     *
     * @param epoch - Start time of ioBroker.ble
     */
    const connectAgain = (epoch = 1000): Promise<any> =>
        command('gatt:connect', { gatewayId: 'proxy-og', address: DEVICE, addressType: 'public', epoch });

    describe('firmware without the list of allocated slots', () => {
        it('connects again only after the slot report that follows the disconnect', async () => {
            await connect();
            const closed = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
            const answer = connectAgain();
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, DISCONNECT]);

            // connected:false alone does not free the slot
            client.connectionResponse(DEVICE_ADDRESS, false);
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, DISCONNECT]);
            // The report after it does
            client.slots(3, 3);
            expect(await closed).to.deep.equal({ error: null, result: {} });
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
            client.connectionResponse(DEVICE_ADDRESS, true, 185);
            expect(await answer).to.deep.equal({ error: null, result: { mtu: 185 } });
        });

        it('never repeats a disconnect, so no second confirmation can come', async () => {
            await connect();
            const closed = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
            adapter.expireTimeouts();
            await closed;
            client.sent.length = 0;
            now += 10000;
            const answer = connectAgain();
            await tick();
            expect(requests()).to.deep.equal([]);
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests()).to.deep.equal([[DEVICE_ADDRESS, CONNECT]]);
            client.connectionResponse(DEVICE_ADDRESS, true, 185);
            expect(await answer).to.deep.equal({ error: null, result: { mtu: 185 } });
        });

        it('fails a connect when the release of the previous connection is never confirmed', async () => {
            await connect();
            const closed = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
            adapter.expireTimeouts();
            await closed;

            client.sent.length = 0;
            const answer = connectAgain();
            await tick();
            now += CONNECT_DEADLINE_MS;
            adapter.expireTimeouts();
            const result = await answer;
            expect(result.error.code).to.equal('CONNECT_FAILED');
            expect(result.error.message).to.include('not confirmed');
            expect(requests().filter(r => r[1] === CONNECT)).to.deep.equal([]);
        });

        it('reports a failed connect after a confirmed cleanup as CONNECT_FAILED', async () => {
            await connect();
            bridge.handleStateChange('system.adapter.ble.0.alive', { val: false } as ioBroker.State);
            client.closed(DEVICE_ADDRESS);

            const answer = connectAgain();
            await tick();
            client.connectionResponse(DEVICE_ADDRESS, false, 0, 133);
            const result = await answer;
            expect(result.error.code).to.equal('CONNECT_FAILED');
            expect(result.error.message).to.include('133');
        });
    });

    describe('firmware with the list of allocated slots', () => {
        /** Connects DEVICE, the proxy reports its slot allocated */
        async function connectReported(): Promise<void> {
            await connect();
            client.slots(2, 3, [DEVICE_ADDRESS]);
        }

        it('waits for the release of the slot after the device ended the connection (early false)', async () => {
            await connectReported();
            client.sent.length = 0;
            // DISCONNECT_EVT: connected:false, the slot is still in use
            client.connectionResponse(DEVICE_ADDRESS, false, 0, 19);
            expect(adapter.sentWith('gateway:connectionState')).to.have.length(1);
            expect(client.sentOf('SubscribeBluetoothConnectionsFreeRequest')).to.have.length(1);
            client.slots(2, 3, [DEVICE_ADDRESS]);

            const answer = connectAgain();
            await tick();
            expect(requests()).to.deep.equal([]);

            // CLOSE_EVT: the second connected:false is not taken for the answer to the connect, the slot report frees it
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests()).to.deep.equal([[DEVICE_ADDRESS, CONNECT]]);
            client.connectionResponse(DEVICE_ADDRESS, true, 185);
            expect(await answer).to.deep.equal({ error: null, result: { mtu: 185 } });
        });

        it('never repeats a disconnect, so no second false and slot report can come', async () => {
            await connectReported();
            const closed = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
            adapter.expireTimeouts();
            await closed;

            client.sent.length = 0;
            now += 10000;
            const answer = connectAgain();
            await tick();
            // Only the slots are asked for, the disconnect is not sent again
            expect(requests()).to.deep.equal([]);
            expect(client.sentOf('SubscribeBluetoothConnectionsFreeRequest')).to.have.length(1);
            client.closed(DEVICE_ADDRESS);
            await tick();
            expect(requests()).to.deep.equal([[DEVICE_ADDRESS, CONNECT]]);
            client.slots(2, 3, [DEVICE_ADDRESS]);
            client.connectionResponse(DEVICE_ADDRESS, true, 185);
            expect(await answer).to.deep.equal({ error: null, result: { mtu: 185 } });
        });

        it('ignores a false and a free slot report still queued from earlier, before the connect was taken', async () => {
            await connectReported();
            const closed = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
            client.closed(DEVICE_ADDRESS);
            await closed;

            const answer = connectAgain();
            await tick();
            expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
            // An old false and free report arrive after the connect was sent, before the proxy took it
            client.connectionResponse(DEVICE_ADDRESS, false);
            client.slots(3, 3);
            await tick();
            // Then the proxy reserves the slot for this connect, and it succeeds
            client.slots(2, 3, [DEVICE_ADDRESS]);
            client.connectionResponse(DEVICE_ADDRESS, true, 185);
            expect(await answer).to.deep.equal({ error: null, result: { mtu: 185 } });
        });

        it('takes connected:false for a failed connect after the allocation, once the slot is reported free', async () => {
            await connectReported();
            const closed = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
            client.closed(DEVICE_ADDRESS);
            await closed;

            const answer = connectAgain();
            await tick();
            client.slots(2, 3, [DEVICE_ADDRESS]);
            client.connectionResponse(DEVICE_ADDRESS, false, 0, 133);
            client.slots(3, 3);
            const result = await answer;
            expect(result.error.code).to.equal('CONNECT_FAILED');
            expect(result.error.message).to.include('133');
        });
    });

    it('cancels a connect in flight when ioBroker.ble stops and closes it if the proxy completes it', async () => {
        const answer = connectAgain();
        client.sent.length = 0;
        bridge.handleStateChange('system.adapter.ble.0.alive', { val: false } as ioBroker.State);
        expect((await answer).error.code).to.equal('NOT_CONNECTED');
        // The request already went to the proxy: it is disconnected right away
        expect(requests()).to.deep.equal([[DEVICE_ADDRESS, DISCONNECT]]);

        // The proxy connects anyway: disconnected again, the connection must not occupy a slot
        client.connectionResponse(DEVICE_ADDRESS, true, 185);
        expect(requests()).to.deep.equal([
            [DEVICE_ADDRESS, DISCONNECT],
            [DEVICE_ADDRESS, DISCONNECT],
        ]);
        // A new connect waits for the release of the slot
        const again = connectAgain();
        await tick();
        expect(requests()).to.have.length(2);
        client.closed(DEVICE_ADDRESS);
        await tick();
        expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
        client.connectionResponse(DEVICE_ADDRESS, true, 185);
        expect(await again).to.deep.equal({ error: null, result: { mtu: 185 } });
    });

    it('lets a new epoch reconnect the same device only after the old attempt was answered and released', async () => {
        const old = connectAgain(1000);
        client.sent.length = 0;
        const fresh = connectAgain(2000);
        expect((await old).error.code).to.equal('NOT_CONNECTED');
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
        client.connectionResponse(DEVICE_ADDRESS, true, 185);
        expect(await fresh).to.deep.equal({ error: null, result: { mtu: 185 } });
    });

    it('keeps waiting for the release and connecting within one deadline', async () => {
        await connect();
        const closed = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
        adapter.expireTimeouts();
        await closed;

        const answer = connectAgain();
        await tick();
        // The release takes long: only the rest of the deadline is left for the connect
        now += CONNECT_DEADLINE_MS - 3000;
        adapter.timeoutMs.length = 0;
        client.closed(DEVICE_ADDRESS);
        await tick();
        expect(requests().at(-1)).to.deep.equal([DEVICE_ADDRESS, CONNECT]);
        expect(Math.max(...adapter.timeoutMs)).to.be.at.most(3000);
        client.connectionResponse(DEVICE_ADDRESS, true, 185);
        expect(await answer).to.deep.equal({ error: null, result: { mtu: 185 } });

        // Too little time left: no connect is started
        const closedAgain = command('gatt:disconnect', { gatewayId: 'proxy-og', address: DEVICE });
        adapter.expireTimeouts();
        await closedAgain;
        const late = connectAgain();
        await tick();
        now += CONNECT_DEADLINE_MS - 1000;
        client.closed(DEVICE_ADDRESS);
        expect((await late).error.code).to.equal('TIMEOUT');
    });

    it('cancels a connect in flight when the proxy is initialized again', async () => {
        const answer = connectAgain();
        bridge.initialized(HOST, deviceInfo('proxy-og', ACTIVE_PROXY_FLAGS));
        expect((await answer).error.code).to.equal('NOT_CONNECTED');
    });

    it('refuses commands of other instances', async () => {
        client.sent.length = 0;
        const answer = await command(
            'gatt:connect',
            { gatewayId: 'proxy-og', address: DEVICE, addressType: 'public', epoch: 1 },
            'system.adapter.test.0',
        );
        expect(answer.error.code).to.equal('INVALID_PAYLOAD');
        expect(answer.error.message).to.include('ble.0');
        expect(client.sent).to.deep.equal([]);
    });

    it('rejects unknown gateways, missing connections and invalid payloads', async () => {
        expect(
            (await command('gatt:connect', { gatewayId: 'proxy-x', address: DEVICE, addressType: 'public', epoch: 1 }))
                .error.code,
        ).to.equal('UNKNOWN_GATEWAY');
        expect(
            (await command('gatt:read', { gatewayId: 'proxy-og', address: DEVICE, handle: 32 })).error.code,
        ).to.equal('NOT_CONNECTED');

        const valid = { gatewayId: 'proxy-og', address: DEVICE, addressType: 'public', epoch: 1 };
        for (const [name, message] of [
            ['gatt:connect', 'a4:c1:38:12:34:56'],
            ['gatt:connect', { ...valid, gatewayId: 1 }],
            ['gatt:connect', { ...valid, address: 'A4:C1:38:12:34:56' }],
            ['gatt:connect', { ...valid, addressType: 'unknown' }],
            ['gatt:connect', { ...valid, epoch: '1' }],
            ['gatt:read', { gatewayId: 'proxy-og', address: DEVICE, handle: -1 }],
            [
                'gatt:write',
                { gatewayId: 'proxy-og', address: DEVICE, handle: 32, data: 'not base64!', withResponse: true },
            ],
            ['gatt:write', { gatewayId: 'proxy-og', address: DEVICE, handle: 32, data: 'AQ==', withResponse: 'yes' }],
        ] as const) {
            expect((await command(name, message)).error.code, JSON.stringify(message)).to.equal('INVALID_PAYLOAD');
        }
    });

    it('closes the connections first when ioBroker.ble was restarted', async () => {
        await connect(DEVICE, DEVICE_ADDRESS, 1000);
        client.sent.length = 0;

        // Same start time: nothing is closed
        await connect(OTHER, OTHER_ADDRESS, 1000);
        expect(client.sentOf('BluetoothDeviceRequest').map(r => r.requestType)).to.deep.equal([
            pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_CONNECT_V3_WITHOUT_CACHE,
        ]);

        client.sent.length = 0;
        const answer = command('gatt:connect', {
            gatewayId: 'proxy-og',
            address: DEVICE,
            addressType: 'public',
            epoch: 2000,
        });
        const requests = (): unknown[][] =>
            client.sentOf('BluetoothDeviceRequest').map(r => [r.address, r.requestType]);
        // Only the disconnects: the proxy ignores a connect while it disconnects
        expect(requests()).to.deep.equal([
            [DEVICE_ADDRESS, pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT],
            [OTHER_ADDRESS, pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT],
        ]);
        client.closed(DEVICE_ADDRESS);
        await tick();
        expect(requests()).to.have.lengthOf(2);
        // The connect goes out once every slot of the proxy is released
        client.closed(OTHER_ADDRESS);
        await tick();
        expect(requests().at(-1)).to.deep.equal([
            DEVICE_ADDRESS,
            pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_CONNECT_V3_WITHOUT_CACHE,
        ]);
        client.connectionResponse(DEVICE_ADDRESS, true, 185);
        expect(await answer).to.deep.equal({ error: null, result: { mtu: 185 } });
        // Closed on purpose: not reported
        expect(adapter.sentWith('gateway:connectionState')).to.deep.equal([]);
    });

    it('takes the start time from the answer to gateway:announce as well', async () => {
        adapter.answerAnnounce({ error: null, result: { protocol: 'ble-gateway/1', epoch: 1000 } });
        await connect(DEVICE, DEVICE_ADDRESS, 1000);
        client.sent.length = 0;
        adapter.answerAnnounce({ error: null, result: { protocol: 'ble-gateway/1', epoch: 3000 } });
        expect(client.sentOf('BluetoothDeviceRequest')).to.deep.equal([
            {
                address: DEVICE_ADDRESS,
                requestType: pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT,
                hasAddressType: false,
                addressType: 0,
            },
        ]);
    });

    it('closes all connections when ioBroker.ble stops', async () => {
        await connect();
        client.sent.length = 0;
        expect(bridge.handleStateChange('system.adapter.ble.0.alive', { val: true } as ioBroker.State)).to.equal(true);
        expect(client.sent).to.deep.equal([]);
        expect(bridge.handleStateChange('system.adapter.ble.0.alive', { val: false } as ioBroker.State)).to.equal(true);
        expect(client.sentOf('BluetoothDeviceRequest').map(r => r.requestType)).to.deep.equal([
            pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT,
        ]);
        expect(bridge.handleStateChange('system.adapter.other.0.alive', { val: false } as ioBroker.State)).to.equal(
            false,
        );
    });

    it('reports every open connection when the proxy is lost', async () => {
        await connect(DEVICE, DEVICE_ADDRESS);
        await connect(OTHER, OTHER_ADDRESS);
        const pending = command('gatt:read', { gatewayId: 'proxy-og', address: DEVICE, handle: 32 });

        forwarder.disconnected(HOST);
        bridge.disconnected(HOST);

        expect((await pending).error.code).to.equal('NOT_CONNECTED');
        expect(adapter.sentWith('gateway:connectionState').map(m => m.message.address)).to.deep.equal([DEVICE, OTHER]);
        // Without the proxy the gateway is unknown
        expect(
            (await command('gatt:read', { gatewayId: 'proxy-og', address: DEVICE, handle: 32 })).error.code,
        ).to.equal('UNKNOWN_GATEWAY');
    });

    it('closes everything and stops announcing on stop()', async () => {
        await connect();
        client.sent.length = 0;
        bridge.stop();
        expect(client.sentOf('BluetoothDeviceRequest').map(r => r.requestType)).to.deep.equal([
            pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT,
        ]);
        expect(fireIntervals()).to.equal(0);
    });
});
