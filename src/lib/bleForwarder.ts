import { randomBytes } from 'node:crypto';
import type { Client, DeviceInfoResponse } from '@2colors/esphome-native-api';

// Makes every ESPHome Bluetooth proxy a "remote radio" of ioBroker.ble-gateway.
//
// ioBroker.ble-gateway distributes Bluetooth data to the adapters that want it (ioBroker.ble decodes BTHome, Xiaomi,
// ...). This adapter owns the API connection to the proxies, so it registers each of them there and hands over what
// they receive ("Remote radios" in the README of ioBroker.ble-gateway):
//
//   radio:register        hello -> { accepted, token, radioId, heartbeat, gattAllowed }, repeated every heartbeat / 3
//   radio:advertisements  { token, items } -> { ok } or { error, code: "UNREGISTERED" }: register again
//   radio:unregister      { token }
//
// The payload is passed on raw, everything that is Bluetooth knowledge stays in the other adapters. Connections to
// BLE devices use the same registration, see bleGattBridge.ts.

/** Registers a proxy as remote radio, or renews the registration */
export const RADIO_REGISTER = 'radio:register';
/** Takes a remote radio away */
export const RADIO_UNREGISTER = 'radio:unregister';
/** Takes a batch of advertisements */
export const RADIO_ADVERTISEMENTS = 'radio:advertisements';

/** ioBroker.ble-gateway accepts at most this many advertisements per message */
export const MAX_ADVERTISEMENTS_PER_MESSAGE = 500;

/** ioBroker.ble-gateway takes at most this many connections of a radio */
const MAX_CONNECTIONS = 16;

/** Bit of bluetoothProxyFeatureFlags: the device sends advertisements as raw payload (ESPHome 2023.6.0 and newer) */
const FEATURE_RAW_ADVERTISEMENTS = 1 << 5;

/** Type of the API message with a batch of raw advertisements */
const RAW_ADVERTISEMENTS_MESSAGE = 'BluetoothLERawAdvertisementsResponse';

/** What ioBroker.ble-gateway accepts as key of a radio */
const RADIO_KEY_REGEX = /^[A-Za-z0-9_-]{16,128}$/;

/** An advertisement as ioBroker.ble-gateway expects it */
export interface GatewayAdvertisement {
    /** MAC address of the sending BLE device in lowercase with colons */
    address: string;
    /** Kind of the address, as far as the proxy knows it */
    addressType: 'public' | 'random' | 'unknown';
    /** Signal strength in dBm */
    rssi: number;
    /** Raw payload of the advertisement (AD structures), base64 encoded */
    data: string;
}

/** Payload of "radio:register": what a proxy says about itself */
export interface RadioHello {
    /** ID of the radio: the MAC address of the proxy without colons, like the ID of its device object */
    id: string;
    /** Name of the device */
    name: string;
    /** Model of the device */
    device?: string;
    /** Firmware of the device */
    app?: string;
    /** Secret of the proxy, the approval to connect to BLE devices (allowGatt) is bound to it */
    key?: string;
    /** The proxy can connect to BLE devices */
    gatt?: true;
    /** How many connections the proxy holds at once */
    maxConnections?: number;
    /** The proxy writes and subscribes in one operation, see bleGattBridge.ts */
    writeAndSubscribe?: true;
}

/** A raw advertisement as the device sends it (BluetoothLERawAdvertisement of api.proto, after toObject()) */
export interface RawAdvertisement {
    /** MAC address as 48 bit number */
    address?: number | string;
    /** Signal strength in dBm */
    rssi?: number;
    /** 0 = public, 1 = random, 2 / 3 = resolvable private address with a public / random identity */
    addressType?: number;
    /** Payload, base64 encoded */
    data?: string;
}

/** What the forwarder needs from the adapter */
export interface BleForwarderAdapter {
    /** Log of the adapter */
    log: Pick<ioBroker.Logger, 'debug' | 'info' | 'warn'>;
    /** Sends a message to another instance, with a callback for the answer if one is wanted */
    sendTo(
        instance: string,
        command: string,
        message: unknown,
        callback?: (response?: unknown) => void,
        options?: { timeout?: number },
    ): unknown;
    /** Timers managed by the adapter, js-controller clears them on unload */
    setTimeout(callback: () => void, ms: number): unknown;
    /** Counterpart of setTimeout() */
    clearTimeout(timer: unknown): void;
    /** Subscribes to states of other instances */
    subscribeForeignStates(pattern: string): unknown;
    /** Reads an object of the adapter */
    getObjectAsync(id: string): Promise<{ native?: Record<string, unknown> } | null | undefined>;
    /** Changes an object of the adapter, what is not named stays */
    extendObjectAsync(
        id: string,
        obj: { type: 'device'; common: { name: string }; native: Record<string, unknown> },
    ): Promise<unknown>;
    /** Encrypts with the secret of the ioBroker installation */
    encrypt(value: string): string;
    /** Counterpart of encrypt() */
    decrypt(value: string): string;
}

/** Timing of the forwarder */
export interface BleForwarderOptions {
    /** Advertisements are collected for this long and then sent in one message */
    flushIntervalMs: number;
    /** How long ioBroker.ble-gateway may take for an answer */
    answerTimeoutMs: number;
    /** A registration that failed or was not answered is tried again after this long */
    retryIntervalMs: number;
    /** A proxy is not registered again sooner than this after it was told UNREGISTERED */
    minRegisterIntervalMs: number;
    /** ioBroker.ble-gateway only gets messages some time after it is reported alive */
    gatewayStartMs: number;
    /** Current time in ms, replaced in tests */
    now: () => number;
}

const defaultOptions: BleForwarderOptions = {
    flushIntervalMs: 250,
    answerTimeoutMs: 10000,
    retryIntervalMs: 30000,
    minRegisterIntervalMs: 5000,
    gatewayStartMs: 2000,
    now: () => Date.now(),
};

/** Heartbeat of a registration if the answer names none */
const DEFAULT_HEARTBEAT_MS = 60000;

/** The address type of a BLE device is forgotten this long after its last advertisement (random addresses change) */
const ADDRESS_TYPE_TTL_MS = 10 * 60000;

/**
 * The instance of ioBroker.ble-gateway the proxies are registered at
 *
 * @param setting - Value of the setting "bleForwardInstance", e.g. "ble-gateway.0"
 * @returns The instance, null when the proxies are not to be used
 */
export function bleTargetInstance(setting: unknown): string | null {
    if (typeof setting !== 'string') {
        return null;
    }
    const instance = setting.trim().replace(/^system\.adapter\./, '');
    return /^ble-gateway\.\d+$/.test(instance) ? instance : null;
}

/**
 * Whether the device is a Bluetooth proxy that sends the advertisements it receives as raw payload
 *
 * @param deviceInfo - Device information the device reported after connecting
 */
export function supportsRawAdvertisements(
    deviceInfo: Pick<DeviceInfoResponse, 'bluetoothProxyFeatureFlags'> | null | undefined,
): boolean {
    return ((deviceInfo?.bluetoothProxyFeatureFlags ?? 0) & FEATURE_RAW_ADVERTISEMENTS) !== 0;
}

/**
 * Whether the device is a Bluetooth proxy at all, including firmware too old for raw advertisements
 *
 * @param deviceInfo - Device information the device reported after connecting
 */
export function isBluetoothProxy(
    deviceInfo:
        | Partial<Pick<DeviceInfoResponse, 'bluetoothProxyFeatureFlags' | 'legacyBluetoothProxyVersion'>>
        | null
        | undefined,
): boolean {
    return (deviceInfo?.bluetoothProxyFeatureFlags ?? 0) !== 0 || (deviceInfo?.legacyBluetoothProxyVersion ?? 0) !== 0;
}

/**
 * Converts the address of a BLE device as the ESPHome API transmits it into the usual notation
 *
 * @param address - MAC address as 48 bit number, e.g. 0xa4c138123456
 * @returns The address in lowercase with colons ("a4:c1:38:12:34:56"), null if it is not a valid address
 */
export function macFromAddress(address: unknown): string | null {
    let value: bigint;
    try {
        if (typeof address === 'number' && Number.isSafeInteger(address)) {
            value = BigInt(address);
        } else if (typeof address === 'string' && /^\d+$/.test(address)) {
            value = BigInt(address);
        } else {
            return null;
        }
    } catch {
        return null;
    }
    if (value < 0n || value > 0xffffffffffffn) {
        return null;
    }
    return value.toString(16).padStart(12, '0').match(/.{2}/g)!.join(':');
}

/**
 * Converts a raw advertisement of the ESPHome API into the form ioBroker.ble-gateway expects
 *
 * @param advertisement - Advertisement as the device sent it
 * @returns null if the advertisement is not usable
 */
export function toGatewayAdvertisement(advertisement: RawAdvertisement): GatewayAdvertisement | null {
    const address = macFromAddress(advertisement.address);
    if (!address || typeof advertisement.rssi !== 'number' || typeof advertisement.data !== 'string') {
        return null;
    }
    let addressType: GatewayAdvertisement['addressType'] = 'unknown';
    if (advertisement.addressType === 0 || advertisement.addressType === 2) {
        addressType = 'public';
    } else if (advertisement.addressType === 1 || advertisement.addressType === 3) {
        addressType = 'random';
    }
    return { address, addressType, rssi: advertisement.rssi, data: advertisement.data };
}

/**
 * ID of a proxy as remote radio: its MAC address without colons, so it stays when the device is renamed or gets
 * another IP address
 *
 * @param macAddress - MAC address of the proxy
 * @returns null if it is not a MAC address
 */
export function radioId(macAddress: unknown): string | null {
    const id = typeof macAddress === 'string' ? macAddress.replace(/:/g, '') : '';
    return /^[0-9A-Fa-f]{12}$/.test(id) ? id : null;
}

/** Message of the API as the frame helper of the client library emits it, before the library maps it */
interface ApiMessage {
    constructor: { type?: string };
    toObject(): unknown;
}

/** A device the forwarder knows */
interface Radio {
    host: string;
    client: Client;
    /** ID as remote radio, known once the device reported its MAC address */
    id: string | null;
    /** Name of the device, for the log */
    name: string;
    /** What "radio:register" says about the proxy; null until its key was read */
    hello: RadioHello | null;
    /** Whether the proxy is connected and was asked to send the advertisements it receives */
    active: boolean;
    /** Counts the API connections, to recognize what belongs to an earlier one */
    session: number;
    /** Connections to BLE devices the proxy holds at once, undefined if it cannot connect or did not tell yet */
    maxConnections?: number;
    /** From ioBroker.ble-gateway, null while the proxy is not registered */
    token: string | null;
    /** Whether a "radio:register" waits for its answer */
    registering: boolean;
    /** Something changed while a "radio:register" was waiting: send it again */
    registerAgain: boolean;
    /** When the last "radio:register" was sent */
    registeredAt: number;
    /** Next "radio:register" */
    registerTimer: unknown;
    /** Why ioBroker.ble-gateway refused the proxy, as told in the log */
    refusal?: string;
    /** Whether the user was told how to allow connections */
    allowGattHinted: boolean;
    /** Advertisements waiting to be sent, by BLE device and payload */
    queue: Map<string, GatewayAdvertisement>;
    flushTimer: unknown;
    /** Address type of the BLE devices heard, as the proxy reported it. A connect needs it. */
    addressTypes: Map<string, { type: number; seen: number }>;
    /** Set when the device was replaced by a new connection or removed */
    detached: boolean;
}

/** A connected proxy, for the GATT bridge */
export interface ConnectedRadio {
    /** ID as remote radio */
    id: string;
    /** Name of the device */
    name: string;
    /** IP address of the device */
    host: string;
    /** Client of the device */
    client: Client;
    /** Token of its registration, null while it is not registered */
    token: string | null;
}

/**
 * The error code of an answer of ioBroker.ble-gateway, undefined if it is none (also for no answer)
 *
 * @param response - The answer
 */
export function answerCode(response: unknown): string | undefined {
    const code = response && typeof response === 'object' ? (response as { code?: unknown }).code : undefined;
    return typeof code === 'string' ? code : undefined;
}

/**
 * Registers the Bluetooth proxies as remote radios of ioBroker.ble-gateway and delivers the advertisements they
 * receive in batches
 */
export class BleForwarder {
    private readonly adapter: BleForwarderAdapter;
    private readonly options: BleForwarderOptions;
    /** Devices by host (IP address) */
    private readonly radios = new Map<string, Radio>();
    /** Keys being read or created, by radio ID, so two at once do not create two */
    private readonly keys = new Map<string, Promise<string | undefined>>();
    /** Whether the user was told that ioBroker.ble-gateway does not answer, until it does */
    private warnedNoAnswer = false;
    /** As far as known from its state alive */
    private gatewayAlive: boolean | undefined;

    /** Instance of ioBroker.ble-gateway the proxies are registered at, null when they are not used */
    public readonly target: string | null;

    /**
     * Called when a registration ended while the proxy is still there (ioBroker.ble-gateway stopped or forgot it):
     * the connections to BLE devices it had asked for are of no use any more
     */
    public onRegistrationLost?: (host: string) => void;

    /**
     * @param adapter - The adapter instance
     * @param target - Instance of ioBroker.ble-gateway, see bleTargetInstance(); null disables forwarding
     * @param options - Timing, only set in tests
     */
    public constructor(
        adapter: BleForwarderAdapter,
        target: string | null,
        options: Partial<BleForwarderOptions> = {},
    ) {
        this.adapter = adapter;
        this.target = target;
        this.options = { ...defaultOptions, ...options };
        if (target) {
            adapter.subscribeForeignStates(`system.adapter.${target}.alive`);
        }
    }

    /** Whether the proxies are used at all */
    public get enabled(): boolean {
        return this.target !== null;
    }

    /**
     * Starts listening to a device. To be called once for every client, before it connects.
     *
     * @param host - IP address of the device
     * @param client - Client of the device
     */
    public attach(host: string, client: Client): void {
        if (!this.enabled) {
            return;
        }
        this.detach(host);

        const radio: Radio = {
            host,
            client,
            id: null,
            name: host,
            hello: null,
            active: false,
            session: 0,
            token: null,
            registering: false,
            registerAgain: false,
            registeredAt: 0,
            registerTimer: undefined,
            allowGattHinted: false,
            queue: new Map(),
            flushTimer: undefined,
            addressTypes: new Map(),
            detached: false,
        };
        this.radios.set(host, radio);

        // The client library parses raw advertisements itself and drops the payload while doing so
        // (mapRawAdvertisement in lib/utils/mapMessageByType.js). ioBroker.ble-gateway needs exactly that payload,
        // so the message is taken from the frame helper, which emits it as received.
        client.connection.frameHelper.on('message', (message: ApiMessage) => this.onApiMessage(radio, message));
    }

    /**
     * Asks a device to send the advertisements it receives and registers it, if it is a Bluetooth proxy. To be
     * called every time the connection is initialized: the subscription ends with the connection.
     *
     * @param host - IP address of the device
     * @param deviceInfo - Device information the device reported
     */
    public initialized(host: string, deviceInfo: DeviceInfoResponse | null | undefined): void {
        const radio = this.radios.get(host);
        if (!radio) {
            return;
        }
        this.deactivate(radio);

        if (!supportsRawAdvertisements(deviceInfo)) {
            if (isBluetoothProxy(deviceInfo)) {
                this.adapter.log.warn(
                    `The Bluetooth proxy ${deviceInfo?.name || host} cannot send raw advertisements, they are not forwarded to ${this.target}. Update its firmware to ESPHome 2023.6.0 or newer.`,
                );
            }
            return;
        }
        const id = radioId(deviceInfo?.macAddress);
        if (!id) {
            this.adapter.log.warn(
                `The Bluetooth proxy ${deviceInfo?.name || host} reported no MAC address, it cannot be registered at ${this.target}`,
            );
            return;
        }
        for (const other of this.radios.values()) {
            if (other !== radio && other.id === id && other.active) {
                // The same device under a new address (or added twice), its old connection is not given up yet
                this.adapter.log.info(
                    `The Bluetooth proxy ${other.name} is now used on ${host} instead of ${other.host}`,
                );
                this.deactivate(other);
                this.onRegistrationLost?.(other.host);
            }
        }

        radio.id = id;
        radio.name = deviceInfo?.name || host;
        try {
            radio.client.connection.subscribeBluetoothAdvertisementService();
        } catch (error) {
            this.adapter.log.warn(
                `Could not subscribe to the BLE advertisements of ${radio.name}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return;
        }
        radio.active = true;

        const session = radio.session;
        void this.radioKey(id, radio.name).then(key => {
            if (radio.session !== session) {
                // The connection was lost meanwhile
                return;
            }
            radio.hello = {
                id,
                name: radio.name,
                ...(deviceInfo?.model ? { device: deviceInfo.model } : {}),
                ...(deviceInfo?.esphomeVersion ? { app: `ESPHome ${deviceInfo.esphomeVersion}` } : {}),
                ...(key ? { key } : {}),
            };
            this.register(radio);
        });
    }

    /**
     * To be called when the connection to a device is lost: the proxy is no radio any more until it is back
     *
     * @param host - IP address of the device
     */
    public disconnected(host: string): void {
        const radio = this.radios.get(host);
        if (radio) {
            this.deactivate(radio);
        }
    }

    /**
     * Forgets a device, e.g. because it was deleted
     *
     * @param host - IP address of the device
     */
    public detach(host: string): void {
        const radio = this.radios.get(host);
        if (!radio) {
            return;
        }
        radio.detached = true;
        this.deactivate(radio);
        this.radios.delete(host);
    }

    /** The connected proxies */
    public listRadios(): ConnectedRadio[] {
        const result: ConnectedRadio[] = [];
        for (const { active, id, name, host, client, token } of this.radios.values()) {
            if (active && id) {
                result.push({ id, name, host, client, token });
            }
        }
        return result;
    }

    /**
     * The connected proxy with this ID, undefined if there is none
     *
     * @param id - ID of the radio, see radioId()
     */
    public findRadio(id: unknown): ConnectedRadio | undefined {
        return this.listRadios().find(radio => radio.id === id);
    }

    /**
     * Tells ioBroker.ble-gateway that a proxy can connect to BLE devices
     *
     * @param host - IP address of the proxy
     * @param maxConnections - How many connections the proxy holds at once
     */
    public offerConnections(host: string, maxConnections: number): void {
        const radio = this.radios.get(host);
        const max = maxConnections > 0 ? Math.min(maxConnections, MAX_CONNECTIONS) : undefined;
        if (radio?.active && radio.maxConnections !== max) {
            radio.maxConnections = max;
            this.register(radio);
        }
    }

    /**
     * The address type of a BLE device as the proxies reported it with its last advertisement
     *
     * @param host - IP address of the proxy that is asked first
     * @param address - MAC address in lowercase with colons
     * @returns undefined if no proxy has received the device
     */
    public addressType(host: string, address: string): number | undefined {
        const own = this.radios.get(host)?.addressTypes.get(address);
        if (own) {
            return own.type;
        }
        for (const radio of this.radios.values()) {
            const entry = radio.addressTypes.get(address);
            if (entry) {
                return entry.type;
            }
        }
        return undefined;
    }

    /**
     * Sends a message of a proxy to ioBroker.ble-gateway, with the token of its registration
     *
     * @param host - IP address of the proxy
     * @param command - The command, e.g. "radio:result"
     * @param payload - The message without the token
     * @param onAnswer - Gets the answer; without it none is awaited
     * @returns false if the proxy is not registered: nothing was sent
     */
    public send(
        host: string,
        command: string,
        payload: Record<string, unknown>,
        onAnswer?: (response: unknown) => void,
    ): boolean {
        const radio = this.radios.get(host);
        const token = radio?.token;
        if (!this.target || !radio || !token) {
            return false;
        }
        try {
            if (onAnswer) {
                this.adapter.sendTo(
                    this.target,
                    command,
                    { token, ...payload },
                    response => {
                        if (answerCode(response) === 'UNREGISTERED') {
                            this.unregistered(radio, token);
                        }
                        onAnswer(response);
                    },
                    { timeout: this.options.answerTimeoutMs },
                );
            } else {
                this.adapter.sendTo(this.target, command, { token, ...payload });
            }
        } catch (error) {
            this.adapter.log.debug(`Could not send ${command} to ${this.target}: ${errorText(error)}`);
            return false;
        }
        return true;
    }

    /**
     * ioBroker.ble-gateway told whether a proxy may connect to BLE devices. It checks that itself, this is for the log.
     *
     * @param id - ID of the radio
     * @param allowed - Whether it may
     */
    public gattAllowed(id: unknown, allowed: boolean): void {
        const radio = this.findRadio(id);
        if (radio) {
            this.adapter.log.info(
                `The Bluetooth proxy ${radio.name} ${allowed ? 'may' : 'may no longer'} connect to BLE devices for ${this.target}`,
            );
        }
    }

    /**
     * Handles the state alive of ioBroker.ble-gateway. Returns true if the state belongs to the forwarder.
     *
     * @param id - ID of the state
     * @param state - The state
     */
    public handleStateChange(id: string, state: ioBroker.State | null | undefined): boolean {
        if (!this.target || id !== `system.adapter.${this.target}.alive`) {
            return false;
        }
        const alive = state?.val === true;
        // The state is written again and again while the instance runs
        if (alive && this.gatewayAlive !== true) {
            this.gatewayAlive = true;
            for (const radio of this.radios.values()) {
                if (radio.active && !radio.token) {
                    this.scheduleRegister(radio, this.options.gatewayStartMs);
                }
            }
        } else if (!alive) {
            this.gatewayAlive = false;
            this.gatewayStopped();
        }
        return true;
    }

    /** ioBroker.ble-gateway stops: it forgets its radios. They are registered again once it is back. */
    public gatewayStopped(): void {
        for (const radio of this.radios.values()) {
            if (radio.token) {
                this.adapter.log.debug(`${this.target} stopped, ${radio.name} is not registered any more`);
                this.registrationLost(radio);
                this.scheduleRegister(radio, this.options.retryIntervalMs);
            }
        }
    }

    /** Takes all radios away. To be called before the clients are disconnected. */
    public stop(): void {
        for (const radio of [...this.radios.values()]) {
            if (radio.active) {
                try {
                    radio.client.connection.unsubscribeBluetoothAdvertisementService();
                } catch {
                    // Not connected any more, the subscription is gone with the connection
                }
            }
            this.detach(radio.host);
        }
    }

    /**
     * The key of a proxy. It is created once and kept encrypted in the device object: with another key
     * ioBroker.ble-gateway withdraws the approval to connect to BLE devices (allowGatt).
     *
     * @param id - ID of the radio, also of the device object
     * @param name - Name of the device
     * @returns undefined if it could not be read or stored; a key made up for now would cost the approval
     */
    private radioKey(id: string, name: string): Promise<string | undefined> {
        let key = this.keys.get(id);
        if (!key) {
            key = this.loadRadioKey(id, name)
                .catch(error => {
                    this.adapter.log.warn(
                        `The key of the Bluetooth proxy ${name} could not be read or stored, it cannot connect to BLE devices: ${errorText(error)}`,
                    );
                    return undefined;
                })
                .finally(() => this.keys.delete(id));
            this.keys.set(id, key);
        }
        return key;
    }

    /**
     * @param id - ID of the radio, also of the device object
     * @param name - Name of the device
     */
    private async loadRadioKey(id: string, name: string): Promise<string> {
        const stored = (await this.adapter.getObjectAsync(id))?.native?.bleRadioKey;
        if (typeof stored === 'string' && stored) {
            const key = this.adapter.decrypt(stored);
            if (RADIO_KEY_REGEX.test(key)) {
                return key;
            }
        }
        const key = randomBytes(32).toString('hex');
        await this.adapter.extendObjectAsync(id, {
            type: 'device',
            common: { name },
            native: { bleRadioKey: this.adapter.encrypt(key) },
        });
        return key;
    }

    /**
     * Ends the use of a proxy: its connection is lost, or it is not wanted any more
     *
     * @param radio - The proxy
     */
    private deactivate(radio: Radio): void {
        const { token } = radio;
        radio.active = false;
        radio.session++;
        radio.hello = null;
        radio.maxConnections = undefined;
        radio.token = null;
        radio.registerAgain = false;
        this.adapter.clearTimeout(radio.registerTimer);
        radio.registerTimer = undefined;
        this.clearQueue(radio);
        if (token) {
            this.unregister(token);
        }
    }

    /**
     * @param token - Token of the registration to end
     */
    private unregister(token: string): void {
        if (!this.target) {
            return;
        }
        try {
            this.adapter.sendTo(this.target, RADIO_UNREGISTER, { token });
        } catch (error) {
            // ioBroker.ble-gateway drops the radio when its heartbeat runs out
            this.adapter.log.debug(`Could not send ${RADIO_UNREGISTER} to ${this.target}: ${errorText(error)}`);
        }
    }

    /**
     * Sends "radio:register" after a while
     *
     * @param radio - The proxy
     * @param ms - After how long
     */
    private scheduleRegister(radio: Radio, ms: number): void {
        this.adapter.clearTimeout(radio.registerTimer);
        radio.registerTimer = this.adapter.setTimeout(() => {
            radio.registerTimer = undefined;
            this.register(radio);
        }, ms);
    }

    /**
     * Registers a proxy, or renews its registration. Only one "radio:register" per proxy is under way at a time.
     *
     * @param radio - The proxy
     */
    private register(radio: Radio): void {
        if (!this.target || !radio.active || !radio.hello) {
            return;
        }
        if (radio.registering) {
            radio.registerAgain = true;
            return;
        }
        this.adapter.clearTimeout(radio.registerTimer);
        radio.registerTimer = undefined;
        radio.registering = true;
        radio.registerAgain = false;
        radio.registeredAt = this.options.now();
        // Connections are bound to the key, so they are only offered with one
        const hello: RadioHello =
            radio.maxConnections && radio.hello.key
                ? { ...radio.hello, gatt: true, maxConnections: radio.maxConnections, writeAndSubscribe: true }
                : radio.hello;
        try {
            this.adapter.sendTo(
                this.target,
                RADIO_REGISTER,
                hello,
                response => this.onRegisterAnswer(radio, hello, response),
                { timeout: this.options.answerTimeoutMs },
            );
        } catch (error) {
            this.onRegisterAnswer(radio, hello, error);
        }
    }

    /**
     * @param radio - The proxy
     * @param hello - What was sent
     * @param response - The answer of ioBroker.ble-gateway, an Error if there was none
     */
    private onRegisterAnswer(radio: Radio, hello: RadioHello, response: unknown): void {
        radio.registering = false;
        const { accepted, token, heartbeat, gattAllowed, error } = (
            response && typeof response === 'object' && !(response instanceof Error) ? response : {}
        ) as Record<string, unknown>;
        const registered = accepted === true && typeof token === 'string' && token !== '';

        if (!radio.active) {
            // The proxy went while the answer was under way, unless it is used again by now (same ID, same token)
            if (registered && !this.findRadio(hello.id)) {
                this.unregister(token);
            }
            return;
        }
        if (!registered) {
            if (accepted === false) {
                const reason = typeof error === 'string' ? error : 'no reason given';
                if (radio.refusal !== reason) {
                    // Once, not with every further attempt
                    radio.refusal = reason;
                    this.adapter.log.warn(`${this.target} refused the Bluetooth proxy ${radio.name}: ${reason}`);
                }
                this.registrationLost(radio);
            } else if (this.gatewayAlive !== false && !this.warnedNoAnswer) {
                this.warnedNoAnswer = true;
                this.adapter.log.warn(
                    `${this.target} did not answer the registration of the Bluetooth proxy ${radio.name}. It has to run in a version that accepts other adapters as remote radios ("${RADIO_REGISTER}"). Trying again.`,
                );
            }
            // A renewal that got no answer is urgent: the registration runs out after one heartbeat
            this.scheduleRegister(
                radio,
                radio.token ? this.options.minRegisterIntervalMs : this.options.retryIntervalMs,
            );
            return;
        }

        this.warnedNoAnswer = false;
        radio.refusal = undefined;
        if (radio.token !== token) {
            if (radio.token) {
                // ioBroker.ble-gateway was restarted: it does not know the connections it had asked for
                this.registrationLost(radio);
            }
            radio.token = token;
            this.adapter.log.info(
                `The Bluetooth proxy ${radio.name} (${radio.host}) is registered at ${this.target} as remote radio ${hello.id}`,
            );
        }
        if (hello.gatt && gattAllowed !== true && !radio.allowGattHinted) {
            radio.allowGattHinted = true;
            this.adapter.log.info(
                `The Bluetooth proxy ${radio.name} can connect to BLE devices. To allow it, set ${this.target}.radios.${hello.id}.allowGatt to true`,
            );
        }
        this.forgetOldAddresses(radio);
        if (radio.registerAgain) {
            this.register(radio);
        } else {
            const ms = typeof heartbeat === 'number' && heartbeat >= 3000 ? heartbeat : DEFAULT_HEARTBEAT_MS;
            this.scheduleRegister(radio, Math.floor(ms / 3));
        }
    }

    /**
     * ioBroker.ble-gateway does not know the token of a proxy (any more): register it again
     *
     * @param radio - The proxy
     * @param token - The token that was refused
     */
    private unregistered(radio: Radio, token: string): void {
        if (radio.token !== token) {
            // Known already, several messages may have been under way
            return;
        }
        this.adapter.log.debug(`${this.target} does not know ${radio.name} any more, registering it again`);
        this.registrationLost(radio);
        const wait = radio.registeredAt + this.options.minRegisterIntervalMs - this.options.now();
        if (wait > 0) {
            this.scheduleRegister(radio, wait);
        } else {
            this.register(radio);
        }
    }

    /**
     * @param radio - The proxy whose token is not valid any more
     */
    private registrationLost(radio: Radio): void {
        if (radio.token) {
            radio.token = null;
            this.clearQueue(radio);
            this.onRegistrationLost?.(radio.host);
        }
    }

    /**
     * Handles a message of the API of a device
     *
     * @param radio - The device that sent it
     * @param message - The message as received
     */
    private onApiMessage(radio: Radio, message: ApiMessage): void {
        if (radio.detached || !radio.active || message?.constructor?.type !== RAW_ADVERTISEMENTS_MESSAGE) {
            return;
        }
        const { advertisementsList } = message.toObject() as { advertisementsList?: RawAdvertisement[] };
        const seen = this.options.now();
        for (const advertisement of advertisementsList ?? []) {
            const item = toGatewayAdvertisement(advertisement);
            if (!item) {
                continue;
            }
            if (typeof advertisement.addressType === 'number') {
                radio.addressTypes.set(item.address, { type: advertisement.addressType, seen });
            }
            if (radio.token) {
                // BLE devices repeat their advertisement several times a second. Within one batch the same
                // payload of the same device is sent once, with the signal strength measured last.
                radio.queue.set(`${item.address}|${item.data}`, item);
            }
        }

        if (radio.queue.size >= MAX_ADVERTISEMENTS_PER_MESSAGE) {
            this.flush(radio);
        } else if (radio.queue.size > 0 && radio.flushTimer === undefined) {
            radio.flushTimer = this.adapter.setTimeout(() => {
                radio.flushTimer = undefined;
                this.flush(radio);
            }, this.options.flushIntervalMs);
        }
    }

    /**
     * Sends the collected advertisements of a device. A lost batch does no harm, the BLE devices send again within
     * seconds; the answer only matters when it says that the proxy has to register again (send()).
     *
     * @param radio - The device
     */
    private flush(radio: Radio): void {
        const items = [...radio.queue.values()];
        this.clearQueue(radio);
        for (let i = 0; i < items.length; i += MAX_ADVERTISEMENTS_PER_MESSAGE) {
            this.send(
                radio.host,
                RADIO_ADVERTISEMENTS,
                { items: items.slice(i, i + MAX_ADVERTISEMENTS_PER_MESSAGE) },
                () => undefined,
            );
        }
    }

    /**
     * @param radio - The device whose address types are cleaned up
     */
    private forgetOldAddresses(radio: Radio): void {
        const limit = this.options.now() - ADDRESS_TYPE_TTL_MS;
        for (const [address, { seen }] of radio.addressTypes) {
            if (seen < limit) {
                radio.addressTypes.delete(address);
            }
        }
    }

    /**
     * Drops what a device has collected and stops its pending delivery
     *
     * @param radio - The device
     */
    private clearQueue(radio: Radio): void {
        radio.queue.clear();
        if (radio.flushTimer !== undefined) {
            this.adapter.clearTimeout(radio.flushTimer);
            radio.flushTimer = undefined;
        }
    }
}

/**
 * @param error - What was thrown
 */
function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
