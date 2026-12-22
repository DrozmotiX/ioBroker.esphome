import type { Client, DeviceInfoResponse } from '@2colors/esphome-native-api';
import { pb } from '@2colors/esphome-native-api/lib/utils/messages';
import { answerCode, macFromAddress, type BleForwarder, type ConnectedRadio } from './bleForwarder';

// Connections to BLE devices through Bluetooth proxies, for ioBroker.ble-gateway.
//
// Every proxy is a remote radio of ioBroker.ble-gateway (bleForwarder.ts). For the adapters that want to talk to a BLE
// device it sends its commands here, and this file translates between them and the native API ("GATT through a remote
// radio" in the README of ioBroker.ble-gateway, src/lib/radio-gatt.ts there):
//
//   radio:command       { radioId, op, req, ... } from ioBroker.ble-gateway, op is connect, disconnect, read, write,
//                       subscribe, unsubscribe, writeAndSubscribe, descriptors, readDescriptor or writeDescriptor
//   radio:result        { token, req, ok: true, ... } or { token, req, error }, the answer to it
//   radio:notify        { token, conn, service, characteristic, data }
//   radio:disconnected  { token, conn, reason }, the connection ended without being asked to
//
// Values are HEX. The commands name characteristics by their UUID, the native API by their handle: the services are
// read right after connecting and kept with the connection.

/** Takes a command of ioBroker.ble-gateway for one of the radios */
export const RADIO_COMMAND = 'radio:command';
/** Takes the result of a command */
export const RADIO_RESULT = 'radio:result';
/** Takes a notification or indication of a BLE device */
export const RADIO_NOTIFY = 'radio:notify';
/** Takes the message that a connection ended by itself */
export const RADIO_DISCONNECTED = 'radio:disconnected';

/** Bit of bluetoothProxyFeatureFlags: the proxy can connect to BLE devices (bluetooth_proxy: active: true) */
const FEATURE_ACTIVE_CONNECTIONS = 1 << 1;

/** 16 and 32 bit UUIDs are short forms of xxxxxxxx-0000-1000-8000-00805f9b34fb */
const BASE_UUID_SUFFIX = '-0000-1000-8000-00805f9b34fb';

/** Client Characteristic Configuration Descriptor: switches the notifications or indications of a characteristic on */
const CCCD_UUID = '2902';

/** Property bits of a characteristic */
const PROPERTY_NOTIFY = 0x10;
const PROPERTY_INDICATE = 0x20;
/** The names ioBroker.ble-gateway uses for the property bits (those of noble) */
const PROPERTY_NAMES: [number, string][] = [
    [0x01, 'broadcast'],
    [0x02, 'read'],
    [0x04, 'writeWithoutResponse'],
    [0x08, 'write'],
    [PROPERTY_NOTIFY, 'notify'],
    [PROPERTY_INDICATE, 'indicate'],
    [0x40, 'authenticatedSignedWrites'],
    [0x80, 'extendedProperties'],
];

/** Error codes of the Attribute Protocol, with the names ioBroker.ble-gateway uses */
const ATT_ERROR_NAMES: Record<number, string> = {
    0x01: 'invalid handle',
    0x02: 'read not permitted',
    0x03: 'write not permitted',
    0x04: 'invalid PDU',
    0x05: 'insufficient authentication',
    0x06: 'request not supported',
    0x07: 'invalid offset',
    0x08: 'insufficient authorization',
    0x09: 'prepare queue full',
    0x0a: 'attribute not found',
    0x0b: 'attribute not long',
    0x0c: 'insufficient encryption key size',
    0x0d: 'invalid attribute value length',
    0x0e: 'unlikely error',
    0x0f: 'insufficient encryption',
    0x10: 'unsupported group type',
    0x11: 'insufficient resources',
};
const ATT_ATTRIBUTE_NOT_FOUND = 0x0a;

/** How long a connect may take if the command does not say it */
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
/** The longest connect timeout ioBroker.ble-gateway asks for */
const MAX_CONNECT_TIMEOUT_MS = 60000;
/** A connect is not started with less time left than this */
const MIN_CONNECT_MS = 2000;

/**
 * How long to wait for the proxy. Shorter than the timeouts in ioBroker.ble-gateway, so it gets the more precise error
 * and nothing is sent to a BLE device for a command it has given up. For a connect it adds 15 s to the timeout of the
 * command, for a disconnect it waits 5 s, for everything else 8 s.
 */
export const TIMEOUTS_MS = {
    disconnect: 4000,
    getServices: 10000,
    /** A whole operation, also if it takes several requests */
    operation: 7000,
    /** Switching the notifications off at the proxy, after the BLE device was told */
    notifyOff: 2000,
} as const;
/** A value that does not fit into one packet is written in parts, each takes up to this long */
const LONG_WRITE_PART_MS = 200;

const MAC_REGEX = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const HEX_REGEX = /^(?:[0-9a-fA-F]{2})*$/;

/** A characteristic as ioBroker.ble-gateway expects it */
export interface GattCharacteristicInfo {
    /** UUID of the service, see normalizeUuid() */
    serviceUuid: string;
    /** UUID of the characteristic, see normalizeUuid() */
    uuid: string;
    /** What it can do, e.g. ["read", "notify"] */
    properties: string[];
}

/** What the bridge needs from the adapter */
export interface BleGattBridgeAdapter {
    /** Log of the adapter */
    log: Pick<ioBroker.Logger, 'debug' | 'info' | 'warn'>;
    /** Timers managed by the adapter, js-controller clears them on unload */
    setTimeout(callback: () => void, ms: number): unknown;
    /** Counterpart of setTimeout() */
    clearTimeout(timer: unknown): void;
}

/** A message as the client library emits it after mapping (lib/utils/mapMessageByType.js) */
type ApiMessage = Record<string, unknown>;

interface RawDescriptor {
    uuid?: string;
    shortUuid?: number;
    handle?: number;
}

interface RawCharacteristic extends RawDescriptor {
    properties?: number;
    descriptorsList?: RawDescriptor[];
}

interface RawService extends RawDescriptor {
    characteristicsList?: RawCharacteristic[];
}

/** A characteristic of a connected device, with the handles the native API needs */
export interface GattCharacteristic {
    /** UUID of the service, see normalizeUuid() */
    serviceUuid: string;
    /** UUID of the characteristic, see normalizeUuid() */
    uuid: string;
    /** Handle on the device */
    handle: number;
    /** Bit mask, see PROPERTY_NAMES */
    properties: number;
    /** Descriptors of the characteristic */
    descriptors: { uuid: string; handle: number }[];
}

/** A BLE device a proxy is connected or connecting to */
interface BleLink {
    /** MAC address in lowercase with colons */
    mac: string;
    /** Requests waiting for the proxy: called when the connection ends */
    pending: Set<(error: Error) => void>;
}

/** An open connection to a BLE device */
interface BleConnection extends BleLink {
    /** Number of the connection for ioBroker.ble-gateway */
    conn: number;
    /** Address of the BLE device as 48 bit number */
    address: number;
    mtu: number;
    /** Whether ioBroker.ble-gateway was told about the connection: only then it hears about its end */
    reported: boolean;
    /** The characteristics, known once the services were read */
    characteristics: GattCharacteristic[];
    /** Handles whose notifications the proxy passes on, and whether the CCCD was written for it */
    notifying: Map<number, { cccd: boolean }>;
}

/** A connection attempt of ioBroker.ble-gateway */
interface ConnectAttempt extends BleLink {
    /** Whether the connect request went to the proxy: then its answer is still to come when the attempt is given up */
    sent: boolean;
    /** Gets the connection responses for the address while the request waits, see awaitConnect() */
    onAnswer?: (message: ApiMessage) => void;
    /** Called after every report of the connection slots while the request waits */
    onSlots?: () => void;
}

/**
 * An address whose slot at the proxy is not known to be free yet. Only reports of the proxy end it, never a timeout:
 * ESPHome sends connected:false at DISCONNECT_EVT already and frees the slot only at CLOSE_EVT, after a second false.
 */
interface Release {
    done: Promise<void>;
    finish: () => void;
    /** A connected:false for the address arrived since the release began or since its last connected:true */
    sawFalse: boolean;
    /** The proxy reported the address as allocated since the release began */
    seenAllocated: boolean;
    /** When this adapter last sent a disconnect for it, undefined when the device ended the connection itself */
    disconnectSentAt?: number;
}

/** A proxy that can connect */
interface ProxyState {
    host: string;
    client: Client;
    /** Name of the device, for the log */
    name: string;
    freeSlots?: number;
    /** Open connections by address (48 bit number) */
    connections: Map<number, BleConnection>;
    /** Connection attempts whose answer has not arrived yet, by address. Aborted by the cleanup. */
    connecting: Map<number, ConnectAttempt>;
    /** Addresses whose slot is not known to be free yet; a connect to such an address waits (released()) */
    releases: Map<number, Release>;
    /** The addresses the last BluetoothConnectionsFreeResponse reported as allocated */
    allocated: Set<number>;
    /** Whether the firmware reports the allocated addresses: as many as slots are in use */
    reportsAllocated: boolean;
}

/** A "radio:command" of ioBroker.ble-gateway, not validated */
interface RadioCommand {
    radioId?: unknown;
    op?: unknown;
    req?: unknown;
    conn?: unknown;
    address?: unknown;
    connectTimeoutMs?: unknown;
    characteristic?: unknown;
    service?: unknown;
    descriptor?: unknown;
    data?: unknown;
    withoutResponse?: unknown;
    passive?: unknown;
    subscribeCharacteristic?: unknown;
    subscribeService?: unknown;
    allowed?: unknown;
}

/** The BLE device of a connect */
interface ConnectTarget {
    /** MAC address in lowercase with colons */
    mac: string;
    /** The same as 48 bit number */
    address: number;
    /** As the proxy reported it with an advertisement: 0 = public, 1 = random, 2 / 3 = resolved */
    addressType: number;
    /** How long the connect may take */
    connectMs: number;
}

/**
 * The address of a BLE device as the native API transmits it
 *
 * @param mac - MAC address in lowercase with colons
 */
function addressFromMac(mac: string): number {
    return parseInt(mac.replace(/:/g, ''), 16);
}

/**
 * The canonical UUID of a service, characteristic or descriptor of a GetServices answer
 *
 * @param entry - The entry, with uuid or shortUuid
 */
export function canonicalUuid(entry: RawDescriptor): string {
    if (entry.uuid) {
        return entry.uuid.toLowerCase();
    }
    return `${(entry.shortUuid ?? 0).toString(16).padStart(8, '0')}${BASE_UUID_SUFFIX}`;
}

/**
 * A UUID in the form ioBroker.ble-gateway uses to compare them: lowercase without dashes, 16 bit UUIDs with 4 digits.
 * Same as normalizeUuid() there.
 *
 * @param uuid - The UUID in any notation
 */
export function normalizeUuid(uuid: unknown): string {
    const hex = typeof uuid === 'string' ? uuid.toLowerCase().replace(/[^0-9a-f]/g, '') : '';
    if (hex.length === 32 && hex.startsWith('0000') && hex.endsWith(BASE_UUID_SUFFIX.replace(/-/g, ''))) {
        return hex.slice(4, 8);
    }
    return hex.length > 0 && hex.length < 4 ? hex.padStart(4, '0') : hex;
}

/**
 * The characteristics of a GetServices answer
 *
 * @param services - servicesList of the answers
 */
export function toCharacteristics(services: RawService[]): GattCharacteristic[] {
    return services.flatMap(service =>
        (service.characteristicsList ?? []).map(characteristic => ({
            serviceUuid: normalizeUuid(canonicalUuid(service)),
            uuid: normalizeUuid(canonicalUuid(characteristic)),
            handle: characteristic.handle ?? 0,
            properties: characteristic.properties ?? 0,
            descriptors: (characteristic.descriptorsList ?? []).map(descriptor => ({
                uuid: normalizeUuid(canonicalUuid(descriptor)),
                handle: descriptor.handle ?? 0,
            })),
        })),
    );
}

/**
 * A characteristic in the form ioBroker.ble-gateway expects
 *
 * @param characteristic - The characteristic
 */
export function toCharacteristicInfo(characteristic: GattCharacteristic): GattCharacteristicInfo {
    const { serviceUuid, uuid, properties } = characteristic;
    return {
        serviceUuid,
        uuid,
        properties: PROPERTY_NAMES.filter(([bit]) => (properties & bit) !== 0).map(([, name]) => name),
    };
}

/**
 * Text of an error a proxy reports. Adapters recognize "ATT error 0x0a (attribute not found)".
 *
 * @param code - The error code
 * @param where - UUID of the characteristic or descriptor
 */
export function gattErrorText(code: number, where: string): string {
    const name = ATT_ERROR_NAMES[code];
    if (name) {
        return `ATT error 0x${code.toString(16).padStart(2, '0')} (${name}) on ${where}`;
    }
    // Codes of the Bluetooth stack of the ESP32 or of the BLE device
    return `The Bluetooth proxy reported error ${Number.isFinite(code) ? code : 'unknown'} on ${where}`;
}

/**
 * Carries out the commands of ioBroker.ble-gateway for connections to BLE devices with the Bluetooth proxies that can
 * connect
 */
export class BleGattBridge {
    private readonly adapter: BleGattBridgeAdapter;
    private readonly forwarder: BleForwarder;
    /** Proxies that can connect, by host */
    private readonly proxies = new Map<string, ProxyState>();
    /** Clients the listeners are registered on */
    private readonly listening = new WeakSet<Client>();
    /** Number of the last connection. Does not start at 1, so a number of an earlier run of the adapter means nothing */
    private lastConn: number;

    /**
     * @param adapter - The adapter instance
     * @param forwarder - The forwarder of advertisements, it registers the proxies and knows ioBroker.ble-gateway
     * @param now - Current time in ms, replaced in tests
     */
    public constructor(
        adapter: BleGattBridgeAdapter,
        forwarder: BleForwarder,
        private readonly now: () => number = () => Date.now(),
    ) {
        this.adapter = adapter;
        this.forwarder = forwarder;
        this.lastConn = now();
        // The connections belong to the registration of the proxy
        forwarder.onRegistrationLost = host => {
            const proxy = this.proxies.get(host);
            if (proxy) {
                this.closeAll(proxy);
            }
        };
    }

    /**
     * To be called every time the connection to a device is initialized, after BleForwarder.initialized()
     *
     * @param host - IP address of the device
     * @param deviceInfo - Device information the device reported
     */
    public initialized(host: string, deviceInfo: DeviceInfoResponse | null | undefined): void {
        const previous = this.proxies.get(host);
        if (previous) {
            // The proxy was initialized again: its connections and attempts are gone with the old API connection
            this.proxies.delete(host);
            this.dropProxy(previous, `The Bluetooth proxy ${previous.name} was initialized again`);
        }
        if (((deviceInfo?.bluetoothProxyFeatureFlags ?? 0) & FEATURE_ACTIVE_CONNECTIONS) === 0) {
            return;
        }
        const radio = this.forwarder.listRadios().find(r => r.host === host);
        if (!radio) {
            return;
        }

        const proxy: ProxyState = {
            host,
            client: radio.client,
            name: radio.name,
            connections: new Map(),
            connecting: new Map(),
            releases: new Map(),
            allocated: new Set(),
            reportsAllocated: false,
        };
        this.proxies.set(host, proxy);
        this.listen(radio.client, host);
        // With the answer the proxy is registered as able to connect: it tells how many connections it holds
        this.requestSlots(proxy);
    }

    /**
     * To be called when the connection to a device is lost, before BleForwarder.disconnected()
     *
     * @param host - IP address of the device
     */
    public disconnected(host: string): void {
        const proxy = this.proxies.get(host);
        if (!proxy) {
            return;
        }
        this.proxies.delete(host);
        this.dropProxy(proxy, `The connection to the Bluetooth proxy ${proxy.name} was lost`);
    }

    /**
     * Forgets everything about a proxy whose API connection ended: the proxy closes its BLE connections itself
     *
     * @param proxy - The proxy
     * @param message - Why, for the requests that are rejected
     */
    private dropProxy(proxy: ProxyState, message: string): void {
        for (const connection of proxy.connections.values()) {
            this.reportEnded(proxy, connection, message);
            this.abortPending(connection, message);
        }
        proxy.connections.clear();
        for (const attempt of proxy.connecting.values()) {
            this.abortPending(attempt, message);
        }
        proxy.connecting.clear();
        // The proxy closes its BLE connections itself without the API connection: nothing to wait for any more
        for (const release of [...proxy.releases.values()]) {
            release.finish();
        }
        proxy.releases.clear();
    }

    /** Closes all connections. To be called before the radios are unregistered and the clients are disconnected. */
    public stop(): void {
        for (const proxy of this.proxies.values()) {
            this.closeAll(proxy);
        }
    }

    /**
     * Handles a "radio:command" of ioBroker.ble-gateway
     *
     * @param obj - The message
     */
    public async handleCommand(obj: ioBroker.Message): Promise<void> {
        if (!this.forwarder.target || obj.from !== `system.adapter.${this.forwarder.target}`) {
            this.adapter.log.warn(
                `${RADIO_COMMAND} from ${obj.from} ignored: only ${this.forwarder.target ?? 'the configured instance of ioBroker.ble-gateway'} may use the Bluetooth proxies`,
            );
            return;
        }
        const command = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as RadioCommand;
        if (command.op === 'bye') {
            this.forwarder.gatewayStopped();
            return;
        }
        if (command.op === 'gatt') {
            this.forwarder.gattAllowed(command.radioId, command.allowed === true);
            return;
        }
        const radio = this.forwarder.findRadio(command.radioId);
        if (!radio?.token || typeof command.req !== 'number') {
            this.adapter.log.debug(`${RADIO_COMMAND} ignored: ${JSON.stringify(command)}`);
            return;
        }

        const proxy = this.proxies.get(radio.host);
        let result: Record<string, unknown>;
        let connected: BleConnection | undefined;
        try {
            if (!proxy || proxy.client !== radio.client) {
                throw new Error(`The Bluetooth proxy ${radio.name} cannot connect to BLE devices`);
            }
            if (command.op === 'connect') {
                connected = await this.connect(proxy, command);
                result = {
                    ok: true,
                    conn: connected.conn,
                    mtu: connected.mtu,
                    characteristics: connected.characteristics.map(toCharacteristicInfo),
                };
            } else {
                result = { ok: true, ...(await this.execute(proxy, command)) };
            }
        } catch (error) {
            result = { error: error instanceof Error ? error.message : String(error) };
        }
        this.answer(radio, { req: command.req, ...result }, proxy, connected);
    }

    /**
     * Sends the result of a command
     *
     * @param radio - The proxy as it was registered when the command came
     * @param result - The result
     * @param proxy - The proxy
     * @param connected - The connection a connect made
     */
    private answer(
        radio: ConnectedRadio,
        result: Record<string, unknown>,
        proxy: ProxyState | undefined,
        connected: BleConnection | undefined,
    ): void {
        /** Closes the connection nobody knows */
        const drop = (): void => {
            if (proxy && connected && proxy.connections.get(connected.address) === connected) {
                this.adapter.log.debug(`Nobody waits for the connection to ${connected.mac} any more, closing it`);
                this.close(proxy, connected);
            }
        };
        // The number of a request means nothing to another registration
        const registered = this.forwarder.findRadio(radio.id)?.token === radio.token;
        if (!connected) {
            if (registered) {
                this.forwarder.send(radio.host, RADIO_RESULT, result);
            }
            return;
        }
        connected.reported = true;
        const sent =
            registered &&
            this.forwarder.send(radio.host, RADIO_RESULT, result, response => {
                // STALE: the request was given up meanwhile. An Error: ioBroker.ble-gateway did not answer.
                if (response instanceof Error || answerCode(response) !== undefined) {
                    drop();
                }
            });
        if (!sent) {
            drop();
        }
    }

    /**
     * Closes all connections of a proxy without waiting and without reporting them, and cancels the connection
     * attempts. A cancelled attempt whose request already went to the proxy is closed as well (see giveUp()).
     *
     * @param proxy - The proxy
     */
    private closeAll(proxy: ProxyState): void {
        for (const connection of [...proxy.connections.values()]) {
            this.close(proxy, connection);
        }
        for (const [address, attempt] of proxy.connecting) {
            this.abortPending(attempt, `The connection attempt to ${attempt.mac} was cancelled`);
            this.giveUp(proxy, address, attempt);
        }
        proxy.connecting.clear();
    }

    /**
     * Closes a connection without waiting for the proxy
     *
     * @param proxy - The proxy
     * @param connection - The connection
     * @returns The release of the address
     */
    private close(proxy: ProxyState, connection: BleConnection): Release {
        proxy.connections.delete(connection.address);
        this.abortPending(connection, `The connection to ${connection.mac} was closed`);
        return this.sendDisconnect(proxy, connection.address, true);
    }

    /**
     * Gives up a connection attempt. If its request went to the proxy, the proxy may still complete the connection: a
     * disconnect is sent, and the address stays in releases until the proxy reports its slot free.
     *
     * @param proxy - The proxy
     * @param address - Address of the BLE device
     * @param attempt - The attempt
     */
    private giveUp(proxy: ProxyState, address: number, attempt: ConnectAttempt): void {
        if (attempt.sent) {
            this.sendDisconnect(proxy, address, true);
        }
    }

    /**
     * The release of an address, created if there is none
     *
     * @param proxy - The proxy
     * @param address - Address of the BLE device
     */
    private release(proxy: ProxyState, address: number): Release {
        let release = proxy.releases.get(address);
        if (!release) {
            let resolve!: () => void;
            const entry: Release = {
                done: new Promise<void>(r => (resolve = r)),
                finish: () => {
                    if (proxy.releases.get(address) === entry) {
                        proxy.releases.delete(address);
                    }
                    resolve();
                },
                sawFalse: false,
                seenAllocated: proxy.allocated.has(address),
            };
            proxy.releases.set(address, entry);
            release = entry;
        }
        return release;
    }

    /**
     * Sends the request to disconnect; the address is released once the proxy reports its slot free. A disconnect is
     * sent once per release: every request brings its own connected:false and slot report (also for an address
     * without connection), and a late pair could arrive in the middle of the next connect. Only force sends it again,
     * when something happened after the first one (a connection completed after it), so its answers come later.
     *
     * @param proxy - The proxy
     * @param address - Address of the BLE device
     * @param force - Send it even if one was sent already
     * @returns The release of the address
     */
    private sendDisconnect(proxy: ProxyState, address: number, force = false): Release {
        const release = this.release(proxy, address);
        if (!force && release.disconnectSentAt !== undefined) {
            return release;
        }
        release.disconnectSentAt = this.now();
        try {
            proxy.client.connection.sendMessage(
                new pb.BluetoothDeviceRequest([
                    address,
                    pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_DISCONNECT,
                ]),
            );
        } catch (error) {
            this.adapter.log.debug(`Could not send the disconnect to ${proxy.name}: ${String(error)}`);
        }
        return release;
    }

    /**
     * Asks the proxy for its connection slots; it answers with a BluetoothConnectionsFreeResponse
     *
     * @param proxy - The proxy
     */
    private requestSlots(proxy: ProxyState): void {
        try {
            proxy.client.connection.sendMessage(new pb.SubscribeBluetoothConnectionsFreeRequest());
        } catch (error) {
            this.adapter.log.debug(`Could not ask ${proxy.name} for its connection slots: ${String(error)}`);
        }
    }

    /**
     * Ends the releases whose slot the proxy reports free. With the list of allocated addresses: an address not in it
     * after a connected:false or after it was allocated. Without it (older firmware): the first slot report after a
     * connected:false, which ESPHome sends when it frees the slot at CLOSE_EVT.
     *
     * @param proxy - The proxy
     */
    private checkReleases(proxy: ProxyState): void {
        for (const [address, release] of [...proxy.releases]) {
            if (proxy.reportsAllocated) {
                if (proxy.allocated.has(address)) {
                    release.seenAllocated = true;
                } else if (release.sawFalse || release.seenAllocated) {
                    release.finish();
                }
            } else if (release.sawFalse) {
                release.finish();
            }
        }
    }

    /**
     * Waits for a promise, at most this long
     *
     * @param promise - What to wait for
     * @param ms - How long at most
     * @returns Whether the promise was fulfilled in time
     */
    private within(promise: Promise<unknown>, ms: number): Promise<boolean> {
        return new Promise<boolean>(resolve => {
            const timer = this.adapter.setTimeout(() => resolve(false), Math.max(0, ms));
            void promise.then(() => {
                this.adapter.clearTimeout(timer);
                resolve(true);
            });
        });
    }

    /**
     * Waits until the proxy reports the slot of an address free. With firmware that reports its slots, it asks for
     * them from time to time; a disconnect is not repeated (see sendDisconnect()).
     *
     * @param proxy - The proxy
     * @param address - Address of the BLE device
     * @param attempt - The attempt that waits, the wait ends when it is cancelled
     * @param deadline - Until when to wait
     * @returns Whether the address is released
     */
    private async released(
        proxy: ProxyState,
        address: number,
        attempt: ConnectAttempt,
        deadline: number,
    ): Promise<boolean> {
        for (;;) {
            const release = proxy.releases.get(address);
            if (!release) {
                return true;
            }
            const left = deadline - this.now();
            if (proxy.connecting.get(address) !== attempt || left <= 0) {
                return false;
            }
            if (proxy.reportsAllocated) {
                this.requestSlots(proxy);
            }
            await this.within(release.done, Math.min(left, TIMEOUTS_MS.disconnect));
        }
    }

    /**
     * Rejects the requests that wait for the proxy
     *
     * @param link - The connection or attempt that ended
     * @param message - Why
     */
    private abortPending(link: BleLink, message: string): void {
        const error = new Error(message);
        for (const abort of [...link.pending]) {
            abort(error);
        }
        link.pending.clear();
    }

    /**
     * Tells ioBroker.ble-gateway that a connection ended without being asked to
     *
     * @param proxy - The proxy
     * @param connection - The connection
     * @param reason - Why
     */
    private reportEnded(proxy: ProxyState, connection: BleConnection, reason: string): void {
        if (connection.reported) {
            this.forwarder.send(proxy.host, RADIO_DISCONNECTED, { conn: connection.conn, reason });
        }
    }

    /**
     * Registers the listeners for the messages of a proxy that are not answers to a request. Once per client.
     *
     * @param client - Client of the proxy
     * @param host - IP address of the proxy
     */
    private listen(client: Client, host: string): void {
        if (this.listening.has(client)) {
            return;
        }
        this.listening.add(client);
        const connection = client.connection;

        connection.on('message.BluetoothConnectionsFreeResponse', (message: ApiMessage) => {
            const proxy = this.proxies.get(host);
            if (!proxy || proxy.client !== client) {
                return;
            }
            const free = typeof message.free === 'number' ? message.free : undefined;
            const limit = typeof message.limit === 'number' ? message.limit : undefined;
            const allocated = (Array.isArray(message.allocatedList) ? message.allocatedList : [])
                .map(Number)
                .filter(address => address !== 0);
            if (free !== undefined && limit !== undefined && limit > free) {
                // Older firmware sends no list: then it is empty although slots are in use
                proxy.reportsAllocated = allocated.length === limit - free;
            }
            proxy.allocated = new Set(allocated);
            this.checkReleases(proxy);
            for (const attempt of [...proxy.connecting.values()]) {
                attempt.onSlots?.();
            }
            proxy.freeSlots = free;
            if (limit !== undefined) {
                this.forwarder.offerConnections(host, limit);
            }
        });

        connection.on('message.BluetoothDeviceConnectionResponse', (message: ApiMessage) => {
            const proxy = this.proxies.get(host);
            if (!proxy || proxy.client !== client) {
                return;
            }
            const address = Number(message.address);
            const attempt = proxy.connecting.get(address);
            if (attempt?.sent && attempt.onAnswer) {
                attempt.onAnswer(message);
                return;
            }
            const release = proxy.releases.get(address);
            if (message.connected === true) {
                if (!proxy.connections.has(address)) {
                    // A connection nobody waits for any more (cancelled, timed out): it must not occupy a slot
                    this.adapter.log.debug(
                        `${proxy.name} connected to ${macFromAddress(address)} after the request was given up, disconnecting`,
                    );
                    if (release) {
                        release.sawFalse = false;
                        release.seenAllocated = true;
                    }
                    this.sendDisconnect(proxy, address, true);
                }
                return;
            }
            const bleConnection = proxy.connections.get(address);
            if (bleConnection) {
                // The device or the proxy ended the connection. Its slot is freed later (CLOSE_EVT): until then a
                // connect to the address waits
                proxy.connections.delete(address);
                this.adapter.log.debug(`${proxy.name} lost the connection to ${bleConnection.mac}`);
                this.reportEnded(
                    proxy,
                    bleConnection,
                    message.error ? `disconnected (error ${Number(message.error)})` : 'disconnected',
                );
                this.abortPending(bleConnection, `The connection to ${bleConnection.mac} ended`);
                this.release(proxy, address).sawFalse = true;
            } else if (release) {
                release.sawFalse = true;
            } else {
                return;
            }
            if (proxy.reportsAllocated) {
                // Not the release yet: the slot report tells whether the slot is free
                this.requestSlots(proxy);
            }
        });

        connection.on('message.BluetoothGATTNotifyDataResponse', (message: ApiMessage) => {
            const proxy = this.proxies.get(host);
            if (!proxy || proxy.client !== client) {
                return;
            }
            const bleConnection = proxy.connections.get(Number(message.address));
            const characteristic = bleConnection?.characteristics.find(c => c.handle === message.handle);
            if (!bleConnection || !characteristic || typeof message.data !== 'string') {
                return;
            }
            this.forwarder.send(host, RADIO_NOTIFY, {
                conn: bleConnection.conn,
                service: characteristic.serviceUuid,
                characteristic: characteristic.uuid,
                data: Buffer.from(message.data, 'base64').toString('hex'),
            });
        });
    }

    /**
     * Sends a message to the proxy and waits for the answer that belongs to it. Rejects when the proxy reports an
     * error for this address (and handle), when the connection to the BLE device ends and when the time is over.
     *
     * @param proxy - The proxy
     * @param connection - The connection the request is about
     * @param message - The request
     * @param responseType - Type of the answer, e.g. "BluetoothGATTReadResponse"
     * @param timeoutMs - How long to wait
     * @param target - What the request is about: the handle, null for the whole device, and its name for errors
     * @param target.handle - The handle
     * @param target.name - The name
     */
    private request(
        proxy: ProxyState,
        connection: BleConnection,
        message: unknown,
        responseType: string,
        timeoutMs: number,
        target: { handle: number | null; name: string },
    ): Promise<ApiMessage> {
        const api = proxy.client.connection;
        const matches = (response: ApiMessage): boolean =>
            Number(response.address) === connection.address &&
            (target.handle === null || Number(response.handle) === target.handle);
        return new Promise<ApiMessage>((resolve, reject) => {
            if (timeoutMs <= 0) {
                reject(new Error(`No time left for ${target.name}`));
                return;
            }
            if (proxy.connections.get(connection.address) !== connection) {
                reject(new Error(`The connection to ${connection.mac} ended`));
                return;
            }
            const handlers: {
                response: (response: ApiMessage) => void;
                error: (response: ApiMessage) => void;
                abort: (error: Error) => void;
                timer?: unknown;
            } = {
                response: () => undefined,
                error: () => undefined,
                abort: () => undefined,
            };
            const finish = (settle: () => void): void => {
                api.off(`message.${responseType}`, handlers.response);
                api.off('message.BluetoothGATTErrorResponse', handlers.error);
                this.adapter.clearTimeout(handlers.timer);
                connection.pending.delete(handlers.abort);
                settle();
            };
            handlers.response = response => {
                if (matches(response)) {
                    finish(() => resolve(response));
                }
            };
            handlers.error = response => {
                if (matches(response)) {
                    finish(() => reject(new Error(gattErrorText(Number(response.error), target.name))));
                }
            };
            handlers.abort = error => finish(() => reject(error));

            api.on(`message.${responseType}`, handlers.response);
            api.on('message.BluetoothGATTErrorResponse', handlers.error);
            connection.pending.add(handlers.abort);
            handlers.timer = this.adapter.setTimeout(
                () =>
                    handlers.abort(
                        new Error(`The Bluetooth proxy did not answer within ${timeoutMs} ms on ${target.name}`),
                    ),
                timeoutMs,
            );
            try {
                api.sendMessage(message);
            } catch (error) {
                handlers.abort(new Error(`Could not reach the Bluetooth proxy: ${String(error)}`));
            }
        });
    }

    /**
     * Connects to a BLE device and reads its services
     *
     * @param proxy - The proxy
     * @param command - The command
     */
    private async connect(proxy: ProxyState, command: RadioCommand): Promise<BleConnection> {
        const mac = typeof command.address === 'string' ? command.address.trim().toLowerCase() : '';
        if (!MAC_REGEX.test(mac)) {
            throw new Error('"address" must be a MAC address');
        }
        const address = addressFromMac(mac);
        const addressType = this.forwarder.addressType(proxy.host, mac);
        if (addressType === undefined) {
            // The proxy refuses a connect without it, and only the advertisements tell it
            throw new Error(`${proxy.name} has not received ${mac} yet, its address type is not known`);
        }
        const connectMs = Math.min(
            typeof command.connectTimeoutMs === 'number' && command.connectTimeoutMs > 0
                ? command.connectTimeoutMs
                : DEFAULT_CONNECT_TIMEOUT_MS,
            MAX_CONNECT_TIMEOUT_MS,
        );

        const stale = proxy.connections.get(address);
        if (stale) {
            // ioBroker.ble-gateway does not know this connection any more
            this.close(proxy, stale);
        }
        const mtu = await this.openLink(proxy, { mac, address, addressType, connectMs });

        const connection: BleConnection = {
            conn: ++this.lastConn,
            mac,
            address,
            mtu,
            reported: false,
            characteristics: [],
            notifying: new Map(),
            pending: new Set(),
        };
        proxy.connections.set(address, connection);
        try {
            connection.characteristics = await this.getCharacteristics(proxy, connection);
        } catch (error) {
            if (proxy.connections.get(address) === connection) {
                this.close(proxy, connection);
            }
            throw error;
        }
        return connection;
    }

    /**
     * Makes the proxy connect to a BLE device
     *
     * @param proxy - The proxy
     * @param target - The BLE device
     * @returns The MTU of the connection
     */
    private async openLink(proxy: ProxyState, target: ConnectTarget): Promise<number> {
        const { mac, address, connectMs } = target;
        const deadline = this.now() + connectMs;
        if (proxy.connecting.has(address)) {
            throw new Error(`${proxy.name} is already connecting to ${mac}`);
        }

        const attempt: ConnectAttempt = { mac, pending: new Set(), sent: false };
        proxy.connecting.set(address, attempt);
        const cancelled = (): boolean =>
            proxy.connecting.get(address) !== attempt || this.proxies.get(proxy.host) !== proxy;
        const cancelledError = (): Error => new Error(`The connection attempt to ${mac} was cancelled`);
        let response: ApiMessage;
        try {
            // The proxy ignores a connect while the slot of the address is still in use, and a late answer about the
            // earlier connection would be taken for the answer to this one: wait until its slot is reported free
            if (proxy.releases.has(address) && !(await this.released(proxy, address, attempt, deadline))) {
                if (cancelled()) {
                    throw cancelledError();
                }
                throw new Error(
                    `${proxy.name} has not confirmed yet that the previous connection to ${mac} is released`,
                );
            }
            // Other releases only hold slots: wait for them a little, the proxy refuses the connect if none is free
            const others = [...proxy.releases]
                .filter(([other]) => other !== address)
                .map(([, release]) => release.done);
            if (others.length > 0) {
                await this.within(Promise.all(others), Math.min(TIMEOUTS_MS.disconnect, deadline - this.now()));
            }
            if (cancelled()) {
                throw cancelledError();
            }
            if (others.length === 0 && proxy.freeSlots === 0) {
                throw new Error(`${proxy.name} has no free connection slot`);
            }
            const timeoutMs = deadline - this.now();
            if (timeoutMs < Math.min(MIN_CONNECT_MS, connectMs)) {
                throw new Error(`No time left to connect to ${mac}`);
            }
            response = await this.awaitConnect(proxy, target, attempt, timeoutMs);
        } catch (error) {
            if (proxy.connecting.get(address) === attempt) {
                // Timed out or failed to send: do not leave a half open connection behind
                this.giveUp(proxy, address, attempt);
            }
            throw error;
        } finally {
            if (proxy.connecting.get(address) === attempt) {
                proxy.connecting.delete(address);
            }
        }

        if (response.connected !== true) {
            throw new Error(`${proxy.name} could not connect to ${mac} (error ${String(response.error)})`);
        }
        return typeof response.mtu === 'number' && response.mtu > 0 ? response.mtu : 23;
    }

    /**
     * Sends the connect request and waits for its answer. connected:true is the answer. With firmware that reports its
     * slots, a connected:false is the answer only in this order: a slot report with the address allocated (the proxy
     * reserves the slot when it takes the request), the false, then a report with the address free. Slot reports
     * cannot be told apart, so a false and a free report that were still queued from earlier come before the
     * allocation and do not count. Without the list, a connected:false is the answer at once.
     *
     * @param proxy - The proxy
     * @param target - The BLE device
     * @param attempt - The attempt
     * @param timeoutMs - How long to wait
     */
    private awaitConnect(
        proxy: ProxyState,
        target: ConnectTarget,
        attempt: ConnectAttempt,
        timeoutMs: number,
    ): Promise<ApiMessage> {
        return new Promise<ApiMessage>((resolve, reject) => {
            const state: {
                timer: unknown;
                failure?: ApiMessage;
                allocated: boolean;
                abort?: (error: Error) => void;
            } = {
                timer: undefined,
                allocated: false,
            };
            const finish = (settle: () => void): void => {
                this.adapter.clearTimeout(state.timer);
                if (state.abort) {
                    attempt.pending.delete(state.abort);
                }
                attempt.onAnswer = undefined;
                attempt.onSlots = undefined;
                settle();
            };
            state.abort = (error: Error): void => finish(() => reject(error));
            attempt.pending.add(state.abort);
            state.timer = this.adapter.setTimeout(
                () =>
                    finish(() =>
                        reject(
                            new Error(
                                `The Bluetooth proxy did not answer the connect to ${target.mac} within ${timeoutMs} ms`,
                            ),
                        ),
                    ),
                timeoutMs,
            );
            attempt.onAnswer = message => {
                if (message.connected === true || !proxy.reportsAllocated) {
                    finish(() => resolve(message));
                    return;
                }
                if (!state.allocated) {
                    // Before the proxy reserved the slot for this request: queued from earlier
                    this.adapter.log.debug(
                        `${proxy.name}: connected:false for ${target.mac} before the connect was taken, ignored`,
                    );
                    return;
                }
                state.failure = message;
                this.requestSlots(proxy);
            };
            attempt.onSlots = () => {
                if (proxy.allocated.has(target.address)) {
                    state.allocated = true;
                    return;
                }
                const failure = state.failure;
                if (failure) {
                    finish(() => resolve(failure));
                }
            };

            const request = new pb.BluetoothDeviceRequest([
                target.address,
                pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_CONNECT_V3_WITHOUT_CACHE,
            ]);
            request.setHasAddressType(true);
            request.setAddressType(target.addressType);
            attempt.sent = true;
            try {
                proxy.client.connection.sendMessage(request);
            } catch (error) {
                finish(() => reject(new Error(`Could not reach the Bluetooth proxy: ${String(error)}`)));
            }
        });
    }

    /**
     * Reads the services of a device just connected
     *
     * @param proxy - The proxy
     * @param connection - The connection
     */
    private async getCharacteristics(proxy: ProxyState, connection: BleConnection): Promise<GattCharacteristic[]> {
        const collected: RawService[] = [];
        const collect = (message: ApiMessage): void => {
            if (Number(message.address) === connection.address && Array.isArray(message.servicesList)) {
                collected.push(...(message.servicesList as RawService[]));
            }
        };
        proxy.client.connection.on('message.BluetoothGATTGetServicesResponse', collect);
        try {
            await this.request(
                proxy,
                connection,
                new pb.BluetoothGATTGetServicesRequest([connection.address]),
                'BluetoothGATTGetServicesDoneResponse',
                TIMEOUTS_MS.getServices,
                { handle: null, name: `the services of ${connection.mac}` },
            );
        } finally {
            proxy.client.connection.off('message.BluetoothGATTGetServicesResponse', collect);
        }
        return toCharacteristics(collected);
    }

    /**
     * Executes a command for an open connection
     *
     * @param proxy - The proxy
     * @param command - The command
     * @returns What the result contains in addition to ok
     */
    private async execute(proxy: ProxyState, command: RadioCommand): Promise<Record<string, unknown>> {
        const connection = [...proxy.connections.values()].find(c => c.conn === command.conn);
        if (command.op === 'disconnect') {
            if (connection) {
                await this.disconnect(proxy, connection);
            }
            return {};
        }
        if (!connection) {
            throw new Error(`${proxy.name} has no connection ${String(command.conn)}`);
        }
        const deadline = this.now() + TIMEOUTS_MS.operation;
        const characteristic = findCharacteristic(connection, command.characteristic, command.service);
        switch (command.op) {
            case 'read':
                return { data: await this.read(proxy, connection, characteristic, deadline) };
            case 'write': {
                const data = hexData(command.data);
                await this.write(
                    proxy,
                    connection,
                    characteristic,
                    data,
                    command.withoutResponse === true,
                    deadline + longWriteMs(connection, data),
                );
                return {};
            }
            case 'subscribe':
                await this.subscribe(proxy, connection, characteristic, command.passive === true, deadline);
                return {};
            case 'unsubscribe':
                await this.unsubscribe(proxy, connection, characteristic, deadline);
                return {};
            case 'writeAndSubscribe': {
                const data = hexData(command.data);
                await this.writeAndSubscribe(
                    proxy,
                    connection,
                    characteristic,
                    data,
                    command.withoutResponse === true,
                    findCharacteristic(connection, command.subscribeCharacteristic, command.subscribeService),
                    deadline + longWriteMs(connection, data),
                );
                return {};
            }
            case 'descriptors':
                return { descriptors: characteristic.descriptors.map(d => d.uuid) };
            case 'readDescriptor': {
                const { handle, uuid } = findDescriptor(characteristic, command.descriptor);
                const response = await this.request(
                    proxy,
                    connection,
                    new pb.BluetoothGATTReadDescriptorRequest([connection.address, handle]),
                    // ESPHome answers like for a characteristic, with the handle of the descriptor
                    'BluetoothGATTReadResponse',
                    deadline - this.now(),
                    { handle, name: uuid },
                );
                return { data: hexOf(response) };
            }
            case 'writeDescriptor':
                await this.writeDescriptor(
                    proxy,
                    connection,
                    findDescriptor(characteristic, command.descriptor),
                    hexData(command.data),
                    deadline,
                );
                return {};
            default:
                throw new Error(`Unknown operation ${String(command.op)}`);
        }
    }

    /**
     * @param proxy - The proxy
     * @param connection - The connection
     */
    private async disconnect(proxy: ProxyState, connection: BleConnection): Promise<void> {
        const release = this.close(proxy, connection);
        if (!(await this.within(release.done, TIMEOUTS_MS.disconnect))) {
            // The next connect to the address waits for the release (released())
            this.adapter.log.debug(`${proxy.name} has not released the slot of ${connection.mac} yet`);
        }
    }

    /**
     * @param proxy - The proxy
     * @param connection - The connection
     * @param characteristic - The characteristic
     * @param deadline - Until when to wait
     * @returns The value as HEX
     */
    private async read(
        proxy: ProxyState,
        connection: BleConnection,
        characteristic: GattCharacteristic,
        deadline: number,
    ): Promise<string> {
        const { handle, uuid } = characteristic;
        return hexOf(
            await this.request(
                proxy,
                connection,
                new pb.BluetoothGATTReadRequest([connection.address, handle]),
                'BluetoothGATTReadResponse',
                deadline - this.now(),
                { handle, name: uuid },
            ),
        );
    }

    /**
     * @param proxy - The proxy
     * @param connection - The connection
     * @param characteristic - The characteristic
     * @param data - The value
     * @param withoutResponse - Whether the BLE device does not confirm the write
     * @param deadline - Until when to wait
     */
    private async write(
        proxy: ProxyState,
        connection: BleConnection,
        characteristic: GattCharacteristic,
        data: Buffer,
        withoutResponse: boolean,
        deadline: number,
    ): Promise<void> {
        const { handle, uuid } = characteristic;
        const message = new pb.BluetoothGATTWriteRequest([
            connection.address,
            handle,
            !withoutResponse,
            new Uint8Array(data),
        ]);
        if (withoutResponse) {
            try {
                proxy.client.connection.sendMessage(message);
            } catch (error) {
                throw new Error(`Could not reach the Bluetooth proxy: ${String(error)}`);
            }
            return;
        }
        await this.request(proxy, connection, message, 'BluetoothGATTWriteResponse', deadline - this.now(), {
            handle,
            name: uuid,
        });
    }

    /**
     * @param proxy - The proxy
     * @param connection - The connection
     * @param descriptor - The descriptor
     * @param descriptor.uuid - Its UUID
     * @param descriptor.handle - Its handle
     * @param data - The value
     * @param deadline - Until when to wait
     */
    private async writeDescriptor(
        proxy: ProxyState,
        connection: BleConnection,
        { uuid, handle }: { uuid: string; handle: number },
        data: Buffer,
        deadline: number,
    ): Promise<void> {
        await this.request(
            proxy,
            connection,
            new pb.BluetoothGATTWriteDescriptorRequest([connection.address, handle, new Uint8Array(data)]),
            'BluetoothGATTWriteResponse',
            deadline - this.now(),
            { handle, name: uuid },
        );
    }

    /**
     * Makes the proxy pass the notifications and indications of a characteristic on, or stop that. Nothing is sent to
     * the BLE device: with the connection types in use ESPHome leaves the CCCD to the client.
     *
     * @param proxy - The proxy
     * @param connection - The connection
     * @param characteristic - The characteristic
     * @param on - Whether to pass them on
     * @param timeoutMs - How long to wait
     */
    private async setNotify(
        proxy: ProxyState,
        connection: BleConnection,
        characteristic: GattCharacteristic,
        on: boolean,
        timeoutMs: number,
    ): Promise<void> {
        const { handle, uuid } = characteristic;
        await this.request(
            proxy,
            connection,
            new pb.BluetoothGATTNotifyRequest([connection.address, handle, on]),
            'BluetoothGATTNotifyResponse',
            timeoutMs,
            { handle, name: uuid },
        );
    }

    /**
     * Ends what setNotify() started; a failure does no harm, the BLE device does not send any more
     *
     * @param proxy - The proxy
     * @param connection - The connection
     * @param characteristic - The characteristic
     * @param deadline - Until when to wait
     */
    private async notifyOff(
        proxy: ProxyState,
        connection: BleConnection,
        characteristic: GattCharacteristic,
        deadline: number,
    ): Promise<void> {
        connection.notifying.delete(characteristic.handle);
        try {
            const timeoutMs = Math.min(TIMEOUTS_MS.notifyOff, deadline - this.now());
            await this.setNotify(proxy, connection, characteristic, false, timeoutMs);
        } catch (error) {
            this.adapter.log.debug(`${proxy.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Subscribes to the notifications or indications of a characteristic
     *
     * @param proxy - The proxy
     * @param connection - The connection
     * @param characteristic - The characteristic
     * @param passive - Leave the CCCD alone: the device notifies without it or the caller writes it
     * @param deadline - Until when to wait
     * @param beforeCccd - Done once the proxy passes notifications on, before the CCCD is written
     */
    private async subscribe(
        proxy: ProxyState,
        connection: BleConnection,
        characteristic: GattCharacteristic,
        passive: boolean,
        deadline: number,
        beforeCccd?: () => Promise<void>,
    ): Promise<void> {
        const cccd = passive ? undefined : subscription(characteristic);
        const { handle } = characteristic;
        const known = connection.notifying.get(handle);
        if (!known) {
            await this.setNotify(proxy, connection, characteristic, true, deadline - this.now());
            connection.notifying.set(handle, { cccd: false });
        }
        try {
            await beforeCccd?.();
            if (cccd) {
                await this.writeDescriptor(proxy, connection, cccd.descriptor, cccd.value, deadline);
                connection.notifying.set(handle, { cccd: true });
            }
        } catch (error) {
            if (!known) {
                // Not awaited: the caller gets its answer in time
                void this.notifyOff(proxy, connection, characteristic, this.now() + TIMEOUTS_MS.notifyOff);
            }
            throw error;
        }
    }

    /**
     * @param proxy - The proxy
     * @param connection - The connection
     * @param characteristic - The characteristic
     * @param deadline - Until when to wait
     */
    private async unsubscribe(
        proxy: ProxyState,
        connection: BleConnection,
        characteristic: GattCharacteristic,
        deadline: number,
    ): Promise<void> {
        const known = connection.notifying.get(characteristic.handle);
        if (!known) {
            return;
        }
        if (known.cccd) {
            const { descriptor } = subscription(characteristic);
            await this.writeDescriptor(
                proxy,
                connection,
                descriptor,
                Buffer.from([0, 0]),
                deadline - TIMEOUTS_MS.notifyOff,
            );
        }
        await this.notifyOff(proxy, connection, characteristic, deadline);
    }

    /**
     * Writes a value and subscribes right after the BLE device confirmed it. Handshakes like the one of Matter do not
     * wait: the proxy is prepared before the write, so only the CCCD is left to write, and nothing goes over
     * the message bus in between.
     *
     * @param proxy - The proxy
     * @param connection - The connection
     * @param characteristic - The characteristic to write
     * @param data - The value
     * @param withoutResponse - Whether the BLE device does not confirm the write
     * @param source - The characteristic to subscribe to
     * @param deadline - Until when to wait
     */
    private async writeAndSubscribe(
        proxy: ProxyState,
        connection: BleConnection,
        characteristic: GattCharacteristic,
        data: Buffer,
        withoutResponse: boolean,
        source: GattCharacteristic,
        deadline: number,
    ): Promise<void> {
        await this.subscribe(proxy, connection, source, false, deadline, () =>
            this.write(proxy, connection, characteristic, data, withoutResponse, deadline),
        );
    }
}

/**
 * The characteristic a command names
 *
 * @param connection - The connection
 * @param uuid - UUID of the characteristic
 * @param service - UUID of its service, only needed if several services have such a characteristic
 */
function findCharacteristic(connection: BleConnection, uuid: unknown, service: unknown): GattCharacteristic {
    const wanted = normalizeUuid(uuid);
    const wantedService = normalizeUuid(service);
    const found = connection.characteristics.find(
        c => c.uuid === wanted && (wantedService === '' || c.serviceUuid === wantedService),
    );
    if (!found) {
        throw new Error(
            `Characteristic ${wantedService ? `${wantedService}/` : ''}${wanted} not found on ${connection.mac}`,
        );
    }
    return found;
}

/**
 * The descriptor a command names
 *
 * @param characteristic - The characteristic it belongs to
 * @param uuid - UUID of the descriptor
 */
function findDescriptor(characteristic: GattCharacteristic, uuid: unknown): { uuid: string; handle: number } {
    const wanted = normalizeUuid(uuid);
    const found = characteristic.descriptors.find(d => d.uuid === wanted);
    if (!found) {
        throw new Error(gattErrorText(ATT_ATTRIBUTE_NOT_FOUND, `${characteristic.uuid}, descriptor ${wanted}`));
    }
    return found;
}

/**
 * The CCCD of a characteristic and the value that switches its notifications on, or its indications if it has no
 * notifications
 *
 * @param characteristic - The characteristic
 */
function subscription(characteristic: GattCharacteristic): {
    descriptor: { uuid: string; handle: number };
    value: Buffer;
} {
    const { properties, uuid } = characteristic;
    if ((properties & (PROPERTY_NOTIFY | PROPERTY_INDICATE)) === 0) {
        throw new Error(`Characteristic ${uuid} has neither notifications nor indications`);
    }
    return {
        descriptor: findDescriptor(characteristic, CCCD_UUID),
        value: Buffer.from([properties & PROPERTY_NOTIFY ? 1 : 2, 0]),
    };
}

/**
 * How much longer the write of a value may take that does not fit into one packet
 *
 * @param connection - The connection
 * @param data - The value
 */
function longWriteMs(connection: BleConnection, data: Buffer): number {
    return data.length > connection.mtu - 3 ? Math.ceil(data.length / (connection.mtu - 5)) * LONG_WRITE_PART_MS : 0;
}

/**
 * @param value - Value of a command
 */
function hexData(value: unknown): Buffer {
    if (typeof value !== 'string' || !HEX_REGEX.test(value)) {
        throw new Error('"data" must be a HEX string');
    }
    return Buffer.from(value, 'hex');
}

/**
 * @param response - Answer of the proxy with a value, base64 encoded by the client library
 */
function hexOf(response: ApiMessage): string {
    return typeof response.data === 'string' ? Buffer.from(response.data, 'base64').toString('hex') : '';
}

// Exported for the tests
export { addressFromMac };
