import type { Client } from '@2colors/esphome-native-api';
import { pb } from '@2colors/esphome-native-api/lib/utils/messages';
import { expect } from 'chai';
import { EventEmitter } from 'node:events';
import { parseImportedStates, StateImport, toDeviceValue, type StateImportAdapter } from './stateImport';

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
}

/** Stands in for the adapter */
class FakeAdapter implements StateImportAdapter {
    public readonly states: Record<string, ioBroker.StateValue> = {};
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

    public getForeignObjectAsync(id: string): Promise<unknown> {
        return Promise.resolve(id.endsWith('missing') ? null : { type: 'state' });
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

    describe('parseImportedStates', () => {
        const parse = (setting: unknown): { mappings: [string, string][]; warnings: string[] } => {
            const warnings: string[] = [];
            const mappings = [...parseImportedStates(setting, message => warnings.push(message))];
            return { mappings, warnings };
        };

        it('accepts a missing setting (instance created by an earlier version)', () => {
            expect(parse(undefined)).to.deep.equal({ mappings: [], warnings: [] });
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

        it('asks the device for its entity IDs once the connection is initialized', () => {
            expect(connection.sent.map(({ type }) => type)).to.deep.equal(['SubscribeHomeAssistantStatesRequest']);
        });

        it('uses the message IDs of the native API', () => {
            expect(pb.SubscribeHomeAssistantStatesRequest.id).to.equal('38');
            expect(pb.HomeAssistantStateResponse.id).to.equal('40');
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
});
