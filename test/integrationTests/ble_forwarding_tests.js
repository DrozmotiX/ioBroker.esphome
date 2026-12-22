/**
 * BLE Forwarding Integration Test
 *
 * Devices with the bluetooth_proxy component receive the advertisements of BLE devices around them. With an instance
 * of ioBroker.ble-gateway selected, the adapter asks them for these advertisements, registers them there as remote
 * radios and delivers the advertisements (src/lib/bleForwarder.ts):
 *
 *   sendTo('ble-gateway.0', 'radio:register', { id, name, device, app, key }) -> { accepted, token, heartbeat }
 *   sendTo('ble-gateway.0', 'radio:advertisements', { token, items: [{ address, addressType, rssi, data }] })
 *
 * The suite runs the adapter against a fake Bluetooth proxy (fakeBluetoothProxy.js, real API protocol on
 * 127.0.0.1:6053) and takes the place of ioBroker.ble-gateway (fakeBleGateway.js). It checks the whole way:
 * subscription at the device, registration, batching, the payload arriving unchanged, a reconnect and the stop.
 * No Python and no hardware are needed, so it runs in the regular CI matrix.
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

/** Real payloads: a BTHome v2 thermometer (battery 100 %, 25.00 °C, 50.55 %) and a RuuviTag (data format 3) */
const BTHOME_HEX = '0201060e16d2fc4000a5016402c40903bf13';
const RUUVI_HEX = '02010611ff990403581b08baa8ffc3004303f90bb3';

/**
 * @param {object} harness - Integration test harness
 * @returns {Promise<void>} Resolves once the adapter is connected to the fake proxy
 */
async function waitForProxyOnline(harness) {
    await waitFor(async () => {
        const state = await harness.states.getStateAsync(ONLINE_STATE);
        return state && state.val === true;
    }, 'the adapter to connect to the fake Bluetooth proxy');
}

exports.runTests = function (suite) {
    suite('BLE forwarding - advertisements of a Bluetooth proxy are delivered to ioBroker.ble-gateway', getHarness => {
        let harness;
        let proxy;
        let gateway;
        let key;

        before(async function () {
            this.timeout(60000);
            harness = getHarness();
            proxy = new FakeBluetoothProxy({ name: PROXY_NAME, mac: PROXY_MAC });
            await proxy.start();

            await prepareInstance(harness, PROXY, { bleForwardInstance: GATEWAY_INSTANCE });
            gateway = new FakeBleGateway(harness);
            await harness.startAdapterAndWait();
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

        it('asks the proxy for the advertisements it receives, as raw payload', async function () {
            this.timeout(60000);

            await waitForProxyOnline(harness);
            await waitFor(() => proxy.subscribed, 'the adapter to subscribe to the advertisements');

            // Flag 1 = raw advertisements: the payload as received, not parsed by the device
            expect(proxy.subscriptions).to.deep.equal([1]);
        });

        it('registers the proxy as remote radio, with the MAC address as ID', async function () {
            this.timeout(60000);

            const register = await waitFor(
                () => gateway.messages.find(m => m.command === 'radio:register' && m.message.gatt),
                'the registration with the number of connections',
            );
            expect(gateway.messages[0].command).to.equal('radio:register');
            expect(register.from).to.equal(`system.adapter.${NAMESPACE}`);
            expect(register.callback, 'the token is awaited').to.be.ok;
            const { key, app, device: _device, ...hello } = register.message;
            expect(hello).to.deep.equal({
                id: PROXY_ID,
                name: PROXY_NAME,
                gatt: true,
                maxConnections: 3,
                writeAndSubscribe: true,
            });
            expect(app).to.match(/^ESPHome /);
            expect(key).to.match(/^[A-Za-z0-9_-]{16,128}$/);
            expect([...gateway.radios.values()].map(radio => radio.id)).to.deep.equal([PROXY_ID]);
        });

        it('keeps the key of the proxy encrypted in the device object', async function () {
            this.timeout(60000);
            const { native, common } = await harness.objects.getObjectAsync(`${NAMESPACE}.${PROXY_ID}`);
            ({ key } = gateway.received('radio:register')[0]);
            expect(native.bleRadioKey).to.be.a('string').and.not.equal('');
            expect(native.bleRadioKey).not.to.include(key);
            // The rest of the device object stays
            expect(native.ip).to.equal(PROXY_HOST);
            expect(common.name).to.equal(PROXY_NAME);
        });

        it('delivers the advertisements of several BLE devices in one message, payload unchanged', async function () {
            this.timeout(60000);
            gateway.clear();

            // The proxy sends what it receives in small batches, BLE devices repeat themselves
            proxy.sendAdvertisements([
                { address: 0xa4c138123456, rssi: -70, addressType: 0, hex: BTHOME_HEX },
                { address: 0xc0cd266001a0, rssi: -91, addressType: 1, hex: RUUVI_HEX },
            ]);
            proxy.sendAdvertisements([{ address: 0xa4c138123456, rssi: -67, addressType: 0, hex: BTHOME_HEX }]);

            await waitFor(() => gateway.batches.length > 0, 'the advertisements to be delivered');
            // Everything received within the batch interval arrives together
            await delay(600);
            expect(gateway.batches).to.have.length(1);

            expect(gateway.batches[0]).to.deep.equal([
                {
                    // The repeated advertisement is delivered once, with the signal strength measured last
                    address: 'a4:c1:38:12:34:56',
                    addressType: 'public',
                    rssi: -67,
                    data: Buffer.from(BTHOME_HEX, 'hex').toString('base64'),
                },
                {
                    address: 'c0:cd:26:60:01:a0',
                    addressType: 'random',
                    rssi: -91,
                    data: Buffer.from(RUUVI_HEX, 'hex').toString('base64'),
                },
            ]);
        });

        it('delivers a new measurement of a BLE device with the next message', async function () {
            this.timeout(60000);
            gateway.clear();

            // Packet 0xa6: 25.50 °C, 49.00 %
            const next = '0201060e16d2fc4000a6016402f609032413';
            proxy.sendAdvertisements([{ address: 0xa4c138123456, rssi: -66, hex: next }]);

            await waitFor(() => gateway.batches.length > 0, 'the advertisement to be delivered');
            expect(gateway.batches[0]).to.deep.equal([
                {
                    address: 'a4:c1:38:12:34:56',
                    addressType: 'public',
                    rssi: -66,
                    data: Buffer.from(next, 'hex').toString('base64'),
                },
            ]);
        });

        it('subscribes again after the connection to the proxy was lost', async function () {
            this.timeout(60000);
            gateway.clear();

            proxy.dropConnections();
            await waitFor(() => proxy.subscriptions.length === 2, 'the adapter to reconnect and subscribe again');
            expect(proxy.subscriptions).to.deep.equal([1, 1]);

            // The proxy is registered again with the same key, advertisements are delivered again
            await waitFor(() => gateway.radios.size > 0, 'the proxy to be registered again');
            expect(gateway.received('radio:unregister')).to.have.length(1);
            const registrations = gateway.received('radio:register');
            expect(registrations[0].key).to.equal(key);
            // The answer has to arrive first
            await delay(500);
            proxy.sendAdvertisements([{ address: 0xa4c138123456, rssi: -64, hex: BTHOME_HEX }]);
            await waitFor(() => gateway.batches.length > 0, 'the advertisement to be delivered');
            expect(gateway.batches[0][0]).to.include({ address: 'a4:c1:38:12:34:56', rssi: -64 });
        });

        it('registers the proxy again when ioBroker.ble-gateway does not know it any more', async function () {
            this.timeout(60000);
            gateway.forgetRadios();
            gateway.clear();

            proxy.sendAdvertisements([{ address: 0xa4c138123456, rssi: -64, hex: BTHOME_HEX }]);
            await waitFor(() => gateway.radios.size > 0, 'the proxy to be registered again');
            expect(gateway.received('radio:register')[0].key).to.equal(key);
            await delay(500);
            gateway.clear();
            proxy.sendAdvertisements([{ address: 0xa4c138123456, rssi: -63, hex: BTHOME_HEX }]);
            await waitFor(() => gateway.batches.length > 0, 'the advertisement to be delivered');
            expect(gateway.radios.has(gateway.received('radio:advertisements')[0].token)).to.equal(true);
        });

        it('takes the radio away and tells the proxy to stop sending advertisements when the adapter stops', async function () {
            this.timeout(60000);
            expect(proxy.unsubscriptions).to.equal(0);

            await harness.stopAdapter();

            await waitFor(() => proxy.unsubscriptions === 1, 'the adapter to unsubscribe');
            await waitFor(() => gateway.radios.size === 0, 'the radio to be unregistered');
        });
    });

    suite('BLE forwarding - not enabled', getHarness => {
        let harness;
        let proxy;
        let gateway;

        before(async function () {
            this.timeout(60000);
            harness = getHarness();
            proxy = new FakeBluetoothProxy({ name: PROXY_NAME, mac: PROXY_MAC });
            await proxy.start();

            // The default: no instance of ioBroker.ble-gateway is selected
            await prepareInstance(harness, PROXY, { bleForwardInstance: '' });
            gateway = new FakeBleGateway(harness);
            await harness.startAdapterAndWait();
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

        it('connects to the proxy without asking for its advertisements', async function () {
            this.timeout(60000);

            await waitForProxyOnline(harness);
            // Device information of the proxy, the device is fully initialized
            await waitFor(async () => {
                const state = await harness.states.getStateAsync(
                    `${NAMESPACE}.${PROXY_ID}.info.bluetoothProxyFeatureFlags`,
                );
                return state && state.val > 0;
            }, 'the device information of the proxy');
            await delay(2000);

            expect(proxy.subscriptions).to.deep.equal([]);
            expect(gateway.messages).to.deep.equal([]);
        });
    });

    suite('BLE forwarding - device without bluetooth_proxy', getHarness => {
        let harness;
        let device;
        let gateway;

        before(async function () {
            this.timeout(60000);
            harness = getHarness();
            device = new FakeBluetoothProxy({ name: PROXY_NAME, mac: PROXY_MAC, featureFlags: 0 });
            await device.start();

            await prepareInstance(harness, PROXY, { bleForwardInstance: GATEWAY_INSTANCE });
            gateway = new FakeBleGateway(harness);
            await harness.startAdapterAndWait();
        });

        after(async () => {
            if (gateway) {
                gateway.close();
            }
            if (harness && harness.isAdapterRunning()) {
                await harness.stopAdapter();
            }
            if (device) {
                await device.stop();
            }
        });

        it('is not asked for advertisements and not registered as remote radio', async function () {
            this.timeout(60000);

            await waitForProxyOnline(harness);
            await waitFor(
                () => harness.states.getStateAsync(`${NAMESPACE}.${PROXY_ID}.info.name`),
                'the device information',
            );
            await delay(2000);

            expect(device.subscriptions).to.deep.equal([]);
            expect(gateway.messages).to.deep.equal([]);
        });
    });
};
