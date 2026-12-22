/**
 * ESPHome Dashboard in Docker ("Use Docker Integration", beta)
 *
 * Runs against a real Docker daemon: the docker plugin of ioBroker (@iobroker/plugin-docker) is loaded by
 * js-controller from common.plugins of io-package.json and starts the official ESPHome image. Checks that
 * - the container runs with the selected image, the YAML directory of the instance and the toolchain volume,
 *   and the dashboard answers on the configured port of the host
 * - the dashboard runs as the user of the instance, with the time zone of the host
 * - the container stops together with the instance
 * - a YAML directory chosen in the settings is mounted instead, without handing its files over, and the YAML file
 *   management uses it as well
 * - a container left behind is removed by a start without Docker Integration
 *
 * Skipped unless ESPHOME_RUN_DOCKER_TESTS=true. Executed by the "Dashboard Integration" workflow, or locally:
 *   ESPHOME_RUN_DOCKER_TESTS=true npm run test:integration -- --grep "Docker"
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { expect } = require('chai');
const os = require('node:os');
const { isDashboardReachable } = require('./dashboard_tests');
const { sendToAdapter } = require('./deviceManagerHelpers');
const { VERIFIED_VERSION, getRunningVersion } = require('./verifiedVersion');

const execFileAsync = promisify(execFile);

// Not the default port 6052 of the image, so the healthcheck has to follow the configuration
const DASHBOARD_PORT = 6062;
// The image tag is the ESPHome version
const DASHBOARD_VERSION = VERIFIED_VERSION;
const IMAGE = `ghcr.io/esphome/esphome:${DASHBOARD_VERSION}`;
// Name the docker plugin gives the service "esphome" of docker-compose.yaml for instance 0
const CONTAINER = 'iob_esphome_0_esphome';
const CACHE_VOLUME = 'iob_esphome_0_esphome_cache';
const CONTAINER_STATE = 'esphome.0._ESPHomeDashboard.dockerContainer';
// The first start pulls the image (about 1 GB)
const START_TIMEOUT_MS = 600000;
const REACHABILITY_CHECK_DELAY_MS = 3000;

/**
 * Run the docker CLI
 *
 * @param {...string} args - arguments of the docker command
 * @returns {Promise<string>} stdout
 */
async function docker(...args) {
    const { stdout } = await execFileAsync('docker', args);
    return stdout.trim();
}

/**
 * Inspect the dashboard container
 *
 * @returns {Promise<any | null>} inspect data, null when the container does not exist
 */
async function inspectContainer() {
    try {
        return JSON.parse(await docker('container', 'inspect', CONTAINER))[0];
    } catch {
        return null;
    }
}

/**
 * Wait until a condition is met
 *
 * @param {() => Promise<boolean>} condition - checked every second
 * @param {number} timeoutMs - maximum time to wait
 * @returns {Promise<boolean>} whether the condition was met in time
 */
async function waitFor(condition, timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await condition()) {
            return true;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return false;
}

/** Remove the dashboard container of a previous run */
async function removeContainer() {
    await docker('rm', '-f', CONTAINER).catch(() => undefined);
}

/**
 * Stop the adapter, if it runs
 *
 * @param {any} harness - test harness
 */
async function stopAdapter(harness) {
    try {
        if (harness && harness.isAdapterRunning()) {
            await harness.stopAdapter();
        }
    } catch (error) {
        console.error(`Failed to stop the adapter: ${error instanceof Error ? error.message : String(error)}`);
    }
}

exports.runTests = function (suite) {
    // Each scenario needs its own suite, the harness cannot start the adapter again after stopAdapter()
    suite('ESPHome Dashboard in Docker', getHarness => {
        after(removeContainer);

        it('runs the dashboard container while the instance runs and stops it with the instance', async function () {
            this.timeout(START_TIMEOUT_MS + 120000);
            const harness = getHarness();
            try {
                await removeContainer();
                if (harness.isAdapterRunning()) {
                    await harness.stopAdapter();
                }
                await harness.changeAdapterConfig('esphome', {
                    native: {
                        ESPHomeDashboardEnabled: true,
                        ESPHomeDashboardDocker: true,
                        ESPHomeDashboardPort: DASHBOARD_PORT,
                        ESPHomeDashboardVersion: DASHBOARD_VERSION,
                    },
                });
                await harness.startAdapterAndWait();

                // Host network: the dashboard of the container answers on the port of this host
                const reachable = await isDashboardReachable(
                    DASHBOARD_PORT,
                    Math.floor(START_TIMEOUT_MS / REACHABILITY_CHECK_DELAY_MS),
                    REACHABILITY_CHECK_DELAY_MS,
                );
                expect(reachable, 'dashboard of the container is reachable').to.equal(true);

                const container = await inspectContainer();
                expect(container, `container ${CONTAINER} exists`).to.not.equal(null);
                expect(container.State.Status).to.equal('running');
                expect(container.Config.Image).to.equal(IMAGE);
                // The tag alone does not tell which version the image contains
                expect(await getRunningVersion(DASHBOARD_PORT), 'running ESPHome version').to.equal(DASHBOARD_VERSION);
                expect(container.HostConfig.NetworkMode).to.equal('host');
                expect(container.HostConfig.RestartPolicy.Name).to.equal('no');
                expect(container.Config.Labels.iobroker).to.equal('esphome.0');
                // the healthcheck of the image would ask port 6052
                expect(container.Config.Healthcheck.Test).to.deep.equal([
                    'CMD',
                    'curl',
                    '--fail',
                    `http://localhost:${DASHBOARD_PORT}/version`,
                    '-A',
                    'HealthCheck',
                ]);

                const config = container.Mounts.find(mount => mount.Destination === '/config');
                expect(config.Type).to.equal('bind');
                // the YAML directory of the instance, shared with the YAML file management
                expect(config.Source).to.match(/iobroker-data[/\\]esphome\.0$/);
                const cache = container.Mounts.find(mount => mount.Destination === '/cache');
                expect(cache.Type).to.equal('volume');
                expect(cache.Name).to.equal(CACHE_VOLUME);

                // ESPHome compiles the time zone of the system it runs on into the devices: the one of this host
                expect(container.Config.Env).to.include(`TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`);

                // The dashboard runs as the user of the instance, not as root: the YAML directory is shared with
                // the dashboard process and the YAML file management. Root when the tests run as root themselves.
                const uid = process.getuid?.() ?? 0;
                const gid = uid ? process.getgid() : 0;
                expect(await docker('exec', CONTAINER, 'stat', '-c', '%u:%g', '/proc/1')).to.equal(`${uid}:${gid}`);
                // the volume was created by Docker for root
                expect(await docker('exec', CONTAINER, 'stat', '-c', '%u:%g', '/cache')).to.equal(`${uid}:${gid}`);
                if (uid) {
                    const created = fs.readdirSync(config.Source);
                    expect(created, 'files created by the dashboard').to.not.be.empty;
                    for (const name of created) {
                        expect(fs.lstatSync(path.join(config.Source, name)).uid, `owner of ${name}`).to.equal(uid);
                    }
                }

                // remembered, so a start without Docker Integration removes it
                const state = await harness.states.getStateAsync(CONTAINER_STATE);
                expect(state && state.val).to.equal(CONTAINER);

                // iobStopOnUnload: the container runs only while the instance runs
                await harness.stopAdapter();
                const stopped = await waitFor(
                    async () => (await inspectContainer())?.State.Status !== 'running',
                    30000,
                );
                expect(stopped, 'container stopped with the instance').to.equal(true);
            } finally {
                await stopAdapter(harness);
            }
        });
    });

    suite('ESPHome Dashboard in Docker: YAML directory chosen in the settings', getHarness => {
        let chosenDir = '';
        after(async () => {
            await removeContainer();
            if (chosenDir) {
                fs.rmSync(chosenDir, { recursive: true, force: true });
            }
        });

        it('mounts the chosen directory and lists its files in the YAML file management', async function () {
            this.timeout(START_TIMEOUT_MS + 120000);
            const harness = getHarness();
            try {
                await removeContainer();
                // e.g. the directory of an ESPHome installation outside ioBroker
                chosenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esphome-chosen-'));
                fs.writeFileSync(path.join(chosenDir, 'existing-device.yaml'), 'esphome:\n  name: existing-device\n');
                if (harness.isAdapterRunning()) {
                    await harness.stopAdapter();
                }
                await harness.changeAdapterConfig('esphome', {
                    native: {
                        ESPHomeDashboardEnabled: true,
                        ESPHomeDashboardDocker: true,
                        ESPHomeDashboardPort: DASHBOARD_PORT,
                        ESPHomeDashboardVersion: DASHBOARD_VERSION,
                        ESPHomeConfigDirectory: chosenDir,
                    },
                });
                await harness.startAdapterAndWait();

                const reachable = await isDashboardReachable(
                    DASHBOARD_PORT,
                    Math.floor(START_TIMEOUT_MS / REACHABILITY_CHECK_DELAY_MS),
                    REACHABILITY_CHECK_DELAY_MS,
                );
                expect(reachable, 'dashboard of the container is reachable').to.equal(true);

                const container = await inspectContainer();
                expect(container, `container ${CONTAINER} exists`).to.not.equal(null);
                const config = container.Mounts.find(mount => mount.Destination === '/config');
                expect(config.Type).to.equal('bind');
                expect(config.Source).to.equal(fs.realpathSync(chosenDir));
                // the container leaves the owners of a chosen directory alone
                expect(container.Config.Env).to.include('IOBROKER_KEEP_CONFIG_OWNER=1');
                const uid = process.getuid?.() ?? 0;
                expect(await docker('exec', CONTAINER, 'stat', '-c', '%u', '/proc/1')).to.equal(String(uid));

                // the YAML file management of the adapter configuration shows the files of the same directory
                const options = await sendToAdapter(harness, 'getYamlFileOptions', {});
                expect(options.map(option => option.value)).to.include('existing-device.yaml');
            } finally {
                await stopAdapter(harness);
                // the other suites use the directory of the instance
                await harness
                    .changeAdapterConfig('esphome', { native: { ESPHomeConfigDirectory: '' } })
                    .catch(() => undefined);
            }
        });
    });

    suite('ESPHome Dashboard in Docker: container left behind', getHarness => {
        after(removeContainer);

        it('removes the container on a start without Docker Integration', async function () {
            this.timeout(START_TIMEOUT_MS + 120000);
            const harness = getHarness();
            try {
                // Left behind e.g. when the instance crashed, and Docker Integration was disabled since
                await removeContainer();
                await docker('create', '--name', CONTAINER, '--label', 'iobroker=esphome.0', IMAGE);
                await harness.states.setStateAsync(CONTAINER_STATE, { val: CONTAINER, ack: true });

                if (harness.isAdapterRunning()) {
                    await harness.stopAdapter();
                }
                await harness.changeAdapterConfig('esphome', {
                    native: {
                        ESPHomeDashboardEnabled: false,
                        ESPHomeDashboardDocker: false,
                    },
                });
                await harness.startAdapterAndWait();

                // Not awaited by the start of the adapter, so allow some time
                const removed = await waitFor(async () => (await inspectContainer()) === null, 120000);
                expect(removed, `container ${CONTAINER} removed`).to.equal(true);
                const forgotten = await waitFor(async () => {
                    const state = await harness.states.getStateAsync(CONTAINER_STATE);
                    return !!state && state.val === '';
                }, 10000);
                expect(forgotten, 'container no longer remembered').to.equal(true);
            } finally {
                await stopAdapter(harness);
            }
        });
    });
};
