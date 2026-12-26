import { expect } from 'chai';
import { Client } from '@2colors/esphome-native-api';
import { Entities } from '@2colors/esphome-native-api/lib/entities';
import { extraEntityCommand, extraEntityStates, isExtraEntity, registerExtraEntities } from './extraEntities';
import stateAttr from './stateAttr';

const KEY = 0xfedcba98;

/**
 * @param type - Entity type
 * @param config - Configuration the device announced
 */
function entity(type: string, config: Record<string, unknown> = {}): Parameters<typeof extraEntityStates>[0] {
    return { type, config: { key: KEY, name: 'Test', ...config } as any };
}

/**
 * @param type - Entity type
 * @param state - State the device reported
 * @param [config] - Configuration the device announced
 * @returns Values by state ID
 */
function values(type: string, state?: Record<string, unknown>, config?: Record<string, unknown>): Record<string, any> {
    return Object.fromEntries(extraEntityStates(entity(type, config), state).map(({ id, value }) => [id, value]));
}

/**
 * @param type - Entity type
 * @param stateName - State that is written
 * @param value - The written value
 * @param [config] - Configuration the device announced
 * @returns Fields of the message for the device, undefined if there is none
 */
function command(type: string, stateName: string, value: any, config?: Record<string, unknown>): any {
    const { message } = extraEntityCommand(entity(type, config), KEY, stateName, value);
    // Encoded and decoded, so wrong field types are noticed
    return message && (message.constructor as any).deserializeBinary(message.serializeBinary()).toObject();
}

describe('Date, Time, DateTime, Valve, Event and Update entities', () => {
    before(() => registerExtraEntities());

    it('are created by the client library like all other entities', () => {
        const client = new Client({ host: '127.0.0.1' });
        const announced: any[] = [];
        const states: any[] = [];
        client.on('newEntity', item => {
            announced.push([item.type, item.id]);
            item.on('state', state => states.push([item.type, state.key]));
        });
        const types = ['Date', 'Time', 'DateTime', 'Valve', 'Event', 'Update'];
        const connection = client.connection as unknown as NodeJS.EventEmitter;
        types.forEach((type, key) => {
            connection.emit(`message.ListEntities${type}Response`, { key, name: type });
            connection.emit(`message.${type === 'Event' ? 'EventResponse' : `${type}StateResponse`}`, { key });
        });
        const expected = types.map((type, key) => [type, key]);
        expect(announced).to.deep.equal(expected);
        expect(states).to.deep.equal(expected);
        expect(types.every(isExtraEntity)).to.equal(true);
        expect(isExtraEntity('Switch')).to.equal(false);
    });

    it('keep a class the library brings itself', () => {
        const own = Entities.Date;
        registerExtraEntities();
        expect(Entities.Date).to.equal(own);
    });

    it('have a description for every state', () => {
        for (const type of ['Date', 'Time', 'DateTime', 'Valve', 'Event', 'Update']) {
            for (const { attribute, type: valueType } of extraEntityStates(entity(type, { supportsStop: true }))) {
                expect(stateAttr[attribute], attribute).to.be.an('object');
                expect(stateAttr[attribute].type, attribute).to.equal(valueType);
            }
        }
    });

    it('show date and time with leading zeros and no value while the device has none', () => {
        expect(values('Date', { year: 2026, month: 3, day: 9 })).to.deep.equal({ state: '2026-03-09' });
        expect(values('Time', { hour: 6, minute: 30, second: 5 })).to.deep.equal({ state: '06:30:05' });
        expect(values('DateTime', { epochSeconds: 1798137015 })).to.deep.equal({ state: 1798137015000 });
        expect(values('Date', { missingState: true, year: 0, month: 0, day: 0 })).to.deep.equal({ state: null });
        expect(values('Time')).to.deep.equal({ state: null });
    });

    it('send date and time', () => {
        expect(command('Date', 'state', '2026-12-24')).to.include({ key: KEY, year: 2026, month: 12, day: 24 });
        expect(command('Time', 'state', '07:15:30')).to.include({ key: KEY, hour: 7, minute: 15, second: 30 });
        expect(command('Time', 'state', '7:15')).to.include({ hour: 7, minute: 15, second: 0 });
        expect(command('Time', 'state', '00:00:00')).to.include({ hour: 0, minute: 0, second: 0 });
        expect(command('DateTime', 'state', 1798137015999)).to.include({ key: KEY, epochSeconds: 1798137015 });
        expect(command('DateTime', 'state', '1798137015000')).to.include({ epochSeconds: 1798137015 });
        expect(command('DateTime', 'state', '2026-12-24T18:30:15Z')).to.include({ epochSeconds: 1798137015 });
        expect(command('Time', 'state', '07:15', { deviceId: 7 })).to.include({ deviceId: 7 });
    });

    it('refuse values that are no date, time or position', () => {
        for (const [type, state, value] of [
            ['Date', 'state', '2026-02-30'],
            ['Date', 'state', '24.12.2026'],
            ['Date', 'state', null],
            ['Time', 'state', '24:00:00'],
            ['Time', 'state', 730],
            ['DateTime', 'state', 'tomorrow'],
            ['DateTime', 'state', null],
            ['DateTime', 'state', -1000],
            ['Valve', 'position', 101],
            ['Valve', 'position', null],
            ['Valve', 'position', 'open'],
            ['Valve', 'currentOperation', 1],
            ['Event', 'eventType', 'single'],
            ['Update', 'latestVersion', '1'],
        ] as const) {
            const result = extraEntityCommand(entity(type, { supportsPosition: true }), KEY, state, value);
            expect(result.error, `${type} ${value}`).to.be.a('string');
            expect(result.message, `${type} ${value}`).to.equal(undefined);
        }
    });

    it('control a valve with what it supports', () => {
        const full = { supportsPosition: true, supportsStop: true };
        // 0.3 in single precision
        expect(values('Valve', { position: 0.30000001192092896, currentOperation: 1 }, full)).to.deep.equal({
            position: 30,
            currentOperation: 1,
            open: false,
            close: false,
            stop: false,
        });
        expect(command('Valve', 'position', 25, full)).to.include({ key: KEY, hasPosition: true, position: 0.25 });
        expect(command('Valve', 'open', true, full)).to.include({ hasPosition: true, position: 1, stop: false });
        expect(command('Valve', 'close', true, full)).to.include({ hasPosition: true, position: 0, stop: false });
        expect(command('Valve', 'stop', true, full)).to.include({ hasPosition: false, stop: true });

        // Only open and close
        expect(values('Valve', { position: 1, currentOperation: 0 })).to.not.have.property('stop');
        expect(extraEntityCommand(entity('Valve'), KEY, 'position', 50).error).to.be.a('string');
        expect(command('Valve', 'open', true)).to.include({ position: 1 });
    });

    it('offer the event types as values', () => {
        const [state] = extraEntityStates(entity('Event', { eventTypesList: ['single', 'double'] }), {
            eventType: 'double',
        });
        expect(state).to.include({ id: 'eventType', value: 'double', writable: false });
        expect(state.common?.states).to.deep.equal({ single: 'single', double: 'double' });
    });

    it('show an update and its progress', () => {
        const report = {
            currentVersion: '1.0',
            latestVersion: '1.1',
            inProgress: false,
            hasProgress: false,
            progress: 0,
        };
        expect(values('Update', report)).to.include({ currentVersion: '1.0', updateAvailable: true, progress: 0 });
        expect(values('Update', { ...report, latestVersion: '1.0' })).to.include({ updateAvailable: false });
        expect(values('Update', { ...report, latestVersion: '' })).to.include({ updateAvailable: false });
        expect(values('Update', { ...report, inProgress: true, hasProgress: true, progress: 41.7 })).to.include({
            inProgress: true,
            progress: 42,
        });
    });

    it('start an update or check only when true is written', () => {
        expect(command('Update', 'install', true)).to.include({ key: KEY, command: 1 });
        expect(command('Update', 'check', true)).to.include({ key: KEY, command: 2 });
        for (const value of [false, 0, null, '', 'false']) {
            expect(command('Update', 'install', value), String(value)).to.equal(undefined);
        }
    });
});
