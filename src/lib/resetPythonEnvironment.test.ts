// "Reset Python environment" in the settings sends the command clearAutopyCache and waits for the answer. When the files
// could not be deleted, e.g. because of missing permissions, there was no answer and the error was sent to Sentry.

import { expect } from 'chai';
import { EventEmitter } from 'node:events';
import type Dashboard from './dashboard';
import type { DashboardAdapter } from './dashboard';

/** The part of the adapter these tests call */
interface TestAdapter extends DashboardAdapter {
    dashboard: Dashboard;
    onMessage(message: object): Promise<void>;
}

/** Private members of the dashboard the tests replace, so no real environment is removed */
interface DashboardInternals {
    installingPython: boolean;
    removePythonEnvironment(): Promise<void>;
}

describe('adapter: reset of the Python environment', () => {
    const corePath = require.resolve('@iobroker/adapter-core');
    const mainPath = require.resolve('../main');
    let savedCore: NodeJS.Module | undefined;
    let adapter: TestAdapter;
    let internals: DashboardInternals;
    let answers: unknown[];
    let reported: unknown[];
    let removed: number;

    /** Stands in for utils.Adapter: answers of messages are recorded */
    class FakeAdapter extends EventEmitter {
        public log = { debug(): void {}, info(): void {}, warn(): void {}, error(): void {} };
        public namespace = 'esphome.0';
        public config = {};

        public sendTo(_to: string, _command: string, answer: unknown): void {
            answers.push(answer);
        }
    }

    before(() => {
        savedCore = require.cache[corePath];
        require.cache[corePath] = {
            id: corePath,
            filename: corePath,
            loaded: true,
            exports: { Adapter: FakeAdapter, getAbsoluteDefaultDataDir: () => '' },
        } as unknown as NodeJS.Module;
        delete require.cache[mainPath];
    });

    after(() => {
        delete require.cache[mainPath];
        if (savedCore) {
            require.cache[corePath] = savedCore;
        } else {
            delete require.cache[corePath];
        }
    });

    beforeEach(() => {
        answers = [];
        reported = [];
        removed = 0;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        adapter = (require('../main') as (options: object) => TestAdapter)({});
        // The start log of the dashboard, shown in its tab
        adapter.stateSetCreate = () => Promise.resolve();
        adapter.errorHandler = (_codepart, error) => void reported.push(error);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { default: DashboardClass } = require('./dashboard') as { default: typeof Dashboard };
        adapter.dashboard = new DashboardClass(adapter);
        internals = adapter.dashboard as unknown as DashboardInternals;
        internals.removePythonEnvironment = () => {
            removed++;
            return Promise.resolve();
        };
    });

    const message = { command: 'clearAutopyCache', from: 'system.adapter.admin.0', callback: {} };

    it('answers when the environment was removed', async () => {
        await adapter.onMessage(message);
        expect(removed).to.equal(1);
        expect(answers).to.deep.equal([{ success: true, message: 'Python environment removed' }]);
    });

    it('answers with the reason when the files cannot be deleted, without a report to Sentry', async () => {
        internals.removePythonEnvironment = () => Promise.reject(new Error('EACCES: permission denied, unlink'));
        await adapter.onMessage(message);
        expect(answers).to.deep.equal([
            {
                error: 'Error removing the Python environment of the ESPHome Dashboard: EACCES: permission denied, unlink',
            },
        ]);
        expect(reported).to.deep.equal([]);
    });

    it('does not remove the environment while it is being installed', async () => {
        internals.installingPython = true;
        await adapter.onMessage(message);
        expect(removed).to.equal(0);
        expect(answers).to.have.length(1);
        expect(JSON.stringify(answers[0])).to.include('being installed right now');
    });
});
