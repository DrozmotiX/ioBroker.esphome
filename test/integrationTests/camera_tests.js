/**
 * Camera Integration Test
 *
 * A camera (esp32_camera) has no value to show or control. The adapter ignores it and creates no
 * objects for it, also when the device sends an image. The other entities of the device work as usual.
 * Uses the fake device of the Bluetooth tests, as the ESPHome "host" platform of the E2E suite has no camera.
 */

const { expect } = require('chai');
const { pb } = require('@2colors/esphome-native-api/lib/utils/messages');
const { NAMESPACE } = require('./deviceManagerHelpers');
const { FakeBluetoothProxy } = require('./fakeBluetoothProxy');

const DEVICE_NAME = 'esp32-cam';
const DEVICE_MAC = '02:CA:3E:00:00:01';
const DEVICE_ID = '02CA3E000001';
const DEVICE_HOST = '127.0.0.1';
const CAMERA_KEY = 1111;
const SENSOR_KEY = 2222;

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
        await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${description}`);
}

/**
 * @param {number} value - Value the sensor reports
 * @returns {object} The state message
 */
function sensorState(value) {
    const message = new pb.SensorStateResponse();
    message.setKey(SENSOR_KEY);
    message.setState(value);
    return message;
}

exports.runTests = function (suite) {
    suite('Camera - ignored, the other entities of the device work', getHarness => {
        let harness;
        let device;

        before(async function () {
            this.timeout(60000);
            harness = getHarness();

            const camera = new pb.ListEntitiesCameraResponse();
            camera.setObjectId('camera');
            camera.setKey(CAMERA_KEY);
            camera.setName('Camera');
            const sensor = new pb.ListEntitiesSensorResponse();
            sensor.setObjectId('temperature');
            sensor.setKey(SENSOR_KEY);
            sensor.setName('Temperature');
            sensor.setAccuracyDecimals(1);
            device = new FakeBluetoothProxy({
                name: DEVICE_NAME,
                mac: DEVICE_MAC,
                featureFlags: 0,
                entities: [camera, sensor],
            });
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

        it('creates no objects for the camera, even when the device sends an image', async function () {
            this.timeout(60000);

            const sensorId = `${NAMESPACE}.${DEVICE_ID}.Sensor.${SENSOR_KEY}`;
            await waitFor(() => harness.objects.getObjectAsync(sensorId), 'the sensor to be created');

            // Requested by another API client. It arrives before the sensor value, so it was handled with it.
            const image = new pb.CameraImageResponse();
            image.setKey(CAMERA_KEY);
            image.setData(Buffer.from('ffd8ffd9', 'hex'));
            image.setDone(true);
            await waitFor(async () => {
                device.broadcast(image);
                device.broadcast(sensorState(21.5));
                const state = await harness.states.getStateAsync(`${sensorId}.state`);
                return state && state.val === 21.5;
            }, 'the value of the sensor');

            const { rows } = await harness.objects.getObjectListAsync({
                startkey: `${NAMESPACE}.${DEVICE_ID}.`,
                endkey: `${NAMESPACE}.${DEVICE_ID}.\u9999`,
            });
            expect(rows.map(row => row.id).filter(id => id.includes('.Camera'))).to.deep.equal([]);
        });
    });
};
