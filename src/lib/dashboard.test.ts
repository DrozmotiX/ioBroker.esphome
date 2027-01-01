import DockerPlugin, { DockerManagerOfOwnContainers } from '@iobroker/plugin-docker';
import { expect } from 'chai';
import { promises as fsPromises, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import Dashboard, {
    containerHostEnvironment,
    DASHBOARD_STATUSES,
    DEFAULT_PYTHON_VERSION,
    type DashboardAdapter,
    dashboardCredentials,
    ensureConfigDirectory,
    ownContainerName,
    pythonVersion,
} from './dashboard';
import stateAttr from './stateAttr';
import type { VersionCatalog } from './versionCatalog';
import VersionManager from './versionManager';
import YamlFileManager from './yamlFileManager';
import { native } from '../../io-package.json';

/** Root directory of the adapter, docker-compose.yaml lives there */
const adapterDir = path.join(__dirname, '..', '..');

/** Let pending writes of the start log finish, see Dashboard.writeStartLog() */
function settle(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

interface Logs {
    info: string[];
    /** Delays of the timers started through the adapter */
    timers: number[];
    /** Callbacks of these timers, never run by the timers themselves */
    callbacks: (() => Promise<void>)[];
    warn: string[];
    error: string[];
    /** Calls of updateConnectionState() */
    connectionUpdates: number;
    /** Values of the states written by stateSetCreate(), by id */
    states: Record<string, unknown>;
}

/** Docker plugin of the tests, with what the stubbed docker manager was asked */
type TestDockerPlugin = DockerPlugin & {
    readyCalls: number;
    /** Containers stopped through the docker manager */
    stopped: string[];
    /** Run inside instanceIsReady(), before it resolves */
    onReady?: () => void;
    /** Status of the container the stubbed docker manager reports, null if it was not created */
    status: string | null;
};

/** Silent logger of the docker plugin */
function createPluginLogger(): ioBroker.Logger {
    const noop = (): void => {};
    return { silly: noop, debug: noop, info: noop, warn: noop, error: noop, level: 'info' };
}

/**
 * Create the docker plugin the way the js-controller does, initialized with docker-compose.yaml of the
 * adapter and the given instance configuration. Docker itself is never contacted: the container is not
 * started before instanceIsReady(), which is replaced here.
 *
 * @param config - native part of the instance object
 * @param containerStatus - status of the container after instanceIsReady(), null if it was not created
 */
async function createDockerPlugin(
    config: Record<string, unknown>,
    containerStatus: string | null = 'running',
): Promise<TestDockerPlugin> {
    const plugin = new DockerPlugin({
        pluginScope: 'adapter',
        parentNamespace: 'system.adapter.esphome.0',
        pluginNamespace: 'system.adapter.esphome.0.plugins.docker',
        pluginLogNamespace: 'esphome.0 Plugin docker',
        log: createPluginLogger(),
        iobrokerConfig: {} as ioBroker.IoBrokerJson,
        parentPackage: { name: 'iobroker.esphome' },
        controllerVersion: '7.0.0',
        adapterDir,
        jsControllerDir: adapterDir,
    }) as TestDockerPlugin;
    // The instance object is read from the objects database by the plugin
    plugin.getObject = (() => Promise.resolve({ native: config })) as unknown as DockerPlugin['getObject'];
    plugin.readyCalls = 0;
    plugin.stopped = [];
    plugin.status = containerStatus;
    plugin.instanceIsReady = async (): Promise<void> => {
        plugin.readyCalls++;
        await Promise.resolve();
        plugin.onReady?.();
    };
    const manager = {
        containerList: () =>
            Promise.resolve(
                plugin.status
                    ? plugin.configurations.map(container => ({ names: container.name, status: plugin.status }))
                    : [],
            ),
        containerStop: (name: string) => {
            plugin.stopped.push(name);
            return Promise.resolve({ stdout: '', stderr: '' });
        },
    };
    plugin.getDockerManager = (() => manager) as unknown as DockerPlugin['getDockerManager'];

    await plugin.init({ iobDockerComposeFiles: ['docker-compose.yaml'] });
    return plugin;
}

/**
 * Minimal adapter for the dashboard
 *
 * @param config - adapter configuration
 * @param plugin - docker plugin returned by getPluginInstance('docker')
 * @param logs - collects info and error messages
 */
function createAdapter(config: Record<string, unknown>, plugin: DockerPlugin | null, logs: Logs): DashboardAdapter {
    const noop = (): void => {};
    return {
        instance: 0,
        namespace: 'esphome.0',
        config,
        log: {
            info: (msg: string) => logs.info.push(msg),
            error: (msg: string) => logs.error.push(msg),
            warn: (msg: string) => logs.warn.push(msg),
            debug: noop,
        },
        getPluginInstance: (name: string) => (name === 'docker' ? plugin : null),
        // The check whether the dashboard answers is only recorded, tests run it themselves
        setTimeout: (callback: () => Promise<void>, ms: number) => {
            logs.timers.push(ms);
            logs.callbacks.push(callback);
            return undefined;
        },
        clearTimeout: noop,
        extendObjectAsync: () => Promise.resolve(),
        getObjectAsync: () => Promise.resolve(null),
        updateConnectionState: () => {
            logs.connectionUpdates++;
            return Promise.resolve();
        },
        stateSetCreate: (id: string, _name: string, value: unknown) => {
            logs.states[id] = value;
            return Promise.resolve();
        },
        getStateAsync: (id: string) => Promise.resolve(id in logs.states ? { val: logs.states[id], ack: true } : null),
        errorHandler: (codepart: string, error: unknown) => logs.error.push(`${codepart} ${String(error)}`),
    } as unknown as DashboardAdapter;
}

describe('Dashboard version requests', () => {
    const fetch = globalThis.fetch;
    const migrateDirectory = YamlFileManager.migrateDirectory;
    const getDirectory = YamlFileManager.getDirectory;
    let logs: Logs;

    beforeEach(() => {
        logs = { info: [], timers: [], callbacks: [], warn: [], error: [], connectionUpdates: 0, states: {} };
        YamlFileManager.migrateDirectory = () => tmpdir();
        // adapter-core cannot be loaded without js-controller
        YamlFileManager.getDirectory = () => ({ dir: tmpdir(), custom: false });
    });

    afterEach(() => {
        globalThis.fetch = fetch;
        YamlFileManager.migrateDirectory = migrateDirectory;
        YamlFileManager.getDirectory = getDirectory;
    });

    const catalog: VersionCatalog = {
        schemaVersion: 1,
        updatedAt: '2026-12-14T06:00:00Z',
        esphome: {
            latest: '2026.12.1',
            latestVerified: '2026.11.2',
            versions: ['2026.12.1', '2026.12.0', '2026.11.2'],
        },
        pillow: { versions: ['12.2.0', '12.1.1'] },
        deviceBuilder: { versions: ['1.30.2'] },
        docker: { latest: '2026.12.0', versions: ['2026.12.0', '2026.11.2'] },
    };

    /** Store a version catalog as if it was loaded just now */
    function cacheCatalog(): void {
        logs.states['_ESPHomeDashboard.versionCatalog'] = JSON.stringify({
            etag: '"cached"',
            checkedAt: Date.now(),
            catalog,
        });
    }

    /**
     * Start the dashboard in Docker mode (the version is all that counts here) or natively up to the point where
     * the Python environment would be prepared
     *
     * @param config - instance configuration
     * @returns version the container would be started with
     */
    async function startWith(config: Record<string, unknown>): Promise<string | undefined> {
        const dashboard = new Dashboard(
            createAdapter(
                { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true, ...config },
                null,
                logs,
            ),
        );
        let started: string | undefined;
        dashboard.startDockerContainer = version => {
            started = version;
            return Promise.resolve();
        };
        dashboard.removeLeftoverContainer = () => Promise.resolve();
        await dashboard.start();
        return started;
    }

    /** Fail on every request, returns the requested URLs */
    function forbidRequests(): string[] {
        const urls: string[] = [];
        globalThis.fetch = input => {
            urls.push(new Request(input).url);
            return Promise.reject(new TypeError('fetch failed'));
        };
        return urls;
    }

    it('requests nothing at disabled startup and one catalog for all dropdowns', async () => {
        const urls: string[] = [];
        globalThis.fetch = input => {
            urls.push(new Request(input).url);
            return Promise.resolve(Response.json(catalog, { headers: { ETag: '"new"' } }));
        };
        const dashboard = new Dashboard(createAdapter({ ...native, ESPHomeDashboardEnabled: false }, null, logs));
        let cleanupCalls = 0;
        dashboard.removeLeftoverContainer = () => {
            cleanupCalls++;
            return Promise.resolve();
        };

        await dashboard.start();
        expect(logs.states['_ESPHomeDashboard.status']).to.equal('disabled');
        expect(cleanupCalls).to.equal(1);
        expect(urls).to.deep.equal([]);

        const [versions, pillow, deviceBuilder] = await Promise.all([
            dashboard.getDashboardVersionDropDown(),
            dashboard.getPillowVersionDropDown(),
            dashboard.getDeviceBuilderVersionDropDown(),
        ]);
        expect(versions).to.deep.equal([
            { label: 'Latest verified (recommended): 2026.11.2', value: 'Latest verified' },
            { label: 'Always last available: 2026.12.1', value: 'Always last available' },
            { label: '2026.12.1', value: '2026.12.1' },
            { label: '2026.12.0', value: '2026.12.0' },
            { label: '2026.11.2', value: '2026.11.2' },
        ]);
        expect(pillow).to.deep.equal([
            'Auto Detect',
            { label: '12.2.0', value: '12.2.0' },
            { label: '12.1.1', value: '12.1.1' },
        ]);
        expect(deviceBuilder).to.deep.equal(['Auto Detect', { label: '1.30.2', value: '1.30.2' }]);
        expect(urls).to.deep.equal(['https://drozmotix.github.io/ioBroker.esphome/versions.json']);
        expect(logs.states['_ESPHomeDashboard.newestVersion']).to.equal('2026.12.1');
        expect(logs.states['_ESPHomeDashboard.newestPillowVersion']).to.equal('12.2.0');
    });

    it('lists the versions of the Docker image in Docker mode', async () => {
        cacheCatalog();
        const dashboard = new Dashboard(createAdapter({ ...native }, null, logs));
        const versions = await dashboard.getDashboardVersionDropDown(true);
        expect(versions.map(entry => (typeof entry === 'string' ? entry : entry.label))).to.deep.equal([
            'Latest verified (recommended): 2026.11.2',
            'Always last available: 2026.12.0',
            '2026.12.0',
            '2026.11.2',
        ]);
    });

    it('keeps the configured and the installed version selectable', async () => {
        cacheCatalog();
        logs.states['_ESPHomeDashboard.selectedVersion'] = '2026.6.5';
        const config = {
            ...native,
            ESPHomeDashboardVersion: '2027.1.0b1',
            PillowVersion: '11.0.0',
            DeviceBuilderVersion: '1.0.0',
        };
        const dashboard = new Dashboard(createAdapter(config, null, logs));
        const versions = await dashboard.getDashboardVersionDropDown();
        expect(versions).to.deep.include({ label: '2027.1.0b1', value: '2027.1.0b1' });
        expect(versions).to.deep.include({ label: '2026.6.5', value: '2026.6.5' });
        expect(await dashboard.getPillowVersionDropDown()).to.deep.include({ label: '11.0.0', value: '11.0.0' });
        expect(await dashboard.getDeviceBuilderVersionDropDown()).to.deep.include({ label: '1.0.0', value: '1.0.0' });
    });

    it('starts a fixed version without any request', async () => {
        const urls = forbidRequests();
        expect(await startWith({ ESPHomeDashboardVersion: ' v2026.6.5' })).to.equal('2026.6.5');
        expect(urls).to.deep.equal([]);
        expect(logs.warn).to.deep.equal([]);
    });

    it('starts the verified version, not the newest one', async () => {
        cacheCatalog();
        const urls = forbidRequests();
        // the default of new installations
        expect(await startWith({})).to.equal('2026.11.2');
        expect(await startWith({ ESPHomeDashboardVersion: 'Latest verified (recommended): 2026.10.0' })).to.equal(
            '2026.11.2',
        );
        expect(logs.states['_ESPHomeDashboard.selectedVersion']).to.equal('2026.11.2');
        expect(urls).to.deep.equal([]);
    });

    it('starts the newest version with "Always last available", in Docker the newest image', async () => {
        cacheCatalog();
        expect(await startWith({ ESPHomeDashboardVersion: 'Always last available' })).to.equal('2026.12.0');

        // Native: stopped by the YAML directory, after the version is known and before Python is prepared
        const file = path.join(__dirname, 'dashboard.ts', 'config');
        YamlFileManager.getDirectory = () => ({ dir: file, custom: true });
        await startWith({ ESPHomeDashboardVersion: 'Always last available', ESPHomeDashboardDocker: false });
        expect(logs.states['_ESPHomeDashboard.selectedVersion']).to.equal('2026.12.1');
        expect(logs.warn.some(message => message.includes('resolves to 2026.12.1'))).to.equal(true);
    });

    it('starts the verified version of the shipped catalog while GitHub Pages cannot be reached', async () => {
        const urls = forbidRequests();
        const shipped = JSON.parse(readFileSync(path.join(__dirname, '..', 'data', 'versions.json'), 'utf8'));
        // not used: possibly installed with "Always last available"
        logs.states['_ESPHomeDashboard.selectedVersion'] = '2099.1.0';
        expect(await startWith({ ESPHomeDashboardVersion: 'Latest verified' })).to.equal(
            shipped.esphome.latestVerified,
        );
        expect(urls).to.have.length(1);
        expect(logs.warn).to.have.length(1);
        expect(logs.error).to.deep.equal([]);
    });

    it('starts nothing instead of an unverified version when no catalog can be read', async () => {
        const getCatalog = VersionManager.prototype.getCatalog;
        VersionManager.prototype.getCatalog = () => Promise.resolve(undefined);
        try {
            logs.states['_ESPHomeDashboard.selectedVersion'] = '2026.12.1';
            expect(await startWith({ ESPHomeDashboardVersion: 'Latest verified' })).to.equal(undefined);
            expect(logs.states['_ESPHomeDashboard.status']).to.equal('failed');
            expect(logs.error).to.have.length(1);
            // unverified by choice: the version used last
            expect(await startWith({ ESPHomeDashboardVersion: 'Always last available' })).to.equal('2026.12.1');
        } finally {
            VersionManager.prototype.getCatalog = getCatalog;
        }
    });

    it('removes the version lists cached by earlier adapter versions', async () => {
        const deleted: string[] = [];
        const adapter = createAdapter({ ...native, ESPHomeDashboardEnabled: false }, null, logs);
        const existing = '_ESPHomeDashboard.versionCache';
        adapter.getObjectAsync = ((id: string) =>
            Promise.resolve(id === existing ? {} : null)) as unknown as DashboardAdapter['getObjectAsync'];
        adapter.delObjectAsync = (id: string) => {
            deleted.push(id);
            return Promise.resolve();
        };
        const dashboard = new Dashboard(adapter);
        dashboard.removeLeftoverContainer = () => Promise.resolve();
        await dashboard.start();
        expect(deleted).to.deep.equal([existing]);
    });

    it('does not start the dashboard when the chosen YAML directory cannot be used', async () => {
        cacheCatalog();
        YamlFileManager.getDirectory = () => {
            throw new Error('The ESPHome configuration directory / cannot be used, it is the root of the file system');
        };
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const dashboard = new Dashboard(createAdapter(config, null, logs));
        let started = false;
        dashboard.startDockerContainer = () => {
            started = true;
            return Promise.resolve();
        };
        dashboard.removeLeftoverContainer = () => Promise.resolve();

        await dashboard.start();
        expect(started).to.equal(false);
        expect(logs.states['_ESPHomeDashboard.status']).to.equal('failed');
        expect(logs.error).to.deep.equal([
            'The ESPHome configuration directory / cannot be used, it is the root of the file system',
        ]);
    });

    it('does not install or start the native dashboard when the chosen YAML directory cannot be created', async () => {
        cacheCatalog();
        const dir = await mkdtemp(path.join(tmpdir(), 'esphome-native-'));
        try {
            const file = path.join(dir, 'file');
            writeFileSync(file, '');
            YamlFileManager.getDirectory = () => ({ dir: path.join(file, 'config'), custom: true });
            const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: false };
            const dashboard = new Dashboard(createAdapter(config, null, logs));
            dashboard.removeLeftoverContainer = () => Promise.resolve();

            await dashboard.start();
            expect(logs.states['_ESPHomeDashboard.status']).to.equal('failed');
            expect(logs.error).to.have.length(1);
            expect(logs.error[0]).to.include('cannot use its configuration directory').and.to.include('ENOTDIR');
            // stopped before the Python environment
            expect(logs.info.some(msg => msg.includes('Starting ESPHome Dashboard'))).to.equal(false);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('names a chosen YAML directory and the backup it is not part of', async () => {
        cacheCatalog();
        YamlFileManager.getDirectory = () => ({ dir: '/srv/esphome', custom: true });
        const dashboard = new Dashboard(createAdapter({ ...native, ESPHomeDashboardEnabled: false }, null, logs));
        dashboard.removeLeftoverContainer = () => Promise.resolve();

        await dashboard.start();
        expect(logs.states['_ESPHomeDashboard.status']).to.equal('disabled');
        const lines = logs.info.filter(msg => msg.includes('/srv/esphome'));
        expect(lines).to.have.length(1);
        expect(lines[0]).to.include('BackItUp');
    });
});

describe('ESPHome Dashboard in Docker', () => {
    let dir: string;
    let logs: Logs;

    // The docker plugin creates this manager for the containers it manages, and since 1.3.0 also when the
    // only service is disabled, to stop a container left running. Its init() looks for the Docker of the
    // host, which takes seconds where the docker command answers slowly (Windows): never done in unit tests.
    const managerPrototype = DockerManagerOfOwnContainers.prototype as unknown as { init: () => Promise<void> };
    const managerInit = managerPrototype.init;
    let managersStarted: number;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'esphome-docker-'));
        logs = { info: [], timers: [], callbacks: [], warn: [], error: [], connectionUpdates: 0, states: {} };
        managersStarted = 0;
        managerPrototype.init = (): Promise<void> => {
            managersStarted++;
            return Promise.resolve();
        };
    });

    afterEach(async () => {
        managerPrototype.init = managerInit;
        await rm(dir, { recursive: true, force: true });
    });

    /**
     * Create a dashboard writing into the temporary directory
     *
     * @param config - adapter configuration
     * @param plugin - docker plugin
     * @param custom - the YAML directory counts as chosen in the settings
     */
    function createDashboard(config: Record<string, unknown>, plugin: DockerPlugin | null, custom = false): Dashboard {
        const dashboard = new Dashboard(createAdapter(config, plugin, logs));
        dashboard.getConfigDirectory = (): { dir: string; custom: boolean } => ({
            dir: path.join(dir, 'esphome.0'),
            custom,
        });
        return dashboard;
    }

    it('docker-compose.yaml declares no container while "Use Docker Integration" is disabled', async () => {
        const plugin = await createDockerPlugin({ ...native });
        expect(native.ESPHomeDashboardDocker).to.equal(false);
        expect(plugin.configurations).to.have.length(0);
        // the plugin itself stops a container the instance left running with Docker Integration
        expect(managersStarted).to.equal(1);
    });

    it('docker-compose.yaml declares the dashboard container, waiting for the adapter', async () => {
        const plugin = await createDockerPlugin({
            ...native,
            ESPHomeDashboardDocker: true,
            ESPHomeDashboardPort: 6060,
        });
        expect(plugin.configurations).to.have.length(1);
        const [container] = plugin.configurations;
        expect(container.iobEnabled).to.equal(true);
        expect(container.iobWaitForReady).to.equal(true);
        expect(container.iobStopOnUnload).to.equal(true);
        expect(container.iobMonitoringEnabled).to.equal(true);
        expect(container.networkMode).to.equal('host');
        // bash runs the script of docker-compose.yaml, which passes the rest on to the entrypoint of the image
        expect(container.entrypoint).to.deep.equal(['/bin/bash']);
        expect(container.command?.[0]).to.equal('-c');
        expect(container.command?.slice(2)).to.deep.equal([
            'iobroker-entrypoint',
            'dashboard',
            '--port=6060',
            '/config',
        ]);
        // the healthcheck of the image asks port 6052
        expect(container.healthcheck?.test).to.deep.equal([
            'CMD',
            'curl',
            '--fail',
            'http://localhost:6060/version',
            '-A',
            'HealthCheck',
        ]);
        // Docker does not start it while the instance is stopped
        expect(container.restart).to.deep.equal({ policy: 'no' });
        // not started by the plugin itself
        expect(plugin.readyCalls).to.equal(0);
        expect(managersStarted).to.equal(0);
    });

    it('starts the container with the selected version and the YAML directory of the instance', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);
        const dashboard = createDashboard(config, plugin);

        await dashboard.startDockerContainer('2026.6.5');

        const [container] = plugin.configurations;
        expect(container.image).to.equal('ghcr.io/esphome/esphome:2026.6.5');
        expect(container.iobAutoImageUpdate).to.equal(false);
        expect(container.mounts).to.deep.equal([
            { type: 'bind', source: path.join(dir, 'esphome.0'), target: '/config' },
            // toolchains are kept out of the YAML directory, which is in iobroker-data
            { type: 'volume', source: 'esphome_cache', target: '/cache' },
        ]);
        expect((await stat(path.join(dir, 'esphome.0'))).isDirectory()).to.equal(true);
        expect(plugin.readyCalls).to.equal(1);
        expect(logs.error).to.deep.equal([]);
        expect(logs.info.some(msg => msg.includes(`container ${container.name} is running`))).to.equal(true);
        // info.connectedDevices waits until the dashboard of the container answers, like with the process
        expect(logs.timers).to.have.length(1);
        expect(dashboard.isReady()).to.equal(false);
        // removed by the next start without Docker Integration
        expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal(container.name);
    });

    it('starts the container without login by default', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);

        await createDashboard(config, plugin).startDockerContainer('2026.6.5');

        expect(plugin.configurations[0].environment).to.deep.equal({
            ESPHOME_USERNAME: '',
            ESPHOME_PASSWORD: '',
            PASSWORD: '',
            ...containerHostEnvironment(),
        });
    });

    it('tells the container the user and the time zone of the instance', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);

        await createDashboard(config, plugin).startDockerContainer('2026.6.5');

        const [container] = plugin.configurations;
        // ESPHome compiles the time zone of the system it runs on into the devices
        expect(container.environment?.TZ).to.equal(Intl.DateTimeFormat().resolvedOptions().timeZone);
        if (process.getuid?.()) {
            expect(container.environment?.IOBROKER_UID).to.equal(String(process.getuid()));
            expect(container.environment?.IOBROKER_GID).to.equal(String(process.getgid?.()));
        } else {
            // Windows, or the tests run as root
            expect(container.environment).to.not.have.property('IOBROKER_UID');
        }
        // The script of docker-compose.yaml switches to that user before it runs the entrypoint of the image
        const script = container.command?.[1];
        expect(script).to.include('setpriv --reuid="$IOBROKER_UID" --regid="$IOBROKER_GID" "$groups"');
        // the supplementary groups of the instance, none without them
        expect(script).to.include('groups="--groups=$IOBROKER_GROUPS"');
        expect(script).to.include('groups=--clear-groups');
        expect(script).to.include('exec /entrypoint.sh "$@"');
    });

    it('hands /config over to the user of the instance only in the directory of the instance', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);

        await createDashboard(config, plugin).startDockerContainer('2026.6.5');

        const [container] = plugin.configurations;
        expect(container.environment).to.not.have.property('IOBROKER_KEEP_CONFIG_OWNER');
        const script = container.command?.[1] ?? '';
        // the chown of /config is skipped for a directory chosen in the settings
        expect(script).to.match(/if \[ "\$IOBROKER_KEEP_CONFIG_OWNER" != 1 \]; then\s+find \/config /);
    });

    it('mounts a directory chosen in the settings without handing it over', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);

        await createDashboard(config, plugin, true).startDockerContainer('2026.6.5');

        const [container] = plugin.configurations;
        expect(container.environment?.IOBROKER_KEEP_CONFIG_OWNER).to.equal('1');
        expect(container.mounts?.[0]).to.deep.equal({
            type: 'bind',
            source: path.join(dir, 'esphome.0'),
            target: '/config',
        });
        expect(logs.error).to.deep.equal([]);
        expect(plugin.readyCalls).to.equal(1);
    });

    it('does not start the container when the ioBroker user cannot write the chosen directory', async function () {
        if (process.platform === 'win32' || !process.getuid?.()) {
            // file modes do not apply on Windows or to root
            this.skip();
        }
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);
        const configDir = path.join(dir, 'esphome.0');
        await fsPromises.mkdir(configDir);
        await fsPromises.chmod(configDir, 0o555);
        try {
            await createDashboard(config, plugin, true).startDockerContainer('2026.6.5');
        } finally {
            await fsPromises.chmod(configDir, 0o755);
        }

        expect(plugin.readyCalls).to.equal(0);
        expect(logs.error).to.have.length(1);
        expect(logs.error[0]).to.include('EACCES').and.to.include('read and write permission');
        expect(logs.states['_ESPHomeDashboard.status']).to.equal('failed');
    });

    it('passes the login to the container', async () => {
        const config = {
            ...native,
            ESPHomeDashboardEnabled: true,
            ESPHomeDashboardDocker: true,
            ESPHomeDashboardUsername: 'admin',
            ESPHomeDashboardPassword: 'secret',
        };
        const plugin = await createDockerPlugin(config);

        await createDashboard(config, plugin).startDockerContainer('2026.6.5');

        // ESPHOME_* for ESPHome Device Builder (image >= 2026.6.0), USERNAME / PASSWORD for older images
        expect(plugin.configurations[0].environment).to.deep.equal({
            ESPHOME_USERNAME: 'admin',
            ESPHOME_PASSWORD: 'secret',
            USERNAME: 'admin',
            PASSWORD: 'secret',
            ...containerHostEnvironment(),
        });
        expect(logs.info.some(msg => msg.includes('protected by a login, username: admin'))).to.equal(true);
        expect(logs.info.some(msg => msg.includes('secret'))).to.equal(false);
    });

    it('uses the newest stable image when no version is known', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);

        await createDashboard(config, plugin).startDockerContainer('');

        expect(plugin.configurations[0].image).to.equal('ghcr.io/esphome/esphome:stable');
        // "stable" moves on with every release: pulled again on every start
        expect(plugin.configurations[0].iobAutoImageUpdate).to.equal(true);
        expect(plugin.readyCalls).to.equal(1);
    });

    it('reports an error when Docker is not available or the image could not be pulled', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config, null);

        await createDashboard(config, plugin).startDockerContainer('2026.6.5');

        expect(logs.error).to.have.length(1);
        expect(logs.error[0]).to.include('was not created');
        expect(logs.error[0]).to.include('Docker is not installed or not running');
        expect(logs.timers).to.have.length(0);
        // Recorded before the start, a later start without Docker Integration finds nothing to remove then
        expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal('iob_esphome_0_esphome');
        // The dashboard tab of admin shows the error instead of waiting
        expect(logs.states['_ESPHomeDashboard.status']).to.equal('failed');
        await settle();
        expect(logs.states['_ESPHomeDashboard.startLog']).to.include('was not created');
    });

    it('records the container before it can exist, so a container created while the process ends is removed later', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);
        let recorded: unknown;
        plugin.onReady = () => (recorded = logs.states['_ESPHomeDashboard.dockerContainer']);

        await createDashboard(config, plugin).startDockerContainer('2026.6.5');

        // the name the docker plugin gives the service "esphome" of instance 0
        expect(recorded).to.equal('iob_esphome_0_esphome');
    });

    it('knows the container name the docker plugin uses', () => {
        expect(ownContainerName('esphome.0', 'esphome')).to.equal('iob_esphome_0_esphome');
        expect(ownContainerName('esphome.12', 'esphome')).to.equal('iob_esphome_12_esphome');
        // already renamed by the docker plugin
        expect(ownContainerName('esphome.0', 'iob_esphome_0_esphome')).to.equal('iob_esphome_0_esphome');
        expect(ownContainerName('esphome.0', undefined)).to.equal('iob_esphome_0');
    });

    it('reports an error when the container does not run, but keeps checking it', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config, 'exited');

        await createDashboard(config, plugin).startDockerContainer('2026.6.5');

        expect(logs.error).to.have.length(1);
        expect(logs.error[0]).to.include('is not running (exited)');
        // the docker plugin starts it again, info.connectedDevices follows once the dashboard answers
        expect(logs.timers).to.have.length(1);
        expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal(plugin.configurations[0].name);
    });

    it('stops the container when the instance unloaded while it was started', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);
        const dashboard = createDashboard(config, plugin);
        // The plugin already stopped its containers on unload, before this one existed
        plugin.onReady = () => void dashboard.stop();

        await dashboard.startDockerContainer('2026.6.5');

        expect(plugin.stopped).to.deep.equal([plugin.configurations[0].name]);
        expect(logs.error).to.deep.equal([]);
        expect(logs.timers).to.have.length(0);
    });

    it('unloads only after a pending container start stopped the container', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);
        const dashboard = createDashboard(config, plugin);
        // The image is still being pulled when the instance unloads
        let pulled: () => void = () => {};
        plugin.instanceIsReady = (): Promise<void> => new Promise(resolve => (pulled = resolve));
        (dashboard as unknown as { dockerStart: Promise<void> }).dockerStart =
            dashboard.startDockerContainer('2026.6.5');

        let unloaded = false;
        const stopped = dashboard.stop().then(() => (unloaded = true));
        await new Promise(resolve => setImmediate(resolve));
        expect(unloaded).to.equal(false);

        pulled();
        await stopped;
        expect(plugin.stopped).to.deep.equal([plugin.configurations[0].name]);
    });

    it('does not wait on unload when no container is being started', async () => {
        const dashboard = createDashboard({ ...native }, null);
        await dashboard.stop();
        expect(logs.error).to.deep.equal([]);
    });

    it('updates info.connectedDevices whenever the dashboard of the container starts or stops answering', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);
        const dashboard = createDashboard(config, plugin);
        let reachable = false;
        (dashboard as unknown as { isReachable: () => Promise<boolean> }).isReachable = () =>
            Promise.resolve(reachable);
        await dashboard.startDockerContainer('2026.6.5');

        /** Run the last check the dashboard scheduled */
        const check = (): Promise<void> => logs.callbacks[logs.callbacks.length - 1]();

        await check();
        expect(dashboard.isReady()).to.equal(false);
        expect(logs.connectionUpdates).to.equal(0);

        reachable = true;
        await check();
        expect(dashboard.isReady()).to.equal(true);
        expect(logs.connectionUpdates).to.equal(1);

        // still checked: the container can stop at any time
        await check();
        expect(logs.connectionUpdates).to.equal(1);
        reachable = false;
        await check();
        expect(dashboard.isReady()).to.equal(false);
        expect(logs.connectionUpdates).to.equal(2);
        expect(logs.warn).to.have.length(1);
        expect(logs.timers).to.have.length(5);

        await dashboard.stop();
        await check();
        expect(logs.timers).to.have.length(5);
    });

    it('is not ready while the container does not run, although something answers on its port', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
        const plugin = await createDockerPlugin(config);
        const dashboard = createDashboard(config, plugin);
        // e.g. another dashboard holds the port, the container of this instance cannot bind it
        (dashboard as unknown as { isReachable: () => Promise<boolean> }).isReachable = () => Promise.resolve(true);
        await dashboard.startDockerContainer('2026.6.5');
        const check = (): Promise<void> => logs.callbacks[logs.callbacks.length - 1]();

        plugin.status = 'exited';
        await check();
        expect(dashboard.isReady()).to.equal(false);
        expect(logs.connectionUpdates).to.equal(0);

        // started again by the docker plugin
        plugin.status = 'running';
        await check();
        expect(dashboard.isReady()).to.equal(true);
        expect(logs.connectionUpdates).to.equal(1);
    });

    it('reports an error and starts nothing without the docker plugin', async () => {
        const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };

        await createDashboard(config, null).startDockerContainer('2026.6.5');

        expect(logs.error).to.have.length(1);
        expect(logs.error[0]).to.include('docker plugin of ioBroker is not loaded');
    });

    describe('dashboard tab of admin', () => {
        it('shows the start log while the dashboard starts and the dashboard once it answers', async () => {
            const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
            const plugin = await createDockerPlugin(config);
            const dashboard = createDashboard(config, plugin);
            let reachable = false;
            (dashboard as unknown as { isReachable: () => Promise<boolean> }).isReachable = () =>
                Promise.resolve(reachable);
            await dashboard.startDockerContainer('2026.6.5');
            const check = (): Promise<void> => logs.callbacks[logs.callbacks.length - 1]();
            await settle();

            const log = String(logs.states['_ESPHomeDashboard.startLog']);
            expect(log).to.include('Pulling the image takes several minutes');
            expect(log).to.include('is running, waiting for the dashboard to answer');
            // checked often until it answers, the tab waits for it
            expect(logs.timers).to.deep.equal([5000]);

            await check();
            reachable = true;
            await check();
            expect(dashboard.getStatus()).to.equal('running');
            expect(logs.states['_ESPHomeDashboard.status']).to.equal('running');
            expect(logs.timers).to.deep.equal([5000, 5000, 60000]);

            reachable = false;
            await check();
            expect(logs.states['_ESPHomeDashboard.status']).to.equal('starting');
            await settle();
            expect(logs.states['_ESPHomeDashboard.startLog']).to.include('not reachable on port 6052 any more');
            expect(logs.timers[logs.timers.length - 1]).to.equal(5000);

            await dashboard.stop();
            expect(logs.states['_ESPHomeDashboard.status']).to.equal('stopped');
        });

        it('keeps only the last lines of the start log and stores none while the dashboard answers', async () => {
            const config = { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardDocker: true };
            const dashboard = createDashboard(config, null);
            const internal = dashboard as unknown as {
                appendStartLog: (text: string) => void;
                setStatus: (status: string) => Promise<void>;
            };

            internal.appendStartLog(Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n'));
            await settle();
            const lines = String(logs.states['_ESPHomeDashboard.startLog']).split('\n');
            expect(lines).to.have.length(60);
            expect(lines[0]).to.match(/^\d\d:\d\d:\d\d line 40$/);
            expect(lines[59]).to.match(/ line 99$/);

            await internal.setStatus('running');
            internal.appendStartLog('GET /devices 200');
            await settle();
            expect(logs.states['_ESPHomeDashboard.startLog']).not.to.include('GET /devices');

            // shown again as soon as the dashboard stops answering
            await internal.setStatus('failed');
            await settle();
            expect(logs.states['_ESPHomeDashboard.startLog']).to.include('GET /devices');
        });

        it('shows every info, warning and error of the dashboard in the start log, but no debug messages', async () => {
            const config = { ...native, ESPHomeDashboardEnabled: true };
            const dashboard = createDashboard(config, null);
            const internal = dashboard as unknown as {
                log: ioBroker.Logger;
                errorHandler: (codepart: string, error: unknown) => void;
            };
            internal.log.info('info message');
            internal.log.warn('warn message');
            internal.log.error('error message');
            internal.log.debug('debug message');
            internal.errorHandler('[codepart]', new Error('boom'));
            await settle();

            // also in the log of the instance
            expect(logs.info).to.include('info message');
            expect(logs.warn).to.include('warn message');
            expect(logs.error).to.include('error message');
            expect(logs.error).to.include('[codepart] Error: boom');
            const log = String(logs.states['_ESPHomeDashboard.startLog']);
            for (const text of ['info message', 'warn message', 'error message', '[codepart] Error: boom']) {
                expect(log).to.include(text);
            }
            expect(log).not.to.include('debug message');
        });

        it('labels every status value in common.states of the status state', () => {
            expect(Object.keys(stateAttr.dashboardStatus.states ?? {})).to.deep.equal([...DASHBOARD_STATUSES]);
        });

        it('reports a stopped dashboard process as failed', async () => {
            const config = { ...native, ESPHomeDashboardEnabled: true };
            const dashboard = createDashboard(config, null);
            (dashboard as unknown as { onDashboardStopped: () => void }).onDashboardStopped();
            await settle();
            expect(logs.states['_ESPHomeDashboard.status']).to.equal('failed');
            expect(logs.connectionUpdates).to.equal(1);
        });

        it('answers the tab with the URL of the dashboard', () => {
            const config = { ...native, ESPHomeDashboardUrl: 'http://192.168.1.2:6052' };
            expect(createDashboard(config, null).getTabData()).to.deep.equal({
                data: { dashboardUrl: 'http://192.168.1.2:6052' },
            });
        });

        it('defines a tab that shows the dashboard only once it answers', () => {
            const tab = readFileSync(path.join(adapterDir, 'admin', 'jsonTab.json5'), 'utf8');
            expect(tab).to.include('"command": "getDashboardTab"');
            const iframe = /"dashboardUrl": \{[\s\S]*?\n\t\t\}/.exec(tab)![0];
            expect(iframe).to.include('"type": "iframe"');
            expect(iframe).to.include('"dependsOnStates": { "status": "._ESPHomeDashboard.status" }');
            expect(iframe).to.include("_states.status?.val !== 'running'");
            const ioPackage = JSON.parse(readFileSync(path.join(adapterDir, 'io-package.json'), 'utf8')) as {
                common: { adminTab: { link: string }; adminUI: { tab: string } };
            };
            expect(ioPackage.common.adminTab.link).to.equal('jsonTab.json5');
            expect(ioPackage.common.adminUI.tab).to.equal('json');
        });

        it('has a translation of every text of the tab', () => {
            const tab = readFileSync(path.join(adapterDir, 'admin', 'jsonTab.json5'), 'utf8');
            const keys = [...tab.matchAll(/"text": "([^"]+)"/g)].map(match => match[1]);
            expect(keys).to.have.length.greaterThan(5);
            for (const lang of ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn']) {
                const words = JSON.parse(
                    readFileSync(path.join(adapterDir, 'admin', 'i18n', `${lang}.json`), 'utf8'),
                ) as Record<string, string>;
                for (const key of keys) {
                    expect(words[key], `${key} in ${lang}`).to.be.a('string').and.not.equal('');
                }
            }
        });
    });

    describe('container left behind', () => {
        /** Docker manager created by removeLeftoverContainer(), with what it was asked */
        interface TestManager {
            containers: { names: string; status: string }[];
            removed: string[];
            removeError: string;
            /** containerRemove() throws, like with the Docker API */
            removeThrows?: boolean;
            /** containerList() throws, like the Docker API when the daemon cannot be reached */
            listThrows?: boolean;
            /** Result of getDockerDaemonInfo(), driver "socket" (Docker API) if not set */
            daemon?: { driver: string; daemonRunning: boolean };
            destroyed?: number;
        }

        /**
         * Dashboard with a stubbed docker manager
         *
         * @param manager - what the docker manager knows and records
         * @param created - counts the created docker managers
         * @param created.count - number of created docker managers
         */
        function createCleanupDashboard(manager: TestManager, created: { count: number }): Dashboard {
            const dashboard = createDashboard({ ...native }, null);
            dashboard.createDockerManager = () => {
                created.count++;
                return {
                    isReady: () => Promise.resolve(),
                    containerList: () =>
                        manager.listThrows
                            ? Promise.reject(new Error('connect ENOENT /var/run/docker.sock'))
                            : Promise.resolve(manager.containers),
                    getDockerDaemonInfo: () =>
                        Promise.resolve(manager.daemon ?? { driver: 'socket', daemonRunning: true }),
                    containerRemove: (name: string) => {
                        manager.removed.push(name);
                        if (manager.removeThrows) {
                            return Promise.reject(new Error(manager.removeError));
                        }
                        return Promise.resolve({ stdout: '', stderr: manager.removeError });
                    },
                    destroy: () => {
                        manager.destroyed = (manager.destroyed ?? 0) + 1;
                        return Promise.resolve();
                    },
                } as unknown as ReturnType<Dashboard['createDockerManager']>;
            };
            return dashboard;
        }

        it('does not contact Docker when no container was created before', async () => {
            const created = { count: 0 };
            await createCleanupDashboard(
                { containers: [], removed: [], removeError: '' },
                created,
            ).removeLeftoverContainer();
            expect(created.count).to.equal(0);
        });

        it('removes the container of the instance', async () => {
            const created = { count: 0 };
            const manager = {
                containers: [
                    { names: 'other', status: 'running' },
                    { names: 'iob_esphome_0_esphome', status: 'running' },
                ],
                removed: [],
                removeError: '',
            };
            logs.states['_ESPHomeDashboard.dockerContainer'] = 'iob_esphome_0_esphome';

            await createCleanupDashboard(manager, created).removeLeftoverContainer();

            expect(manager.removed).to.deep.equal(['iob_esphome_0_esphome']);
            expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal('');
            expect(logs.error).to.deep.equal([]);
        });

        it('forgets a container which no longer exists', async () => {
            const created = { count: 0 };
            const manager = { containers: [], removed: [], removeError: '' };
            logs.states['_ESPHomeDashboard.dockerContainer'] = 'iob_esphome_0_esphome';

            await createCleanupDashboard(manager, created).removeLeftoverContainer();

            expect(manager.removed).to.deep.equal([]);
            expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal('');
        });

        it('keeps the container name when the Docker API cannot be reached', async () => {
            const created = { count: 0 };
            const manager: TestManager = { containers: [], removed: [], removeError: '', listThrows: true };
            logs.states['_ESPHomeDashboard.dockerContainer'] = 'iob_esphome_0_esphome';

            await createCleanupDashboard(manager, created).removeLeftoverContainer();

            expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal('iob_esphome_0_esphome');
            // no error (Sentry) for a stopped Docker
            expect(logs.error).to.deep.equal([]);
            expect(manager.destroyed).to.equal(1);
        });

        it('keeps the container name when the docker CLI lists nothing because Docker does not run', async () => {
            const created = { count: 0 };
            const manager: TestManager = {
                containers: [],
                removed: [],
                removeError: '',
                daemon: { driver: 'cli', daemonRunning: false },
            };
            logs.states['_ESPHomeDashboard.dockerContainer'] = 'iob_esphome_0_esphome';

            await createCleanupDashboard(manager, created).removeLeftoverContainer();

            expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal('iob_esphome_0_esphome');
            expect(logs.error).to.deep.equal([]);
        });

        it('forgets the container when the running Docker of the CLI lists no containers', async () => {
            const created = { count: 0 };
            const manager: TestManager = {
                containers: [],
                removed: [],
                removeError: '',
                daemon: { driver: 'cli', daemonRunning: true },
            };
            logs.states['_ESPHomeDashboard.dockerContainer'] = 'iob_esphome_0_esphome';

            await createCleanupDashboard(manager, created).removeLeftoverContainer();

            expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal('');
        });

        it('tries again on the next start when the container could not be removed', async () => {
            const created = { count: 0 };
            const manager: TestManager = {
                containers: [{ names: 'iob_esphome_0_esphome', status: 'running' }],
                removed: [],
                removeError: 'permission denied',
            };
            logs.states['_ESPHomeDashboard.dockerContainer'] = 'iob_esphome_0_esphome';

            await createCleanupDashboard(manager, created).removeLeftoverContainer();

            expect(logs.warn).to.have.length(1);
            expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal('iob_esphome_0_esphome');
            expect(manager.destroyed).to.equal(1);
        });

        it('only warns when the Docker API refuses to remove the container', async () => {
            const created = { count: 0 };
            const manager: TestManager = {
                containers: [{ names: 'iob_esphome_0_esphome', status: 'running' }],
                removed: [],
                removeError: 'permission denied',
                removeThrows: true,
            };
            logs.states['_ESPHomeDashboard.dockerContainer'] = 'iob_esphome_0_esphome';

            await createCleanupDashboard(manager, created).removeLeftoverContainer();

            // not reported as error (Sentry), tried again on the next start
            expect(logs.error).to.deep.equal([]);
            expect(logs.warn).to.have.length(1);
            expect(logs.warn[0]).to.include('permission denied');
            expect(logs.states['_ESPHomeDashboard.dockerContainer']).to.equal('iob_esphome_0_esphome');
            expect(manager.destroyed).to.equal(1);
        });
    });

    describe('port of the dashboard', () => {
        it('does nothing with js-controller < 8', async () => {
            await createDashboard({ ...native, ESPHomeDashboardEnabled: true }, null).registerDashboardPort();
            expect(logs.warn).to.deep.equal([]);
        });

        it('registers the port and warns when another instance holds it (js-controller >= 8)', async () => {
            const dashboard = createDashboard(
                { ...native, ESPHomeDashboardEnabled: true, ESPHomeDashboardPort: 6060 },
                null,
            );
            const registered: unknown[] = [];
            const adapter = (dashboard as unknown as { adapter: Record<string, unknown> }).adapter;
            adapter.checkUsedResource = (_type: string, data: unknown) => {
                expect(data).to.deep.equal({ port: 6060 });
                return Promise.resolve([{ instance: 'system.adapter.other.0' }]);
            };
            adapter.registerUsedResource = (type: string, data: unknown) => {
                registered.push({ type, data });
                return Promise.resolve();
            };

            await dashboard.registerDashboardPort();

            expect(registered).to.deep.equal([{ type: 'tcpPort', data: { port: 6060 } }]);
            expect(logs.warn).to.have.length(1);
            expect(logs.warn[0]).to.include('system.adapter.other.0');
        });

        it('only warns when the host refuses the registration', async () => {
            const dashboard = createDashboard({ ...native, ESPHomeDashboardEnabled: true }, null);
            const adapter = (dashboard as unknown as { adapter: Record<string, unknown> }).adapter;
            adapter.registerUsedResource = () => Promise.reject(new Error('refused'));

            await dashboard.registerDashboardPort();

            expect(logs.error).to.deep.equal([]);
            expect(logs.warn).to.have.length(1);
        });
    });
});

describe('dashboardCredentials', () => {
    it('leaves the dashboard unprotected by default', () => {
        expect(native.ESPHomeDashboardUsername).to.equal('');
        expect(native.ESPHomeDashboardPassword).to.equal('');
        // USERNAME is the OS user, it is kept; the empty PASSWORD disables the login of both dashboards
        expect(dashboardCredentials(native)).to.deep.equal({
            ESPHOME_USERNAME: '',
            ESPHOME_PASSWORD: '',
            PASSWORD: '',
        });
    });

    it('needs both username and password', () => {
        const unprotected = { ESPHOME_USERNAME: '', ESPHOME_PASSWORD: '', PASSWORD: '' };
        expect(dashboardCredentials({ ESPHomeDashboardUsername: 'admin', ESPHomeDashboardPassword: '' })).to.deep.equal(
            unprotected,
        );
        expect(
            dashboardCredentials({ ESPHomeDashboardUsername: ' ', ESPHomeDashboardPassword: 'secret' }),
        ).to.deep.equal(unprotected);
    });

    it('sets the variables of ESPHome Device Builder and of the older dashboard', () => {
        expect(
            dashboardCredentials({ ESPHomeDashboardUsername: ' admin ', ESPHomeDashboardPassword: ' secret ' }),
        ).to.deep.equal({
            ESPHOME_USERNAME: 'admin',
            ESPHOME_PASSWORD: ' secret ',
            USERNAME: 'admin',
            PASSWORD: ' secret ',
        });
    });
});

describe('containerHostEnvironment', () => {
    it('passes the user of the instance and its time zone', () => {
        expect(containerHostEnvironment({ uid: 1001, gid: 1002, timeZone: 'Europe/Vienna' })).to.deep.equal({
            IOBROKER_UID: '1001',
            IOBROKER_GID: '1002',
            TZ: 'Europe/Vienna',
        });
    });

    it('passes the supplementary groups of the instance', () => {
        expect(
            containerHostEnvironment({ uid: 1001, gid: 1002, groups: [1002, 20, 997, 20], timeZone: 'UTC' }),
        ).to.deep.equal({
            IOBROKER_UID: '1001',
            IOBROKER_GID: '1002',
            IOBROKER_GROUPS: '1002,20,997',
            TZ: 'UTC',
        });
        // no groups without a user to run as
        expect(containerHostEnvironment({ uid: 0, gid: 0, groups: [0, 20], timeZone: 'UTC' })).to.deep.equal({
            TZ: 'UTC',
        });
        expect(containerHostEnvironment({ uid: 1001, gid: 1002, groups: [], timeZone: 'UTC' })).to.not.have.property(
            'IOBROKER_GROUPS',
        );
    });

    it('keeps root where ioBroker runs as root or there are no user ids (Windows)', () => {
        expect(containerHostEnvironment({ uid: 0, gid: 0, timeZone: 'UTC' })).to.deep.equal({ TZ: 'UTC' });
        expect(containerHostEnvironment({ timeZone: 'America/Argentina/Buenos_Aires' })).to.deep.equal({
            TZ: 'America/Argentina/Buenos_Aires',
        });
    });

    it('sets no time zone when the one of the host is unknown', () => {
        expect(containerHostEnvironment({ uid: 0, gid: 0, timeZone: 'Etc/Unknown' })).to.deep.equal({});
        expect(containerHostEnvironment({ uid: 0, gid: 0 })).to.deep.equal({});
        expect(containerHostEnvironment({ uid: 0, gid: 0, timeZone: ':/etc/localtime' })).to.deep.equal({});
    });

    it('reads user and time zone of this process by default', () => {
        expect(containerHostEnvironment().TZ).to.equal(Intl.DateTimeFormat().resolvedOptions().timeZone);
    });
});

describe('pythonVersion', () => {
    it('keeps Python 3.13.2 by default', () => {
        expect(native.PythonVersion).to.equal(DEFAULT_PYTHON_VERSION);
        expect(pythonVersion(native)).to.equal('3.13.2');
    });

    it('accepts versions and ranges', () => {
        for (const version of ['3.12', '3.14.1', '~3.12.0', '^3', '3.13.x']) {
            expect(pythonVersion({ PythonVersion: ` ${version} ` })).to.equal(version);
        }
    });

    it('falls back to the default for empty or invalid values', () => {
        for (const version of ['', '   ', 'latest', '3.12; rm -rf /', '>=3.11']) {
            expect(pythonVersion({ PythonVersion: version })).to.equal(DEFAULT_PYTHON_VERSION);
        }
    });
});

describe('ensureConfigDirectory', () => {
    let dir: string;
    let lines: { level: string; message: string }[];
    const log = {
        debug: (message: string): void => void lines.push({ level: 'debug', message }),
        error: (message: string): void => void lines.push({ level: 'error', message }),
    };

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'esphome-configdir-'));
        lines = [];
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it('creates the directory, also with missing parents', async () => {
        const target = path.join(dir, 'esphome.0', 'config');

        expect(await ensureConfigDirectory(target, log)).to.be.true;
        expect((await stat(target)).isDirectory()).to.be.true;
        expect(lines.filter(line => line.level === 'error')).to.deep.equal([]);
    });

    it('accepts an existing directory without an error', async () => {
        expect(await ensureConfigDirectory(dir, log)).to.be.true;
        expect(lines.filter(line => line.level === 'error')).to.deep.equal([]);
    });

    it('logs an error with the code when the directory cannot be created', async () => {
        const file = path.join(dir, 'file');
        writeFileSync(file, '');

        expect(await ensureConfigDirectory(path.join(file, 'config'), log)).to.be.false;
        const errors = lines.filter(line => line.level === 'error');
        expect(errors).to.have.length(1);
        expect(errors[0].message).to.include('ENOTDIR');
        expect(errors[0].message).not.to.include('iobroker fix');
    });

    it('refuses a chosen directory the ioBroker user cannot write, without "iobroker fix"', async function () {
        if (process.platform === 'win32' || !process.getuid?.()) {
            this.skip();
        }
        await fsPromises.chmod(dir, 0o555);
        try {
            expect(await ensureConfigDirectory(dir, log, true)).to.be.false;
            // the default directory is not checked: the container hands it over to the ioBroker user
            expect(await ensureConfigDirectory(dir, log)).to.be.true;
        } finally {
            await fsPromises.chmod(dir, 0o755);
        }
        const errors = lines.filter(line => line.level === 'error');
        expect(errors).to.have.length(1);
        expect(errors[0].message).to.include('EACCES').and.to.include('read and write permission');
        expect(errors[0].message).not.to.include('iobroker fix');
    });

    it('asks for "iobroker fix" on a permission error', async () => {
        const original = fsPromises.mkdir;
        fsPromises.mkdir = (() =>
            Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }))) as typeof original;
        try {
            expect(await ensureConfigDirectory(path.join(dir, 'config'), log)).to.be.false;
        } finally {
            fsPromises.mkdir = original;
        }
        const errors = lines.filter(line => line.level === 'error');
        expect(errors).to.have.length(1);
        expect(errors[0].message).to.include('EACCES').and.to.include('iobroker fix');
    });
});
