import type { Entity } from '@2colors/esphome-native-api';
import { Entities } from '@2colors/esphome-native-api/lib/entities';
import BaseEntity from '@2colors/esphome-native-api/lib/entities/Base';
import { pb, type PbMessage } from '@2colors/esphome-native-api/lib/utils/messages';

// Entity types the client library can decode but has no entity class for: date, time, datetime, valve, event and
// update. The classes are added to the list of the library, so its client handles them like all other entities
// (announcement, state events, reconnect). This file also knows their ioBroker states and the commands to send.

/** Entity types handled here with the message their state arrives in */
const STATE_MESSAGES: Record<string, string> = {
    Date: 'DateStateResponse',
    Time: 'TimeStateResponse',
    DateTime: 'DateTimeStateResponse',
    Valve: 'ValveStateResponse',
    Event: 'EventResponse',
    Update: 'UpdateStateResponse',
};

/** Values of UpdateCommandRequest.command */
const UPDATE_COMMAND = { install: 1, check: 2 };

/** A state of an entity, in the form stateSetCreate() of main.ts needs */
export interface ExtraEntityState {
    /** Last part of the state ID */
    id: string;
    /** Name in stateAttr.ts */
    attribute: string;
    /** Value, null when the device has not reported one */
    value: string | number | boolean | null;
    /** Type, needed as the states are created before the first value is known */
    type: ioBroker.CommonType;
    /** Whether a write is sent to the device */
    writable: boolean;
    /** Unit of the value */
    unit?: string;
    /** Additional attributes of the state object */
    common?: Partial<ioBroker.StateCommon>;
}

/** What to do for a value written to a state */
export interface ExtraEntityCommand {
    /** Message to send to the device */
    message?: PbMessage;
    /** Why the value cannot be sent */
    error?: string;
    /** The state is a button: it is set back to false */
    button?: boolean;
}

/**
 * Adds the entity types to the client library. Types a later version of the library brings itself stay untouched.
 */
export function registerExtraEntities(): void {
    for (const [type, stateMessage] of Object.entries(STATE_MESSAGES)) {
        if (Entities[type]) {
            continue;
        }
        const entityClass = class extends BaseEntity {
            static getStateResponseName(): string {
                return stateMessage;
            }
        };
        // The library derives the entity type and the name of the announcement from the class name
        Object.defineProperty(entityClass, 'name', { value: type });
        Entities[type] = entityClass;
    }
}

/**
 * @param type - Entity type, e.g. "Valve"
 * @returns Whether this file handles the type
 */
export function isExtraEntity(type: string): boolean {
    return Object.hasOwn(STATE_MESSAGES, type);
}

/**
 * @param value - Number to format
 * @param length - Minimum number of digits
 */
function pad(value: number, length = 2): string {
    return String(value).padStart(length, '0');
}

/**
 * The ioBroker states of an entity
 *
 * @param entity - Type and configuration of the entity
 * @param state - State reported by the device, without it all values are null
 */
export function extraEntityStates(
    entity: Pick<Entity, 'type' | 'config'>,
    state?: Record<string, any>,
): ExtraEntityState[] {
    const { type, config } = entity;
    // The device has the entity but no value for it yet, the fields of the message are only defaults
    const report = state && !state.missingState ? state : undefined;
    const button = (id: string, attribute: string): ExtraEntityState => ({
        id,
        attribute,
        value: report ? false : null,
        type: 'boolean',
        writable: true,
        common: { read: false },
    });

    switch (type) {
        case 'Date':
            return [
                {
                    id: 'state',
                    attribute: 'EntityDate',
                    value: report ? `${pad(report.year, 4)}-${pad(report.month)}-${pad(report.day)}` : null,
                    type: 'string',
                    writable: true,
                },
            ];
        case 'Time':
            return [
                {
                    id: 'state',
                    attribute: 'EntityTime',
                    value: report ? `${pad(report.hour)}:${pad(report.minute)}:${pad(report.second)}` : null,
                    type: 'string',
                    writable: true,
                },
            ];
        case 'DateTime':
            return [
                {
                    id: 'state',
                    attribute: 'EntityDateTime',
                    value: report ? report.epochSeconds * 1000 : null,
                    type: 'number',
                    writable: true,
                },
            ];
        case 'Valve':
            return [
                {
                    id: 'position',
                    attribute: 'ValvePosition',
                    // Reported as 0-1 in single precision
                    value: report ? Math.round(report.position * 1000) / 10 : null,
                    type: 'number',
                    writable: !!config.supportsPosition,
                    unit: '%',
                    common: { min: 0, max: 100 },
                },
                {
                    id: 'currentOperation',
                    attribute: 'ValveOperation',
                    value: report ? report.currentOperation : null,
                    type: 'number',
                    writable: false,
                },
                button('open', 'ValveOpen'),
                button('close', 'ValveClose'),
                ...(config.supportsStop ? [button('stop', 'ValveStop')] : []),
            ];
        case 'Event': {
            const eventTypes = (config.eventTypesList ?? []) as string[];
            return [
                {
                    id: 'eventType',
                    attribute: 'EventType',
                    value: report ? report.eventType : null,
                    type: 'string',
                    writable: false,
                    common: { states: Object.fromEntries(eventTypes.map(name => [name, name])) },
                },
            ];
        }
        case 'Update': {
            const text = (id: string, attribute: string): ExtraEntityState => ({
                id,
                attribute,
                value: report ? report[id] : null,
                type: 'string',
                writable: false,
            });
            return [
                text('currentVersion', 'UpdateCurrentVersion'),
                text('latestVersion', 'UpdateLatestVersion'),
                {
                    id: 'updateAvailable',
                    attribute: 'UpdateAvailable',
                    value: report ? !!report.latestVersion && report.latestVersion !== report.currentVersion : null,
                    type: 'boolean',
                    writable: false,
                },
                {
                    id: 'inProgress',
                    attribute: 'UpdateInProgress',
                    value: report ? report.inProgress : null,
                    type: 'boolean',
                    writable: false,
                },
                {
                    id: 'progress',
                    attribute: 'UpdateProgress',
                    value: report ? (report.hasProgress ? Math.round(report.progress) : 0) : null,
                    type: 'number',
                    writable: false,
                    unit: '%',
                },
                text('title', 'UpdateTitle'),
                text('releaseSummary', 'UpdateReleaseSummary'),
                text('releaseUrl', 'UpdateReleaseUrl'),
                button('check', 'UpdateCheck'),
                button('install', 'UpdateInstall'),
            ];
        }
        default:
            return [];
    }
}

/**
 * Converts a value written to a state to the command for the device
 *
 * @param entity - Type and configuration of the entity
 * @param key - Key of the entity
 * @param stateName - Last part of the state ID
 * @param value - The written value
 */
export function extraEntityCommand(
    entity: Pick<Entity, 'type' | 'config'>,
    key: number,
    stateName: string,
    value: ioBroker.StateValue,
): ExtraEntityCommand {
    const { type, config } = entity;
    const target = extraEntityStates(entity).find(({ id }) => id === stateName);
    if (!target?.writable) {
        return { error: 'the state cannot be changed' };
    }
    /** Device of the entity when the ESPHome configuration has sub-devices */
    const deviceId = Number(config.deviceId) || 0;

    if (target.common?.read === false) {
        if (value !== true && value !== 1 && value !== 'true') {
            return { button: true };
        }
        if (type === 'Update') {
            const command = UPDATE_COMMAND[stateName as keyof typeof UPDATE_COMMAND];
            return { button: true, message: new pb.UpdateCommandRequest([key, command, deviceId]) };
        }
        return {
            button: true,
            message:
                stateName === 'stop'
                    ? new pb.ValveCommandRequest([key, false, 0, true, deviceId])
                    : new pb.ValveCommandRequest([key, true, stateName === 'open' ? 1 : 0, false, deviceId]),
        };
    }

    switch (type) {
        case 'Date': {
            const [, year, month, day] = (/^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(value).trim()) ?? []).map(Number);
            const date = new Date(Date.UTC(year, month - 1, day));
            // Date.UTC() turns February 30 into March
            if (!year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
                return { error: 'expected a date like 2026-12-24' };
            }
            return { message: new pb.DateCommandRequest([key, year, month, day, deviceId]) };
        }
        case 'Time': {
            const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value).trim());
            const [hour, minute, second] = match ? match.slice(1).map(part => Number(part ?? 0)) : [];
            if (!match || hour > 23 || minute > 59 || second > 59) {
                return { error: 'expected a time like 07:15:00' };
            }
            return { message: new pb.TimeCommandRequest([key, hour, minute, second, deviceId]) };
        }
        case 'DateTime': {
            const milliseconds =
                typeof value === 'string' && !/^\d+$/.test(value.trim()) ? Date.parse(value) : Number(value ?? NaN);
            const seconds = Math.floor(milliseconds / 1000);
            // The API has 32 bits for it
            if (!(seconds > 0 && seconds <= 0xffffffff)) {
                return { error: 'expected a timestamp in milliseconds or a date like 2026-12-24 18:00:00' };
            }
            return { message: new pb.DateTimeCommandRequest([key, seconds, deviceId]) };
        }
        default: {
            const position = value === null || value === '' ? NaN : Number(value);
            if (!(position >= 0 && position <= 100)) {
                return { error: 'expected a position from 0 to 100' };
            }
            return { message: new pb.ValveCommandRequest([key, true, position / 100, false, deviceId]) };
        }
    }
}
