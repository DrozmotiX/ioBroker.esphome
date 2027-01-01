/**
 * Version Catalog Integration Test
 *
 * Asks the running adapter for the version lists of its configuration. The dashboard integration stays disabled, so no
 * Python environment is built and the suites are cheap enough for the regular CI matrix.
 *
 * - with a cached catalog the adapter answers from the cache
 * - without one it answers from GitHub Pages or, when that cannot be reached, from the catalog shipped with it, so the
 *   result does not depend on the network
 */

const { expect } = require('chai');
const { sendToAdapter } = require('./deviceManagerHelpers');

const CATALOG_STATE = 'esphome.0._ESPHomeDashboard.versionCatalog';
const OLD_CACHE_STATE = 'esphome.0._ESPHomeDashboard.versionCache';

/**
 * Create a state and set its value
 *
 * @param {any} harness - test harness
 * @param {string} id - full state ID
 * @param {string} value - value
 */
async function writeState(harness, id, value) {
    await harness.objects.setObjectAsync(id, {
        type: 'state',
        common: { name: id, type: 'string', role: 'json', read: true, write: false },
        native: {},
    });
    await harness.states.setStateAsync(id, { val: value, ack: true });
}

exports.runTests = function (suite) {
    suite('Version catalog - cached', getHarness => {
        it('offers the versions of the cache and removes the caches of earlier versions', async function () {
            this.timeout(120000);
            const harness = getHarness();
            try {
                // Versions which do not exist, so they can only come from the cache
                await writeState(
                    harness,
                    CATALOG_STATE,
                    JSON.stringify({
                        etag: '"test"',
                        checkedAt: Date.now(),
                        catalog: {
                            schemaVersion: 1,
                            updatedAt: '2026-12-14T06:00:00Z',
                            esphome: {
                                latest: '2098.2.0',
                                latestVerified: '2098.1.0',
                                versions: ['2098.2.0', '2098.1.0'],
                            },
                            pillow: { versions: ['98.0.0'] },
                            deviceBuilder: { versions: ['97.0.0'] },
                            docker: { latest: '2098.1.0', versions: ['2098.1.0'] },
                        },
                    }),
                );
                await writeState(harness, OLD_CACHE_STATE, '[]');
                await harness.changeAdapterConfig('esphome', {
                    native: { ESPHomeDashboardEnabled: false, ESPHomeDashboardVersion: '2026.6.5' },
                });
                await harness.startAdapterAndWait();

                expect(await sendToAdapter(harness, 'getESPHomeDashboardVersion', { docker: false })).to.deep.equal([
                    { label: 'Latest verified (recommended): 2098.1.0', value: 'Latest verified' },
                    { label: 'Always last available: 2098.2.0', value: 'Always last available' },
                    { label: '2098.2.0', value: '2098.2.0' },
                    { label: '2098.1.0', value: '2098.1.0' },
                    // the configured version is not part of the catalog
                    { label: '2026.6.5', value: '2026.6.5' },
                ]);
                const docker = await sendToAdapter(harness, 'getESPHomeDashboardVersion', { docker: true });
                expect(docker[1].label).to.equal('Always last available: 2098.1.0');
                expect(await sendToAdapter(harness, 'getPillowVersion', {})).to.deep.equal([
                    'Auto Detect',
                    { label: '98.0.0', value: '98.0.0' },
                ]);
                expect(await sendToAdapter(harness, 'getDeviceBuilderVersion', {})).to.deep.equal([
                    'Auto Detect',
                    { label: '97.0.0', value: '97.0.0' },
                ]);

                // Removed when the dashboard module starts, after the adapter is reported as running
                const deadline = Date.now() + 30000;
                while ((await harness.objects.getObjectAsync(OLD_CACHE_STATE)) && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
                expect(await harness.objects.getObjectAsync(OLD_CACHE_STATE)).to.not.be.ok;
            } finally {
                if (harness.isAdapterRunning()) {
                    await harness.stopAdapter();
                }
            }
        });
    });

    suite('Version catalog - first installation', getHarness => {
        it('offers complete lists with or without GitHub Pages', async function () {
            this.timeout(120000);
            const harness = getHarness();
            try {
                await harness.changeAdapterConfig('esphome', { native: { ESPHomeDashboardEnabled: false } });
                await harness.startAdapterAndWait();

                const versions = await sendToAdapter(harness, 'getESPHomeDashboardVersion', {});
                expect(versions[0].value).to.equal('Latest verified');
                expect(versions[0].label).to.match(/^Latest verified \(recommended\): \d{4}\.\d+\.\d+$/);
                expect(versions[1].value).to.equal('Always last available');
                // GitHub only listed the newest 30 releases
                expect(versions.length).to.be.greaterThan(100);
                expect(versions.map(entry => entry.value)).to.include('2026.6.5');
                expect((await sendToAdapter(harness, 'getPillowVersion', {})).length).to.be.greaterThan(50);
                expect((await sendToAdapter(harness, 'getDeviceBuilderVersion', {})).length).to.be.greaterThan(50);
            } finally {
                if (harness.isAdapterRunning()) {
                    await harness.stopAdapter();
                }
            }
        });
    });
};
