/**
 * Dashboard Integration Test
 *
 * Tests the ESPHome Dashboard integration within the ioBroker adapter.
 * This verifies that the adapter can properly:
 * 1. Process dashboard configuration
 * 2. Initialize the dashboard via autopy
 * 3. Make the dashboard accessible on the configured port
 * 4. Run exactly the configured ESPHome version
 *
 */

const http = require('http');
const { expect } = require('chai');
const { VERIFIED_VERSION, getRunningVersion } = require('./verifiedVersion');

// Test configuration constants
const DASHBOARD_PORT = 6052;
// Last version with the dashboard built into ESPHome (`esphome dashboard`), which can still be selected
const BUILT_IN_DASHBOARD_VERSION = '2026.6.5';
const DASHBOARD_INITIALIZATION_DELAY_MS = 10000; // 10 seconds initial delay for dashboard to start initializing
const REACHABILITY_CHECK_DELAY_MS = 3000; // 3 seconds between reachability checks
const TOTAL_TIMEOUT_MS = 300000; // 5 minutes total test timeout
const MAX_REACHABILITY_ATTEMPTS = Math.floor(
    (TOTAL_TIMEOUT_MS - DASHBOARD_INITIALIZATION_DELAY_MS) / REACHABILITY_CHECK_DELAY_MS,
); // Calculate max attempts based on timeout
const TEST_TIMEOUT_MS = TOTAL_TIMEOUT_MS;

/**
 * Checks if the dashboard is reachable via HTTP
 *
 * @param {number} port - Port number to check
 * @param {number} maxAttempts - Maximum number of attempts
 * @param {number} delayMs - Delay between attempts in milliseconds
 * @returns {Promise<boolean>} Promise that resolves to true if the dashboard becomes reachable within the allowed
 * attempts; otherwise resolves to false after all attempts (including timeouts and connection errors) fail.
 */
async function isDashboardReachable(port, maxAttempts, delayMs) {
    console.log(`Checking if dashboard is reachable on port ${port}...`);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const accessible = await new Promise(resolve => {
                const req = http.get(`http://localhost:${port}/`, res => {
                    // statusCode is only absent when the response never completed, treat that as unreachable
                    const statusCode = res.statusCode ?? 0;
                    console.log(`Dashboard check attempt ${attempt}: HTTP ${statusCode}`);
                    // Dashboard is reachable if we get a successful response (2xx) or redirect (3xx)
                    // This indicates the dashboard server is running and responding properly
                    resolve(statusCode >= 200 && statusCode < 400);
                });

                req.on('error', err => {
                    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
                    console.log(`Dashboard check attempt ${attempt}: ${code || err.message}`);
                    resolve(false);
                });

                req.setTimeout(5000, () => {
                    req.destroy();
                    resolve(false);
                });
            });

            if (accessible) {
                console.log(`✓ Dashboard is reachable on port ${port}`);
                return true;
            }
        } catch (err) {
            const reason = err instanceof Error && err.message ? err.message : String(err);
            console.log(`Dashboard check attempt ${attempt} error: ${reason}`);
        }

        if (attempt < maxAttempts) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }

    return false;
}

/**
 * Registers a suite enabling the dashboard with the given versions and checking it becomes reachable.
 * Each needs its own suite, the harness cannot start the adapter again after stopAdapter().
 *
 * @param {Mocha.SuiteFunction} suite - suite function of the harness
 * @param {string} title - suite title
 * @param {string} dashboardVersion - configured ESPHome Dashboard version, a fixed one
 */
function dashboardSuite(suite, title, dashboardVersion) {
    suite(title, getHarness => {
        it('should enable dashboard in adapter settings and verify it becomes reachable', async function () {
            // Extended timeout for dashboard initialization
            this.timeout(TEST_TIMEOUT_MS);

            const harness = getHarness();

            try {
                // Stop the adapter if it's already running
                if (harness.isAdapterRunning()) {
                    console.log('Stopping running adapter...');
                    await harness.stopAdapter();
                }

                console.log('Configuring adapter to enable dashboard...');
                // Enable the dashboard in adapter configuration
                await harness.changeAdapterConfig('esphome', {
                    native: {
                        ESPHomeDashboardEnabled: true,
                        ESPHomeDashboardPort: DASHBOARD_PORT,
                        ESPHomeDashboardVersion: dashboardVersion,
                        // pip installs the Pillow and Device Builder versions matching ESPHome (#479)
                        PillowVersion: 'Auto Detect',
                        DeviceBuilderVersion: 'Auto Detect',
                    },
                });

                // Small delay to ensure configuration is persisted
                await new Promise(resolve => setTimeout(resolve, 1000));

                console.log('Starting adapter with dashboard enabled...');
                await harness.startAdapterAndWait();

                // Wait for dashboard to initialize after adapter starts
                console.log(`Waiting ${DASHBOARD_INITIALIZATION_DELAY_MS / 1000}s for dashboard initialization...`);
                await new Promise(resolve => setTimeout(resolve, DASHBOARD_INITIALIZATION_DELAY_MS));

                // Check if dashboard is reachable
                console.log('Checking dashboard accessibility...');
                const isReachable = await isDashboardReachable(
                    DASHBOARD_PORT,
                    MAX_REACHABILITY_ATTEMPTS,
                    REACHABILITY_CHECK_DELAY_MS,
                );

                if (!isReachable) {
                    const errorMessage = `Dashboard is not reachable.
Possible causes:
- Fatal error in dashboard startup code
- Python environment setup failure
Check the adapter logs above for more details`;
                    console.error(errorMessage);
                    throw new Error(errorMessage);
                }

                // If we reach here, dashboard is reachable
                console.log('✓ Dashboard is successfully reachable!');

                // The dashboard itself tells the version it runs with, not only the one which was requested
                const runningVersion = await getRunningVersion(DASHBOARD_PORT);
                expect(runningVersion, 'running ESPHome version').to.equal(dashboardVersion);
                console.log(`✓ Dashboard integration test passed completely with ESPHome ${runningVersion}`);
            } catch (error) {
                const reason = error instanceof Error && error.message ? error.message : String(error);
                console.error(`Dashboard integration test failed: ${reason}`);
                throw error;
            } finally {
                // Ensure the adapter (and thus the dashboard process) is always stopped
                try {
                    if (harness && harness.isAdapterRunning()) {
                        console.log('Stopping adapter in cleanup (finally)...');
                        await harness.stopAdapter();
                    }
                } catch (cleanupError) {
                    const reason =
                        cleanupError instanceof Error && cleanupError.message
                            ? cleanupError.message
                            : String(cleanupError);
                    console.error(`Failed to stop adapter during dashboard test cleanup: ${reason}`);
                }
            }
        });
    });
}

exports.isDashboardReachable = isDashboardReachable;

exports.runTests = function (suite) {
    dashboardSuite(suite, 'ESPHome Dashboard Integration (built-in dashboard)', BUILT_IN_DASHBOARD_VERSION);
    dashboardSuite(suite, 'ESPHome Dashboard Integration (verified version)', VERIFIED_VERSION);
};
