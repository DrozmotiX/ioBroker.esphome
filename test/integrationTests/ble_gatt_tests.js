/**
 * BLE GATT Integration Test
 *
 * Bluetooth proxies with "bluetooth_proxy: active: true" can connect to BLE devices. As remote radios of
 * ioBroker.ble-gateway they carry out its commands (src/lib/bleGattBridge.ts, "GATT through a remote radio" in the
 * README of ioBroker.ble-gateway):
 *
 *   ble-gateway -> esphome: radio:command (connect, disconnect, read, write, subscribe, unsubscribe,
 *                           writeAndSubscribe, descriptors, readDescriptor, writeDescriptor)
 *   esphome -> ble-gateway: radio:result, radio:notify, radio:disconnected
 *
 * The suite runs the adapter against a fake Bluetooth proxy (fakeBluetoothProxy.js, real API protocol on
 * 127.0.0.1:6053) and takes the place of ioBroker.ble-gateway (fakeBleGateway.js). No Python, no hardware and no
 * ioBroker.ble-gateway needed.
 */

const { expect } = require('chai');
const { NAMESPACE } = require('./deviceManagerHelpers');
const { FakeBleGateway, GATEWAY_INSTANCE, delay, prepareInstance, waitFor } = require('./fakeBleGateway');
const { FakeBluetoothProxy } = require('./fakeBluetoothProxy');

const PROXY_NAME = 'proxy-og';
const PROXY_MAC = '02:B1:E0:00:00:01';
const PROXY_ID = '02B1E0000001';
const PROXY_HOST = '127.0.0.1';
const ONLINE_STATE = `${NAMESPACE}.${PROXY_ID}.info._online`;

const PROXY = { id: PROXY_ID, name: PROXY_NAME, mac: PROXY_MAC, host: PROXY_HOST };

const OTHER_FROM = 'system.adapter.test.0';

/** A pvvx thermometer and a second BLE device */
const DEVICE_MAC = 'a4:c1:38:12:34:56';
const DEVICE_ADDRESS = 0xa4c138123456;
const SECOND_MAC = 'a4:c1:38:65:43:21';
const SECOND_ADDRESS = 0xa4c138654321;

/**
 * Starts the fake proxy and the adapter and waits until the proxy is registered as able to connect
 *
 * @param {object} harness - Integration test harness
 * @returns {Promise<{ proxy: FakeBluetoothProxy, gateway: FakeBleGateway }>} The proxy and ioBroker.ble-gateway
 */
async function startWithProxy(harness) {
    const proxy = new FakeBluetoothProxy({ name: PROXY_NAME, mac: PROXY_MAC });
    await proxy.start();
    await prepareInstance(harness, PROXY, { bleForwardInstance: GATEWAY_INSTANCE });
    const gateway = new FakeBleGateway(harness);
    await harness.startAdapterAndWait();
    await waitFor(async () => {
        const state = await harness.states.getStateAsync(ONLINE_STATE);
        return state && state.val === true;
    }, 'the adapter to connect to the fake Bluetooth proxy');
    await waitFor(
        () => gateway.received('radio:register').some(hello => hello.gatt),
        'the proxy to be registered with its connections',
    );
    // The address type of the BLE devices is only known from their advertisements
    proxy.sendAdvertisements([
        { address: DEVICE_ADDRESS, rssi: -60, hex: '020106' },
        { address: SECOND_ADDRESS, rssi: -60, addressType: 1, hex: '020106' },
    ]);
    await waitFor(() => gateway.batches.length > 0, 'the advertisements');
    return { proxy, gateway };
}

exports.runTests = function (suite) {
    suite('BLE GATT - connections through a Bluetooth proxy', getHarness => {
        let harness;
        let proxy;
        let gateway;
        /** Number of the open connection to DEVICE_MAC */
        let conn;
        const characteristic = '1f1f';

        /**
         * @param {string} op - The operation
         * @param {object} [payload] - Its parameters
         * @returns {Promise<any>} The result
         */
        const command = (op, payload) => gateway.command(PROXY_ID, op, payload);
        /** @returns {Promise<any>} The result of a connect to DEVICE_MAC */
        const connect = async () => {
            const result = await command('connect', { address: DEVICE_MAC, connectTimeoutMs: 15000 });
            conn = result.conn;
            return result;
        };

        before(async function () {
            this.timeout(90000);
            harness = getHarness();
            ({ proxy, gateway } = await startWithProxy(harness));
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

        it('registers the proxy as radio that can connect, with the number of its connections', function () {
            const hello = gateway.received('radio:register').find(m => m.gatt);
            expect(hello).to.include({
                id: PROXY_ID,
                name: PROXY_NAME,
                gatt: true,
                maxConnections: 3,
                writeAndSubscribe: true,
            });
            expect(hello.key).to.be.a('string');
        });

        it('connects to a BLE device and lists its characteristics', async function () {
            this.timeout(60000);

            const { conn: number, ...result } = await connect();

            expect(number).to.be.a('number');
            expect(result).to.deep.equal({
                ok: true,
                mtu: 247,
                characteristics: [{ serviceUuid: '1f10', uuid: '1f1f', properties: ['read', 'write', 'notify'] }],
            });
            expect([...proxy.bleConnections]).to.deep.equal([DEVICE_ADDRESS]);
            expect(proxy.gattLog).to.deep.equal([`connect ${DEVICE_ADDRESS}`, 'getServices']);
        });

        it('reads and writes a characteristic', async function () {
            this.timeout(30000);
            proxy.setValue(32, '55aa01');

            expect(await command('read', { conn, characteristic })).to.deep.equal({ ok: true, data: '55aa01' });

            const written = await command('write', { conn, characteristic, service: '1f10', data: '23e8f3a066' });
            expect(written).to.deep.equal({ ok: true });
            expect(proxy.values.get(32)).to.equal('23e8f3a066');
            expect(proxy.gattLog.at(-1)).to.equal('write 32 23e8f3a066 true');

            expect(await command('read', { conn, characteristic })).to.deep.equal({ ok: true, data: '23e8f3a066' });
        });

        it('writes without response', async function () {
            this.timeout(30000);
            const answer = await command('write', { conn, characteristic, data: '01', withoutResponse: true });
            expect(answer).to.deep.equal({ ok: true });
            await waitFor(() => proxy.gattLog.at(-1) === 'write 32 01 false', 'the write');
        });

        it('lists, reads and writes descriptors', async function () {
            this.timeout(30000);
            const descriptor = '2902';
            expect(await command('descriptors', { conn, characteristic })).to.deep.equal({
                ok: true,
                descriptors: [descriptor],
            });
            expect(await command('writeDescriptor', { conn, characteristic, descriptor, data: '0000' })).to.deep.equal({
                ok: true,
            });
            expect(await command('readDescriptor', { conn, characteristic, descriptor })).to.deep.equal({
                ok: true,
                data: '0000',
            });
            expect(proxy.gattLog.slice(-2)).to.deep.equal(['writeDescriptor 33 0000', 'readDescriptor 33']);
        });

        it('subscribes to notifications, writes the CCCD and forwards them', async function () {
            this.timeout(30000);
            const before = proxy.gattLog.length;

            expect(await command('subscribe', { conn, characteristic, passive: false })).to.deep.equal({ ok: true });
            expect(proxy.gattLog.slice(before)).to.deep.equal(['notify 32 true', 'writeDescriptor 33 0100']);

            proxy.notify(DEVICE_ADDRESS, 32, '33a10b');
            const [{ token, ...notification }] = await waitFor(() => {
                const received = gateway.received('radio:notify');
                return received.length > 0 && received;
            }, 'the notification');
            expect(gateway.radios.has(token)).to.equal(true);
            expect(notification).to.deep.equal({
                conn,
                service: '1f10',
                characteristic: '1f1f',
                data: '33a10b',
            });
        });

        it('unsubscribes again', async function () {
            this.timeout(30000);
            const before = proxy.gattLog.length;
            expect(await command('unsubscribe', { conn, characteristic })).to.deep.equal({ ok: true });
            expect(proxy.gattLog.slice(before)).to.deep.equal(['writeDescriptor 33 0000', 'notify 32 false']);
        });

        it('leaves the CCCD alone with passive: true', async function () {
            this.timeout(30000);
            const before = proxy.gattLog.length;
            expect(await command('subscribe', { conn, characteristic, passive: true })).to.deep.equal({ ok: true });
            expect(await command('unsubscribe', { conn, characteristic })).to.deep.equal({ ok: true });
            expect(proxy.gattLog.slice(before)).to.deep.equal(['notify 32 true', 'notify 32 false']);
        });

        it('writes and subscribes in one operation', async function () {
            this.timeout(30000);
            const before = proxy.gattLog.length;
            const answer = await command('writeAndSubscribe', {
                conn,
                characteristic,
                data: '6500',
                subscribeCharacteristic: characteristic,
            });
            expect(answer).to.deep.equal({ ok: true });
            expect(proxy.gattLog.slice(before)).to.deep.equal([
                'notify 32 true',
                'write 32 6500 true',
                'writeDescriptor 33 0100',
            ]);
        });

        it('reports a connection the BLE device ended', async function () {
            this.timeout(30000);

            proxy.dropBleConnection(DEVICE_ADDRESS);

            const [ended] = await waitFor(() => {
                const received = gateway.received('radio:disconnected');
                return received.length > 0 && received;
            }, 'the end of the connection');
            expect(ended).to.include({ conn, reason: 'disconnected (error 19)' });

            expect((await command('read', { conn, characteristic })).error).to.include('has no connection');
        });

        it('connects again only after the proxy freed the slot of a connection the device ended', async function () {
            this.timeout(30000);
            expect((await connect()).ok).to.equal(true);
            gateway.clear();

            proxy.dropBleConnectionSlowly(DEVICE_ADDRESS, 1000);
            await waitFor(() => gateway.received('radio:disconnected').length > 0, 'the end of the connection');
            // Connected again at once: the connect must wait for CLOSE_EVT
            expect((await connect()).ok).to.equal(true);

            const closed = proxy.gattLog.lastIndexOf(`closed ${DEVICE_ADDRESS}`);
            const connected = proxy.gattLog.lastIndexOf(`connect ${DEVICE_ADDRESS}`);
            expect(closed).to.be.at.least(0);
            expect(connected).to.be.greaterThan(closed);
        });

        it('disconnects when asked to, without reporting it back', async function () {
            this.timeout(30000);
            gateway.clear();

            expect(await command('disconnect', { conn })).to.deep.equal({ ok: true });

            expect(proxy.bleConnections.size).to.equal(0);
            await delay(1000);
            expect(gateway.received('radio:disconnected')).to.deep.equal([]);
        });

        it('accepts commands only from the configured instance of ioBroker.ble-gateway', async function () {
            this.timeout(30000);
            const { length } = proxy.gattLog;
            gateway.clear();

            const message = { radioId: PROXY_ID, op: 'connect', req: 999, address: DEVICE_MAC };
            gateway.push({ command: 'radio:command', message }, OTHER_FROM);

            await delay(1000);
            expect(proxy.gattLog).to.have.length(length);
            expect(gateway.received('radio:result')).to.deep.equal([]);
        });

        it('reports a failed connection attempt', async function () {
            this.timeout(30000);
            proxy.failNextConnect(133);

            expect((await connect()).error)
                .to.include('could not connect')
                .and.to.include('133');
            expect(proxy.bleConnections.size).to.equal(0);
        });
    });

    suite('BLE GATT - connections are closed when ioBroker.ble-gateway does not need them any more', getHarness => {
        let harness;
        let proxy;
        let gateway;

        /**
         * @param {string} address - MAC address of the BLE device
         * @returns {Promise<any>} The result of the connect
         */
        const connect = address => gateway.command(PROXY_ID, 'connect', { address, connectTimeoutMs: 15000 });

        before(async function () {
            this.timeout(90000);
            harness = getHarness();
            ({ proxy, gateway } = await startWithProxy(harness));
            await gateway.setAlive(true);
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

        it('closes the connections when ioBroker.ble-gateway stops, and registers again when it is back', async function () {
            this.timeout(30000);
            expect((await connect(DEVICE_MAC)).ok).to.equal(true);

            await gateway.setAlive(false);

            await waitFor(() => proxy.bleConnections.size === 0, 'the disconnect', 5000);
            expect(proxy.gattLog).to.include(`disconnect ${DEVICE_ADDRESS}`);

            gateway.clear();
            await gateway.setAlive(true);
            await waitFor(() => gateway.radios.size === 1, 'the proxy to be registered again');
            expect(gateway.received('radio:register')[0].gatt).to.equal(true);
        });

        it('closes the connections of an earlier start of ioBroker.ble-gateway', async function () {
            this.timeout(30000);
            await delay(500);
            expect((await connect(DEVICE_MAC)).ok).to.equal(true);

            // Restarted without notice: it does not know the token, the next message tells
            gateway.forgetRadios();
            proxy.sendAdvertisements([{ address: SECOND_ADDRESS, rssi: -61, addressType: 1, hex: '020106' }]);

            await waitFor(() => !proxy.bleConnections.has(DEVICE_ADDRESS), 'the disconnect of the first device');
            await waitFor(() => gateway.radios.size === 1, 'the proxy to be registered again');
            await delay(500);
            expect((await connect(SECOND_MAC)).ok).to.equal(true);
            expect([...proxy.bleConnections]).to.deep.equal([SECOND_ADDRESS]);
        });

        it('closes the connections when the adapter stops', async function () {
            this.timeout(30000);

            await harness.stopAdapter();

            expect(proxy.gattLog).to.include(`disconnect ${SECOND_ADDRESS}`);
            expect(proxy.bleConnections.size).to.equal(0);
            await waitFor(() => gateway.radios.size === 0, 'the radio to be unregistered');
        });
    });
};
