import type { AdapterInstance } from '@iobroker/adapter-core';
// Not from the package root: that loads js-controller, which the unit tests do not have
import * as I18n from '@iobroker/adapter-core/i18n';
import { isIPv6 } from 'node:net';
import * as path from 'node:path';
import {
    type ActionContext,
    type DeviceDetails,
    type DeviceInfo,
    type DeviceLoadContext,
    DeviceManagement,
    type DeviceStatus,
    type InstanceDetails,
    type JsonFormSchema,
} from '@iobroker/dm-utils';
import type ClientDetails from './helpers';

/** Device found by the MDNS discovery that is not adopted yet */
export interface DiscoveredDevice {
    /** IP address of the device */
    ip: string;
    /** MAC address, upper case with ":" */
    mac: string;
    /** Friendly name announced by the device, or its host name */
    deviceFriendlyName: string;
}

/** Outcome of adding, updating or deleting a device, as also answered to the admin page */
export interface DeviceActionResult {
    /** Success message, English text of src/i18n */
    result?: string;
    /** Error message, English text of src/i18n */
    error?: string;
    /** Values for the %s placeholders of the message */
    args?: string[];
}

/** Credentials entered in the add / edit form */
interface CredentialsForm {
    ip?: string;
    encryptionKey?: string;
    apiPassword?: string;
}

/** What the device manager needs from the adapter */
export interface EsphomeDeviceSource {
    /** Adopted devices by IP */
    knownDevices(): Record<string, ClientDetails>;
    /** Devices found by the MDNS discovery that are not adopted yet, by IP */
    discoveredDevices(): Record<string, DiscoveredDevice>;
    /**
     * Add a new device or reconnect a known one with new credentials.
     * The adapter reports the outcome of the connection attempt with onConnectResult().
     */
    addOrUpdateDevice(ip: string, apiPassword: string | undefined, encryptionKey: string | undefined): Promise<void>;
    /** Disconnect a device and delete all its objects */
    removeDevice(ip: string): Promise<DeviceActionResult>;
}

type EsphomeAdapter = AdapterInstance & EsphomeDeviceSource;

/** Placeholder ClientDetails uses until the device reported its information */
const NOT_INITIALIZED = 'Initialisation needed';

/** State the device manager watches for updates pushed by the adapter */
const COMMUNICATION_STATE = 'info.deviceManager';

/** Card header color of discovered devices, added devices use the default (secondary) color */
const DISCOVERED_COLOR = '#9e9e9e';

/** How long the add / edit dialog waits for the first connection result */
const CONNECT_TIMEOUT = 30_000;

/**
 * Text in all languages (src/i18n, the English text is the key), filling every %s with the next argument.
 * I18n.getTranslatedObject() itself only fills the first %s, with the last argument, and returns an empty
 * object for a text with %s but without arguments. So it gets '%s' as argument, which keeps the placeholder.
 *
 * @param text - English text
 * @param args - Values for the %s placeholders, in order
 */
function translateWithArgs(text: string, ...args: string[]): ioBroker.Translated {
    return Object.fromEntries(
        Object.entries(I18n.getTranslatedObject(text, '%s')).map(([language, translation]) => [
            language,
            args.reduce<string>((message, arg) => message.replace('%s', arg), translation),
        ]),
    ) as ioBroker.Translated;
}

/**
 * Whether an entity is the Wi-Fi signal sensor of the device (ESPHome platform wifi_signal).
 * It is the only diagnostic signal strength sensor in dBm, a ble_rssi sensor has no entity category.
 *
 * @param type - Entity type, e.g. "Sensor"
 * @param config - Entity configuration as announced by the device
 * @param config.deviceClass - Device class, "signal_strength" for RSSI sensors
 * @param config.unitOfMeasurement - Unit of the value
 * @param config.entityCategory - Entity category, 2 for diagnostic
 */
export function isWifiSignalSensor(
    type: string,
    config: { deviceClass?: unknown; unitOfMeasurement?: unknown; entityCategory?: unknown },
): boolean {
    return (
        type === 'Sensor' &&
        config.deviceClass === 'signal_strength' &&
        config.unitOfMeasurement === 'dBm' &&
        // EntityCategory.Diagnostic, the enum only exists in the type declarations
        config.entityCategory === 2
    );
}

/**
 * Integration with the ioBroker device manager (https://github.com/ioBroker/ioBroker.device-manager).
 *
 * Every device is identified by its IP address, the key all connection handling in main.ts uses.
 * Adopted devices and devices found by the MDNS discovery are listed in their own groups.
 */
export default class EsphomeDeviceManagement extends DeviceManagement<EsphomeAdapter> {
    /** Loading the texts in the system language (src/i18n), awaited before answering the GUI */
    private readonly translationsLoaded: Promise<void>;
    /** Open add / edit dialogs waiting for the first connection result of a device, by IP */
    private readonly pendingConnects: Record<string, (response: DeviceActionResult) => void> = {};

    /**
     * Listens for "dm:" messages right away, create it before onReady() awaits anything,
     * otherwise a message of an already open device manager is lost.
     *
     * @param adapter - The adapter instance, providing the devices and the add / delete operations
     */
    constructor(adapter: EsphomeAdapter) {
        // Created by the base class, used to push list updates to the GUI
        super(adapter, COMMUNICATION_STATE);
        // src/i18n, copied to build/i18n by scripts/postbuild.js
        this.translationsLoaded = I18n.init(path.join(__dirname, '..'), adapter).catch((error: unknown) =>
            this.log.error(`[deviceManagement] Cannot load translations: ${String(error)}`),
        );
    }

    /** Let an open device manager reload the device list, e.g. after a device was added, discovered or removed */
    async refreshDeviceList(): Promise<void> {
        try {
            await this.sendCommandToGui({ command: 'all' });
        } catch (error) {
            this.log.debug(`[deviceManagement] Cannot notify device manager: ${String(error)}`);
        }
    }

    /**
     * Result of a connection attempt, answers an add / edit dialog waiting for this device, if any
     *
     * @param ip - IP address of the device
     * @param response - Result of the connection attempt
     */
    onConnectResult(ip: string, response: DeviceActionResult): void {
        this.pendingConnects[ip]?.(response);
    }

    protected override async getInstanceInfo(): Promise<InstanceDetails> {
        await this.translationsLoaded;
        return {
            apiVersion: 'v3',
            communicationStateId: COMMUNICATION_STATE,
            identifierLabel: I18n.getTranslatedObject('IP address or host name'),
            actions: [
                {
                    id: 'add',
                    icon: 'add',
                    title: I18n.getTranslatedObject('Add device'),
                    description: I18n.getTranslatedObject('Add device'),
                    handler: async context => ({ refresh: await this.addDevice(context) }),
                },
            ],
        };
    }

    protected override async loadDevices(context: DeviceLoadContext<string>): Promise<void> {
        await this.translationsLoaded;
        const known = this.adapter.knownDevices();
        const discovered = Object.values(this.adapter.discoveredDevices()).filter(device => !known[device.ip]);
        context.setTotalDevices(Object.keys(known).length + discovered.length);

        for (const [ip, device] of Object.entries(known)) {
            context.addDevice(this.knownDeviceInfo(ip, device));
        }
        for (const device of discovered) {
            context.addDevice(this.discoveredDeviceInfo(device));
        }
    }

    protected override async getDeviceDetails(ip: string): Promise<DeviceDetails<string> | { error: string }> {
        await this.translationsLoaded;
        const device = this.adapter.knownDevices()[ip];
        if (!device) {
            const discovered = this.adapter.discoveredDevices()[ip];
            if (!discovered) {
                return { error: `Unknown device ${ip}` };
            }
            return this.details(ip, {
                name: ['Name', discovered.deviceFriendlyName],
                ip: ['IP address or host name', ip],
                mac: ['MAC address', discovered.mac],
            });
        }

        const info = device.deviceInfo;
        return this.details(ip, {
            name: ['Name', displayName(device)],
            ip: ['IP address or host name', ip],
            mac: ['MAC address', initialized(device.mac)],
            connectionStatus: ['Connection status', device.connectStatus],
            esphomeVersion: ['ESPHome version', info?.esphomeVersion],
            compilationTime: ['Compiled', info?.compilationTime],
            model: ['Model', info?.model],
            manufacturer: ['Manufacturer', info?.manufacturer],
            project: [
                'Project',
                info?.projectName ? `${info.projectName} ${info.projectVersion ?? ''}`.trim() : undefined,
            ],
        });
    }

    /**
     * Read-only form with the given values, empty values are left out
     *
     * @param ip - IP address of the device
     * @param values - English label and value of every field, by field name
     */
    private details(
        ip: string,
        values: Record<string, [label: string, value: string | undefined]>,
    ): DeviceDetails<string> {
        const items: Record<string, { type: 'text'; label: ioBroker.Translated; readOnly: true; sm: 6 }> = {};
        const data: Record<string, string> = {};
        for (const [key, [label, value]] of Object.entries(values)) {
            if (value) {
                items[key] = { type: 'text', label: I18n.getTranslatedObject(label), readOnly: true, sm: 6 };
                data[key] = value;
            }
        }
        return { id: ip, schema: { type: 'panel', items }, data };
    }

    /**
     * Device manager entry of an adopted device
     *
     * @param ip - IP address of the device
     * @param device - Connection details of the device
     */
    private knownDeviceInfo(ip: string, device: ClientDetails): DeviceInfo<string> {
        const deviceName = initialized(device.deviceName);
        const status: DeviceStatus = deviceName
            ? {
                  connection: {
                      stateId: `${this.adapter.namespace}.${deviceName}.info._online`,
                      mapping: { true: 'connected', false: 'disconnected' },
                  },
                  warning: device.connectionError ? device.connectStatus : false,
                  ...(device.rssiEntityId != null
                      ? {
                            rssi: {
                                stateId: `${this.adapter.namespace}.${deviceName}.Sensor.${device.rssiEntityId}.state`,
                            },
                        }
                      : {}),
              }
            : 'disconnected';

        const actions: DeviceInfo<string>['actions'] = [
            {
                id: 'edit',
                icon: 'settings',
                description: I18n.getTranslatedObject('Change connection settings'),
                handler: async (id, context) => ({
                    refresh: (await this.editDevice(id, context)) ? 'devices' : 'none',
                }),
            },
            {
                id: 'delete',
                icon: 'delete',
                description: I18n.getTranslatedObject('Delete device'),
                handler: async (id, context) => ({
                    refresh: (await this.confirmRemoveDevice(id, context)) ? 'devices' : 'none',
                }),
            },
        ];
        if (device.deviceInfo?.webserverPort) {
            actions.push({
                id: 'web',
                icon: 'web',
                description: I18n.getTranslatedObject('Open web server of the device'),
                url: `http://${isIPv6(ip) ? `[${ip}]` : ip}:${device.deviceInfo.webserverPort}`,
            });
        }

        return {
            id: ip,
            identifier: ip,
            name: displayName(device) ?? ip,
            manufacturer: device.deviceInfo?.manufacturer || undefined,
            model: device.deviceInfo?.model || undefined,
            status,
            // Live values right on the card, like the online status
            customInfo: deviceName
                ? {
                      id: ip,
                      schema: {
                          type: 'panel',
                          items: {
                              connectionStatus: {
                                  type: 'state',
                                  oid: `${this.adapter.namespace}.${deviceName}.info._connectionStatus`,
                                  foreign: true,
                                  label: I18n.getTranslatedObject('Connection status'),
                              },
                              esphomeVersion: {
                                  type: 'state',
                                  oid: `${this.adapter.namespace}.${deviceName}.info.esphomeVersion`,
                                  foreign: true,
                                  label: I18n.getTranslatedObject('ESPHome version'),
                              },
                          },
                      },
                  }
                : undefined,
            group: { key: 'known', name: I18n.getTranslatedObject('Added devices') },
            actions,
            hasDetails: true,
        };
    }

    /**
     * Device manager entry of a device found by the MDNS discovery
     *
     * @param device - Discovered device
     */
    private discoveredDeviceInfo(device: DiscoveredDevice): DeviceInfo<string> {
        return {
            id: device.ip,
            identifier: device.ip,
            name: device.deviceFriendlyName,
            // Grey header and no connection status, so it does not look like an added device that is offline
            backgroundColor: DISCOVERED_COLOR,
            indicators: [
                {
                    id: 'discovered',
                    icon: 'search',
                    color: 'info',
                    text: I18n.getTranslatedObject('Not added'),
                    tooltip: I18n.getTranslatedObject('Discovered, not added yet'),
                },
            ],
            group: { key: 'discovered', name: I18n.getTranslatedObject('Discovered, not added yet') },
            actions: [
                {
                    id: 'adopt',
                    icon: 'add',
                    title: I18n.getTranslatedObject('Add'),
                    variant: 'contained',
                    description: I18n.getTranslatedObject('Add discovered device'),
                    handler: async (id, context) => ({
                        refresh: (await this.addDevice(context, id)) ? 'devices' : 'none',
                    }),
                },
            ],
            hasDetails: true,
        };
    }

    /**
     * Ask for IP address and credentials and add the device
     *
     * @param context - Action context to talk to the user
     * @param [ip] - IP address to prefill, e.g. of a discovered device
     * @returns true if the device was added
     */
    async addDevice(context: ActionContext, ip?: string): Promise<boolean> {
        const form = await context.showForm(
            this.credentialsSchema(
                !!ip,
                I18n.getTranslatedObject(
                    'Enter the API encryption key of the device (recommended) or the API password of older firmware. Leave both fields empty if the API of the device is not protected.',
                ),
            ),
            {
                data: { ip: ip ?? '', encryptionKey: '', apiPassword: '' },
                title: ip ? I18n.getTranslatedObject('Add discovered device') : I18n.getTranslatedObject('Add device'),
            },
        );
        if (!form) {
            return false;
        }
        const { ip: enteredIp, encryptionKey, apiPassword } = form as CredentialsForm;
        return this.connect(context, (ip ?? enteredIp ?? '').trim(), apiPassword, encryptionKey);
    }

    /**
     * Ask for new credentials of a known device and reconnect it
     *
     * @param ip - IP address of the device
     * @param context - Action context to talk to the user
     * @returns true if the device was reconnected
     */
    async editDevice(ip: string, context: ActionContext): Promise<boolean> {
        const device = this.adapter.knownDevices()[ip];
        if (!device) {
            await context.showMessage(translateWithArgs('Unknown device %s', ip));
            return false;
        }
        const form = await context.showForm(
            this.credentialsSchema(
                true,
                I18n.getTranslatedObject('Leave both fields empty to keep the current credentials.'),
            ),
            {
                data: { ip, encryptionKey: '', apiPassword: '' },
                title: I18n.getTranslatedObject('Change connection settings'),
            },
        );
        if (!form) {
            return false;
        }

        let { encryptionKey, apiPassword } = form as CredentialsForm;
        if (!encryptionKey && !apiPassword) {
            // Keep the current credentials, they are stored encrypted
            encryptionKey = device.encryptionKeyUsed && device.encryptionKey ? this.decrypt(device.encryptionKey) : '';
            apiPassword = !device.encryptionKeyUsed && device.apiPassword ? this.decrypt(device.apiPassword) : '';
        }
        return this.connect(context, ip, apiPassword, encryptionKey);
    }

    /**
     * Ask for confirmation and delete a known device
     *
     * @param ip - IP address of the device
     * @param context - Action context to talk to the user
     * @returns true if the device was deleted
     */
    async confirmRemoveDevice(ip: string, context: ActionContext): Promise<boolean> {
        if (
            !(await context.showConfirmation(
                I18n.getTranslatedObject('Delete this device? All its states will be removed.'),
            ))
        ) {
            return false;
        }
        const response = await this.adapter.removeDevice(ip);
        if (response.error) {
            await context.showMessage(translateWithArgs(response.error, ...(response.args ?? [])));
            return false;
        }
        await this.refreshDeviceList();
        return true;
    }

    /**
     * Connect a device while showing a progress dialog, then show the result
     *
     * @param context - Action context to talk to the user
     * @param ip - IP address or host name of the device, any string the ESPHome client can connect to
     * @param apiPassword - API password, empty if not used
     * @param encryptionKey - Encryption key, empty if not used
     * @returns true if the device is known to the adapter afterwards
     */
    private async connect(
        context: ActionContext,
        ip: string,
        apiPassword: string | undefined,
        encryptionKey: string | undefined,
    ): Promise<boolean> {
        if (!ip) {
            await context.showMessage(
                I18n.getTranslatedObject('Please enter the IP address or host name of the device'),
            );
            return false;
        }
        const progress = await context.openProgress(I18n.getTranslatedObject('Connecting to device...'), {
            indeterminate: true,
            label: ip,
        });
        let response: DeviceActionResult;
        try {
            response = await new Promise<DeviceActionResult>(resolve => {
                let timeout: ioBroker.Timeout | undefined = undefined;
                const finish = (result: DeviceActionResult): void => {
                    this.adapter.clearTimeout(timeout);
                    // A later dialog for the same device replaces this one, keep waiting for its result
                    if (this.pendingConnects[ip] === finish) {
                        delete this.pendingConnects[ip];
                    }
                    resolve(result);
                };
                timeout = this.adapter.setTimeout(
                    () =>
                        finish({
                            result: 'The device did not answer yet, the adapter keeps trying to connect in the background.',
                        }),
                    CONNECT_TIMEOUT,
                );
                this.pendingConnects[ip] = finish;
                this.adapter
                    .addOrUpdateDevice(ip, apiPassword || undefined, encryptionKey || undefined)
                    .catch((error: unknown) => finish({ error: String(error) }));
            });
        } finally {
            await progress.close();
        }

        await context.showMessage(translateWithArgs(response.error ?? response.result ?? '', ...(response.args ?? [])));
        return !!this.adapter.knownDevices()[ip];
    }

    /**
     * Form asking for IP address and credentials
     *
     * @param ipReadOnly - true if the IP address is given and must not be changed
     * @param hint - Explanation shown below the fields
     */
    private credentialsSchema(ipReadOnly: boolean, hint: ioBroker.Translated): JsonFormSchema {
        return {
            type: 'panel',
            items: {
                ip: {
                    type: 'text',
                    label: I18n.getTranslatedObject('IP address or host name'),
                    readOnly: ipReadOnly,
                    sm: 12,
                },
                encryptionKey: {
                    type: 'password',
                    label: I18n.getTranslatedObject('Encryption key'),
                    newLine: true,
                    sm: 12,
                },
                apiPassword: {
                    type: 'password',
                    label: I18n.getTranslatedObject('API password (legacy)'),
                    newLine: true,
                    sm: 12,
                },
                hint: { type: 'staticText', text: hint, newLine: true, sm: 12 },
            },
        };
    }

    /**
     * Decrypt a credential stored by the adapter
     *
     * @param value - Encrypted value
     */
    private decrypt(value: string): string {
        return this.adapter.decrypt(value);
    }
}

/**
 * Name shown for an added device in the device manager.
 *
 * @param device - Stored or live device information
 */
function displayName(device: ClientDetails): string | undefined {
    return device.friendlyName?.trim() || initialized(device.deviceFriendlyName);
}

/**
 * Value or undefined while the device has not reported its information yet
 *
 * @param value - Value stored in ClientDetails
 */
function initialized(value: string | null | undefined): string | undefined {
    return value && value !== NOT_INITIALIZED && value !== 'undefined' ? value : undefined;
}
