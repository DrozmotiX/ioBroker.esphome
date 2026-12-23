import type { Client } from '@2colors/esphome-native-api';
import { pb } from '@2colors/esphome-native-api/lib/utils/messages';
import { expect } from 'chai';
import { EventEmitter } from 'node:events';
import { parseImportedStates, StateImport, toDeviceValue, toStateValue, type StateImportAdapter } from './stateImport';

/** The messages of a device, not declared for the adapter as it never builds them */
const allMessages = pb as unknown as Record<string, new (fields?: unknown[]) => any>;

const HOST = '192.0.2.30';
const OTHER_HOST = '192.0.2.31';
const OUTSIDE = '0_userdata.0.outside';

/** Lets everything waiting for resolved promises run */
function settle(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

/** Stands in for the connection of a device: records what the adapter sends, as the device would read it */
class FakeConnection extends EventEmitter {
    public readonly sent: { type: string; content: Record<string, unknown> }[] = [];
    public connected = true;

    public sendMessage(message: { serializeBinary(): Uint8Array }): void {
        if (!this.connected) {
            throw new Error('Socket is not connected');
        }
        const messageClass = message.constructor as unknown as {
            type: string;
            deserializeBinary(bytes: Uint8Array): { toObject(): Record<string, unknown> };
        };
        this.sent.push({
            type: messageClass.type,
            content: messageClass.deserializeBinary(message.serializeBinary()).toObject(),
        });
    }

    /** The values sent to the device as [entity ID, attribute, value] */
    public get values(): unknown[][] {
        return this.sent
            .filter(({ type }) => type === 'HomeAssistantStateResponse')
            .map(({ content }) => [content.entityId, content.attribute, content.state]);
    }

    /**
     * The device asks for a value
     *
     * @param entityId - Entity ID
     * @param attribute - Attribute, empty for the state
     * @param once - Only the current value, no changes
     */
    public request(entityId: string, attribute = '', once = false): void {
        this.emit('message.SubscribeHomeAssistantStateResponse', { entityId, attribute, once });
    }

    /**
     * The device calls an action or reports an event
     *
     * @param service - Name of the action or event
     * @param data - Its data
     * @param options - Further fields of the message
     * @param options.callId - Set when the device waits for the result
     * @param options.isEvent - Whether it is an event
     */
    public action(
        service: string,
        data: Record<string, string>,
        options: { callId?: number; isEvent?: boolean } = {},
    ): void {
        const request = new allMessages.HomeassistantActionRequest();
        request.setService(service);
        for (const [key, value] of Object.entries(data)) {
            request.addData(new allMessages.HomeassistantServiceMap([key, value]));
        }
        request.setCallId(options.callId ?? 0);
        request.setIsEvent(options.isEvent ?? false);
        this.emit('message.HomeassistantActionRequest', request.toObject());
    }

    /** The results sent to the device as [call ID, success, error message] */
    public get results(): unknown[][] {
        return this.sent
            .filter(({ type }) => type === 'HomeassistantActionResponse')
            .map(({ content }) => [content.callId, content.success, content.errorMessage]);
    }
}

/** Stands in for the adapter */
class FakeAdapter implements StateImportAdapter {
    public readonly states: Record<string, ioBroker.StateValue> = {};
    /** common of the states, for the rest the type is "mixed" */
    public readonly commons: Record<string, Partial<ioBroker.StateCommon>> = {};
    public readonly written: [string, ioBroker.StateValue | undefined, boolean | undefined][] = [];
    public readonly subscribed: string[] = [];
    public readonly infos: string[] = [];
    public readonly warnings: string[] = [];
    public failSubscribe = false;
    /** Called while a state is read, before the value is returned */
    public onRead: () => void = () => {};

    public readonly log = {
        debug: (): void => {},
        info: (message: string): void => {
            this.infos.push(message);
        },
        warn: (message: string): void => {
            this.warnings.push(message);
        },
    };

    public getForeignStateAsync(id: string): Promise<ioBroker.State | null> {
        const state = id in this.states ? asState(this.states[id]) : null;
        this.onRead();
        return Promise.resolve(state);
    }

    public getForeignObjectAsync(id: string): Promise<ioBroker.Object | null> {
        const object = { type: 'state', common: { type: 'mixed', ...this.commons[id] } };
        return Promise.resolve(id.endsWith('missing') ? null : (object as ioBroker.StateObject));
    }

    public setForeignStateAsync(id: string, state: ioBroker.SettableState): Promise<void> {
        this.written.push([id, state.val, state.ack]);
        return Promise.resolve();
    }

    public subscribeForeignStatesAsync(id: string): Promise<void> {
        if (this.failSubscribe) {
            return Promise.reject(new Error('DB closed'));
        }
        this.subscribed.push(id);
        return Promise.resolve();
    }
}

function asState(val: ioBroker.StateValue, ack = true): ioBroker.State {
    return { val, ack, ts: 1, lc: 1, from: 'system.adapter.javascript.0' };
}

describe('stateImport', () => {
    describe('toDeviceValue', () => {
        it('sends booleans as on / off, the only form ESPHome understands', () => {
            expect(toDeviceValue(true)).to.equal('on');
            expect(toDeviceValue(false)).to.equal('off');
        });

        it('sends numbers and texts unchanged', () => {
            expect(toDeviceValue(21.5)).to.equal('21.5');
            expect(toDeviceValue(0)).to.equal('0');
            expect(toDeviceValue('Müll rausbringen')).to.equal('Müll rausbringen');
            expect(toDeviceValue('')).to.equal('');
        });

        it('sends "unknown" for a missing value', () => {
            expect(toDeviceValue(null)).to.equal('unknown');
            expect(toDeviceValue(undefined)).to.equal('unknown');
        });
    });

    describe('toStateValue', () => {
        it('converts numbers and refuses everything else for a number', () => {
            expect(toStateValue('21.5', 'number')).to.equal(21.5);
            expect(toStateValue('-3', 'number')).to.equal(-3);
            for (const text of ['', ' ', 'nan', 'inf', 'Infinity', '21 °C', 'on']) {
                expect(toStateValue(text, 'number'), text).to.equal(null);
            }
        });

        it('converts the usual texts for a boolean', () => {
            for (const text of ['on', 'ON', 'true', '1']) {
                expect(toStateValue(text, 'boolean'), text).to.equal(true);
            }
            for (const text of ['off', 'False', '0']) {
                expect(toStateValue(text, 'boolean'), text).to.equal(false);
            }
            for (const text of ['', '2', 'toggle']) {
                expect(toStateValue(text, 'boolean'), text).to.equal(null);
            }
        });

        it('keeps the text for all other types', () => {
            expect(toStateValue(' 21 ', 'string')).to.equal(' 21 ');
            expect(toStateValue('', 'string')).to.equal('');
            expect(toStateValue('true', undefined)).to.equal('true');
        });
    });

    describe('parseImportedStates', () => {
        const parse = (setting: unknown): { mappings: [string, string][]; writable: string[]; warnings: string[] } => {
            const warnings: string[] = [];
            const { mappings, writable } = parseImportedStates(setting, message => warnings.push(message));
            return {
                mappings: [...mappings].map(([key, { stateId }]) => [key, stateId]),
                writable: [...writable],
                warnings,
            };
        };

        it('releases only states with "write" for changes, also without entity ID', () => {
            const { mappings, writable, warnings } = parse([
                { entityId: 'sensor.a', stateId: 'x.0.a' },
                { entityId: 'number.b', stateId: 'x.0.b', write: true },
                { entityId: '', stateId: 'x.0.c', write: true },
                { entityId: 'number.d', stateId: 'x.0.d', write: 'false' },
                { entityId: '', stateId: 'x.0.*', write: true },
            ]);
            expect(mappings.map(([key]) => key)).to.deep.equal(['sensor.a|', 'number.b|', 'number.d|']);
            expect(writable).to.deep.equal(['x.0.b', 'x.0.c']);
            expect(warnings).to.have.lengthOf(1);
        });

        it('accepts a missing setting (instance created by an earlier version)', () => {
            expect(parse(undefined)).to.deep.equal({ mappings: [], writable: [], warnings: [] });
        });

        it('trims the fields and ignores the case of the entity ID, but not of the attribute', () => {
            expect(
                parse([{ entityId: ' Sensor.Outside ', attribute: ' Max ', stateId: ` ${OUTSIDE} ` }]).mappings,
            ).to.deep.equal([['sensor.outside|Max', OUTSIDE]]);
        });

        it('skips empty rows silently and unusable rows with a warning', () => {
            const { mappings, warnings } = parse([
                null,
                {},
                { entityId: '', attribute: '', stateId: '' },
                { entityId: 'sensor.a' },
                { stateId: OUTSIDE },
                { entityId: 'sensor.b', stateId: '0_userdata.0.*' },
            ]);
            expect(mappings).to.deep.equal([]);
            expect(warnings).to.have.lengthOf(3);
        });

        it('uses the first of two rows with the same entity ID and attribute', () => {
            const { mappings, warnings } = parse([
                { entityId: 'sensor.a', stateId: 'x.0.first' },
                { entityId: 'sensor.a', stateId: 'x.0.second' },
                { entityId: 'sensor.a', attribute: 'min', stateId: 'x.0.min' },
            ]);
            expect(mappings).to.deep.equal([
                ['sensor.a|', 'x.0.first'],
                ['sensor.a|min', 'x.0.min'],
            ]);
            expect(warnings).to.have.lengthOf(1);
        });
    });

    describe('StateImport', () => {
        let adapter: FakeAdapter;
        let connection: FakeConnection;
        let stateImport: StateImport;

        const connect = (host: string): FakeConnection => {
            const device = new FakeConnection();
            stateImport.attach(host, { connection: device } as unknown as Client);
            stateImport.initialized(host);
            return device;
        };

        beforeEach(() => {
            adapter = new FakeAdapter();
            adapter.states[OUTSIDE] = 21.5;
            stateImport = new StateImport(adapter, [
                { entityId: 'sensor.outside', attribute: '', stateId: OUTSIDE },
                { entityId: 'climate.living', attribute: 'current_temperature', stateId: 'hm-rpc.0.living' },
                { entityId: 'sensor.missing', attribute: '', stateId: '0_userdata.0.missing' },
            ]);
            connection = connect(HOST);
        });

        it('asks nothing and listens to nothing without mappings', () => {
            stateImport = new StateImport(adapter, []);
            const device = connect(HOST);
            expect(stateImport.enabled).to.equal(false);
            expect(device.sent).to.deep.equal([]);
            expect(device.eventNames()).to.deep.equal([]);
        });

        it('asks the device for its entity IDs and actions once the connection is initialized', () => {
            expect(connection.sent.map(({ type }) => type)).to.deep.equal([
                'SubscribeHomeassistantServicesRequest',
                'SubscribeHomeAssistantStatesRequest',
            ]);
        });

        it('uses the message IDs of the native API', () => {
            expect(pb.SubscribeHomeAssistantStatesRequest.id).to.equal('38');
            expect(pb.HomeAssistantStateResponse.id).to.equal('40');
            expect(pb.SubscribeHomeassistantServicesRequest.id).to.equal('34');
            expect(pb.HomeassistantActionResponse.id).to.equal('130');
        });

        it('sends the current value and then every change, also without ack', async () => {
            connection.request('sensor.outside');
            await settle();
            stateImport.handleStateChange(OUTSIDE, asState(22));
            stateImport.handleStateChange(OUTSIDE, asState(23, false));
            stateImport.handleStateChange('0_userdata.0.other', asState(99));

            expect(adapter.subscribed).to.deep.equal([OUTSIDE]);
            expect(connection.values).to.deep.equal([
                ['sensor.outside', '', '21.5'],
                ['sensor.outside', '', '22'],
                ['sensor.outside', '', '23'],
            ]);
        });

        it('sends an attribute with its name', async () => {
            adapter.states['hm-rpc.0.living'] = 20;
            connection.request('climate.living', 'current_temperature');
            await settle();
            expect(connection.values).to.deep.equal([['climate.living', 'current_temperature', '20']]);
        });

        it('does not repeat an unchanged value', async () => {
            connection.request('sensor.outside');
            await settle();
            stateImport.handleStateChange(OUTSIDE, asState(21.5));
            expect(connection.values).to.have.lengthOf(1);
        });

        it('answers several sensors with the same entity ID once', async () => {
            connection.request('sensor.outside');
            connection.request('sensor.outside');
            await settle();
            expect(connection.values).to.have.lengthOf(1);
        });

        it('repeats the value for a sensor that asks for the same entity ID later', async () => {
            connection.request('sensor.outside');
            await settle();
            connection.request('sensor.outside');
            await settle();
            expect(connection.values.map(([, , value]) => value)).to.deep.equal(['21.5', '21.5']);
        });

        it('ignores the request of an entity without entity ID (chosen later in the setup wizard)', async () => {
            connection.request('');
            await settle();
            expect(connection.values).to.deep.equal([]);
            expect(adapter.infos).to.deep.equal([]);
        });

        it('sends no changes when the device only wants the current value', async () => {
            connection.request('sensor.outside', '', true);
            await settle();
            stateImport.handleStateChange(OUTSIDE, asState(22));
            expect(connection.values).to.deep.equal([['sensor.outside', '', '21.5']]);
        });

        it('does not overwrite a change that arrives while the state is read', async () => {
            adapter.onRead = () => stateImport.handleStateChange(OUTSIDE, asState(30));
            connection.request('sensor.outside');
            await settle();
            expect(connection.values).to.deep.equal([['sensor.outside', '', '30']]);
        });

        it('sends "unknown" when the state is deleted', async () => {
            connection.request('sensor.outside');
            await settle();
            stateImport.handleStateChange(OUTSIDE, null);
            expect(connection.values.at(-1)).to.deep.equal(['sensor.outside', '', 'unknown']);
        });

        it('logs an entity ID without mapping once, also after a reconnect', async () => {
            connection.request('sensor.typo');
            stateImport.disconnected(HOST);
            stateImport.initialized(HOST);
            connection.request('sensor.typo');
            await settle();
            expect(connection.values).to.deep.equal([]);
            expect(adapter.infos).to.have.lengthOf(1);
            expect(adapter.infos[0]).to.contain('sensor.typo');
        });

        it('warns when the mapped state does not exist and sends it once it does', async () => {
            connection.request('sensor.missing');
            await settle();
            expect(connection.values).to.deep.equal([]);
            expect(adapter.warnings).to.have.lengthOf(1);

            stateImport.handleStateChange('0_userdata.0.missing', asState(1));
            expect(connection.values).to.deep.equal([['sensor.missing', '', '1']]);
        });

        it('sends the value again after a reconnect and nothing in between', async () => {
            connection.request('sensor.outside');
            await settle();
            stateImport.disconnected(HOST);
            stateImport.handleStateChange(OUTSIDE, asState(22));
            expect(connection.values).to.have.lengthOf(1);

            stateImport.initialized(HOST);
            connection.request('sensor.outside');
            await settle();
            expect(connection.values).to.have.lengthOf(2);
            expect(adapter.subscribed, 'subscribed again').to.have.lengthOf(1);
        });

        it('drops an answer when the connection is lost while the state is read', async () => {
            adapter.onRead = () => stateImport.disconnected(HOST);
            connection.request('sensor.outside');
            await settle();
            expect(connection.values).to.deep.equal([]);
        });

        it('survives a connection that closes while sending', async () => {
            connection.request('sensor.outside');
            await settle();
            connection.connected = false;
            stateImport.handleStateChange(OUTSIDE, asState(22));
            stateImport.initialized(HOST);
            expect(connection.values).to.have.lengthOf(1);
        });

        it('logs a failed subscription and tries again with the next connection', async () => {
            adapter.failSubscribe = true;
            connection.request('sensor.outside');
            await settle();
            expect(adapter.warnings).to.have.lengthOf(1);
            expect(adapter.warnings[0]).to.contain('DB closed');

            adapter.failSubscribe = false;
            stateImport.initialized(HOST);
            connection.request('sensor.outside');
            await settle();
            expect(connection.values).to.deep.equal([['sensor.outside', '', '21.5']]);
        });

        it('serves several devices and forgets a deleted one', async () => {
            const other = connect(OTHER_HOST);
            connection.request('sensor.outside');
            other.request('sensor.outside');
            await settle();
            stateImport.detach(HOST);
            stateImport.handleStateChange(OUTSIDE, asState(22));

            expect(adapter.subscribed).to.deep.equal([OUTSIDE]);
            expect(connection.values).to.have.lengthOf(1);
            expect(other.values).to.have.lengthOf(2);
        });
    });

    describe('StateImport: actions of a device', () => {
        const SETPOINT = 'hm-rpc.0.living.SETPOINT';
        const LAMP = '0_userdata.0.Lamp';
        const FREE = '0_userdata.0.My-Room.Text';
        let adapter: FakeAdapter;
        let connection: FakeConnection;
        let stateImport: StateImport;

        beforeEach(() => {
            adapter = new FakeAdapter();
            adapter.states[SETPOINT] = 20;
            adapter.states[LAMP] = false;
            adapter.commons[SETPOINT] = { type: 'number', min: 5, max: 30.5, step: 0.5 };
            adapter.commons[LAMP] = { type: 'boolean' };
            adapter.commons[FREE] = { type: 'string' };
            stateImport = new StateImport(adapter, [
                { entityId: 'number.setpoint', stateId: SETPOINT, write: true },
                { entityId: 'input_number.setpoint', stateId: SETPOINT, write: true },
                { entityId: 'switch.lamp', stateId: LAMP, write: true },
                { entityId: 'number.locked', stateId: '0_userdata.0.locked', write: false },
                { entityId: 'number.missing', stateId: '0_userdata.0.missing', write: true },
                { entityId: '', stateId: FREE, write: true },
            ]);
            connection = new FakeConnection();
            stateImport.attach(HOST, { connection } as unknown as Client);
            stateImport.initialized(HOST);
        });

        it('answers a number with the range and step of the state', async () => {
            for (const attribute of ['', 'min', 'max', 'step']) {
                connection.request('number.setpoint', attribute, attribute !== '');
            }
            await settle();
            expect(connection.values).to.have.deep.members([
                ['number.setpoint', '', '20'],
                ['number.setpoint', 'min', '5'],
                ['number.setpoint', 'max', '30.5'],
                ['number.setpoint', 'step', '0.5'],
            ]);
        });

        it('answers with 0 to 100 and step 1 when the state has no range', async () => {
            for (const attribute of ['min', 'max', 'step']) {
                connection.request('number.locked', attribute, true);
            }
            await settle();
            expect(connection.values.map(([, , value]) => value)).to.deep.equal(['0', '100', '1']);
        });

        it('prefers a state assigned to the attribute itself', async () => {
            adapter.states['x.0.max'] = 42;
            stateImport = new StateImport(adapter, [
                { entityId: 'number.setpoint', stateId: SETPOINT },
                { entityId: 'number.setpoint', attribute: 'max', stateId: 'x.0.max' },
            ]);
            connection = new FakeConnection();
            stateImport.attach(HOST, { connection } as unknown as Client);
            connection.request('number.setpoint', 'max', true);
            await settle();
            expect(connection.values).to.deep.equal([['number.setpoint', 'max', '42']]);
        });

        it('logs a number without assignment once, not for its range as well', async () => {
            for (const attribute of ['', 'min', 'max', 'step']) {
                connection.request('number.typo', attribute, attribute !== '');
            }
            await settle();
            expect(adapter.infos).to.have.lengthOf(1);
        });

        it('writes the value of a number as command', async () => {
            connection.action('number.set_value', { entity_id: 'number.setpoint', value: '21.5' });
            connection.action('input_number.set_value', { entity_id: 'input_number.setpoint', value: '22' });
            await settle();
            expect(adapter.written).to.deep.equal([
                [SETPOINT, 21.5, false],
                [SETPOINT, 22, false],
            ]);
            expect(connection.results, 'device does not wait for a result').to.deep.equal([]);
        });

        it('switches a boolean state', async () => {
            connection.action('homeassistant.turn_on', { entity_id: 'switch.lamp' });
            connection.action('homeassistant.turn_off', { entity_id: 'switch.lamp' });
            await settle();
            expect(adapter.written).to.deep.equal([
                [LAMP, true, false],
                [LAMP, false, false],
            ]);
        });

        it('writes released states with iobroker.set_state and answers the result', async () => {
            connection.action('iobroker.set_state', { id: FREE, value: '21' }, { callId: 7 });
            connection.action('iobroker.set_state', { id: SETPOINT, value: '21' });
            connection.action('iobroker.set_state', { id: LAMP, value: 'true' });
            await settle();
            expect(adapter.written).to.deep.equal([
                [FREE, '21', false],
                [SETPOINT, 21, false],
                [LAMP, true, false],
            ]);
            expect(connection.results).to.deep.equal([[7, true, '']]);
        });

        for (const [name, service, data, reason] of [
            ['a state not released', 'iobroker.set_state', { id: '0_userdata.0.other', value: '1' }, 'may not change'],
            ['an ID in different case', 'iobroker.set_state', { id: FREE.toLowerCase(), value: '1' }, 'may not change'],
            ['missing data', 'iobroker.set_state', { id: FREE }, 'needs "id" and "value"'],
            ['an unknown own action', 'iobroker.delete', { id: FREE }, 'unknown action'],
            ['a text for a number', 'iobroker.set_state', { id: SETPOINT, value: 'warm' }, 'not a valid value'],
            ['a number not released', 'number.set_value', { entity_id: 'number.locked', value: '1' }, 'may not change'],
            ['a missing state', 'number.set_value', { entity_id: 'number.missing', value: '1' }, 'does not exist'],
            ['NAN', 'number.set_value', { entity_id: 'number.setpoint', value: 'nan' }, 'not a valid value'],
            ['a wrong type', 'homeassistant.turn_on', { entity_id: 'number.setpoint' }, 'use an alias'],
        ] as [string, string, Record<string, string>, string][]) {
            it(`refuses ${name}`, async () => {
                connection.action(service, data, { callId: 3 });
                await settle();
                expect(adapter.written).to.deep.equal([]);
                expect(adapter.warnings).to.have.lengthOf(1);
                expect(adapter.warnings[0]).to.contain(reason);
                expect(connection.results).to.have.lengthOf(1);
                expect(connection.results[0].slice(0, 2)).to.deep.equal([3, false]);
                expect(connection.results[0][2]).to.contain(reason);
            });
        }

        it('refuses a read-only state', async () => {
            adapter.commons[LAMP].write = false;
            connection.action('homeassistant.turn_on', { entity_id: 'switch.lamp' });
            await settle();
            expect(adapter.written).to.deep.equal([]);
            expect(adapter.warnings[0]).to.contain('read-only');
        });

        it('sets a number back to the value of the state when the change failed', async () => {
            adapter.states['0_userdata.0.locked'] = 12;
            connection.request('number.locked');
            await settle();
            connection.action('number.set_value', { entity_id: 'number.locked', value: '50' });
            await settle();
            expect(connection.values.map(([, , value]) => value)).to.deep.equal(['12', '12']);
        });

        it('warns once about a repeated failure, and again after a success', async () => {
            const set = async (value: string): Promise<void> => {
                connection.action('iobroker.set_state', { id: SETPOINT, value });
                await settle();
            };
            await set('a');
            await set('b');
            expect(adapter.warnings).to.have.lengthOf(1);
            await set('20');
            await set('c');
            expect(adapter.warnings).to.have.lengthOf(2);
        });

        it('leaves events and foreign actions to Home Assistant: logged once, not answered', async () => {
            for (let i = 0; i < 2; i++) {
                connection.action('esphome.button_pressed', {}, { isEvent: true });
                connection.action('light.turn_on', { entity_id: 'light.kitchen' }, { callId: 4 });
                connection.action('homeassistant.turn_on', { entity_id: 'switch.other' }, { callId: 5 });
            }
            await settle();
            expect(adapter.written).to.deep.equal([]);
            expect(connection.results).to.deep.equal([]);
            expect(adapter.warnings).to.deep.equal([]);
            expect(adapter.infos).to.have.lengthOf(3);
        });
    });
});
