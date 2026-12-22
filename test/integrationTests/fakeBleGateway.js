/**
 * Takes the place of ioBroker.ble-gateway in the integration tests: accepts Bluetooth proxies as remote radios
 * ("Remote radios" in the README of ioBroker.ble-gateway), sends "radio:command" and collects what the adapter sends.
 *
 *   esphome -> ble-gateway: radio:register, radio:unregister, radio:advertisements, radio:result, radio:notify,
 *                           radio:disconnected
 *   ble-gateway -> esphome: radio:command
 */

const { NAMESPACE } = require('./deviceManagerHelpers');

const GATEWAY_INSTANCE = 'ble-gateway.0';
const GATEWAY_FROM = `system.adapter.${GATEWAY_INSTANCE}`;
const ADAPTER = `system.adapter.${NAMESPACE}`;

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
 * Prepares an adapter instance that knows a fake proxy, like after the device was added in the device manager
 *
 * @param {object} harness - Integration test harness
 * @param {{ id: string, name: string, mac: string, host: string }} proxy - The proxy
 * @param {Record<string, unknown>} native - Instance settings in addition to the defaults of the tests
 */
async function prepareInstance(harness, { id, name, mac, host }, native) {
    await harness.objects.setObjectAsync(`${NAMESPACE}.${id}`, {
        type: 'device',
        common: { name },
        native: { ip: host, name, mac, deviceName: id, deviceFriendlyName: name, encryptionKeyUsed: false },
    });
    await harness.changeAdapterConfig('esphome', {
        native: {
            autodiscovery: false,
            ESPHomeDashboardEnabled: false,
            // Pinned versions, so the one-time version migration does not restart the adapter
            ESPHomeDashboardVersion: '2026.6.5',
            PillowVersion: 'Auto Detect',
            // Reconnect quickly after the test cut the connection
            reconnectInterval: 1,
            ...native,
        },
    });
}

class FakeBleGateway {
    /**
     * @param {object} harness - Integration test harness
     */
    constructor(harness) {
        this.harness = harness;
        /** Messages in the order they arrived: { command, message, from, callback } */
        this.messages = [];
        /** Registered radios: hello of every token */
        this.radios = new Map();
        /** What the radios are told in the answer of radio:register */
        this.heartbeat = 60000;
        this.nextToken = 1;
        this.nextRequest = 1;
        /** @type {Map<number, (message: any) => void>} */
        this.pending = new Map();
        this.onStateChange = (id, message) => {
            if (message && id === `messagebox.${GATEWAY_FROM}`) {
                this.onMessage(message);
            }
        };
        harness.on('stateChange', this.onStateChange);
        harness.dbConnection.subscribeMessage(GATEWAY_FROM);
    }

    /** Stops collecting */
    close() {
        this.harness.removeListener('stateChange', this.onStateChange);
    }

    /** Forgets the messages received so far */
    clear() {
        this.messages.length = 0;
    }

    /** Forgets its radios, like after a restart */
    forgetRadios() {
        this.radios.clear();
    }

    /**
     * @param {any} obj - Message of the adapter
     */
    onMessage(obj) {
        const { command, message } = obj;
        this.messages.push(obj);
        let answer = { ok: true };
        if (command === 'radio:register') {
            let token = [...this.radios].find(([, hello]) => hello.id === message.id)?.[0];
            token = token || `token-${this.nextToken++}`;
            this.radios.set(token, message);
            answer = { accepted: true, heartbeat: this.heartbeat, token, radioId: message.id, gattAllowed: true };
        } else if (!this.radios.has(message.token)) {
            answer = { error: 'Unknown radio - register again', code: 'UNREGISTERED' };
        } else if (command === 'radio:unregister') {
            this.radios.delete(message.token);
        } else if (command === 'radio:result') {
            const resolve = this.pending.get(message.req);
            if (resolve) {
                this.pending.delete(message.req);
                resolve(message);
            } else {
                answer = { error: 'Unknown request', code: 'STALE' };
            }
        }
        if (obj.callback) {
            this.push({ command, message: answer, callback: { ...obj.callback, ack: true } });
        }
    }

    /**
     * @param {string} command - e.g. "radio:register"
     * @returns {any[]} The payloads of the messages with this command
     */
    received(command) {
        return this.messages.filter(m => m.command === command).map(m => m.message);
    }

    /** The items of every "radio:advertisements" */
    get batches() {
        return this.received('radio:advertisements').map(m => m.items);
    }

    /**
     * Sends a message to the adapter
     *
     * @param {object} obj - The message
     * @param {string} [from] - Sender
     */
    push(obj, from = GATEWAY_FROM) {
        this.harness.dbConnection.pushMessage(ADAPTER, { from, ...obj }, () => {});
    }

    /**
     * Sends a "radio:command" and resolves with its "radio:result", without token and request number
     *
     * @param {string} radioId - ID of the radio
     * @param {string} op - The operation
     * @param {object} [payload] - Its parameters
     * @param {number} [timeoutMs] - How long to wait for the result
     * @returns {Promise<any>} The result
     */
    command(radioId, op, payload = {}, timeoutMs = 30000) {
        const req = this.nextRequest++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(req);
                reject(new Error(`No result of "${op}" within ${timeoutMs}ms`));
            }, timeoutMs);
            this.pending.set(req, ({ token: _token, req: _req, ...result }) => {
                clearTimeout(timer);
                resolve(result);
            });
            this.push({ command: 'radio:command', message: { radioId, op, req, ...payload } });
        });
    }

    /**
     * Starts or stops ioBroker.ble-gateway, as the adapter sees it
     *
     * @param {boolean} val - Whether it runs
     */
    async setAlive(val) {
        if (!val) {
            this.forgetRadios();
        }
        await this.harness.states.setStateAsync(`${GATEWAY_FROM}.alive`, { val, ack: true });
    }
}

module.exports = { FakeBleGateway, GATEWAY_INSTANCE, delay, prepareInstance, waitFor };
