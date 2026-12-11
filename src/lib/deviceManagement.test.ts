import type { ActionContext, DeviceInfo, DeviceLoadContext, InstanceDetails, JsonFormData } from '@iobroker/dm-utils';
import { expect } from 'chai';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import EsphomeDeviceManagement, { type DiscoveredDevice, isWifiSignalSensor } from './deviceManagement';
import ClientDetails from './helpers';

/** Device management of the running test, the fake adapter reports its connection results there */
let current: EsphomeDeviceManagement | undefined;

/** Exposes the protected methods of the device management */
class TestDeviceManagement extends EsphomeDeviceManagement {
    constructor(adapter: ConstructorParameters<typeof EsphomeDeviceManagement>[0]) {
        super(adapter);
        current = this;
    }

    async load(): Promise<DeviceInfo<string>[]> {
        const devices: DeviceInfo<string>[] = [];
        const context: DeviceLoadContext<string> = {
            addDevice: device => devices.push(device),
            setTotalDevices: () => {},
        };
        await this.loadDevices(context);
        return devices;
    }

    detailsOf(ip: string): ReturnType<EsphomeDeviceManagement['getDeviceDetails']> {
        return this.getDeviceDetails(ip);
    }

    instanceDetails(): Promise<InstanceDetails> {
        return this.getInstanceInfo();
    }
}

/**
 * Fake adapter with the devices and calls the device management uses
 *
 * @param config - Adapter dashboard settings
 */
function createAdapter(config: Partial<ioBroker.AdapterConfig> = {}): {
    adapter: ConstructorParameters<typeof EsphomeDeviceManagement>[0];
    known: Record<string, ClientDetails>;
    discovered: Record<string, DiscoveredDevice>;
    added: { ip: string; apiPassword?: string; encryptionKey?: string }[];
    removed: string[];
    states: Record<string, unknown>;
} {
    const noop = (): void => {};
    const known: Record<string, ClientDetails> = {};
    const discovered: Record<string, DiscoveredDevice> = {};
    const added: { ip: string; apiPassword?: string; encryptionKey?: string }[] = [];
    const removed: string[] = [];
    const states: Record<string, unknown> = {};

    const adapter = {
        namespace: 'esphome.0',
        config,
        log: { info: noop, warn: noop, error: noop, debug: noop },
        on: noop,
        getObjectAsync: () => Promise.resolve({}),
        // system.config, read by I18n.init()
        getForeignObjectAsync: () => Promise.resolve({ common: { language: 'en' } }),
        setObjectAsync: () => Promise.resolve(),
        setState: (id: string, val: unknown) => {
            states[id] = val;
            return Promise.resolve();
        },
        setStateAsync: (id: string, state: unknown) => {
            states[id] = state;
            return Promise.resolve();
        },
        setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
        clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer),
        decrypt: (value: string) => value.replace(/^enc:/, ''),
        knownDevices: () => known,
        discoveredDevices: () => discovered,
        addOrUpdateDevice: (ip: string, apiPassword: string | undefined, encryptionKey: string | undefined) => {
            added.push({ ip, apiPassword, encryptionKey });
            const device = new ClientDetails();
            device.storeConnectDetails(ip, !!encryptionKey);
            device.discoveryHostName = discovered[ip]?.hostName;
            known[ip] = device;
            // A result for another device must not answer the dialog
            current?.onConnectResult('192.0.2.1', { error: 'other device' });
            current?.onConnectResult(ip, { result: 'OK' });
            return Promise.resolve();
        },
        removeDevice: (ip: string) => {
            removed.push(ip);
            delete known[ip];
            return Promise.resolve({ result: 'OK' });
        },
    } as unknown as ConstructorParameters<typeof EsphomeDeviceManagement>[0];

    return { adapter, known, discovered, added, removed, states };
}

/**
 * Fake action context answering forms and confirmations with the given values
 *
 * @param form - Answer of showForm(), undefined for cancel
 * @param confirm - Answer of showConfirmation()
 */
function createContext(
    form: JsonFormData | undefined,
    confirm = true,
): { context: ActionContext; messages: unknown[] } {
    const messages: unknown[] = [];
    const context = {
        showMessage: (text: unknown) => {
            messages.push(text);
            return Promise.resolve();
        },
        showConfirmation: () => Promise.resolve(confirm),
        showForm: () => Promise.resolve(form),
        openProgress: () => Promise.resolve({ update: () => Promise.resolve(), close: () => Promise.resolve() }),
    } as unknown as ActionContext;
    return { context, messages };
}

/**
 * Known, connected device as stored by main.ts
 *
 * @param ip - IP address of the device
 */
function knownDevice(ip: string): ClientDetails {
    const device = new ClientDetails();
    device.storeExistingDetails(ip, true, 'AA:BB:CC:DD:EE:FF', 'AABBCCDDEEFF', 'kitchen', undefined, 'enc:secret');
    device.connectStatus = 'connected';
    return device;
}

/**
 * Press the import button of a dashboard card.
 *
 * @param card - Dashboard device card
 * @param context - Responses to dialogs
 */
async function importCard(card: DeviceInfo<string>, context: ActionContext): Promise<unknown> {
    const action = card.actions?.find(action => action.id === 'adopt');
    if (!action || !('handler' in action) || !action.handler) {
        throw new Error('Dashboard card has no import action');
    }
    return action.handler(card.id, context);
}

/**
 * Extract the URL from a mocked fetch call.
 *
 * @param input - URL or request passed to fetch
 */
function fetchUrl(input: Parameters<typeof fetch>[0]): string {
    return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

describe('Device Management', () => {
    describe('translations', () => {
        it('has every text in every language', () => {
            const dir = path.join(__dirname, '..', 'i18n');
            const english = Object.keys(JSON.parse(readFileSync(path.join(dir, 'en.json'), 'utf8'))).sort();
            const files = readdirSync(dir).filter(file => file.endsWith('.json'));
            expect(files).to.have.lengthOf(11);
            for (const file of files) {
                const keys = Object.keys(JSON.parse(readFileSync(path.join(dir, file), 'utf8'))).sort();
                expect(keys, file).to.deep.equal(english);
            }
        });

        it('has a translation for every text the device manager shows', () => {
            const english = JSON.parse(readFileSync(path.join(__dirname, '..', 'i18n', 'en.json'), 'utf8'));
            const used = new Set<string>();
            // Texts of the device manager itself
            const deviceManagement = readFileSync(path.join(__dirname, 'deviceManagement.ts'), 'utf8');
            for (const match of deviceManagement.matchAll(
                /(?:getTranslatedObject|translateWithArgs)\(\s*'([^']+)'|\['([^']+)', |result: '([^']+)'/g,
            )) {
                used.add(match[1] ?? match[2] ?? match[3]);
            }
            // Results and errors of main.ts the add / edit / delete dialogs show
            const main = readFileSync(path.join(__dirname, '..', 'main.ts'), 'utf8');
            for (const match of main.matchAll(
                /onConnectResult\(host, \{\s*result: '([^']+)'|optimisedError = '([^']+)'|return \{ error: '([^']+)', args/g,
            )) {
                used.add(match[1] ?? match[2] ?? match[3]);
            }
            expect(used.size).to.be.greaterThan(30);
            expect([...used].filter(text => !(text in english))).to.deep.equal([]);
        });

        it('shows the texts in all languages', async () => {
            const { adapter } = createAdapter();
            const [add] = (await new TestDeviceManagement(adapter).instanceDetails()).actions!;
            expect(add.title).to.deep.include({ en: 'Add device', de: 'Gerät hinzufügen' });
        });
    });

    describe('dashboard devices', () => {
        const externalUrl = 'https://dashboard.example.test/esphome/';
        const encryptionKey = Buffer.alloc(32, 123).toString('base64');
        let originalFetch: typeof globalThis.fetch;

        beforeEach(() => {
            originalFetch = globalThis.fetch;
        });

        afterEach(() => {
            globalThis.fetch = originalFetch;
        });

        it('merges a matching mDNS entry and retrieves the key only on import', async () => {
            const { adapter, added, discovered } = createAdapter({ ESPHomeDashboardUrl: externalUrl });
            discovered['192.0.2.10'] = {
                ip: '192.0.2.10',
                hostName: 'kitchen.local.',
                mac: 'AA:BB:CC:DD:EE:FF',
                deviceFriendlyName: 'Kitchen mDNS',
            };
            const requests: string[] = [];
            globalThis.fetch = input => {
                const url = new URL(fetchUrl(input));
                requests.push(url.pathname + url.search);
                return Promise.resolve(
                    Response.json(
                        url.pathname.endsWith('/devices')
                            ? {
                                  configured: [
                                      {
                                          name: 'kitchen',
                                          friendly_name: 'Kitchen',
                                          address: 'Kitchen.local',
                                          configuration: 'kitchen.yaml',
                                      },
                                  ],
                                  importable: [{ name: 'unconfigured' }],
                              }
                            : { api: { encryption: { key: encryptionKey } } },
                    ),
                );
            };
            const dm = new TestDeviceManagement(adapter);
            const cards = await dm.load();
            expect(cards).to.have.lengthOf(1);
            const [card] = cards;
            expect(card).to.include({ id: 'dashboard:kitchen.yaml', name: 'Kitchen', identifier: '192.0.2.10' });
            expect(card.group?.key).to.equal('dashboard');
            expect(card.indicators?.map(indicator => indicator.id)).to.deep.equal(['dashboard', 'mdns']);
            expect(await dm.detailsOf(card.id)).to.deep.include({
                data: { name: 'Kitchen', ip: '192.0.2.10', mac: 'aabbccddeeff', configuration: 'kitchen.yaml' },
            });
            expect(requests).to.deep.equal(['/esphome/devices']);

            expect(await importCard(card, createContext(undefined).context)).to.deep.equal({ refresh: 'devices' });
            expect(requests[1]).to.equal('/esphome/json-config?configuration=kitchen.yaml');
            expect(added).to.deep.equal([{ ip: '192.0.2.10', apiPassword: undefined, encryptionKey }]);
            expect(await importCard(card, createContext(undefined).context)).to.deep.equal({ refresh: 'none' });

            delete discovered['192.0.2.10'];
            expect((await dm.load()).map(device => device.group?.key)).to.deep.equal(['known']);
        });

        it('uses the integrated dashboard locally and keeps known and mDNS devices visible on failure', async () => {
            const { adapter, known, discovered, states } = createAdapter({
                ESPHomeDashboardEnabled: true,
                ESPHomeDashboardUrl: externalUrl,
                ESPHomeDashboardPort: 7060,
                ESPHomeDashboardUsername: 'tester',
                ESPHomeDashboardPassword: 'fixture-password',
            });
            known['192.0.2.10'] = knownDevice('192.0.2.10');
            discovered['192.0.2.11'] = { ip: '192.0.2.11', mac: '11:22:33:44:55:66', deviceFriendlyName: 'Workshop' };
            let healthy = false;
            globalThis.fetch = (input, options) => {
                expect(fetchUrl(input)).to.equal('http://localhost:7060/devices');
                expect(options?.headers).to.deep.equal({
                    Authorization: `Basic ${Buffer.from('tester:fixture-password').toString('base64')}`,
                });
                expect(options?.redirect).to.equal('manual');
                return Promise.resolve(healthy ? Response.json({ configured: [] }) : new Response('', { status: 401 }));
            };
            const dm = new TestDeviceManagement(adapter);
            expect((await dm.instanceDetails()).indicators?.[0]?.value).to.deep.equal({
                stateId: 'esphome.0.info.dashboardDeviceImport',
            });
            expect((await dm.load()).map(device => device.group?.key)).to.deep.equal(['known', 'discovered']);
            expect(states['info.dashboardDeviceImport']).to.deep.equal({ val: 'authentication', ack: true });

            healthy = true;
            await dm.load();
            expect(states['info.dashboardDeviceImport']).to.deep.equal({ val: '', ack: true });
        });

        it('asks only for the address when a dashboard entry has a key but no address', async () => {
            const { adapter, added } = createAdapter({ ESPHomeDashboardUrl: externalUrl });
            globalThis.fetch = input =>
                Promise.resolve(
                    Response.json(
                        fetchUrl(input).endsWith('/devices')
                            ? { configured: [{ name: 'garage', configuration: 'garage.yaml', address: null }] }
                            : { api: { encryption: { key: encryptionKey } } },
                    ),
                );
            const dm = new TestDeviceManagement(adapter);
            const [card] = await dm.load();
            expect(card.identifier).to.equal('garage.yaml');
            const { context } = createContext(undefined);
            context.showForm = (schema, options) => {
                expect('items' in schema && Object.keys(schema.items)).to.deep.equal(['ip', 'hint']);
                expect(JSON.stringify(options)).to.not.include(encryptionKey);
                return Promise.resolve({ ip: '192.0.2.12' });
            };
            expect(await importCard(card, context)).to.deep.equal({ refresh: 'devices' });
            expect(added).to.deep.equal([{ ip: '192.0.2.12', apiPassword: undefined, encryptionKey }]);
        });

        it('explains a missing native API and offers manual credentials for a missing configuration', async () => {
            const { adapter, added } = createAdapter({ ESPHomeDashboardUrl: externalUrl });
            let configExists = true;
            globalThis.fetch = input =>
                Promise.resolve(
                    fetchUrl(input).endsWith('/devices')
                        ? Response.json({
                              configured: [{ name: 'garage', configuration: 'garage.yaml', address: '192.0.2.12' }],
                          })
                        : configExists
                          ? Response.json({ esphome: { name: 'garage' } })
                          : new Response(null, { status: 404 }),
                );
            const [card] = await new TestDeviceManagement(adapter).load();
            const noApi = createContext(undefined);
            expect(await importCard(card, noApi.context)).to.deep.equal({ refresh: 'none' });
            expect(added).to.be.empty;
            expect(noApi.messages[0]).to.have.property('en').that.includes('Enable the native API');

            configExists = false;
            const manual = createContext({ encryptionKey });
            expect(await importCard(card, manual.context)).to.deep.equal({ refresh: 'devices' });
            expect(manual.messages[0]).to.have.property('en').that.includes('Enter the connection details manually');
            expect(added).to.deep.equal([{ ip: '192.0.2.12', apiPassword: undefined, encryptionKey }]);
        });
    });

    describe('getInstanceInfo()', () => {
        it('offers adding devices, the device manager has its own refresh button', async () => {
            const { adapter } = createAdapter();
            const info = await new TestDeviceManagement(adapter).instanceDetails();
            expect(info.apiVersion).to.equal('v3');
            expect(info.actions?.map(action => action.id)).to.deep.equal(['add']);
        });
    });

    describe('loadDevices()', () => {
        it('lists known and discovered devices, known ones only once', async () => {
            const { adapter, known, discovered } = createAdapter();
            known['192.168.0.10'] = knownDevice('192.168.0.10');
            discovered['192.168.0.11'] = { ip: '192.168.0.11', mac: '11:22:33:44:55:66', deviceFriendlyName: 'garage' };
            // Adopted in the meantime, must not show up twice
            discovered['192.168.0.10'] = {
                ip: '192.168.0.10',
                mac: 'AA:BB:CC:DD:EE:FF',
                deviceFriendlyName: 'kitchen',
            };

            const devices = await new TestDeviceManagement(adapter).load();

            expect(devices.map(device => device.id)).to.deep.equal(['192.168.0.10', '192.168.0.11']);
            const [kitchen, garage] = devices;
            expect(kitchen.name).to.equal('kitchen');
            expect(kitchen.group?.key).to.equal('known');
            expect(kitchen.status).to.deep.include({
                connection: {
                    stateId: 'esphome.0.AABBCCDDEEFF.info._online',
                    mapping: { true: 'connected', false: 'disconnected' },
                },
            });
            expect(kitchen.actions?.map(action => action.id)).to.deep.equal(['edit', 'delete']);
            expect(garage.name).to.equal('garage');
            expect(garage.group?.key).to.equal('discovered');
            // Must not look like an added device that is offline
            expect(garage).to.not.have.property('status');
            expect(garage.backgroundColor).to.be.a('string');
            expect(garage.indicators?.map(indicator => indicator.id)).to.deep.equal(['discovered']);
            expect(kitchen.customInfo?.schema).to.deep.include({ type: 'panel' });
            expect(
                Object.values((kitchen.customInfo?.schema as { items: Record<string, { oid: string }> }).items).map(
                    item => item.oid,
                ),
            ).to.deep.equal([
                'esphome.0.AABBCCDDEEFF.info._connectionStatus',
                'esphome.0.AABBCCDDEEFF.info.esphomeVersion',
            ]);
            expect(kitchen).to.not.have.property('backgroundColor');
            expect(kitchen).to.not.have.property('indicators');
            expect(garage.actions?.map(action => action.id)).to.deep.equal(['adopt']);
        });

        it('shows a device without device information by its IP address', async () => {
            const { adapter, known } = createAdapter();
            const device = new ClientDetails();
            device.storeConnectDetails('192.168.0.12', false);
            known['192.168.0.12'] = device;

            const [entry] = await new TestDeviceManagement(adapter).load();

            expect(entry.name).to.equal('192.168.0.12');
            expect(entry.status).to.equal('disconnected');
        });

        it('offers the web server of the device when it has one', async () => {
            const { adapter, known } = createAdapter();
            known['192.168.0.10'] = knownDevice('192.168.0.10');
            known['192.168.0.10'].deviceInfo = { webserverPort: 80 } as ClientDetails['deviceInfo'];

            const [entry] = await new TestDeviceManagement(adapter).load();

            expect(entry.actions?.find(action => action.id === 'web')).to.deep.include({
                url: 'http://192.168.0.10:80',
            });
        });

        it('puts an IPv6 address of the web server in brackets', async () => {
            const { adapter, known } = createAdapter();
            known['fd00::10'] = knownDevice('fd00::10');
            known['fd00::10'].deviceInfo = { webserverPort: 80 } as ClientDetails['deviceInfo'];

            const [entry] = await new TestDeviceManagement(adapter).load();

            expect(entry.actions?.find(action => action.id === 'web')).to.deep.include({
                url: 'http://[fd00::10]:80',
            });
        });

        it('shows the Wi-Fi signal sensor as RSSI', async () => {
            const { adapter, known } = createAdapter();
            known['192.168.0.10'] = knownDevice('192.168.0.10');
            known['192.168.0.11'] = knownDevice('192.168.0.11');
            known['192.168.0.10'].rssiEntityId = 1234;

            const [withSensor, withoutSensor] = await new TestDeviceManagement(adapter).load();

            expect(withSensor.status).to.deep.include({
                rssi: { stateId: 'esphome.0.AABBCCDDEEFF.Sensor.1234.state' },
            });
            expect(withoutSensor.status).to.not.have.property('rssi');
        });
    });

    describe('isWifiSignalSensor()', () => {
        const wifiSignal = { deviceClass: 'signal_strength', unitOfMeasurement: 'dBm', entityCategory: 2 };

        it('detects the wifi_signal sensor', () => {
            expect(isWifiSignalSensor('Sensor', wifiSignal)).to.equal(true);
        });

        it('ignores other sensors', () => {
            // ble_rssi: RSSI of another device, no entity category
            expect(isWifiSignalSensor('Sensor', { ...wifiSignal, entityCategory: 0 })).to.equal(false);
            // wifi_signal converted to percent
            expect(isWifiSignalSensor('Sensor', { ...wifiSignal, unitOfMeasurement: '%' })).to.equal(false);
            expect(isWifiSignalSensor('Sensor', { ...wifiSignal, deviceClass: 'voltage' })).to.equal(false);
            expect(isWifiSignalSensor('TextSensor', wifiSignal)).to.equal(false);
        });
    });

    describe('getDeviceDetails()', () => {
        it('returns the details of known and discovered devices', async () => {
            const { adapter, known, discovered } = createAdapter();
            known['192.168.0.10'] = knownDevice('192.168.0.10');
            discovered['192.168.0.11'] = { ip: '192.168.0.11', mac: '11:22:33:44:55:66', deviceFriendlyName: 'garage' };
            const dm = new TestDeviceManagement(adapter);

            expect(await dm.detailsOf('192.168.0.10')).to.deep.include({
                id: '192.168.0.10',
                data: {
                    name: 'kitchen',
                    ip: '192.168.0.10',
                    mac: 'AA:BB:CC:DD:EE:FF',
                    connectionStatus: 'connected',
                },
            });
            expect(await dm.detailsOf('192.168.0.11')).to.deep.include({
                data: { name: 'garage', ip: '192.168.0.11', mac: '11:22:33:44:55:66' },
            });
            expect(await dm.detailsOf('192.168.0.99')).to.have.property('error');
        });
    });

    describe('actions', () => {
        it('adds a device with the entered credentials', async () => {
            const { adapter, added } = createAdapter();
            const { context, messages } = createContext({
                ip: ' 192.168.0.20 ',
                encryptionKey: 'key',
                apiPassword: '',
            });

            const result = await new TestDeviceManagement(adapter).addDevice(context);

            expect(result).to.be.true;
            expect(added).to.deep.equal([{ ip: '192.168.0.20', apiPassword: undefined, encryptionKey: 'key' }]);
            // Not a text of src/i18n, so English only
            expect(messages).to.deep.equal([{ en: 'OK' }]);
        });

        it('accepts host names and IPv6 addresses', async () => {
            const { adapter, added } = createAdapter();
            const dm = new TestDeviceManagement(adapter);

            expect(await dm.addDevice(createContext({ ip: 'kitchen.local' }).context)).to.be.true;
            expect(await dm.addDevice(createContext({ ip: 'fd00::10' }).context)).to.be.true;

            expect(added.map(device => device.ip)).to.deep.equal(['kitchen.local', 'fd00::10']);
        });

        it('asks for the IP address when none was entered', async () => {
            const { adapter, added } = createAdapter();
            const { context, messages } = createContext({ ip: '  ', encryptionKey: 'key' });

            expect(await new TestDeviceManagement(adapter).addDevice(context)).to.be.false;

            expect(added).to.be.empty;
            expect(messages).to.have.lengthOf(1);
            expect(messages[0]).to.deep.include({ en: 'Please enter the IP address or host name of the device' });
        });

        it('adopts a discovered device under its IP address', async () => {
            const { adapter, added } = createAdapter();
            const { context } = createContext({ ip: 'ignored', encryptionKey: 'key' });

            await new TestDeviceManagement(adapter).addDevice(context, '192.168.0.11');

            expect(added[0].ip).to.equal('192.168.0.11');
        });

        it('does nothing when the form is cancelled', async () => {
            const { adapter, added } = createAdapter();
            const { context } = createContext(undefined);

            expect(await new TestDeviceManagement(adapter).addDevice(context)).to.be.false;
            expect(added).to.be.empty;
        });

        it('keeps the current credentials when editing without entering new ones', async () => {
            const { adapter, known, added } = createAdapter();
            known['192.168.0.10'] = knownDevice('192.168.0.10');
            const { context } = createContext({ ip: '192.168.0.10', encryptionKey: '', apiPassword: '' });

            await new TestDeviceManagement(adapter).editDevice('192.168.0.10', context);

            expect(added).to.deep.equal([{ ip: '192.168.0.10', apiPassword: undefined, encryptionKey: 'secret' }]);
        });

        it('shows translated messages with the values filled in', async () => {
            const { adapter } = createAdapter();
            const { context, messages } = createContext({ ip: '192.168.0.99' });

            await new TestDeviceManagement(adapter).editDevice('192.168.0.99', context);

            expect(messages).to.have.lengthOf(1);
            expect(messages[0]).to.deep.include({
                en: 'Unknown device 192.168.0.99',
                de: 'Unbekanntes Gerät 192.168.0.99',
            });
            expect(Object.keys(messages[0] as object)).to.have.lengthOf(11);
        });

        it('deletes a device only after confirmation', async () => {
            const { adapter, known, removed, states } = createAdapter();
            known['192.168.0.10'] = knownDevice('192.168.0.10');
            const dm = new TestDeviceManagement(adapter);

            expect(await dm.confirmRemoveDevice('192.168.0.10', createContext(undefined, false).context)).to.be.false;
            expect(removed).to.be.empty;

            expect(await dm.confirmRemoveDevice('192.168.0.10', createContext(undefined, true).context)).to.be.true;
            expect(removed).to.deep.equal(['192.168.0.10']);
            // An open device manager reloads the list
            expect(states['info.deviceManager']).to.equal(JSON.stringify({ command: 'all' }));
        });

        it('asks an open device manager to reload the list', async () => {
            const { adapter, states } = createAdapter();

            await new TestDeviceManagement(adapter).refreshDeviceList();

            expect(states['info.deviceManager']).to.equal(JSON.stringify({ command: 'all' }));
        });
    });
});
