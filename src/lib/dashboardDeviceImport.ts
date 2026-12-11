import { isIP, isIPv6 } from 'node:net';
import { buildDashboardUrl, type ConfiguredDevice, type DeviceConfig } from './dashboardApi';

type DashboardSettings = Pick<
    ioBroker.AdapterConfig,
    | 'ESPHomeDashboardEnabled'
    | 'ESPHomeDashboardPort'
    | 'ESPHomeDashboardUrl'
    | 'ESPHomeDashboardUsername'
    | 'ESPHomeDashboardPassword'
>;

/** Dashboard metadata used by the device manager, without access credentials */
export interface DashboardCandidate {
    /** Configuration filename used in json-config queries */
    configuration: string;
    /** Display name for the device card */
    name: string;
    /** Address of the native API endpoint */
    address?: string;
    /** Normalized MAC address, when available */
    mac?: string;
}

/** Native API credentials already read from the dashboard */
export interface DashboardDeviceCredentials {
    /** Noise pre-shared key in base64 */
    encryptionKey?: string;
    /** API password of older firmware */
    apiPassword?: string;
}

/**
 * Connection settings for the dashboard API on the adapter host.
 *
 * @param config - Adapter dashboard settings
 */
export function dashboardConnection(config: DashboardSettings): { url: string; authorization?: string } {
    const url = config.ESPHomeDashboardEnabled
        ? buildDashboardUrl('localhost', config.ESPHomeDashboardPort || 6052)
        : (config.ESPHomeDashboardUrl?.trim() ?? '');
    const username = config.ESPHomeDashboardUsername?.trim();
    const password = config.ESPHomeDashboardPassword;
    const authorization =
        username && password ? `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` : undefined;
    return { url, authorization };
}

/**
 * Normalize an IP address or DNS name for matching device identities.
 *
 * @param value - Address of a native API endpoint
 */
export function normalizeDeviceAddress(value: string): string {
    const address = value.trim().replace(/^\[(.*)\]$/, '$1');
    if (isIPv6(address)) {
        const [ip, zone] = address.split('%');
        const normalized = new URL(`http://[${ip}]`).hostname.slice(1, -1);
        return zone ? `${normalized}%${zone}` : normalized;
    }
    return address.toLowerCase().replace(/\.$/, '');
}

/**
 * Normalize a MAC address and disregard missing or malformed values.
 *
 * @param value - MAC address supplied by ESPHome
 */
export function normalizeDeviceMac(value?: string | null): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const mac = value.replace(/[:-]/g, '').toLowerCase();
    return /^[\da-f]{12}$/.test(mac) && mac !== '000000000000' ? mac : undefined;
}

/**
 * Select the fields the device manager needs from the dashboard's device list.
 *
 * @param entry - Device reported by the dashboard
 */
export function dashboardCandidate(entry: ConfiguredDevice): DashboardCandidate | undefined {
    if (!entry || typeof entry.configuration !== 'string' || !entry.configuration.trim()) {
        return undefined;
    }
    const rawAddress = typeof entry.address === 'string' ? entry.address.trim().replace(/^\[(.*)\]$/, '$1') : '';
    const address =
        isIP(rawAddress) || /^(?=.{1,254}$)[\da-z_-]+(?:\.[\da-z_-]+)*\.?$/i.test(rawAddress) ? rawAddress : undefined;
    const name = [entry.friendly_name, entry.name].find(value => typeof value === 'string' && value.trim());
    return {
        configuration: entry.configuration,
        name: name?.trim() || entry.configuration,
        address,
        mac: normalizeDeviceMac(entry.mac_address) ?? normalizeDeviceMac(entry.mac),
    };
}

/**
 * Read the native API credentials from a resolved dashboard configuration.
 *
 * @param config - Result of the dashboard's json-config endpoint
 */
export function dashboardDeviceCredentials(
    config: DeviceConfig | null,
): DashboardDeviceCredentials | 'manual' | 'no-api' {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return 'manual';
    }
    if (!Object.hasOwn(config, 'api')) {
        return 'no-api';
    }
    const { api } = config;
    // An empty api: is represented as null in older dashboards.
    if (api === null) {
        return {};
    }
    if (!api || typeof api !== 'object' || Array.isArray(api)) {
        return 'manual';
    }
    if (api.encryption != null) {
        const key = api.encryption.key;
        // Noise requires a canonical base64-encoded key of exactly 32 bytes.
        return typeof key === 'string' &&
            /^[A-Za-z0-9+/]{43}=$/.test(key) &&
            Buffer.from(key, 'base64').toString('base64') === key
            ? { encryptionKey: key }
            : 'manual';
    }
    return api.password === undefined || typeof api.password === 'string' ? { apiPassword: api.password } : 'manual';
}
