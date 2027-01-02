import { pb } from '@2colors/esphome-native-api/lib/utils/messages';
import { isBleGateway, type BleForwarder } from './bleForwarder';
import {
    BleGattBridge,
    commandFor,
    MAC_REGEX,
    type ApiMessage,
    type BleConnection,
    type BleGattBridgeAdapter,
    type GattCharacteristicInfo,
    type GattCommand,
    type GattServiceInfo,
    type ProxyState,
} from './bleGattBridge';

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
// an address and leaves the CCCD to the radio, so this file looks the handles up and writes the CCCD. Everything else
// (slots, releases, requests to the proxy) is the same as for ioBroker.ble2 and comes from BleGattBridge.

/** ioBroker.ble-gateway waits 8 s for an operation. Shorter, so it gets the more precise error. */
export const RADIO_OP_TIMEOUT_MS = 7000;
/** ioBroker.ble-gateway waits 5 s for a disconnect */
export const RADIO_DISCONNECT_TIMEOUT_MS = 4000;
/**
 * A connect gets at least this long. ioBroker.ble-gateway waits 15 s longer than its connectTimeoutMs, listing the
 * services takes up to 10 s of them.
 */
export const MIN_RADIO_CONNECT_MS = 5000;
/** How long ioBroker.ble-gateway may take to answer the result of a connect */
const RESULT_ANSWER_TIMEOUT_MS = 10000;

/** Client Characteristic Configuration Descriptor, switches notifications and indications on */
const CCCD_UUID = '00002902-0000-1000-8000-00805f9b34fb';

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

/** A characteristic an operation is for */
interface FoundCharacteristic {
    service: GattServiceInfo;
    characteristic: GattCharacteristicInfo;
}

/** An open connection an operation is for */
interface Link {
    proxy: ProxyState;
    connection: BleConnection;
    radio: NonNullable<BleConnection['radio']>;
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
    const full = hex.length === 32 ? hex : `${hex.padStart(8, '0')}00001000800000805f9b34fb`;
    return full.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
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
function toHex(data: string): string {
    return Buffer.from(data, 'base64').toString('hex');
}

/**
 * Carries out the "radio" commands of ioBroker.ble-gateway with the Bluetooth proxies that can connect
 */
export class BleRadioBridge extends BleGattBridge {
    /** Number of the connection opened last */
    private lastConn = 0;

    /**
     * Carries a command out and sends its result
     *
     * @param obj - The message
     */
    public override async handleMessage(obj: ioBroker.Message): Promise<void> {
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
            this.adapter.sendTo(target, 'radio:result', answer);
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
                    void this.close(String(gatewayId), result.conn);
                }
            },
            { timeout: RESULT_ANSWER_TIMEOUT_MS },
        );
    }

    /**
     * To be called when the connection to a device is lost, after BleForwarder.disconnected()
     *
     * @param host - IP address of the device
     */
    public override disconnected(host: string): void {
        const proxy = this.proxies.get(host);
        if (proxy && this.target) {
            // First, so the owners of its connections get another receiver when they connect again at once
            this.adapter.sendTo(this.target, 'radio:announce', { gatewayId: proxy.gatewayId, gatt: false });
        }
        super.disconnected(host);
    }

    /** Announces every proxy that forwards advertisements, with the connections it has left */
    protected override announce(): void {
        if (!this.target) {
            return;
        }
        for (const { gatewayId, host } of this.forwarder.listGateways()) {
            const proxy = this.proxies.get(host);
            this.adapter.sendTo(this.target, 'radio:announce', {
                gatewayId,
                gatt: proxy !== undefined,
                ...(proxy ? { writeAndSubscribe: true } : {}),
                ...(proxy?.slotLimit !== undefined ? { maxConnections: proxy.slotLimit } : {}),
                ...(proxy?.freeSlots !== undefined ? { freeConnections: proxy.freeSlots } : {}),
            });
        }
    }

    /**
     * Tells ioBroker.ble-gateway that a connection ended without being asked to
     *
     * @param proxy - The proxy
     * @param connection - The connection
     * @param reason - Why, as text
     */
    protected override reportEnded(proxy: ProxyState, connection: BleConnection, reason: string): void {
        // Without a number it is still being opened: then the connect fails
        if (this.target && connection.radio) {
            const { conn } = connection.radio;
            this.adapter.sendTo(this.target, 'radio:disconnected', { gatewayId: proxy.gatewayId, conn, reason });
        }
    }

    /**
     * Passes a notification or indication on to ioBroker.ble-gateway
     *
     * @param proxy - The proxy
     * @param connection - The connection
     * @param handle - Handle of the characteristic
     * @param data - The value, base64 encoded
     */
    protected override reportNotification(
        proxy: ProxyState,
        connection: BleConnection,
        handle: number,
        data: string,
    ): void {
        for (const service of connection.radio?.services ?? []) {
            const characteristic = service.characteristics.find(c => c.handle === handle);
            if (this.target && connection.radio && characteristic) {
                this.adapter.sendTo(this.target, 'radio:notify', {
                    gatewayId: proxy.gatewayId,
                    conn: connection.radio.conn,
                    service: service.uuid,
                    characteristic: characteristic.uuid,
                    data: toHex(data),
                });
                return;
            }
        }
    }

    /**
     * Carries a command out
     *
     * @param message - The command
     * @returns What the result has besides ok
     */
    private async run(message: Record<string, unknown>): Promise<Record<string, unknown>> {
        const gatewayId = String(message.gatewayId);
        if (message.op === 'connect') {
            return this.open(gatewayId, message);
        }
        if (message.op === 'disconnect') {
            await this.close(gatewayId, message.conn);
            return {};
        }

        const link = this.linkOf(gatewayId, message.conn);
        if (!link) {
            throw new Error(`${gatewayId} has no connection ${String(message.conn)}`);
        }
        const { proxy, connection } = link;
        const found = this.find(link, message.service, message.characteristic);
        const { characteristic } = found;
        const command = { ...commandFor(gatewayId, connection.mac), handle: characteristic.handle };
        switch (message.op) {
            case 'read':
                return { data: toHex((await this.read(proxy, command, connection, RADIO_OP_TIMEOUT_MS)).data) };
            case 'write':
                await this.writeValue(link, command, message, RADIO_OP_TIMEOUT_MS);
                return {};
            case 'subscribe':
                await this.switchNotifications(link, command, found, true, message.passive === true);
                return {};
            case 'unsubscribe':
                await this.switchNotifications(link, command, found, false, link.radio.passive.has(command.handle));
                return {};
            case 'writeAndSubscribe':
                await this.writeAndSubscribe(link, command, message);
                return {};
            case 'descriptors':
                return { descriptors: characteristic.descriptors.map(descriptor => descriptor.uuid) };
            case 'readDescriptor':
                return { data: await this.readDescriptor(link, { ...command, handle: descriptor(found, message) }) };
            case 'writeDescriptor': {
                const write = { ...command, handle: descriptor(found, message), data: fromHex(message.data) };
                await this.writeDescriptor(proxy, write, connection, RADIO_OP_TIMEOUT_MS);
                return {};
            }
            default:
                throw new Error(`Unknown operation "${String(message.op)}"`);
        }
    }

    /**
     * Connects to a BLE device and lists its characteristics
     *
     * @param gatewayId - ID of the proxy
     * @param message - The command
     */
    private async open(gatewayId: string, message: Record<string, unknown>): Promise<Record<string, unknown>> {
        const { address, connectTimeoutMs } = message;
        if (typeof address !== 'string' || !MAC_REGEX.test(address)) {
            throw new Error('"address" must be a MAC address in lowercase with colons');
        }
        const proxy = this.proxyOf(gatewayId);
        const addressType = this.forwarder.addressType(address);
        if (!addressType) {
            throw new Error(`No proxy received ${address} yet, so the type of its address is not known`);
        }
        const command: GattCommand = {
            ...commandFor(gatewayId, address),
            addressType: addressType === 'random' ? 1 : 0,
        };
        const timeoutMs =
            typeof connectTimeoutMs === 'number' ? Math.max(connectTimeoutMs, MIN_RADIO_CONNECT_MS) : undefined;
        const { mtu } = await this.connect(proxy, command, timeoutMs);
        const connection = proxy.connections.get(command.address);
        if (!connection) {
            throw new Error(`The connection to ${address} ended`);
        }
        let services: GattServiceInfo[];
        try {
            services = await this.getServices(proxy, command, connection);
        } catch (error) {
            if (proxy.connections.get(command.address) === connection) {
                void this.disconnect(proxy, command, connection);
            }
            throw error;
        }
        const conn = ++this.lastConn;
        connection.radio = { conn, services, passive: new Set() };
        return {
            conn,
            mtu,
            characteristics: services.flatMap(service =>
                service.characteristics.map(({ uuid, properties }) => ({
                    serviceUuid: service.uuid,
                    uuid,
                    properties: PROPERTY_NAMES.filter(([bit]) => properties & bit).map(([, name]) => name),
                })),
            ),
        };
    }

    /**
     * Closes a connection. Nothing to do if it ended already.
     *
     * @param gatewayId - ID of the proxy
     * @param conn - Number of the connection
     */
    private async close(gatewayId: string, conn: unknown): Promise<void> {
        const link = this.linkOf(gatewayId, conn);
        if (link) {
            const command = commandFor(gatewayId, link.connection.mac);
            await this.disconnect(link.proxy, command, link.connection, RADIO_DISCONNECT_TIMEOUT_MS);
        }
    }

    /**
     * @param gatewayId - ID of the proxy
     * @param conn - Number of the connection
     */
    private linkOf(gatewayId: string, conn: unknown): Link | undefined {
        const proxy = [...this.proxies.values()].find(candidate => candidate.gatewayId === gatewayId);
        for (const connection of proxy?.connections.values() ?? []) {
            if (proxy && connection.radio?.conn === conn) {
                return { proxy, connection, radio: connection.radio! };
            }
        }
        return undefined;
    }

    /**
     * @param link - The connection
     * @param service - UUID of the service, may be missing
     * @param uuid - UUID of the characteristic
     */
    private find(link: Link, service: unknown, uuid: unknown): FoundCharacteristic {
        for (const candidate of link.radio.services) {
            const characteristic = candidate.characteristics.find(c => c.uuid === expandUuid(uuid));
            if (characteristic && (!service || candidate.uuid === expandUuid(service))) {
                return { service: candidate, characteristic };
            }
        }
        throw new Error(`Characteristic ${String(uuid)} not found on ${link.connection.mac}`);
    }

    /**
     * @param link - The connection
     * @param command - The command with the handle of the characteristic
     * @param message - The command of ioBroker.ble-gateway
     * @param timeoutMs - How long to wait for the proxy
     */
    private async writeValue(
        link: Link,
        command: GattCommand,
        message: Record<string, unknown>,
        timeoutMs: number,
    ): Promise<void> {
        const write = { ...command, data: fromHex(message.data), withResponse: message.withoutResponse !== true };
        await this.write(link.proxy, write, link.connection, timeoutMs);
    }

    /**
     * Switches the notifications or indications of a characteristic on or off, at the proxy and at the device
     *
     * @param link - The connection
     * @param command - The command with the handle of the characteristic
     * @param found - The characteristic
     * @param enable - On or off
     * @param passive - Only at the proxy, for devices that notify without a CCCD
     */
    private async switchNotifications(
        link: Link,
        command: GattCommand,
        found: FoundCharacteristic,
        enable: boolean,
        passive: boolean,
    ): Promise<void> {
        const { proxy, connection, radio } = link;
        const cccd = passive ? undefined : cccdWrite(command, found, enable);
        const deadline = this.now() + RADIO_OP_TIMEOUT_MS;
        await this.subscribe(proxy, command, connection, enable, RADIO_OP_TIMEOUT_MS);
        if (cccd) {
            await this.writeDescriptor(proxy, cccd, connection, this.left(deadline));
        }
        if (enable && passive) {
            radio.passive.add(command.handle);
        } else {
            radio.passive.delete(command.handle);
        }
    }

    /**
     * Writes a value and switches the notifications of another characteristic on as soon as the device confirmed it.
     * The proxy is prepared for them before, so only the CCCD is left to write then.
     *
     * @param link - The connection
     * @param command - The command with the handle of the characteristic to write
     * @param message - The command of ioBroker.ble-gateway
     */
    private async writeAndSubscribe(link: Link, command: GattCommand, message: Record<string, unknown>): Promise<void> {
        const { proxy, connection, radio } = link;
        const source = this.find(link, message.subscribeService, message.subscribeCharacteristic);
        const subscribe = { ...command, handle: source.characteristic.handle };
        const cccd = cccdWrite(subscribe, source, true);
        const deadline = this.now() + RADIO_OP_TIMEOUT_MS;
        await this.subscribe(proxy, subscribe, connection, true, RADIO_OP_TIMEOUT_MS);
        await this.writeValue(link, command, message, this.left(deadline));
        await this.writeDescriptor(proxy, cccd, connection, this.left(deadline));
        radio.passive.delete(subscribe.handle);
    }

    /**
     * @param link - The connection
     * @param command - The command with the handle of the descriptor
     * @returns The value as hex
     */
    private async readDescriptor(link: Link, command: GattCommand): Promise<string> {
        const response = await this.request<ApiMessage>(
            link.proxy.client,
            new pb.BluetoothGATTReadDescriptorRequest([command.address, command.handle]),
            // ESPHome answers descriptors and characteristics with the same message
            'BluetoothGATTReadResponse',
            r => Number(r.address) === command.address && r.handle === command.handle,
            error => error.address === command.address && error.handle === command.handle,
            RADIO_OP_TIMEOUT_MS,
            link.connection,
        );
        return toHex(typeof response.data === 'string' ? response.data : '');
    }

    /**
     * @param deadline - Until when an operation has to be done
     * @returns The time left, at least 1 ms
     */
    private left(deadline: number): number {
        return Math.max(1, deadline - this.now());
    }
}

/**
 * The handle of a descriptor of a characteristic
 *
 * @param found - The characteristic
 * @param message - The command with the UUID of the descriptor
 */
function descriptor(found: FoundCharacteristic, message: Record<string, unknown>): number {
    const entry = found.characteristic.descriptors.find(d => d.uuid === expandUuid(message.descriptor));
    if (!entry) {
        throw new Error(`Descriptor ${String(message.descriptor)} not found on ${found.characteristic.uuid}`);
    }
    return entry.handle;
}

/**
 * The write of the CCCD that switches the notifications of a characteristic on or off. Indications only if the
 * characteristic has no notifications.
 *
 * @param command - The command
 * @param found - The characteristic
 * @param enable - On or off
 */
function cccdWrite(command: GattCommand, found: FoundCharacteristic, enable: boolean): GattCommand {
    const { properties, uuid } = found.characteristic;
    if (!(properties & (PROPERTY_NOTIFY | PROPERTY_INDICATE))) {
        throw new Error(`Characteristic ${uuid} has neither notifications nor indications`);
    }
    const on = properties & PROPERTY_NOTIFY ? 1 : 2;
    return {
        ...command,
        handle: descriptor(found, { descriptor: CCCD_UUID }),
        data: Buffer.from([enable ? on : 0, 0]),
    };
}

/**
 * The bridge that speaks the messages of the target
 *
 * @param adapter - The adapter instance
 * @param forwarder - The forwarder of advertisements, it knows the proxies and the target instance
 */
export function createBleGattBridge(adapter: BleGattBridgeAdapter, forwarder: BleForwarder): BleGattBridge {
    return isBleGateway(forwarder.target)
        ? new BleRadioBridge(adapter, forwarder)
        : new BleGattBridge(adapter, forwarder);
}
