import type { Client } from '@2colors/esphome-native-api';
import { pb } from '@2colors/esphome-native-api/lib/utils/messages';

// Sends values of ioBroker states to devices that use the "homeassistant" platform of ESPHome (sensor,
// binary_sensor, text_sensor, number, switch) and lets these devices change states.
//
// The platform is not tied to Home Assistant: after SubscribeHomeAssistantStatesRequest the device lists the
// entity IDs (and attributes) it wants, one SubscribeHomeAssistantStateResponse each, and any API client may answer
// with HomeAssistantStateResponse, now and on every change. ESPHome only accepts entity IDs like "sensor.outside"
// (lowercase letters, digits, "_", exactly one dot), so ioBroker IDs cannot be used in the YAML. The setting
// "importedStates" maps them to ioBroker states. Without mappings nothing is requested from the devices.
//
// In the other direction a device sends a HomeassistantActionRequest: "number.set_value" and "homeassistant.turn_on" /
// "turn_off" for the number and switch of the platform, or what the YAML has as homeassistant.action. The action
// "iobroker.set_state" is one of this adapter, its data takes the ID of an ioBroker state as it is. A device may
// only change states with "write" set in the settings.

/** Sent for a state without a value. Home Assistant uses the same text, sensors of ESPHome turn it into NAN. */
export const UNKNOWN_VALUE = 'unknown';

/** Event of the client library for an entity ID a device wants to have */
const REQUEST_EVENT = 'message.SubscribeHomeAssistantStateResponse';

/** Event of the client library for an action or event a device sends */
const ACTION_EVENT = 'message.HomeassistantActionRequest';

/** Domain of the actions that belong to this adapter */
const OWN_ACTIONS = 'iobroker.';

/** Action to write any state released in the settings: data "id" and "value" */
const SET_STATE_ACTION = 'iobroker.set_state';

/** Actions the number and switch of the platform send, with the type of state they need and the value they set */
const ENTITY_ACTIONS: Record<string, { type: 'number' | 'boolean'; value: (data: Map<string, string>) => string }> = {
    'number.set_value': { type: 'number', value: data => data.get('value') ?? '' },
    'input_number.set_value': { type: 'number', value: data => data.get('value') ?? '' },
    'homeassistant.turn_on': { type: 'boolean', value: () => 'on' },
    'homeassistant.turn_off': { type: 'boolean', value: () => 'off' },
};

/**
 * Attributes a number asks for once, with the value for states that do not define them (the defaults of Home
 * Assistant). They have to be answered: a number starts with the range 0 to 0 and refuses every other value.
 */
const NUMBER_LIMITS: Record<string, number> = { min: 0, max: 100, step: 1 };

/** The parts of the adapter instance the import needs */
export interface StateImportAdapter {
    /** Log of the adapter */
    log: Pick<ioBroker.Logger, 'debug' | 'info' | 'warn'>;
    /** Reads a state of any adapter */
    getForeignStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
    /** Reads an object of any adapter */
    getForeignObjectAsync(id: string): Promise<ioBroker.Object | null | undefined>;
    /** Writes a state of any adapter */
    setForeignStateAsync(id: string, state: ioBroker.SettableState): Promise<unknown>;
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
    /** Whether devices may change the state. Without entity ID the row only releases it for iobroker.set_state. */
    write?: boolean;
}

/** The setting "importedStates" in the form the import uses */
export interface ImportedStates {
    /** ioBroker states by mappingKey() */
    mappings: Map<string, { stateId: string; write: boolean }>;
    /** IDs of all states devices may change */
    writable: Set<string>;
}

/** Message of a device: it wants the value of an entity ID */
interface StateRequest {
    entityId: string;
    attribute: string;
    /** The device only wants the current value, no changes */
    once: boolean;
}

/** Message of a device: it calls an action or reports an event */
interface ActionRequest {
    /** Name of the action, e.g. "number.set_value", or of the event */
    service: string;
    dataList: { key: string; value: string }[];
    isEvent: boolean;
    /** Not 0 when the device waits for the result (on_success / on_error in the YAML) */
    callId: number;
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
    /** Ends with the last action received, so actions are executed in their order */
    actions: Promise<void>;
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
 * Converts the text a device sends to the value of an ioBroker state
 *
 * @param text - Value as the device sent it
 * @param type - Type of the state (common.type), the text is used as it is for all but numbers and booleans
 * @returns The value, null if the text does not fit the type
 */
export function toStateValue(text: string, type: string | undefined): string | number | boolean | null {
    if (type === 'number') {
        const value = text.trim() ? Number(text) : NaN;
        return Number.isFinite(value) ? value : null;
    }
    if (type === 'boolean') {
        const value = text.trim().toLowerCase();
        if (['on', 'true', '1'].includes(value)) {
            return true;
        }
        return ['off', 'false', '0'].includes(value) ? false : null;
    }
    return text;
}

/**
 * Reads the setting "importedStates"
 *
 * @param setting - Value of the setting
 * @param warn - Called with a message for every row that cannot be used
 */
export function parseImportedStates(setting: unknown, warn: (message: string) => void): ImportedStates {
    const mappings: ImportedStates['mappings'] = new Map();
    const writable: ImportedStates['writable'] = new Set();
    if (!Array.isArray(setting)) {
        return { mappings, writable };
    }
    const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
    for (const row of setting as (ImportedStateSetting | null)[]) {
        const entityId = text(row?.entityId);
        const attribute = text(row?.attribute);
        const stateId = text(row?.stateId);
        const write = row?.write === true;
        if (!entityId && !stateId) {
            continue; // Row added but not filled in
        }
        if (!stateId || (!entityId && !write)) {
            warn(`Values for devices: the row "${entityId || stateId}" is incomplete and ignored`);
            continue;
        }
        if (stateId.includes('*')) {
            warn(`Values for devices: "${stateId}" is not the ID of a single state, the row is ignored`);
            continue;
        }
        if (!entityId) {
            writable.add(stateId);
            continue;
        }
        const key = mappingKey(entityId, attribute);
        if (mappings.has(key)) {
            warn(`Values for devices: ${describeEntity(entityId, attribute)} is listed twice, the first row is used`);
            continue;
        }
        mappings.set(key, { stateId, write });
        if (write) {
            writable.add(stateId);
        }
    }
    return { mappings, writable };
}

/**
 * Answers the requests of all devices for values of Home Assistant entities with the mapped ioBroker states, and
 * executes the actions they call
 */
export class StateImport {
    private readonly adapter: StateImportAdapter;
    private readonly settings: ImportedStates;
    /** Devices by host (IP address) */
    private readonly devices = new Map<string, Device>();
    /** ioBroker states already subscribed. They stay subscribed: this adapter may need its own states anyway. */
    private readonly subscribedStates = new Map<string, Promise<unknown>>();
    /** What was already logged, so neither a reconnect nor a repeated action fills the log with it */
    private readonly logged = new Set<string>();

    /**
     * @param adapter - The adapter instance
     * @param setting - Value of the setting "importedStates", nothing is sent without mappings
     */
    public constructor(adapter: StateImportAdapter, setting: unknown) {
        this.adapter = adapter;
        this.settings = parseImportedStates(setting, message => adapter.log.warn(message));
    }

    /** Whether any state is assigned at all */
    public get enabled(): boolean {
        return this.settings.mappings.size > 0 || this.settings.writable.size > 0;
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
        const device: Device = { host, client, subscriptions: new Map(), actions: Promise.resolve() };
        this.devices.set(host, device);
        client.connection.on(REQUEST_EVENT, (request: StateRequest) => {
            this.onRequest(device, request).catch(error =>
                this.adapter.log.warn(
                    `Could not send ${describeEntity(request.entityId, request.attribute)} to ${host}: ${error instanceof Error ? error.message : String(error)}`,
                ),
            );
        });
        client.connection.on(ACTION_EVENT, (request: ActionRequest) => {
            device.actions = device.actions.then(() => this.onAction(device, request));
        });
    }

    /**
     * Asks a device which values it wants, and to send its actions. To be called every time the connection is
     * initialized.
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
            // Devices that do not use the homeassistant platform ignore these messages
            device.client.connection.sendMessage(new pb.SubscribeHomeassistantServicesRequest());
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
        if (!entityId) {
            return; // Chosen later in the setup wizard of the device, it asks again then
        }
        const key = mappingKey(entityId, attribute);
        const stateId = this.settings.mappings.get(key)?.stateId;
        if (!stateId) {
            if (once && attribute in NUMBER_LIMITS) {
                await this.sendNumberLimit(device, entityId, attribute);
            } else {
                this.logOnce(
                    'info',
                    `The device ${device.host} asks for ${describeEntity(entityId, attribute)}, which is not assigned to an ioBroker state in the settings ("Values for devices")`,
                );
            }
            return;
        }
        const existing = subscriptions.get(key);
        if (existing) {
            // Several sensors with the same entity ID. The device gives each value to all of them, but one may
            // have been added after the last value was sent.
            this.resend(device, existing);
            return;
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
     * Answers the request of a number for its range or step with the values of the assigned state
     *
     * @param device - The device that asks
     * @param entityId - Entity ID of the number
     * @param attribute - "min", "max" or "step"
     */
    private async sendNumberLimit(device: Device, entityId: string, attribute: string): Promise<void> {
        const stateId = this.settings.mappings.get(mappingKey(entityId, ''))?.stateId;
        if (!stateId) {
            return; // Logged with the request for the value itself
        }
        const { subscriptions } = device;
        const common = (await this.adapter.getForeignObjectAsync(stateId))?.common as
            Record<string, unknown> | undefined;
        if (device.subscriptions !== subscriptions) {
            return; // Connection lost in the meantime
        }
        const limit = common?.[attribute];
        const value = typeof limit === 'number' ? limit : NUMBER_LIMITS[attribute];
        this.update(device, { entityId, attribute, stateId }, String(value));
    }

    /**
     * Handles an action or event a device sends
     *
     * @param device - The device that sent it
     * @param request - The action
     */
    private async onAction(device: Device, request: ActionRequest): Promise<void> {
        const { service, isEvent, callId } = request;
        const data = new Map(request.dataList.map(({ key, value }) => [key, value]));
        const entityId = data.get('entity_id') ?? '';
        const key = mappingKey(entityId, '');
        const entityAction = Object.hasOwn(ENTITY_ACTIONS, service) ? ENTITY_ACTIONS[service] : undefined;
        const mapping = entityAction && this.settings.mappings.get(key);

        if (isEvent || (!mapping && !service.startsWith(OWN_ACTIONS))) {
            // Not answered: a Home Assistant connected to the same device may execute it
            const reason =
                entityAction && !isEvent
                    ? `${entityId || 'its entity ID'} is not assigned to an ioBroker state in the settings ("Values for devices")`
                    : 'it is not supported';
            this.logOnce(
                'info',
                `The device ${device.host} sends the ${isEvent ? 'event' : 'action'} ${service}, which is ignored: ${reason}`,
            );
            return;
        }

        const failureKey = `${device.host}|${service}|${entityId || data.get('id')}`;
        let error = '';
        try {
            if (entityAction && mapping) {
                await this.writeState(mapping.stateId, mapping.write, entityAction.value(data), entityAction.type);
            } else if (service === SET_STATE_ACTION) {
                const stateId = data.get('id');
                const value = data.get('value');
                if (!stateId || value === undefined) {
                    throw new Error('the data needs "id" and "value"');
                }
                await this.writeState(stateId, this.settings.writable.has(stateId), value);
            } else {
                throw new Error(`unknown action, there is only ${SET_STATE_ACTION}`);
            }
            this.logged.delete(failureKey); // The next failure is worth a warning again
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
            this.logOnce('warn', `The action ${service} of the device ${device.host} failed: ${error}`, failureKey);
            // A number already shows the value it wanted to set
            const subscription = mapping && device.subscriptions.get(key);
            if (subscription) {
                this.resend(device, subscription);
            }
        }
        if (callId) {
            this.send(device, new pb.HomeassistantActionResponse([callId, !error, error]), `the result of ${service}`);
        }
    }

    /**
     * Writes a state for a device, as a command (ack=false)
     *
     * @param id - ID of the state
     * @param allowed - Whether the settings allow devices to change it
     * @param text - The value as the device sent it
     * @param requiredType - Type of state the action is for, any type if not given
     * @throws {Error} When the state was not written, with the reason
     */
    private async writeState(id: string, allowed: boolean, text: string, requiredType?: string): Promise<void> {
        if (!allowed) {
            throw new Error(`devices may not change ${id}, allow it in the settings ("Values for devices")`);
        }
        const object = await this.adapter.getForeignObjectAsync(id);
        if (object?.type !== 'state') {
            throw new Error(`the state ${id} does not exist`);
        }
        const { type, write } = object.common;
        if (write === false) {
            throw new Error(`the state ${id} is read-only`);
        }
        if (requiredType && type && type !== 'mixed' && type !== requiredType) {
            throw new Error(`${id} has the type ${type} instead of ${requiredType}, use an alias to convert it`);
        }
        const val = toStateValue(text, requiredType ?? type);
        if (val === null) {
            throw new Error(`"${text}" is not a valid value for ${id} (${requiredType ?? type})`);
        }
        await this.adapter.setForeignStateAsync(id, { val, ack: false });
    }

    /**
     * Logs a message with the given level the first time and with debug after that
     *
     * @param level - Log level
     * @param message - The message
     * @param key - What the message is about, the message itself if not given
     */
    private logOnce(level: 'info' | 'warn', message: string, key = message): void {
        this.adapter.log[this.logged.has(key) ? 'debug' : level](message);
        this.logged.add(key);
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
        if (this.send(device, new pb.HomeAssistantStateResponse([entityId, value, attribute]), stateId)) {
            subscription.lastValue = value;
        }
    }

    /**
     * Sends the last value of a subscription again, if there is one
     *
     * @param device - The device
     * @param subscription - The entity ID the value is for
     */
    private resend(device: Device, subscription: Subscription): void {
        const { lastValue } = subscription;
        if (lastValue !== undefined) {
            subscription.lastValue = undefined;
            this.update(device, subscription, lastValue);
        }
    }

    /**
     * Sends a message to a device
     *
     * @param device - The device
     * @param message - The message
     * @param content - What it contains, for the log
     * @returns false if the connection was just lost, the device asks for its values again after the reconnect
     */
    private send(device: Device, message: unknown, content: string): boolean {
        try {
            device.client.connection.sendMessage(message);
            return true;
        } catch (error) {
            this.adapter.log.debug(
                `Could not send ${content} to ${device.host}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return false;
        }
    }
}
