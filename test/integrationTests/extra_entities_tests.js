/**
 * Integration Test of Date, Time, DateTime, Valve, Event and Update entities (src/lib/extraEntities.ts)
 *
 * The E2E suite checks most of them with real firmware, but the ESPHome "host" platform has no update entity. This
 * suite uses the fake device of the Bluetooth tests, so it runs in the regular CI matrix without ESPHome.
 */

const { expect } = require('chai');
const { pb } = require('@2colors/esphome-native-api/lib/utils/messages');
const { NAMESPACE } = require('./deviceManagerHelpers');
const { FakeBluetoothProxy } = require('./fakeBluetoothProxy');

const DEVICE_NAME = 'extra-entities';
const DEVICE_MAC = '02:EE:00:00:00:01';
const DEVICE_ID = '02EE00000001';
const DEVICE_HOST = '127.0.0.1';
const KEYS = { Time: 11, Event: 12, Update: 13, Valve: 14 };

/**
 * @param {string} type - Entity type
 * @param {string} state - Last part of the state ID
 * @returns {string} The state ID
 */
const stateId = (type, state) => `${NAMESPACE}.${DEVICE_ID}.${type}.${KEYS[type]}.${state}`;

/**
 * Polls until the check returns a truthy value
 *
 * @param {() => any} check - Returns the result once the condition is met, a falsy value otherwise
 * @param {string} description - Used in the timeout error
 * @returns {Promise<any>} The first truthy result of check
 */
async function waitFor(check, description) {
    const deadline = Date.now() + 20000;
    do {
        const result = await check();
        if (result) {
            return result;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${description}`);
}

exports.runTests = function (suite) {
    suite('Date, Valve, Event and Update entities of a device', getHarness => {
        let harness;
        let device;

        /**
         * @param {string} type - Entity type
         * @param {string} state - Last part of the state ID
         * @param {any} val - Expected value
         * @returns {Promise<object>} The acknowledged state
         */
        const waitForValue = (type, state, val) =>
            waitFor(async () => {
                const current = await harness.states.getStateAsync(stateId(type, state));
                return current && current.ack && current.val === val && current;
            }, `${type}.${state} to be ${val}`);

        before(async function () {
            this.timeout(60000);
            harness = getHarness();

            const entities = Object.entries(KEYS).map(([type, key]) => {
                const message = new pb[`ListEntities${type}Response`]();
                message.setKey(key);
                message.setName(`My ${type}`);
                return message;
            });
            entities[1].setEventTypesList(['single', 'double']);
            device = new FakeBluetoothProxy({ name: DEVICE_NAME, mac: DEVICE_MAC, featureFlags: 0, entities });
            await device.start();

            await harness.objects.setObjectAsync(`${NAMESPACE}.${DEVICE_ID}`, {
                type: 'device',
                common: { name: DEVICE_NAME },
                native: {
                    ip: DEVICE_HOST,
                    name: DEVICE_NAME,
                    mac: DEVICE_MAC,
                    deviceName: DEVICE_ID,
                    deviceFriendlyName: DEVICE_NAME,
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
                },
            });
            await harness.startAdapterAndWait();
        });

        after(async () => {
            if (harness && harness.isAdapterRunning()) {
                await harness.stopAdapter();
            }
            if (device) {
                await device.stop();
            }
        });

        it('creates the states before the device reports a value', async function () {
            this.timeout(60000);
            const event = await waitFor(
                () => harness.objects.getObjectAsync(stateId('Event', 'eventType')),
                'the state of the event',
            );
            expect(event.common).to.include({ type: 'string', write: false });
            expect(event.common.states).to.deep.equal({ single: 'single', double: 'double' });

            const install = await waitFor(
                () => harness.objects.getObjectAsync(stateId('Update', 'install')),
                'the button to install an update',
            );
            expect(install.common).to.include({ type: 'boolean', role: 'button', read: false, write: true });
            const position = await waitFor(
                () => harness.objects.getObjectAsync(stateId('Valve', 'position')),
                'the position of the valve',
            );
            // The valve does not support positions
            expect(position.common).to.include({ type: 'number', write: false, unit: '%' });
            expect(await harness.objects.getObjectAsync(stateId('Valve', 'stop'))).to.not.be.ok;
        });

        it('updates the state with every event, also with the same type', async function () {
            this.timeout(60000);
            const event = new pb.EventResponse([KEYS.Event, 'single']);
            // The adapter listens to an entity shortly after creating its states
            const first = await waitFor(async () => {
                device.broadcast(event);
                const state = await harness.states.getStateAsync(stateId('Event', 'eventType'));
                return state && state.val === 'single' && state;
            }, 'the first event');
            await new Promise(resolve => setTimeout(resolve, 200));
            const before = await harness.states.getStateAsync(stateId('Event', 'eventType'));
            expect(before.ts).to.be.at.least(first.ts);
            device.broadcast(event);
            await waitFor(async () => {
                const state = await harness.states.getStateAsync(stateId('Event', 'eventType'));
                return state.ts > before.ts;
            }, 'the second event');
        });

        it('shows an update and installs it', async function () {
            this.timeout(60000);
            const report = new pb.UpdateStateResponse();
            report.setKey(KEYS.Update);
            report.setCurrentVersion('2026.9.1');
            report.setLatestVersion('2026.11.2');
            await waitFor(async () => {
                device.broadcast(report);
                return harness.states.getStateAsync(stateId('Update', 'latestVersion'));
            }, 'the update to be reported');
            await waitForValue('Update', 'latestVersion', '2026.11.2');
            await waitForValue('Update', 'updateAvailable', true);

            await harness.states.setStateAsync(stateId('Update', 'install'), { val: true, ack: false });
            const command = await waitFor(() => device.commands.pop(), 'the command to install');
            expect(command).to.include({ type: 'UpdateCommandRequest', key: KEYS.Update, command: 1 });
            await waitForValue('Update', 'install', false);
        });

        it('sets a time, the report of the device confirms it', async function () {
            this.timeout(60000);
            const id = stateId('Time', 'state');
            await harness.states.setStateAsync(id, { val: '07:15:00', ack: false });
            const command = await waitFor(() => device.commands.pop(), 'the time');
            expect(command).to.include({ type: 'TimeCommandRequest', key: KEYS.Time, hour: 7, minute: 15, second: 0 });
            expect(await harness.states.getStateAsync(id)).to.include({ ack: false });

            device.broadcast(new pb.TimeStateResponse([KEYS.Time, false, 7, 15, 0]));
            await waitForValue('Time', 'state', '07:15:00');

            // Not a time: not sent and not confirmed
            await harness.states.setStateAsync(id, { val: '25:00', ack: false });
            await new Promise(resolve => setTimeout(resolve, 500));
            expect(device.commands).to.deep.equal([]);
            expect(await harness.states.getStateAsync(id)).to.include({ val: '25:00', ack: false });
        });
    });
};
