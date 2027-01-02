import { expect } from 'chai';
import { BleForwarder } from './bleForwarder';
import { BleGattBridge } from './bleGattBridge';
import {
    ACTIVE_PROXY_FLAGS,
    deviceInfo,
    FakeAdapter,
    FakeProxyClient,
    PASSIVE_PROXY_FLAGS,
    pb,
    tick,
} from './bleGattFakes.test';
import { BleRadioBridge, createBleGattBridge, expandUuid } from './bleRadioBridge';

const HOST = '192.0.2.20';
const DEVICE = 'c4:c1:38:12:34:56';
const DEVICE_ADDRESS = 0xc4c138123456;
const GATEWAY = 'system.adapter.ble-gateway.0';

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

describe('lib/bleRadioBridge', () => {
    let adapter: FakeAdapter;
    let client: AnsweringProxy;
    let forwarder: BleForwarder;
    let bridge: BleRadioBridge;
    let requests: number;

    /**
     * Sends a command like ioBroker.ble-gateway and returns its result, without gatewayId and req
     *
     * @param message - The command, gatewayId and req are added
     */
    async function radio(message: Record<string, unknown>): Promise<any> {
        const req = ++requests;
        const full = { gatewayId: 'proxy-og', req, ...message };
        await bridge.handleMessage({ command: 'radio', message: full, from: GATEWAY } as unknown as ioBroker.Message);
        const answers = adapter.sentWith('radio:result').filter(m => m.message.req === req);
        expect(answers, 'one result').to.have.length(1);
        expect(answers[0].instance).to.equal('ble-gateway.0');
        expect(answers[0].message.gatewayId).to.equal(full.gatewayId);
        const { gatewayId: _gatewayId, req: _req, ...result } = answers[0].message;
        return result;
    }

    const connect = (): Promise<any> => radio({ op: 'connect', address: DEVICE, connectTimeoutMs: 15000 });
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
        requests = 0;
        adapter = new FakeAdapter();
        client = new AnsweringProxy();
        forwarder = new BleForwarder(adapter, 'ble-gateway.0');
        bridge = new BleRadioBridge(adapter, forwarder);
        addProxy(HOST, client, 'proxy-og', ACTIVE_PROXY_FLAGS);
        heard(DEVICE_ADDRESS, 1);
    });

    afterEach(() => bridge.stop());

    it('is used for ioBroker.ble-gateway only', () => {
        const create = (target: string | null): BleGattBridge =>
            createBleGattBridge(adapter, new BleForwarder(adapter, target));
        expect(create('ble-gateway.0')).to.be.instanceOf(BleRadioBridge);
        expect(create('ble2.0')).to.be.instanceOf(BleGattBridge).and.not.instanceOf(BleRadioBridge);
        expect(create(null)).to.not.be.instanceOf(BleRadioBridge);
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
        expect(adapter.timeoutMs).to.include(15000);
    });

    it('does not connect to a device whose type of address is not known', async () => {
        const result = await radio({ op: 'connect', address: 'a4:c1:38:00:00:01', connectTimeoutMs: 15000 });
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
            [GATEWAY, 'gatt:connect'],
        ]) {
            await bridge.handleMessage({ command, message, from } as unknown as ioBroker.Message);
        }
        expect(client.sentOf('BluetoothDeviceRequest')).to.deep.equal([]);
        expect(adapter.sentWith('radio:result')).to.deep.equal([]);
    });
});
