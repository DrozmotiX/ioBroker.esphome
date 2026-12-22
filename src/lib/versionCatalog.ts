/**
 * Version catalog: the versions of ESPHome, Pillow, ESPHome Device Builder and the ESPHome Docker image which can be
 * selected in the adapter configuration, and the ESPHome version verified by our CI ("Latest verified").
 *
 * scripts/versionCatalog.ts generates it, .github/workflows/version-catalog.yml publishes it on GitHub Pages and
 * versionManager.ts loads it. Kept free of ioBroker and network access, as all three (and scripts/postbuild.js) use it.
 * Documentation: docs/en/05.hintergrund/03.versionskatalog.md
 */

import { compareVersions } from './dashboardRequirements';

/**
 * Version of the catalog format. A catalog with another one is refused, so a change old adapters cannot read needs a
 * file of its own next to versions.json. New optional fields do not need a new version, unknown fields are ignored.
 */
export const CATALOG_SCHEMA_VERSION = 1;

/** Setting: newest ESPHome version tested by our CI, the default */
export const LATEST_VERIFIED = 'Latest verified';
/** Setting: newest stable ESPHome version, tested or not */
export const ALWAYS_LAST_AVAILABLE = 'Always last available';

/** Value of the version setting which is resolved with the catalog on every start of the dashboard */
export type DynamicVersion = typeof LATEST_VERIFIED | typeof ALWAYS_LAST_AVAILABLE;

/** Content of versions.json. All lists hold stable versions only, newest first. */
export interface VersionCatalog {
    /** Version of the format */
    schemaVersion: typeof CATALOG_SCHEMA_VERSION;
    /** Time of the last change of the content (ISO 8601), not of the last check */
    updatedAt: string;
    /** Python package of ESPHome */
    esphome: {
        /** Newest version */
        latest: string;
        /** Version of requirements.txt on main, tested by our CI */
        latestVerified: string;
        /** All versions which were not withdrawn */
        versions: string[];
    };
    /** Python package Pillow */
    pillow: { versions: string[] };
    /** Python package ESPHome Device Builder */
    deviceBuilder: { versions: string[] };
    /** Tags of the image ghcr.io/esphome/esphome, not every version of the Python package has one */
    docker: { latest: string; versions: string[] };
}

/**
 * Whether a version is a stable release. Alpha, beta, release candidate, development and post releases are not: they
 * are never part of the catalog, but can be typed in the adapter configuration.
 *
 * @param version - version or image tag
 * @returns true for versions like 2026.11.2 or 12.2.0
 */
export function isStableVersion(version: unknown): version is string {
    return typeof version === 'string' && /^\d+(\.\d+)+$/.test(version);
}

/**
 * Sort versions numerically, newest first, without duplicates
 *
 * @param versions - stable versions in any order
 * @returns a new list
 */
export function sortVersions(versions: Iterable<string>): string[] {
    return [...new Set(versions)].sort((a, b) => compareVersions(b, a));
}

/**
 * Read the object of one component
 *
 * @param catalog - parsed JSON of the catalog
 * @param component - name of the component
 * @returns the object
 * @throws {Error} when it is missing
 */
function readComponent(catalog: Record<string, unknown>, component: string): Record<string, unknown> {
    const value = catalog[component];
    if (!value || typeof value !== 'object') {
        throw new Error(`"${component}" is missing`);
    }
    return value as Record<string, unknown>;
}

/**
 * Read the version list of one component
 *
 * @param catalog - parsed JSON of the catalog
 * @param component - name of the component
 * @returns the versions, newest first
 * @throws {Error} when the list is missing, empty or holds anything but stable versions
 */
function readVersions(catalog: Record<string, unknown>, component: string): string[] {
    const { versions } = readComponent(catalog, component);
    if (!Array.isArray(versions) || !versions.length) {
        throw new Error(`"${component}.versions" is missing or empty`);
    }
    // They end up in pip requirements and image tags
    if (!versions.every(isStableVersion)) {
        throw new Error(`"${component}.versions" holds an invalid version`);
    }
    return sortVersions(versions);
}

/**
 * Validate a version catalog
 *
 * @param data - parsed JSON
 * @returns the catalog with the known fields only, lists sorted
 * @throws {Error} with the reason when it is not a complete catalog of the supported schema version
 */
export function parseVersionCatalog(data: unknown): VersionCatalog {
    if (!data || typeof data !== 'object') {
        throw new Error('not an object');
    }
    const catalog = data as Record<string, unknown>;
    if (catalog.schemaVersion !== CATALOG_SCHEMA_VERSION) {
        throw new Error(`unsupported schema version ${JSON.stringify(catalog.schemaVersion)}`);
    }
    const { updatedAt } = catalog;
    if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) {
        throw new Error('"updatedAt" is not a date');
    }
    const esphome = readVersions(catalog, 'esphome');
    const docker = readVersions(catalog, 'docker');
    for (const [component, versions] of [
        ['esphome', esphome],
        ['docker', docker],
    ] as const) {
        if (readComponent(catalog, component).latest !== versions[0]) {
            throw new Error(`"${component}.latest" is not the newest version`);
        }
    }
    // Not necessarily part of the list: ESPHome may withdraw a version after it was verified
    const { latestVerified } = readComponent(catalog, 'esphome');
    if (!isStableVersion(latestVerified)) {
        throw new Error('"esphome.latestVerified" is not a stable version');
    }
    return {
        schemaVersion: CATALOG_SCHEMA_VERSION,
        updatedAt,
        esphome: { latest: esphome[0], latestVerified, versions: esphome },
        pillow: { versions: readVersions(catalog, 'pillow') },
        deviceBuilder: { versions: readVersions(catalog, 'deviceBuilder') },
        docker: { latest: docker[0], versions: docker },
    };
}

/**
 * Read the verified ESPHome version from requirements.txt
 *
 * @param requirements - content of requirements.txt
 * @returns the pinned version
 * @throws {Error} unless exactly one stable ESPHome version is pinned
 */
export function readVerifiedVersion(requirements: string): string {
    const pins = [...requirements.matchAll(/^\s*esphome\s*==\s*([^\s#;]+)/gim)].map(match => match[1]);
    if (pins.length !== 1 || !isStableVersion(pins[0])) {
        throw new Error(
            `requirements.txt has to pin exactly one stable ESPHome version, found: ${pins.join(', ') || 'none'}`,
        );
    }
    return pins[0];
}

/**
 * Set the verified version of a catalog without asking the sources. It passed the native and the Docker tests, so it
 * exists as package and as image and is added to both lists when they are older than it.
 *
 * @param catalog - catalog to start from, not changed
 * @param version - verified version of requirements.txt
 * @returns the new catalog
 */
export function withVerifiedVersion(catalog: VersionCatalog, version: string): VersionCatalog {
    const esphome = sortVersions([...catalog.esphome.versions, version]);
    const docker = sortVersions([...catalog.docker.versions, version]);
    return {
        ...catalog,
        esphome: { latest: esphome[0], latestVerified: version, versions: esphome },
        docker: { latest: docker[0], versions: docker },
    };
}

/**
 * Whether two catalogs offer the same versions, "updatedAt" aside
 *
 * @param a - first catalog
 * @param b - second catalog
 * @returns true when there is nothing to publish
 */
export function sameVersions(a: VersionCatalog, b: VersionCatalog): boolean {
    const content = (catalog: VersionCatalog): string =>
        JSON.stringify(parseVersionCatalog({ ...catalog, updatedAt: '2000-01-01' }));
    return content(a) === content(b);
}

/**
 * Whether the version setting selects a version of the catalog instead of a fixed one
 *
 * The field also accepts free text and shows labels like "Latest verified (recommended): 2026.11.2", so a text
 * starting with one of the options counts as this option. It is never a valid fixed version.
 *
 * @param setting - configured version
 * @returns the option, undefined for a fixed version or an empty setting
 */
export function dynamicVersion(setting: string): DynamicVersion | undefined {
    const text = setting.trim().toLowerCase();
    return ([LATEST_VERIFIED, ALWAYS_LAST_AVAILABLE] as const).find(option => text.startsWith(option.toLowerCase()));
}

/**
 * Resolve a dynamic version setting
 *
 * @param catalog - version catalog
 * @param selection - configured option
 * @param docker - whether the dashboard runs in Docker: the newest image is used then, not the newest package
 * @returns the version to install or the image tag
 */
export function resolveVersion(catalog: VersionCatalog, selection: DynamicVersion, docker: boolean): string {
    if (selection === LATEST_VERIFIED) {
        return catalog.esphome.latestVerified;
    }
    return docker ? catalog.docker.latest : catalog.esphome.latest;
}
