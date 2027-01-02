import { createHash } from 'node:crypto';
import type { Client, DeviceInfoResponse } from '@2colors/esphome-native-api';

// Forwards the BLE advertisements ESPHome Bluetooth proxies receive to ioBroker.ble-gateway or ioBroker.ble2.
//
// Both accept them from other adapters with the same payload:
// sendTo('ble-gateway.0', 'radio:advertisements', { gatewayId, items }). Only the command of ioBroker.ble2 has another
// name, 'gateway:advertisements'. ioBroker.ble-gateway distributes them to adapters that decode them, e.g.
// ioBroker.ble; ioBroker.ble2 decodes them itself (BTHome, Xiaomi, ...).
// This adapter owns the API connection to the device, so it is the one that can deliver them. It passes the
// raw payload on without looking into it; everything that is Bluetooth knowledge stays in the receiving adapters.

/**
 * Whether the target is an instance of ioBroker.ble-gateway. Otherwise it is one of ioBroker.ble2.
 *
 * @param target - Instance, see bleTargetInstance()
 */
export function isBleGateway(target: string | null): boolean {
    return !!target?.startsWith('ble-gateway.');
}

/**
 * Command that takes a batch of advertisements
 *
 * @param target - Instance, see bleTargetInstance()
 */
export function advertisementsCommand(target: string): string {
    return isBleGateway(target) ? 'radio:advertisements' : 'gateway:advertisements';
}

/** The targets accept at most this many advertisements per message */
export const MAX_ADVERTISEMENTS_PER_MESSAGE = 500;

/** Bit of bluetoothProxyFeatureFlags: the device sends advertisements as raw payload (ESPHome 2023.6.0 and newer) */
const FEATURE_RAW_ADVERTISEMENTS = 1 << 5;

/** Type of the API message with a batch of raw advertisements */
const RAW_ADVERTISEMENTS_MESSAGE = 'BluetoothLERawAdvertisementsResponse';

/** So many BLE devices are remembered with their kind of address. Phones change theirs every few minutes. */
export const MAX_ADDRESS_TYPES = 2000;

/** An advertisement as the targets expect it */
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

/** Payload of the message with advertisements */
export interface GatewayAdvertisementsMessage {
    /** Identifies the proxy within this instance, see gatewayId() */
    gatewayId: string;
    /** The advertisements, an empty list only tells that the gateway is there */
    items: GatewayAdvertisement[];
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
    /** Sends a message to another instance, no answer is awaited */
    sendTo(instance: string, command: string, message: GatewayAdvertisementsMessage): unknown;
    /** Timers managed by the adapter, js-controller clears them on unload */
    setTimeout: (callback: () => void, ms: number) => unknown;
    /** Counterpart of setTimeout() */
    clearTimeout(timer: any): void;
    /** Timers managed by the adapter, js-controller clears them on unload */
    setInterval: (callback: () => void, ms: number) => unknown;
    /** Counterpart of setInterval() */
    clearInterval(timer: any): void;
}

/** Timing of the forwarder */
export interface BleForwarderOptions {
    /** Advertisements are collected for this long and then sent in one message */
    flushIntervalMs: number;
    /**
     * A gateway that received nothing for this long sends an empty batch, so the target knows it is still
     * there. The target considers a gateway offline after 60 seconds without a message. It is checked every
     * third of this time, so the longest gap is 4/3 of it (40 s), well below the 60 s.
     */
    heartbeatIntervalMs: number;
    /** Current time in ms, replaced in tests */
    now: () => number;
}

const defaultOptions: BleForwarderOptions = {
    flushIntervalMs: 250,
    heartbeatIntervalMs: 30000,
    now: () => Date.now(),
};

/**
 * The instance the advertisements are forwarded to: of ioBroker.ble-gateway, ioBroker.ble2 or ioBroker.ble, which take
 * the same message.
 *
 * @param setting - Value of the setting "bleForwardInstance", e.g. "ble-gateway.0"
 * @returns The instance, null when forwarding is disabled
 */
export function bleTargetInstance(setting: unknown): string | null {
    if (typeof setting !== 'string') {
        return null;
    }
    const instance = setting.trim().replace(/^system\.adapter\./, '');
    return /^(?:ble-gateway|ble2?)\.\d+$/.test(instance) ? instance : null;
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
 * Converts a raw advertisement of the ESPHome API into the form of the gateway interface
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
 * ID of a device as gateway. The target prefixes it with the instance: "esphome.0:proxy-og".
 * The ESPHome name is used, as that is what people know their proxies by.
 *
 * @param name - Name of the device (ESPHome node name)
 * @param fallback - Used when the device has no name, e.g. its IP address
 * @returns 1 to 64 characters of letters, digits, "_", "-" and "."
 */
export function gatewayId(name: string | null | undefined, fallback: string): string {
    const id = (name || fallback || 'esphome').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
    return id || 'esphome';
}

/** Message of the API as the frame helper of the client library emits it, before the library maps it */
interface ApiMessage {
    constructor: { type?: string };
    toObject(): unknown;
}

/** A device the forwarder knows */
interface Gateway {
    host: string;
    client: Client;
    /** ID as gateway, known once the device reported its name */
    id: string | null;
    /** Whether the device was asked to send the advertisements it receives */
    subscribed: boolean;
    /** Advertisements waiting to be sent, by BLE device and payload */
    queue: Map<string, GatewayAdvertisement>;
    flushTimer: unknown;
    /** When the last message for this gateway was sent */
    lastSent: number;
    /** Set when the device was replaced by a new connection or removed */
    detached: boolean;
}

/**
 * Collects the advertisements of all Bluetooth proxies and delivers them to the target in batches
 */
export class BleForwarder {
    private readonly adapter: BleForwarderAdapter;
    private readonly options: BleForwarderOptions;
    /** Devices by host (IP address) */
    private readonly gateways = new Map<string, Gateway>();
    private heartbeatTimer: unknown;
    /** Kind of the address of the BLE devices received, the one heard last at the end */
    private readonly addressTypes = new Map<string, 'public' | 'random'>();

    /** Instance the advertisements go to, see bleTargetInstance(); null when forwarding is disabled */
    public readonly target: string | null;

    /**
     * @param adapter - The adapter instance
     * @param target - Instance to forward to, see bleTargetInstance(); null disables forwarding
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
    }

    /** Whether advertisements are forwarded at all */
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

        const gateway: Gateway = {
            host,
            client,
            id: null,
            subscribed: false,
            queue: new Map(),
            flushTimer: undefined,
            lastSent: 0,
            detached: false,
        };
        this.gateways.set(host, gateway);

        // The client library parses raw advertisements itself and drops the payload while doing so
        // (mapRawAdvertisement in lib/utils/mapMessageByType.js). The target needs exactly that payload, so
        // the message is taken from the frame helper, which emits it as received.
        client.connection.frameHelper.on('message', (message: ApiMessage) => this.onApiMessage(gateway, message));

        if (this.heartbeatTimer === undefined) {
            // Checking only every heartbeatIntervalMs could leave almost twice that between two messages
            this.heartbeatTimer = this.adapter.setInterval(
                () => this.heartbeat(),
                Math.max(1, Math.floor(this.options.heartbeatIntervalMs / 3)),
            );
        }
    }

    /**
     * Asks a device to send the advertisements it receives, if it is a Bluetooth proxy. To be called every
     * time the connection is initialized: the subscription ends with the connection.
     *
     * @param host - IP address of the device
     * @param deviceInfo - Device information the device reported
     */
    public initialized(host: string, deviceInfo: DeviceInfoResponse | null | undefined): void {
        const gateway = this.gateways.get(host);
        if (!gateway) {
            return;
        }
        gateway.subscribed = false;

        if (!supportsRawAdvertisements(deviceInfo)) {
            if (isBluetoothProxy(deviceInfo)) {
                this.adapter.log.warn(
                    `The Bluetooth proxy ${deviceInfo?.name || host} cannot send raw advertisements, they are not forwarded to ${this.target}. Update its firmware to ESPHome 2023.6.0 or newer.`,
                );
            }
            return;
        }

        let id = gatewayId(deviceInfo?.name, host);
        const taken = (candidate: string): Gateway | undefined =>
            [...this.gateways.values()].find(other => other !== gateway && other.id === candidate);
        const clash = taken(id);
        if (clash) {
            // Two proxies with the same name would be one gateway for the target, in ioBroker.ble2 they would get each
            // other's commands. The fallback keeps its suffix when the name is cut to 64 characters, and gets a number if it is taken itself.
            const name = id;
            const unique = (suffix: string): string => `${name.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
            // At most 24 characters for the host, a longer one (e.g. a DNS name) becomes a short hash of it
            const hostId = gatewayId(host, 'host');
            const hostSuffix = `-${hostId.length <= 24 ? hostId : createHash('sha256').update(host).digest('hex').slice(0, 12)}`;
            let candidate = unique(hostSuffix);
            for (let n = 2; taken(candidate); n++) {
                candidate = unique(`${hostSuffix}-${n}`);
            }
            this.adapter.log.warn(
                `The Bluetooth proxies ${clash.host} and ${host} are both named "${name}". ${host} is forwarded as gateway "${candidate}"; give the devices unique names in ESPHome.`,
            );
            id = candidate;
        }
        gateway.id = id;
        try {
            gateway.client.connection.subscribeBluetoothAdvertisementService();
        } catch (error) {
            this.adapter.log.warn(
                `Could not subscribe to the BLE advertisements of ${gateway.id}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return;
        }
        gateway.subscribed = true;
        this.adapter.log.info(
            `Forwarding the BLE advertisements of ${gateway.id} (${host}) to ${this.target} as gateway "${gateway.id}"`,
        );
        // Tell the target right away that this gateway exists, even if no BLE device is in range
        this.send(gateway, []);
    }

    /**
     * To be called when the connection to a device is lost: what it had collected is not sent any more
     *
     * @param host - IP address of the device
     */
    public disconnected(host: string): void {
        const gateway = this.gateways.get(host);
        if (!gateway) {
            return;
        }
        gateway.subscribed = false;
        this.clearQueue(gateway);
    }

    /**
     * Forgets a device, e.g. because it was deleted
     *
     * @param host - IP address of the device
     */
    public detach(host: string): void {
        const gateway = this.gateways.get(host);
        if (!gateway) {
            return;
        }
        gateway.detached = true;
        gateway.subscribed = false;
        this.clearQueue(gateway);
        this.gateways.delete(host);
    }

    /** The devices that currently forward advertisements, with what the GATT bridge needs */
    public listGateways(): { gatewayId: string; host: string; client: Client }[] {
        const result: { gatewayId: string; host: string; client: Client }[] = [];
        for (const gateway of this.gateways.values()) {
            if (gateway.subscribed && gateway.id) {
                result.push({ gatewayId: gateway.id, host: gateway.host, client: gateway.client });
            }
        }
        return result;
    }

    /**
     * The device with this gateway ID, undefined if it is not connected
     *
     * @param gatewayId - ID of the gateway, see gatewayId()
     */
    public findGateway(gatewayId: string): { gatewayId: string; host: string; client: Client } | undefined {
        return this.listGateways().find(gateway => gateway.gatewayId === gatewayId);
    }

    /**
     * Kind of the address of a BLE device, needed to connect to it. Undefined if no proxy received the device.
     *
     * @param address - MAC address in lowercase with colons
     */
    public addressType(address: string): 'public' | 'random' | undefined {
        return this.addressTypes.get(address);
    }

    /** Stops forwarding. To be called before the clients are disconnected. */
    public stop(): void {
        if (this.heartbeatTimer !== undefined) {
            this.adapter.clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
        for (const gateway of [...this.gateways.values()]) {
            if (gateway.subscribed) {
                try {
                    gateway.client.connection.unsubscribeBluetoothAdvertisementService();
                } catch {
                    // Not connected any more, the subscription is gone with the connection
                }
            }
            this.detach(gateway.host);
        }
    }

    /**
     * Handles a message of the API of a device
     *
     * @param gateway - The device that sent it
     * @param message - The message as received
     */
    private onApiMessage(gateway: Gateway, message: ApiMessage): void {
        if (gateway.detached || !gateway.subscribed || message?.constructor?.type !== RAW_ADVERTISEMENTS_MESSAGE) {
            return;
        }
        const { advertisementsList } = message.toObject() as { advertisementsList?: RawAdvertisement[] };
        for (const advertisement of advertisementsList ?? []) {
            const item = toGatewayAdvertisement(advertisement);
            if (item) {
                // BLE devices repeat their advertisement several times a second. Within one batch the same
                // payload of the same device is sent once, with the signal strength measured last.
                gateway.queue.set(`${item.address}|${item.data}`, item);
                this.rememberAddressType(item.address, item.addressType);
            }
        }

        if (gateway.queue.size >= MAX_ADVERTISEMENTS_PER_MESSAGE) {
            this.flush(gateway);
        } else if (gateway.queue.size > 0 && gateway.flushTimer === undefined) {
            gateway.flushTimer = this.adapter.setTimeout(() => {
                gateway.flushTimer = undefined;
                this.flush(gateway);
            }, this.options.flushIntervalMs);
        }
    }

    /**
     * @param address - MAC address in lowercase with colons
     * @param addressType - Kind of the address
     */
    private rememberAddressType(address: string, addressType: GatewayAdvertisement['addressType']): void {
        if (addressType === 'unknown') {
            return;
        }
        this.addressTypes.delete(address);
        this.addressTypes.set(address, addressType);
        if (this.addressTypes.size > MAX_ADDRESS_TYPES) {
            this.addressTypes.delete(this.addressTypes.keys().next().value!);
        }
    }

    /**
     * Sends the collected advertisements of a device
     *
     * @param gateway - The device
     */
    private flush(gateway: Gateway): void {
        const items = [...gateway.queue.values()];
        this.clearQueue(gateway);
        if (gateway.detached || !gateway.subscribed) {
            return;
        }
        for (let i = 0; i < items.length; i += MAX_ADVERTISEMENTS_PER_MESSAGE) {
            this.send(gateway, items.slice(i, i + MAX_ADVERTISEMENTS_PER_MESSAGE));
        }
    }

    /**
     * Keeps gateways that currently receive nothing known to the target
     */
    private heartbeat(): void {
        const now = this.options.now();
        for (const gateway of this.gateways.values()) {
            if (gateway.subscribed && now - gateway.lastSent >= this.options.heartbeatIntervalMs) {
                this.send(gateway, []);
            }
        }
    }

    /**
     * Delivers a batch to the target. No answer is awaited: a lost batch does no harm, the BLE devices
     * send again within seconds.
     *
     * @param gateway - The device that received the advertisements
     * @param items - The advertisements, may be empty
     */
    private send(gateway: Gateway, items: GatewayAdvertisement[]): void {
        if (!this.target || !gateway.id) {
            return;
        }
        gateway.lastSent = this.options.now();
        try {
            this.adapter.sendTo(this.target, advertisementsCommand(this.target), { gatewayId: gateway.id, items });
        } catch (error) {
            this.adapter.log.debug(
                `Could not forward BLE advertisements to ${this.target}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    /**
     * Drops what a device has collected and stops its pending delivery
     *
     * @param gateway - The device
     */
    private clearQueue(gateway: Gateway): void {
        gateway.queue.clear();
        if (gateway.flushTimer !== undefined) {
            this.adapter.clearTimeout(gateway.flushTimer);
            gateway.flushTimer = undefined;
        }
    }
}
