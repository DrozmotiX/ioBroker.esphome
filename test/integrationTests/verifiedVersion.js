/**
 * ESPHome version of requirements.txt ("Latest verified")
 *
 * The dashboard suites run with exactly this version, set as fixed version: in the pull request of Dependabot it is the
 * one to verify. "Latest verified" or "Always last available" would test the version published at the moment instead.
 */

const fs = require('node:fs');
const path = require('node:path');

const requirements = fs.readFileSync(path.join(__dirname, '..', '..', 'requirements.txt'), 'utf8');
const pin = /^esphome==(\d+\.\d+\.\d+)\s*(?:#.*)?$/m.exec(requirements);
if (!pin) {
    throw new Error('requirements.txt does not pin a stable ESPHome version');
}

/** Pinned ESPHome version */
exports.VERIFIED_VERSION = pin[1];

/**
 * Ask a running dashboard for its ESPHome version. ESPHome Device Builder and the dashboard of older ESPHome versions
 * both answer with the version of the Python package they run with.
 *
 * @param {number} port - port of the dashboard
 * @returns {Promise<string>} ESPHome version
 */
exports.getRunningVersion = async function (port) {
    const response = await fetch(`http://localhost:${port}/version`, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) {
        throw new Error(`/version of the dashboard answered with HTTP ${response.status}`);
    }
    const { version } = /** @type {{ version: string }} */ (await response.json());
    return version;
};
