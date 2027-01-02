import type { Client, DeviceInfoResponse } from '@2colors/esphome-native-api';
import { pb } from '@2colors/esphome-native-api/lib/utils/messages';
import { macFromAddress, type BleForwarder } from './bleForwarder';

// Connections to BLE devices through Bluetooth proxies, for ioBroker.ble-gateway.
//
// For ioBroker.ble-gateway a proxy is a "remote radio", like a tablet with its app: the same messages, only sent with
// sendTo and with a gatewayId. They are described in its README, "GATT through a receiver of another adapter":
//
//   esphome -> ble-gateway  radio:announce { gatewayId, gatt, maxConnections, freeConnections, writeAndSubscribe }
//   ble-gateway -> esphome  radio { gatewayId, op, req, ... }
//   esphome -> ble-gateway  radio:result { gatewayId, req, ok: true, ... } or { gatewayId, req, error }
//                           radio:notify { gatewayId, conn, service, characteristic, data }
//                           radio:disconnected { gatewayId, conn, reason }
//
// ioBroker.ble-gateway names characteristics by UUID and sends bytes as hex. It sends neither handles nor the type of
// an address and leaves the CCCD to the radio, so this file looks the handles up and writes the CCCD.

/** Bit of bluetoothProxyFeatureFlags: the proxy can connect to BLE devices (bluetooth_proxy: active: true) */
const FEATURE_ACTIVE_CONNECTIONS = 1 << 1;

/** 16 and 32 bit UUIDs are short forms of xxxxxxxx-0000-1000-8000-00805f9b34fb */
const BASE_UUID_SUFFIX = '-0000-1000-8000-00805f9b34fb';
/** Client Characteristic Configuration Descriptor, switches notifications and indications on */
const CCCD_UUID = `00002902${BASE_UUID_SUFFIX}`;

/** The proxies are announced again in this interval, so a restarted ioBroker.ble-gateway knows them */
export const ANNOUNCE_INTERVAL_MS = 30000;

/**
 * A connect gets at least this long. ioBroker.ble-gateway waits 15 s longer than its connectTimeoutMs, listing the
 * services takes up to 10 s of them.
 */
export const MIN_CONNECT_TIMEOUT_MS = 5000;
/** A connect is not started with less time left than this */
const MIN_CONNECT_MS = 2000;

/** How long to wait for the proxy. Shorter than ioBroker.ble-gateway waits, so it gets the more precise error. */
export const TIMEOUTS_MS = {
    /** ioBroker.ble-gateway waits 5 s */
    disconnect: 4000,
    getServices: 10000,
    /** Read, write, subscribe, ...: ioBroker.ble-gateway waits 8 s */
    operation: 7000,
} as const;
/** How long ioBroker.ble-gateway may take to answer the result of a connect */
const RESULT_ANSWER_TIMEOUT_MS = 10000;

const MAC_REGEX = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

const PROPERTY_NOTIFY = 0x10;
const PROPERTY_INDICATE = 0x20;
/** Bits of the properties of a characteristic with their names at ioBroker.ble-gateway */
const PROPERTY_NAMES: [number, string][] = [
    [0x02, 'read'],
    [0x04, 'writeWithoutResponse'],
    [0x08, 'write'],
    [PROPERTY_NOTIFY, 'notify'],
    [PROPERTY_INDICATE, 'indicate'],
];

/** A descriptor of a BLE device */
export interface GattDescriptorInfo {
    /** 128 bit, lowercase, with dashes */
    uuid: string;
    /** Handle on the device */
    handle: number;
}

/** A characteristic of a BLE device */
export interface GattCharacteristicInfo {
    /** 128 bit, lowercase, with dashes */
    uuid: string;
    /** Handle on the device */
    handle: number;
    /** Bit mask: 0x02 read, 0x04 write without response, 0x08 write, 0x10 notify, 0x20 indicate */
    properties: number;
    /** Descriptors of the characteristic */
    descriptors: GattDescriptorInfo[];
}

/** A service of a BLE device */
export interface GattServiceInfo {
    /** 128 bit, lowercase, with dashes */
    uuid: string;
    /** Handle on the device */
    handle: number;
    /** Characteristics of the service */
    characteristics: GattCharacteristicInfo[];
}

/** What the bridge needs from the adapter */
export interface BleGattBridgeAdapter {
    /** Log of the adapter */
    log: Pick<ioBroker.Logger, 'debug' | 'info' | 'warn'>;
    /** Sends a message to another instance, with a callback for the answer if one is wanted */
    sendTo(
        instance: string,
        command: string,
        message: unknown,
        callback?: ((response?: unknown) => void) | ioBroker.MessageCallbackInfo,
        options?: { timeout?: number },
    ): unknown;
    /** Timers managed by the adapter, js-controller clears them on unload */
    setTimeout: (callback: () => void, ms: number) => unknown;
    /** Counterpart of setTimeout() */
    clearTimeout(timer: unknown): void;
    /** Timers managed by the adapter, js-controller clears them on unload */
    setInterval: (callback: () => void, ms: number) => unknown;
    /** Counterpart of setInterval() */
    clearInterval(timer: unknown): void;
    /** Subscribes to states of other instances */
    subscribeForeignStates(pattern: string): unknown;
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

/** A BLE device the proxy is connected to or is connecting to */
interface BleLink {
    /** MAC address in lowercase with colons */
    mac: string;
    /** The same as 48 bit number, as the native API transmits it */
    address: number;
    /** Requests waiting for the proxy: called when the connection ends */
    pending: Set<(error: Error) => void>;
}

/** An open connection to a BLE device */
interface BleConnection extends BleLink {
    /** Number of the connection at ioBroker.ble-gateway, missing until the services are listed */
    conn?: number;
    /** The services of the device */
    services: GattServiceInfo[];
    /** Handles of the characteristics subscribed without writing the CCCD */
    passive: Set<number>;
}

/** A connection attempt */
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
    /** IP address of the proxy */
    host: string;
    /** Client of the proxy */
    client: Client;
    /** ID of the proxy as gateway */
    gatewayId: string;
    /** Connection slots that are free, as the proxy reported them last */
    freeSlots?: number;
    /** All connection slots */
    slotLimit?: number;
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

/** An open connection an operation is for */
interface Link {
    proxy: ProxyState;
    connection: BleConnection;
}

/** A characteristic an operation is for */
interface FoundCharacteristic {
    service: GattServiceInfo;
    characteristic: GattCharacteristicInfo;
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
 * The 128 bit form of a UUID of ioBroker.ble-gateway: lowercase, with dashes
 *
 * @param uuid - 4, 8 or 32 hex digits, with or without dashes
 * @returns An empty string if it is none
 */
export function expandUuid(uuid: unknown): string {
    const hex = typeof uuid === 'string' ? uuid.toLowerCase().replace(/-/g, '') : '';
    if (!/^(?:[0-9a-f]{4}|[0-9a-f]{8}|[0-9a-f]{32})$/.test(hex)) {
        return '';
    }
    return hex.length === 32
        ? hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
        : `${hex.padStart(8, '0')}${BASE_UUID_SUFFIX}`;
}

/**
 * Converts the services of a GetServices answer
 *
 * @param services - servicesList of the answers
 */
export function toServiceInfo(services: RawService[]): GattServiceInfo[] {
    return services.map(service => ({
        uuid: canonicalUuid(service),
        handle: service.handle ?? 0,
        characteristics: (service.characteristicsList ?? []).map(characteristic => ({
            uuid: canonicalUuid(characteristic),
            handle: characteristic.handle ?? 0,
            properties: characteristic.properties ?? 0,
            descriptors: (characteristic.descriptorsList ?? []).map(descriptor => ({
                uuid: canonicalUuid(descriptor),
                handle: descriptor.handle ?? 0,
            })),
        })),
    }));
}

/**
 * @param value - Bytes as hex
 */
function fromHex(value: unknown): Buffer {
    if (typeof value !== 'string' || !/^(?:[0-9a-f]{2})*$/i.test(value)) {
        throw new Error('"data" must be a hex string');
    }
    return Buffer.from(value, 'hex');
}

/**
 * @param data - Bytes base64 encoded, as the client library delivers them
 */
function toHex(data: unknown): string {
    return Buffer.from(typeof data === 'string' ? data : '', 'base64').toString('hex');
}

/**
 * The handle of a descriptor of a characteristic
 *
 * @param found - The characteristic
 * @param uuid - UUID of the descriptor
 */
function descriptorHandle(found: FoundCharacteristic, uuid: unknown): number {
    const entry = found.characteristic.descriptors.find(d => d.uuid === expandUuid(uuid));
    if (!entry) {
        throw new Error(`Descriptor ${String(uuid)} not found on ${found.characteristic.uuid}`);
    }
    return entry.handle;
}

/**
 * The write of the CCCD that switches the notifications of a characteristic on or off. Indications only if the
 * characteristic has no notifications.
 *
 * @param found - The characteristic
 * @param enable - On or off
 */
function cccdWrite(found: FoundCharacteristic, enable: boolean): { handle: number; data: Buffer } {
    const { properties, uuid } = found.characteristic;
    if (!(properties & (PROPERTY_NOTIFY | PROPERTY_INDICATE))) {
        throw new Error(`Characteristic ${uuid} has neither notifications nor indications`);
    }
    const on = properties & PROPERTY_NOTIFY ? 1 : 2;
    return { handle: descriptorHandle(found, CCCD_UUID), data: Buffer.from([enable ? on : 0, 0]) };
}

/**
 * Carries out the "radio" commands of ioBroker.ble-gateway with the Bluetooth proxies that can connect, and announces
 * them
 */
export class BleGattBridge {
    private readonly adapter: BleGattBridgeAdapter;
    private readonly forwarder: BleForwarder;
    /** Proxies that can connect, by host */
    private readonly proxies = new Map<string, ProxyState>();
    /** Clients the listeners are registered on */
    private readonly listening = new WeakSet<Client>();
    private announceTimer: unknown;
    /** Number of the connection opened last */
    private lastConn = 0;

    /**
     * @param adapter - The adapter instance
     * @param forwarder - The forwarder of advertisements, it knows the proxies and the target instance
     * @param now - Current time in ms, replaced in tests
     */
    public constructor(
        adapter: BleGattBridgeAdapter,
        forwarder: BleForwarder,
        private readonly now: () => number = () => Date.now(),
    ) {
        this.adapter = adapter;
        this.forwarder = forwarder;
        if (this.target) {
            // When ioBroker.ble-gateway stops, the connections it opened are of no use any more
            adapter.subscribeForeignStates(`system.adapter.${this.target}.alive`);
        }
    }

    /** The instance the connections are for, null when forwarding is disabled: then the bridge does nothing */
    private get target(): string | null {
        return this.forwarder.target;
    }

    /**
     * To be called every time the connection to a device is initialized, after BleForwarder.initialized()
     *
     * @param host - IP address of the device
     * @param deviceInfo - Device information the device reported
     */
    public initialized(host: string, deviceInfo: DeviceInfoResponse | null | undefined): void {
        if (!this.target) {
            return;
        }
        const previous = this.proxies.get(host);
        if (previous) {
            // The proxy was initialized again: its connections and attempts are gone with the old API connection
            this.proxies.delete(host);
            this.dropProxy(previous, `The Bluetooth proxy ${previous.gatewayId} was initialized again`);
        }
        if (((deviceInfo?.bluetoothProxyFeatureFlags ?? 0) & FEATURE_ACTIVE_CONNECTIONS) === 0) {
            return;
        }
        const gateway = this.forwarder.listGateways().find(g => g.host === host);
        if (!gateway) {
            return;
        }

        this.proxies.set(host, {
            host,
            client: gateway.client,
            gatewayId: gateway.gatewayId,
            connections: new Map(),
            connecting: new Map(),
            releases: new Map(),
            allocated: new Set(),
            reportsAllocated: false,
        });
        this.listen(gateway.client, host);
        try {
            gateway.client.connection.sendMessage(new pb.SubscribeBluetoothConnectionsFreeRequest());
        } catch (error) {
            this.adapter.log.debug(
                `Could not ask ${gateway.gatewayId} for its free connection slots: ${String(error)}`,
            );
        }
        this.adapter.log.info(`The Bluetooth proxy ${gateway.gatewayId} can connect to BLE devices for ${this.target}`);

        if (this.announceTimer === undefined) {
            this.announceTimer = this.adapter.setInterval(() => this.announce(), ANNOUNCE_INTERVAL_MS);
        }
        this.announce();
    }

    /**
     * To be called when the connection to a device is lost, after BleForwarder.disconnected()
     *
     * @param host - IP address of the device
     */
    public disconnected(host: string): void {
        const proxy = this.proxies.get(host);
        if (!proxy) {
            return;
        }
        this.proxies.delete(host);
        // First, so the owners of its connections get another receiver when they connect again at once
        this.send('radio:announce', { gatewayId: proxy.gatewayId, gatt: false });
        this.dropProxy(proxy, `The connection to the Bluetooth proxy ${proxy.gatewayId} was lost`);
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

    /**
     * Handles the state alive of ioBroker.ble-gateway. Returns true if the state belongs to the bridge.
     *
     * @param id - ID of the state
     * @param state - The state
     */
    public handleStateChange(id: string, state: ioBroker.State | null | undefined): boolean {
        if (!this.target || id !== `system.adapter.${this.target}.alive`) {
            return false;
        }
        if (state?.val === false) {
            this.adapter.log.debug(`${this.target} stopped, closing its BLE connections`);
            this.disconnectAll();
        }
        return true;
    }

    /** Stops announcing and closes all connections. To be called before the clients are disconnected. */
    public stop(): void {
        if (this.announceTimer !== undefined) {
            this.adapter.clearInterval(this.announceTimer);
            this.announceTimer = undefined;
        }
        this.disconnectAll();
    }

    /**
     * Carries a command out and sends its result
     *
     * @param obj - The message
     */
    public async handleMessage(obj: ioBroker.Message): Promise<void> {
        const target = this.target;
        if (!target || obj.command !== 'radio' || obj.from !== `system.adapter.${target}`) {
            this.adapter.log.debug(`Ignored "${obj.command}" of ${obj.from}, only ${target} may use the proxies`);
            return;
        }
        const message = (obj.message ?? {}) as Record<string, unknown>;
        const { gatewayId, req, op } = message;
        let result: Record<string, unknown>;
        try {
            result = { ok: true, ...(await this.run(message)) };
        } catch (error) {
            result = { error: error instanceof Error ? error.message : String(error) };
        }
        const answer = { gatewayId, req, ...result };
        if (op !== 'connect' || !result.ok) {
            this.send('radio:result', answer);
            return;
        }
        this.adapter.sendTo(
            target,
            'radio:result',
            answer,
            (response?: unknown) => {
                const code = (response as { code?: unknown } | null | undefined)?.code;
                if (code === 'STALE' || code === 'UNREGISTERED') {
                    // ioBroker.ble-gateway does not wait for this connection any more
                    this.adapter.log.debug(`${target} does not need connection ${String(result.conn)} any more`);
                    void this.close(this.linkOf(gatewayId, result.conn));
                }
            },
            { timeout: RESULT_ANSWER_TIMEOUT_MS },
        );
    }

    /**
     * @param command - The command
     * @param message - Its payload
     */
    private send(command: string, message: Record<string, unknown>): void {
        if (this.target) {
            this.adapter.sendTo(this.target, command, message);
        }
    }

    /** Announces every proxy that forwards advertisements, with the connections it has left */
    private announce(): void {
        for (const { gatewayId, host } of this.forwarder.listGateways()) {
            const proxy = this.proxies.get(host);
            this.send('radio:announce', {
                gatewayId,
                gatt: proxy !== undefined,
                ...(proxy ? { writeAndSubscribe: true } : {}),
                ...(proxy?.slotLimit !== undefined ? { maxConnections: proxy.slotLimit } : {}),
                ...(proxy?.freeSlots !== undefined ? { freeConnections: proxy.freeSlots } : {}),
            });
        }
    }

    /**
     * Closes all connections without waiting and without reporting them, and cancels the connection attempts. A
     * cancelled attempt whose request already went to the proxy is closed as well (see giveUp()).
     */
    private disconnectAll(): void {
        for (const proxy of this.proxies.values()) {
            for (const [address, connection] of proxy.connections) {
                this.sendDisconnect(proxy, address, true);
                this.abortPending(connection, `The connection to ${connection.mac} was closed`);
            }
            proxy.connections.clear();
            for (const [address, attempt] of proxy.connecting) {
                this.abortPending(attempt, `The connection attempt to ${attempt.mac} was cancelled`);
                this.giveUp(proxy, address, attempt);
            }
            proxy.connecting.clear();
        }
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
            this.adapter.log.debug(`Could not send the disconnect to ${proxy.gatewayId}: ${String(error)}`);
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
            this.adapter.log.debug(`Could not ask ${proxy.gatewayId} for its connection slots: ${String(error)}`);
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
     * @param connection - The connection that ended
     * @param message - Why
     */
    private abortPending(connection: BleLink, message: string): void {
        const error = new Error(message);
        for (const abort of [...connection.pending]) {
            abort(error);
        }
        connection.pending.clear();
    }

    /**
     * Tells ioBroker.ble-gateway that a connection ended without being asked to
     *
     * @param proxy - The proxy
     * @param connection - The connection
     * @param reason - Why, as text
     */
    private reportEnded(proxy: ProxyState, connection: BleConnection, reason: string): void {
        // Without a number it is still being opened: then the connect fails
        if (connection.conn !== undefined) {
            this.send('radio:disconnected', { gatewayId: proxy.gatewayId, conn: connection.conn, reason });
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
            if (free !== proxy.freeSlots || limit !== proxy.slotLimit) {
                proxy.freeSlots = free;
                proxy.slotLimit = limit;
                this.announce();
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
                        `${proxy.gatewayId} connected to ${macFromAddress(address)} after the request was given up, disconnecting`,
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
                this.adapter.log.debug(`${proxy.gatewayId} lost the connection to ${bleConnection.mac}`);
                const error = Number(message.error);
                const reason = `The connection to ${bleConnection.mac} ended${error ? ` (error ${error})` : ''}`;
                this.reportEnded(proxy, bleConnection, reason);
                this.abortPending(bleConnection, reason);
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
            for (const service of bleConnection?.services ?? []) {
                const characteristic = service.characteristics.find(c => c.handle === message.handle);
                if (characteristic) {
                    this.send('radio:notify', {
                        gatewayId: proxy.gatewayId,
                        conn: bleConnection?.conn,
                        service: service.uuid,
                        characteristic: characteristic.uuid,
                        data: toHex(message.data),
                    });
                    return;
                }
            }
        });
    }

    /**
     * Sends a message to the proxy and waits for the answer that belongs to it.
     * Rejects when the proxy reports an error for this address (and handle), when the connection to the BLE device ends
     * and when no answer comes in time.
     *
     * @param client - Client of the proxy
     * @param message - The request
     * @param responseType - Type of the answer, e.g. "BluetoothGATTReadResponse"
     * @param matches - Whether an answer of that type belongs to this request
     * @param errorMatches - Whether an error the proxy reports belongs to this request
     * @param timeoutMs - How long to wait
     * @param connection - The connection the request is about, it rejects the request when it ends
     */
    private request<T>(
        client: Client,
        message: unknown,
        responseType: string,
        matches: (response: ApiMessage) => boolean,
        errorMatches: (error: { address: number; handle: number }) => boolean,
        timeoutMs: number,
        connection: BleLink,
    ): Promise<T> {
        return new Promise<T>((resolve, reject) => {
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
                client.connection.off(`message.${responseType}`, handlers.response);
                client.connection.off('message.BluetoothGATTErrorResponse', handlers.error);
                this.adapter.clearTimeout(handlers.timer);
                connection.pending.delete(handlers.abort);
                settle();
            };
            handlers.response = response => {
                if (matches(response)) {
                    finish(() => resolve(response as T));
                }
            };
            handlers.error = response => {
                const error = { address: Number(response.address), handle: Number(response.handle) };
                if (errorMatches(error)) {
                    finish(() => reject(new Error(`The Bluetooth proxy reported error ${String(response.error)}`)));
                }
            };
            handlers.abort = error => finish(() => reject(error));

            client.connection.on(`message.${responseType}`, handlers.response);
            client.connection.on('message.BluetoothGATTErrorResponse', handlers.error);
            connection.pending.add(handlers.abort);
            handlers.timer = this.adapter.setTimeout(() => {
                finish(() => reject(new Error(`The Bluetooth proxy did not answer within ${timeoutMs} ms`)));
            }, timeoutMs);

            try {
                client.connection.sendMessage(message);
            } catch (error) {
                finish(() => reject(new Error(`Could not reach the Bluetooth proxy: ${String(error)}`)));
            }
        });
    }

    /**
     * Sends a request about a handle and waits for its answer
     *
     * @param link - The connection
     * @param handle - Handle of the characteristic or descriptor
     * @param message - The request
     * @param responseType - Type of the answer
     * @param timeoutMs - How long to wait
     */
    private ask(
        link: Link,
        handle: number,
        message: unknown,
        responseType: string,
        timeoutMs: number,
    ): Promise<ApiMessage> {
        const { proxy, connection } = link;
        return this.request(
            proxy.client,
            message,
            responseType,
            r => Number(r.address) === connection.address && r.handle === handle,
            error => error.address === connection.address && error.handle === handle,
            timeoutMs,
            connection,
        );
    }

    /**
     * The proxy with this gateway ID
     *
     * @param gatewayId - ID of the proxy
     */
    private proxyOf(gatewayId: unknown): ProxyState {
        const gateway = this.forwarder.findGateway(String(gatewayId));
        const proxy = gateway && this.proxies.get(gateway.host);
        if (!gateway || !proxy || proxy.client !== gateway.client) {
            throw new Error(`${String(gatewayId)} is not a Bluetooth proxy that can connect to BLE devices`);
        }
        return proxy;
    }

    /**
     * The open connection with this number, undefined if it ended
     *
     * @param gatewayId - ID of the proxy
     * @param conn - Number of the connection
     */
    private linkOf(gatewayId: unknown, conn: unknown): Link | undefined {
        for (const proxy of this.proxies.values()) {
            for (const connection of proxy.connections.values()) {
                if (proxy.gatewayId === gatewayId && connection.conn !== undefined && connection.conn === conn) {
                    return { proxy, connection };
                }
            }
        }
        return undefined;
    }

    /**
     * @param connection - The connection
     * @param service - UUID of the service, may be missing
     * @param uuid - UUID of the characteristic
     */
    private find(connection: BleConnection, service: unknown, uuid: unknown): FoundCharacteristic {
        for (const candidate of connection.services) {
            const characteristic = candidate.characteristics.find(c => c.uuid === expandUuid(uuid));
            if (characteristic && (!service || candidate.uuid === expandUuid(service))) {
                return { service: candidate, characteristic };
            }
        }
        throw new Error(`Characteristic ${String(uuid)} not found on ${connection.mac}`);
    }

    /**
     * Carries a command out
     *
     * @param message - The command
     * @returns What the result has besides ok
     */
    private async run(message: Record<string, unknown>): Promise<Record<string, unknown>> {
        const { op, gatewayId, conn } = message;
        if (op === 'connect') {
            return this.open(message);
        }
        const link = this.linkOf(gatewayId, conn);
        if (op === 'disconnect') {
            await this.close(link);
            return {};
        }
        if (!link) {
            throw new Error(`${String(gatewayId)} has no connection ${String(conn)}`);
        }

        const found = this.find(link.connection, message.service, message.characteristic);
        const { handle, descriptors } = found.characteristic;
        const withResponse = message.withoutResponse !== true;
        switch (op) {
            case 'read':
                return { data: await this.read(link, handle) };
            case 'write':
                await this.write(link, handle, fromHex(message.data), withResponse);
                return {};
            case 'subscribe':
                await this.switchNotifications(link, found, true, message.passive === true);
                return {};
            case 'unsubscribe':
                await this.switchNotifications(link, found, false, link.connection.passive.has(handle));
                return {};
            case 'writeAndSubscribe': {
                const source = this.find(link.connection, message.subscribeService, message.subscribeCharacteristic);
                await this.writeAndSubscribe(link, handle, fromHex(message.data), withResponse, source);
                return {};
            }
            case 'descriptors':
                return { descriptors: descriptors.map(descriptor => descriptor.uuid) };
            case 'readDescriptor':
                return { data: await this.readDescriptor(link, descriptorHandle(found, message.descriptor)) };
            case 'writeDescriptor':
                await this.writeDescriptor(link, descriptorHandle(found, message.descriptor), fromHex(message.data));
                return {};
            default:
                throw new Error(`Unknown operation "${String(op)}"`);
        }
    }

    /**
     * Connects to a BLE device and lists its characteristics
     *
     * @param message - The command
     */
    private async open(message: Record<string, unknown>): Promise<Record<string, unknown>> {
        const { address: mac, connectTimeoutMs } = message;
        if (typeof mac !== 'string' || !MAC_REGEX.test(mac)) {
            throw new Error('"address" must be a MAC address in lowercase with colons');
        }
        const proxy = this.proxyOf(message.gatewayId);
        const addressType = this.forwarder.addressType(mac);
        if (!addressType) {
            throw new Error(`No proxy received ${mac} yet, so the type of its address is not known`);
        }
        const timeoutMs = Math.max(Number(connectTimeoutMs) || 0, MIN_CONNECT_TIMEOUT_MS);
        const { connection, mtu } = await this.connect(proxy, mac, addressType === 'random' ? 1 : 0, timeoutMs);
        try {
            connection.services = await this.getServices(proxy, connection);
        } catch (error) {
            if (proxy.connections.get(connection.address) === connection) {
                void this.close({ proxy, connection });
            }
            throw error;
        }
        connection.conn = ++this.lastConn;
        return {
            conn: connection.conn,
            mtu,
            characteristics: connection.services.flatMap(service =>
                service.characteristics.map(({ uuid, properties }) => ({
                    serviceUuid: service.uuid,
                    uuid,
                    properties: PROPERTY_NAMES.filter(([bit]) => properties & bit).map(([, name]) => name),
                })),
            ),
        };
    }

    /**
     * @param proxy - The proxy
     * @param mac - MAC address of the BLE device
     * @param addressType - 0 = public, 1 = random
     * @param deadlineMs - How long it may take, waiting for the release of an earlier connection included
     */
    private async connect(
        proxy: ProxyState,
        mac: string,
        addressType: number,
        deadlineMs: number,
    ): Promise<{ connection: BleConnection; mtu: number }> {
        const address = addressFromMac(mac);
        const deadline = this.now() + deadlineMs;

        const stale = proxy.connections.get(address);
        if (stale) {
            // ioBroker.ble-gateway does not know this connection any more
            proxy.connections.delete(address);
            this.sendDisconnect(proxy, address, true);
            this.abortPending(stale, `The connection to ${stale.mac} was replaced`);
        }
        if (proxy.connecting.has(address)) {
            throw new Error(`${proxy.gatewayId} is already connecting to ${mac}`);
        }

        const attempt: ConnectAttempt = { mac, address, pending: new Set(), sent: false };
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
                    `${proxy.gatewayId} has not confirmed yet that the previous connection to ${mac} is released`,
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
                throw new Error(`${proxy.gatewayId} has no free connection slot`);
            }
            const timeoutMs = deadline - this.now();
            if (timeoutMs < MIN_CONNECT_MS) {
                throw new Error(`No time left to connect to ${mac}`);
            }
            response = await this.awaitConnect(proxy, attempt, addressType, timeoutMs);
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
            throw new Error(`${proxy.gatewayId} could not connect to ${mac} (error ${String(response.error)})`);
        }
        const connection: BleConnection = { mac, address, pending: new Set(), services: [], passive: new Set() };
        proxy.connections.set(address, connection);
        const mtu = typeof response.mtu === 'number' && response.mtu > 0 ? response.mtu : 23;
        return { connection, mtu };
    }

    /**
     * Sends the connect request and waits for its answer. connected:true is the answer. With firmware that reports its
     * slots, a connected:false is the answer only in this order: a slot report with the address allocated (the proxy
     * reserves the slot when it takes the request), the false, then a report with the address free. Slot reports
     * cannot be told apart, so a false and a free report that were still queued from earlier come before the
     * allocation and do not count. Without the list, a connected:false is the answer at once.
     *
     * @param proxy - The proxy
     * @param attempt - The attempt
     * @param addressType - 0 = public, 1 = random
     * @param timeoutMs - How long to wait
     */
    private awaitConnect(
        proxy: ProxyState,
        attempt: ConnectAttempt,
        addressType: number,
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
                                `The Bluetooth proxy did not answer the connect to ${attempt.mac} within ${timeoutMs} ms`,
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
                        `${proxy.gatewayId}: connected:false for ${attempt.mac} before the connect was taken, ignored`,
                    );
                    return;
                }
                state.failure = message;
                this.requestSlots(proxy);
            };
            attempt.onSlots = () => {
                if (proxy.allocated.has(attempt.address)) {
                    state.allocated = true;
                    return;
                }
                const failure = state.failure;
                if (failure) {
                    finish(() => resolve(failure));
                }
            };

            const request = new pb.BluetoothDeviceRequest([
                attempt.address,
                pb.BluetoothDeviceRequestType.BLUETOOTH_DEVICE_REQUEST_TYPE_CONNECT_V3_WITHOUT_CACHE,
            ]);
            request.setHasAddressType(true);
            request.setAddressType(addressType);
            attempt.sent = true;
            try {
                proxy.client.connection.sendMessage(request);
            } catch (error) {
                finish(() => reject(new Error(`Could not reach the Bluetooth proxy: ${String(error)}`)));
            }
        });
    }

    /**
     * Closes a connection
     *
     * @param link - The connection, undefined if it ended already
     */
    private async close(link: Link | undefined): Promise<void> {
        if (!link) {
            return;
        }
        const { proxy, connection } = link;
        proxy.connections.delete(connection.address);
        this.abortPending(connection, `The connection to ${connection.mac} was closed`);
        const release = this.sendDisconnect(proxy, connection.address, true);
        if (!(await this.within(release.done, TIMEOUTS_MS.disconnect))) {
            // The next connect to the address waits for the release (released())
            this.adapter.log.debug(`${proxy.gatewayId} has not released the slot of ${connection.mac} yet`);
        }
    }

    /**
     * Fetches the services of a connected device
     *
     * @param proxy - The proxy
     * @param connection - The connection
     */
    private async getServices(proxy: ProxyState, connection: BleConnection): Promise<GattServiceInfo[]> {
        const collected: RawService[] = [];
        const collect = (message: ApiMessage): void => {
            if (Number(message.address) === connection.address && Array.isArray(message.servicesList)) {
                collected.push(...(message.servicesList as RawService[]));
            }
        };
        proxy.client.connection.on('message.BluetoothGATTGetServicesResponse', collect);
        try {
            await this.request(
                proxy.client,
                new pb.BluetoothGATTGetServicesRequest([connection.address]),
                'BluetoothGATTGetServicesDoneResponse',
                r => Number(r.address) === connection.address,
                error => error.address === connection.address,
                TIMEOUTS_MS.getServices,
                connection,
            );
        } finally {
            proxy.client.connection.off('message.BluetoothGATTGetServicesResponse', collect);
        }
        return toServiceInfo(collected);
    }

    /**
     * @param link - The connection
     * @param handle - Handle of the characteristic
     * @returns The value as hex
     */
    private async read(link: Link, handle: number): Promise<string> {
        const request = new pb.BluetoothGATTReadRequest([link.connection.address, handle]);
        return toHex((await this.ask(link, handle, request, 'BluetoothGATTReadResponse', TIMEOUTS_MS.operation)).data);
    }

    /**
     * @param link - The connection
     * @param handle - Handle of the descriptor
     * @returns The value as hex
     */
    private async readDescriptor(link: Link, handle: number): Promise<string> {
        const request = new pb.BluetoothGATTReadDescriptorRequest([link.connection.address, handle]);
        // ESPHome answers descriptors and characteristics with the same messages, here and for the writes
        return toHex((await this.ask(link, handle, request, 'BluetoothGATTReadResponse', TIMEOUTS_MS.operation)).data);
    }

    /**
     * @param link - The connection
     * @param handle - Handle of the characteristic
     * @param data - The value
     * @param withResponse - Whether the device confirms the write
     * @param timeoutMs - How long to wait for the confirmation
     */
    private async write(
        link: Link,
        handle: number,
        data: Buffer,
        withResponse: boolean,
        timeoutMs: number = TIMEOUTS_MS.operation,
    ): Promise<void> {
        const { proxy, connection } = link;
        const request = new pb.BluetoothGATTWriteRequest([
            connection.address,
            handle,
            withResponse,
            new Uint8Array(data),
        ]);
        if (withResponse) {
            await this.ask(link, handle, request, 'BluetoothGATTWriteResponse', timeoutMs);
            return;
        }
        try {
            proxy.client.connection.sendMessage(request);
        } catch (error) {
            throw new Error(`Could not reach the Bluetooth proxy: ${String(error)}`);
        }
    }

    /**
     * @param link - The connection
     * @param handle - Handle of the descriptor
     * @param data - The value
     * @param timeoutMs - How long to wait for the confirmation
     */
    private async writeDescriptor(
        link: Link,
        handle: number,
        data: Buffer,
        timeoutMs: number = TIMEOUTS_MS.operation,
    ): Promise<void> {
        const request = new pb.BluetoothGATTWriteDescriptorRequest([
            link.connection.address,
            handle,
            new Uint8Array(data),
        ]);
        await this.ask(link, handle, request, 'BluetoothGATTWriteResponse', timeoutMs);
    }

    /**
     * Lets the proxy pass the notifications (or indications) of a characteristic on, or no longer
     *
     * @param link - The connection
     * @param handle - Handle of the characteristic
     * @param enable - Whether to pass them on
     */
    private async passNotifications(link: Link, handle: number, enable: boolean): Promise<void> {
        const request = new pb.BluetoothGATTNotifyRequest([link.connection.address, handle, enable]);
        await this.ask(link, handle, request, 'BluetoothGATTNotifyResponse', TIMEOUTS_MS.operation);
    }

    /**
     * Switches the notifications or indications of a characteristic on or off, at the proxy and at the device
     *
     * @param link - The connection
     * @param found - The characteristic
     * @param enable - On or off
     * @param passive - Only at the proxy, for devices that notify without a CCCD
     */
    private async switchNotifications(
        link: Link,
        found: FoundCharacteristic,
        enable: boolean,
        passive: boolean,
    ): Promise<void> {
        const { handle } = found.characteristic;
        const cccd = passive ? undefined : cccdWrite(found, enable);
        const deadline = this.now() + TIMEOUTS_MS.operation;
        await this.passNotifications(link, handle, enable);
        if (cccd) {
            await this.writeDescriptor(link, cccd.handle, cccd.data, this.left(deadline));
        }
        if (enable && passive) {
            link.connection.passive.add(handle);
        } else {
            link.connection.passive.delete(handle);
        }
    }

    /**
     * Writes a value and switches the notifications of another characteristic on as soon as the device confirmed it.
     * The proxy is prepared for them before, so only the CCCD is left to write then.
     *
     * @param link - The connection
     * @param handle - Handle of the characteristic to write
     * @param data - The value
     * @param withResponse - Whether the device confirms the write
     * @param source - The characteristic to subscribe to
     */
    private async writeAndSubscribe(
        link: Link,
        handle: number,
        data: Buffer,
        withResponse: boolean,
        source: FoundCharacteristic,
    ): Promise<void> {
        const cccd = cccdWrite(source, true);
        const deadline = this.now() + TIMEOUTS_MS.operation;
        await this.passNotifications(link, source.characteristic.handle, true);
        await this.write(link, handle, data, withResponse, this.left(deadline));
        await this.writeDescriptor(link, cccd.handle, cccd.data, this.left(deadline));
        link.connection.passive.delete(source.characteristic.handle);
    }

    /**
     * @param deadline - Until when an operation has to be done
     * @returns The time left, at least 1 ms
     */
    private left(deadline: number): number {
        return Math.max(1, deadline - this.now());
    }
}
