/**
 * BLE GATT Integration Test
 *
 * Bluetooth proxies with "bluetooth_proxy: active: true" can connect to BLE devices. ioBroker.ble-gateway uses them
 * like a remote radio (src/lib/bleGattBridge.ts, README of ioBroker.ble-gateway):
 *
 *   esphome -> ble-gateway: radio:announce, radio:result, radio:notify, radio:disconnected
 *   ble-gateway -> esphome: radio { op: 'connect' | 'disconnect' | 'read' | 'write' | 'subscribe' | ... }
 *
 * The suite runs the adapter against a fake Bluetooth proxy (fakeBluetoothProxy.js, real API protocol on
 * 127.0.0.1:6053) and takes the place of ioBroker.ble-gateway: it sends the commands in the name of ble-gateway.0 and
 * reads what the adapter sends back. No Python, no hardware and no ioBroker.ble-gateway needed.
 */

const { expect } = require('chai');
const { NAMESPACE } = require('./deviceManagerHelpers');
const { FakeBluetoothProxy } = require('./fakeBluetoothProxy');

const PROXY_NAME = 'proxy-og';
const PROXY_MAC = '02:B1:E0:00:00:01';
const PROXY_ID = '02B1E0000001';
const PROXY_HOST = '127.0.0.1';
const ONLINE_STATE = `${NAMESPACE}.${PROXY_ID}.info._online`;

const BLE_GATEWAY_INSTANCE = 'ble-gateway.0';
const BLE_GATEWAY_FROM = `system.adapter.${BLE_GATEWAY_INSTANCE}`;
const OTHER_FROM = 'system.adapter.test.0';

/** A pvvx thermometer and a second BLE device */
const DEVICE_MAC = 'a4:c1:38:12:34:56';
const DEVICE_ADDRESS = 0xa4c138123456;
const SECOND_MAC = 'a4:c1:38:65:43:21';
const SECOND_ADDRESS = 0xa4c138654321;

/**
 * @param {number} ms - Milliseconds to wait
 * @returns {Promise<void>}
 */
function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Polls until the check returns a truthy value
 *
 * @param {() => any} check - Returns the result once the condition is met, a falsy value otherwise
 * @param {string} description - Used in the timeout error
 * @param {number} [timeoutMs] - How long to wait before giving up
 * @returns {Promise<any>} The first truthy result of check
 */
async function waitFor(check, description, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    do {
        const result = await check();
        if (result) {
            return result;
        }
        await delay(100);
    } while (Date.now() < deadline);
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
}

/**
 * Takes the place of ioBroker.ble-gateway: sends "radio" commands and collects the messages
 */
class FakeBleGateway {
    /**
     * @param {object} harness - Integration test harness
     */
    constructor(harness) {
        this.harness = harness;
        /** Messages in the order they arrived: { command, message, from, callback } */
        this.messages = [];
        this.nextReq = 1;
        this.onStateChange = (id, message) => {
            if (id !== `messagebox.${BLE_GATEWAY_FROM}` || !message) {
                return;
            }
            this.messages.push(message);
            if (message.callback) {
                harness.dbConnection.pushMessage(
                    message.from,
                    {
                        command: message.command,
                        message: { ok: true },
                        from: BLE_GATEWAY_FROM,
                        callback: { ...message.callback, ack: true },
                    },
                    () => {},
                );
            }
        };
        harness.on('stateChange', this.onStateChange);
        harness.dbConnection.subscribeMessage(BLE_GATEWAY_FROM);
    }

    /** Stops collecting */
    close() {
        this.harness.removeListener('stateChange', this.onStateChange);
    }

    /**
     * @param {string} command - e.g. "radio:announce"
     * @returns {any[]} The payloads of the messages with this command
     */
    received(command) {
        return this.messages.filter(m => m.command === command).map(m => m.message);
    }

    /**
     * Sends a command and resolves with its result, without gatewayId and req
     *
     * @param {string} op - e.g. "read"
     * @param {object} message - The payload, gatewayId and req are added
     * @returns {Promise<any>} The result
     */
    async radio(op, message) {
        const req = this.nextReq++;
        this.harness.dbConnection.pushMessage(
            `system.adapter.${NAMESPACE}`,
            { command: 'radio', message: { gatewayId: PROXY_NAME, req, op, ...message }, from: BLE_GATEWAY_FROM },
            () => {},
        );
        const { gatewayId, ...answer } = await waitFor(
            () => this.received('radio:result').find(m => m.req === req),
            `the result of "${op}"`,
        );
        expect(gatewayId).to.equal(PROXY_NAME);
        delete answer.req;
        return answer;
    }
}

/**
 * Prepares an adapter instance that knows the fake proxy
 *
 * @param {object} harness - Integration test harness
 */
async function prepareInstance(harness) {
    await harness.objects.setObjectAsync(`${NAMESPACE}.${PROXY_ID}`, {
        type: 'device',
        common: { name: PROXY_NAME },
        native: {
            ip: PROXY_HOST,
            name: PROXY_NAME,
            mac: PROXY_MAC,
            deviceName: PROXY_ID,
            deviceFriendlyName: PROXY_NAME,
            encryptionKeyUsed: false,
        },
    });
    await harness.changeAdapterConfig('esphome', {
        native: {
            autodiscovery: false,
            ESPHomeDashboardEnabled: false,
            // Pinned versions, so the one-time version migration does not restart the adapter
            ESPHomeDashboardVersion: '2026.6.5',
            PillowVersion: 'Auto Detect',
            reconnectInterval: 1,
            bleForwardInstance: BLE_GATEWAY_INSTANCE,
        },
    });
}

exports.runTests = function (suite) {
    suite('BLE GATT - connections through a Bluetooth proxy', getHarness => {
        let harness;
        let proxy;
        let gateway;
        let conn;

        before(async function () {
            this.timeout(90000);
            harness = getHarness();
            proxy = new FakeBluetoothProxy({ name: PROXY_NAME, mac: PROXY_MAC });
            await proxy.start();
            await prepareInstance(harness);
            gateway = new FakeBleGateway(harness);
            await harness.startAdapterAndWait();
            await waitFor(
                () => gateway.received('radio:announce').some(m => m.freeConnections === 3),
                'the proxy to be announced with its free connections',
            );
        });

        after(async () => {
            if (gateway) {
                gateway.close();
            }
            if (harness && harness.isAdapterRunning()) {
                await harness.stopAdapter();
            }
            if (proxy) {
                await proxy.stop();
            }
        });

        /**
         * The proxy receives the device, then ioBroker.ble-gateway connects to it
         *
         * @param {string} [mac] - MAC address of the device
         * @param {number} [address] - The same as number
         */
        async function connect(mac = DEVICE_MAC, address = DEVICE_ADDRESS) {
            const before = gateway.received('radio:advertisements').length;
            proxy.sendAdvertisements([{ address, rssi: -60, addressType: 0, hex: '020106' }]);
            await waitFor(() => gateway.received('radio:advertisements').length > before, 'the advertisement');
            return gateway.radio('connect', { address: mac, connectTimeoutMs: 15000 });
        }

        it('announces the proxy like a remote radio', function () {
            expect(gateway.received('radio:announce').at(-1)).to.deep.equal({
                gatewayId: PROXY_NAME,
                gatt: true,
                writeAndSubscribe: true,
                maxConnections: 3,
                freeConnections: 3,
            });
        });

        it('connects and lists the characteristics', async function () {
            this.timeout(30000);

            const answer = await connect();

            conn = answer.conn;
            expect(conn).to.be.a('number');
            expect(answer).to.deep.equal({
                ok: true,
                conn,
                mtu: 247,
                characteristics: [
                    {
                        serviceUuid: '00001f10-0000-1000-8000-00805f9b34fb',
                        uuid: '00001f1f-0000-1000-8000-00805f9b34fb',
                        properties: ['read', 'write', 'notify'],
                    },
                ],
            });
        });

        it('writes, reads and subscribes by UUID', async function () {
            this.timeout(30000);
            const characteristic = '1f1f';

            const written = await gateway.radio('write', {
                conn,
                characteristic,
                data: '23e8',
                withoutResponse: false,
            });
            expect(written).to.deep.equal({ ok: true });
            expect(await gateway.radio('read', { conn, characteristic })).to.deep.equal({ ok: true, data: '23e8' });
            const subscribed = await gateway.radio('subscribe', { conn, characteristic, passive: false });
            expect(subscribed).to.deep.equal({ ok: true });
            expect(proxy.descriptorWrites).to.deep.equal([{ address: DEVICE_ADDRESS, handle: 33, hex: '0100' }]);

            proxy.notify(DEVICE_ADDRESS, 32, '33a10b');
            await waitFor(() => gateway.received('radio:notify').length > 0, 'the notification');
            expect(gateway.received('radio:notify')).to.deep.equal([
                {
                    gatewayId: PROXY_NAME,
                    conn,
                    service: '00001f10-0000-1000-8000-00805f9b34fb',
                    characteristic: '00001f1f-0000-1000-8000-00805f9b34fb',
                    data: '33a10b',
                },
            ]);
        });

        it('reports a connection the BLE device ended and connects again once the proxy freed its slot', async function () {
            this.timeout(30000);

            proxy.dropBleConnectionSlowly(DEVICE_ADDRESS, 1000);
            const ended = await waitFor(() => gateway.received('radio:disconnected')[0], 'the end of the connection');
            expect(ended).to.include({ gatewayId: PROXY_NAME, conn });
            // ioBroker.ble-gateway connects again at once: the connect must wait for CLOSE_EVT
            const answer = await connect();

            expect(answer.ok).to.equal(true);
            const closed = proxy.gattLog.lastIndexOf(`closed ${DEVICE_ADDRESS}`);
            expect(closed).to.be.at.least(0);
            expect(proxy.gattLog.lastIndexOf(`connect ${DEVICE_ADDRESS}`)).to.be.greaterThan(closed);
            conn = answer.conn;
        });

        it('disconnects when asked to, without reporting it back', async function () {
            this.timeout(30000);
            const reported = gateway.received('radio:disconnected').length;

            expect(await gateway.radio('disconnect', { conn })).to.deep.equal({ ok: true });

            expect(proxy.bleConnections.size).to.equal(0);
            await delay(1000);
            expect(gateway.received('radio:disconnected')).to.have.length(reported);
        });

        it('accepts commands only from the configured instance of ioBroker.ble-gateway', async function () {
            this.timeout(30000);
            const connects = () => proxy.gattLog.filter(entry => entry.startsWith('connect')).length;
            const before = connects();
            const message = {
                gatewayId: PROXY_NAME,
                req: 999,
                op: 'connect',
                address: DEVICE_MAC,
                connectTimeoutMs: 15000,
            };

            harness.dbConnection.pushMessage(
                `system.adapter.${NAMESPACE}`,
                { command: 'radio', message, from: OTHER_FROM },
                () => {},
            );

            await delay(1000);
            expect(connects()).to.equal(before);
            expect(gateway.received('radio:result').some(m => m.req === 999)).to.equal(false);
        });

        it('reports a failed connection attempt', async function () {
            this.timeout(30000);
            proxy.failNextConnect(133);

            expect((await connect()).error).to.include('133');
            expect(proxy.bleConnections.size).to.equal(0);
        });

        it('reports the connection when the proxy is lost, and connects again once it is back', async function () {
            this.timeout(60000);

            ({ conn } = await connect());

            proxy.dropConnections();

            const ended = await waitFor(
                () => gateway.received('radio:disconnected').find(m => m.conn === conn),
                'the end of the connection',
            );
            expect(ended.gatewayId).to.equal(PROXY_NAME);
            const offers = gateway.received('radio:announce').map(m => m.gatt);
            expect(offers).to.include(false);

            // A proxy without power has no connections left when it is back
            proxy.bleConnections.clear();
            proxy.freeSlots = 3;
            await waitFor(() => gateway.received('radio:announce').at(-1).gatt, 'the proxy to be back', 30000);
            const answer = await connect();
            expect(answer.ok).to.equal(true);
            expect(answer.conn).to.not.equal(conn);
        });

        it('closes the connections when ioBroker.ble-gateway stops', async function () {
            this.timeout(30000);
            expect(proxy.bleConnections.size).to.equal(1);

            await harness.states.setStateAsync(`${BLE_GATEWAY_FROM}.alive`, { val: false, ack: true });

            await waitFor(() => proxy.bleConnections.size === 0, 'the disconnect', 5000);
        });

        it('closes the connections when the adapter stops', async function () {
            this.timeout(30000);
            await harness.states.setStateAsync(`${BLE_GATEWAY_FROM}.alive`, { val: true, ack: true });
            expect((await connect(SECOND_MAC, SECOND_ADDRESS)).ok).to.equal(true);

            await harness.stopAdapter();

            expect(proxy.gattLog).to.include(`disconnect ${SECOND_ADDRESS}`);
            expect(proxy.bleConnections.size).to.equal(0);
        });
    });
};
