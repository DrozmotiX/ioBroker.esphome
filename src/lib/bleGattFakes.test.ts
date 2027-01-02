/* eslint-disable jsdoc/require-jsdoc -- the fakes have the names of what they stand in for */
import type { Client, DeviceInfoResponse } from '@2colors/esphome-native-api';
import { EventEmitter } from 'node:events';
import type { BleGattBridgeAdapter } from './bleGattBridge';

// A Bluetooth proxy and an adapter for the tests of BleGattBridge and BleRadioBridge. No tests in here, the name only
// keeps the file out of the build.

// The protobuf classes and the message mapping of the client library, to build messages as the library emits them
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the library has no types for these files
export const { pb } = require('@2colors/esphome-native-api/lib/utils/messages') as {
    pb: Record<string, any>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the library has no types for these files
const { mapMessageByType } = require('@2colors/esphome-native-api/lib/utils/mapMessageByType') as {
    mapMessageByType: (type: string, obj: unknown) => Record<string, unknown>;
};

/** Flags of a proxy: passive scan, active connections, ..., raw advertisements */
export const ACTIVE_PROXY_FLAGS = 0b1111111;
/** Like above, but without active connections (bit 1) */
export const PASSIVE_PROXY_FLAGS = ACTIVE_PROXY_FLAGS & ~(1 << 1);

export function deviceInfo(name: string, bluetoothProxyFeatureFlags: number): DeviceInfoResponse {
    return { name, bluetoothProxyFeatureFlags } as DeviceInfoResponse;
}

/**
 * A message of the native API as the library emits it: built with the protobuf classes and mapped
 *
 * @param type - Name of the message type, e.g. "BluetoothGATTReadResponse"
 * @param fill - Sets the fields of the message
 * @param extra - Encoded fields appended to the message, see unpackedUint64()
 */
function apiMessage(type: string, fill: (message: any) => void, extra?: Buffer): Record<string, unknown> {
    const message = new pb[type]();
    fill(message);
    const bytes = Buffer.concat([Buffer.from(message.serializeBinary()), extra ?? Buffer.alloc(0)]);
    const parsed = pb[type].deserializeBinary(new Uint8Array(bytes));
    return mapMessageByType(type, parsed.toObject());
}

/**
 * A repeated uint64 field as ESPHome encodes it: one varint field per value, not packed. google-protobuf 4 cannot
 * read the packed form setAllocatedList() would write.
 *
 * @param field - Field number
 * @param values - The values
 */
function unpackedUint64(field: number, values: number[]): Buffer {
    const bytes: number[] = [];
    for (const value of values) {
        bytes.push(field << 3);
        let rest = value;
        while (rest >= 0x80) {
            bytes.push((rest % 0x80) | 0x80);
            rest = Math.floor(rest / 0x80);
        }
        bytes.push(rest);
    }
    return Buffer.from(bytes);
}

/** Stands in for the client of a Bluetooth proxy */
export class FakeProxyClient {
    public readonly sent: any[] = [];
    public readonly connection = Object.assign(new EventEmitter(), {
        frameHelper: new EventEmitter(),
        sendMessage: (message: unknown): void => {
            this.sent.push(message);
        },
        subscribeBluetoothAdvertisementService: (): void => {},
        unsubscribeBluetoothAdvertisementService: (): void => {},
    });

    public asClient(): Client {
        return this as unknown as Client;
    }

    /**
     * The proxy sends a message
     *
     * @param type - Name of the message type, e.g. "BluetoothGATTReadResponse"
     * @param fill - Sets the fields of the message
     * @param extra - Encoded fields appended to the message, see unpackedUint64()
     */
    public receive(type: string, fill: (message: any) => void, extra?: Buffer): void {
        this.connection.emit(`message.${type}`, apiMessage(type, fill, extra));
    }

    public connectionResponse(address: number, connected: boolean, mtu = 0, error = 0): void {
        this.receive('BluetoothDeviceConnectionResponse', m => {
            m.setAddress(address);
            m.setConnected(connected);
            m.setMtu(mtu);
            m.setError(error);
        });
    }

    /**
     * A report of the connection slots, as ESPHome sends it on every change and on request
     *
     * @param free - Free slots
     * @param limit - All slots
     * @param allocated - Addresses in use; firmware that does not report them sends an empty list
     */
    public slots(free: number, limit: number, allocated: number[] = []): void {
        this.receive(
            'BluetoothConnectionsFreeResponse',
            m => {
                m.setFree(free);
                m.setLimit(limit);
            },
            unpackedUint64(3, allocated),
        );
    }

    /**
     * The proxy frees the slot of an address (CLOSE_EVT): connected:false, then the report without it
     *
     * @param address - Address of the BLE device
     * @param allocated - The addresses still in use
     */
    public closed(address: number, allocated: number[] = []): void {
        this.connectionResponse(address, false);
        this.slots(3 - allocated.length, 3, allocated);
    }

    /** The messages sent to the proxy as "<type> <fields as JSON>" */
    public get log(): string[] {
        return this.sent.map(m => `${m.constructor.type} ${JSON.stringify(m.toObject())}`);
    }

    /**
     * The messages of one type, as objects
     *
     * @param type - Name of the message type, e.g. "BluetoothGATTReadResponse"
     */
    public sentOf(type: string): Record<string, unknown>[] {
        return this.sent.filter(m => m.constructor.type === type).map(m => m.toObject());
    }
}

export interface SentMessage {
    instance: string;
    command: string;
    message: any;
    callback?: unknown;
    options?: { timeout?: number };
}

/** Stands in for the adapter */
export class FakeAdapter implements BleGattBridgeAdapter {
    public readonly sent: SentMessage[] = [];
    public readonly timeouts = new Map<number, () => void>();
    public readonly intervals = new Map<number, { callback: () => void; ms: number }>();
    public readonly subscriptions: string[] = [];
    private nextTimer = 1;
    public readonly warnings: string[] = [];
    public readonly infos: string[] = [];
    public readonly log = {
        debug: (): void => {},
        info: (message: string): void => {
            this.infos.push(message);
        },
        warn: (message: string): void => {
            this.warnings.push(message);
        },
    };

    public sendTo(
        instance: string,
        command: string,
        message: unknown,
        callback?: unknown,
        options?: { timeout?: number },
    ): void {
        this.sent.push({ instance, command, message, callback, options });
    }

    /** The durations of the timers started, in order */
    public readonly timeoutMs: number[] = [];

    public setTimeout(callback: () => void, ms = 0): number {
        this.timeoutMs.push(ms);
        const id = this.nextTimer++;
        this.timeouts.set(id, callback);
        return id;
    }

    public clearTimeout(timer: unknown): void {
        this.timeouts.delete(timer as number);
    }

    public setInterval(callback: () => void, ms: number): number {
        const id = this.nextTimer++;
        this.intervals.set(id, { callback, ms });
        return id;
    }

    public clearInterval(timer: unknown): void {
        this.intervals.delete(timer as number);
    }

    public subscribeForeignStates(pattern: string): void {
        this.subscriptions.push(pattern);
    }

    public expireTimeouts(): void {
        for (const [id, callback] of [...this.timeouts]) {
            this.timeouts.delete(id);
            callback();
        }
    }

    /**
     * The messages sent with this command
     *
     * @param command - The command, e.g. "gateway:announce"
     */
    public sentWith(command: string): SentMessage[] {
        return this.sent.filter(m => m.command === command);
    }

    /**
     * ioBroker.ble answers the last "gateway:announce"
     *
     * @param answer - The answer of ioBroker.ble
     */
    public answerAnnounce(answer: unknown): void {
        const announce = this.sentWith('gateway:announce').at(-1);
        (announce?.callback as (response: unknown) => void)(answer);
    }
}

/** Lets pending promise callbacks run */
export const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
