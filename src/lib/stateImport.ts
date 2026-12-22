import type { Client } from '@2colors/esphome-native-api';
import { pb } from '@2colors/esphome-native-api/lib/utils/messages';

// Sends values of ioBroker states to devices that use the "homeassistant" platform of ESPHome (sensor,
// binary_sensor, text_sensor).
//
// The platform is not tied to Home Assistant: after SubscribeHomeAssistantStatesRequest the device lists the
// entity IDs (and attributes) it wants, one SubscribeHomeAssistantStateResponse each, and any API client may answer
// with HomeAssistantStateResponse, now and on every change. ESPHome only accepts entity IDs like "sensor.outside"
// (lowercase letters, digits, "_", exactly one dot), so ioBroker IDs cannot be used in the YAML. The setting
// "importedStates" maps them to ioBroker states. Without mappings nothing is requested from the devices.

/** Sent for a state without a value. Home Assistant uses the same text, sensors of ESPHome turn it into NAN. */
export const UNKNOWN_VALUE = 'unknown';

/** Event of the client library for an entity ID a device wants to have */
const REQUEST_EVENT = 'message.SubscribeHomeAssistantStateResponse';

/** The parts of the adapter instance the import needs */
export interface StateImportAdapter {
    /** Log of the adapter */
    log: Pick<ioBroker.Logger, 'debug' | 'info' | 'warn'>;
    /** Reads a state of any adapter */
    getForeignStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
    /** Reads an object of any adapter */
    getForeignObjectAsync(id: string): Promise<unknown>;
    /** Subscribes to a state of any adapter */
    subscribeForeignStatesAsync(id: string): Promise<unknown>;
}

/** A row of the setting "importedStates" */
export interface ImportedStateSetting {
    /** Entity ID as in the YAML of the device, e.g. "sensor.outside_temperature" */
    entityId?: string;
    /** Attribute as in the YAML of the device, empty when the YAML has none */
    attribute?: string;
    /** ID of the ioBroker state */
    stateId?: string;
}

/** Message of a device: it wants the value of an entity ID */
interface StateRequest {
    entityId: string;
    attribute: string;
    /** The device only wants the current value, no changes */
    once: boolean;
}

/** An entity ID a connected device wants to be kept up to date */
interface Subscription {
    entityId: string;
    attribute: string;
    stateId: string;
    /** Last value sent, undefined as long as nothing was sent */
    lastValue?: string;
}

/** A device the import knows */
interface Device {
    host: string;
    client: Client;
    /** Subscriptions of the current connection by mappingKey(), a new map with every connection */
    subscriptions: Map<string, Subscription>;
}

/**
 * Identifies an entity ID with its attribute. ESPHome converts entity IDs to lowercase, attributes stay as they are.
 *
 * @param entityId - Entity ID, e.g. "sensor.outside_temperature"
 * @param attribute - Attribute, empty for the state of the entity
 */
function mappingKey(entityId: string, attribute: string): string {
    return `${entityId.toLowerCase()}|${attribute}`;
}

/**
 * Name of an entity ID with its attribute for the log
 *
 * @param entityId - Entity ID, e.g. "climate.living"
 * @param attribute - Attribute, empty for the state of the entity
 */
function describeEntity(entityId: string, attribute: string): string {
    return attribute ? `${entityId} (attribute ${attribute})` : entityId;
}

/**
 * Converts the value of an ioBroker state to the text a device expects
 *
 * @param value - Value of the state
 * @returns "on" / "off" for booleans, as ESPHome does not understand "true" / "false"
 */
export function toDeviceValue(value: ioBroker.StateValue | undefined): string {
    if (value === null || value === undefined) {
        return UNKNOWN_VALUE;
    }
    if (typeof value === 'boolean') {
        return value ? 'on' : 'off';
    }
    return String(value);
}

/**
 * Reads the setting "importedStates"
 *
 * @param setting - Value of the setting
 * @param warn - Called with a message for every row that cannot be used
 * @returns IDs of the ioBroker states by mappingKey()
 */
export function parseImportedStates(setting: unknown, warn: (message: string) => void): Map<string, string> {
    const mappings = new Map<string, string>();
    if (!Array.isArray(setting)) {
        return mappings;
    }
    const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
    for (const row of setting as (ImportedStateSetting | null)[]) {
        const entityId = text(row?.entityId);
        const attribute = text(row?.attribute);
        const stateId = text(row?.stateId);
        if (!entityId && !stateId) {
            continue; // Row added but not filled in
        }
        if (!entityId || !stateId) {
            warn(`Values for devices: the row "${entityId || stateId}" is incomplete and ignored`);
            continue;
        }
        if (stateId.includes('*')) {
            warn(`Values for devices: "${stateId}" is not the ID of a single state, the row is ignored`);
            continue;
        }
        const key = mappingKey(entityId, attribute);
        if (mappings.has(key)) {
            warn(`Values for devices: ${describeEntity(entityId, attribute)} is listed twice, the first row is used`);
            continue;
        }
        mappings.set(key, stateId);
    }
    return mappings;
}

/**
 * Answers the requests of all devices for values of Home Assistant entities with the mapped ioBroker states
 */
export class StateImport {
    private readonly adapter: StateImportAdapter;
    /** IDs of the ioBroker states by mappingKey() */
    private readonly mappings: Map<string, string>;
    /** Devices by host (IP address) */
    private readonly devices = new Map<string, Device>();
    /** ioBroker states already subscribed. They stay subscribed: this adapter may need its own states anyway. */
    private readonly subscribedStates = new Map<string, Promise<unknown>>();
    /** Missing mappings already logged, so a reconnect does not repeat them */
    private readonly loggedUnmapped = new Set<string>();

    /**
     * @param adapter - The adapter instance
     * @param setting - Value of the setting "importedStates", nothing is sent without mappings
     */
    public constructor(adapter: StateImportAdapter, setting: unknown) {
        this.adapter = adapter;
        this.mappings = parseImportedStates(setting, message => adapter.log.warn(message));
    }

    /** Whether any state is mapped at all */
    public get enabled(): boolean {
        return this.mappings.size > 0;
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
        const device: Device = { host, client, subscriptions: new Map() };
        this.devices.set(host, device);
        client.connection.on(REQUEST_EVENT, (request: StateRequest) => {
            this.onRequest(device, request).catch(error =>
                this.adapter.log.warn(
                    `Could not send ${describeEntity(request.entityId, request.attribute)} to ${host}: ${error instanceof Error ? error.message : String(error)}`,
                ),
            );
        });
    }

    /**
     * Asks a device which values it wants. To be called every time the connection is initialized.
     *
     * @param host - IP address of the device
     */
    public initialized(host: string): void {
        const device = this.devices.get(host);
        if (!device) {
            return;
        }
        device.subscriptions = new Map();
        try {
            // Devices without the homeassistant platform ignore this message
            device.client.connection.sendMessage(new pb.SubscribeHomeAssistantStatesRequest());
        } catch (error) {
            this.adapter.log.debug(
                `Could not ask ${host} for the values it needs: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    /**
     * To be called when the connection to a device is lost, its subscriptions end with it
     *
     * @param host - IP address of the device
     */
    public disconnected(host: string): void {
        const device = this.devices.get(host);
        if (device) {
            device.subscriptions = new Map();
        }
    }

    /**
     * Forgets a device, e.g. because it was deleted
     *
     * @param host - IP address of the device
     */
    public detach(host: string): void {
        this.disconnected(host);
        this.devices.delete(host);
    }

    /**
     * Sends the changed value of a state to all devices that want it. States with ack=false are sent as well:
     * states below 0_userdata.0 are usually written by scripts without ack and never confirmed.
     *
     * @param id - ID of the changed state
     * @param state - The new state, null when it was deleted
     */
    public handleStateChange(id: string, state: ioBroker.State | null | undefined): void {
        for (const device of this.devices.values()) {
            for (const subscription of device.subscriptions.values()) {
                if (subscription.stateId === id) {
                    this.update(device, subscription, toDeviceValue(state?.val));
                }
            }
        }
    }

    /**
     * Handles the request of a device for a value
     *
     * @param device - The device that sent it
     * @param request - The entity ID it wants
     */
    private async onRequest(device: Device, request: StateRequest): Promise<void> {
        const { entityId, attribute, once } = request;
        const { subscriptions } = device;
        const key = mappingKey(entityId, attribute);
        const stateId = this.mappings.get(key);
        if (!stateId) {
            const logKey = `${device.host}|${key}`;
            if (!this.loggedUnmapped.has(logKey)) {
                this.loggedUnmapped.add(logKey);
                this.adapter.log.info(
                    `The device ${device.host} asks for ${describeEntity(entityId, attribute)}, which is not assigned to an ioBroker state in the settings ("Values for devices")`,
                );
            }
            return;
        }
        if (subscriptions.has(key)) {
            return; // Several sensors with the same entity ID, the device gives each value to all of them
        }
        const subscription: Subscription = { entityId, attribute, stateId };
        if (!once) {
            subscriptions.set(key, subscription);
            // Before reading the value, so no change in between is missed
            await this.subscribeState(stateId);
        }

        const state = await this.adapter.getForeignStateAsync(stateId);
        if (device.subscriptions !== subscriptions || subscription.lastValue !== undefined) {
            return; // Connection lost, or a change was sent while reading, which is newer
        }
        if (state) {
            this.update(device, subscription, toDeviceValue(state.val));
        } else if (!(await this.adapter.getForeignObjectAsync(stateId))) {
            this.adapter.log.warn(
                `The state ${stateId} assigned to ${describeEntity(entityId, attribute)} in the settings ("Values for devices") does not exist`,
            );
        }
    }

    /**
     * Subscribes to an ioBroker state, once for all devices
     *
     * @param id - ID of the state
     */
    private async subscribeState(id: string): Promise<void> {
        let subscribed = this.subscribedStates.get(id);
        if (!subscribed) {
            subscribed = this.adapter.subscribeForeignStatesAsync(id);
            this.subscribedStates.set(id, subscribed);
        }
        try {
            await subscribed;
        } catch (error) {
            this.subscribedStates.delete(id); // Tried again with the next request
            throw error;
        }
    }

    /**
     * Sends a value to a device, unless it already has it
     *
     * @param device - The device
     * @param subscription - The entity ID the value is for
     * @param value - The value as text
     */
    private update(device: Device, subscription: Subscription, value: string): void {
        if (subscription.lastValue === value) {
            return;
        }
        const { entityId, attribute, stateId } = subscription;
        try {
            device.client.connection.sendMessage(new pb.HomeAssistantStateResponse([entityId, value, attribute]));
        } catch (error) {
            // The connection was just lost, the device asks again after the reconnect
            this.adapter.log.debug(
                `Could not send ${stateId} to ${device.host}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return;
        }
        subscription.lastValue = value;
    }
}
