/**
 * Generates the version catalog (src/lib/versionCatalog.ts) from PyPI, the GitHub Container Registry and
 * requirements.txt. Documentation: docs/en/05.hintergrund/03.versionskatalog.md
 *
 *   npm run catalog -- publish <directory>   .github/workflows/version-catalog.yml: writes <directory>/versions.json
 *                                            when the versions differ from the published catalog, sets the output
 *                                            "changed"
 *   npm run catalog -- snapshot              release script: refreshes src/data/versions.json, the catalog shipped
 *                                            with the adapter. Never fails, a release does not depend on it.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import {
    CATALOG_SCHEMA_VERSION,
    isStableVersion,
    parseVersionCatalog,
    readVerifiedVersion,
    sameVersions,
    sortVersions,
    type VersionCatalog,
    withVerifiedVersion,
} from '../src/lib/versionCatalog';
import { CATALOG_URL } from '../src/lib/versionManager';

const ROOT = path.join(__dirname, '..');
const SNAPSHOT_FILE = path.join(ROOT, 'src', 'data', 'versions.json');
const REQUIREMENTS_FILE = path.join(ROOT, 'requirements.txt');

const REGISTRY = 'https://ghcr.io';
const IMAGE = 'esphome/esphome';
const REQUEST_TIMEOUT_MS = 20000;
/** Pauses before the second and third try of a request */
const RETRY_DELAYS_MS = [2000, 5000];
/** Upper limit for the pages of the image tags (1000 each), against an endless loop */
const MAX_TAG_PAGES = 100;

/** Result of {@link generateCatalog} */
export interface GeneratedCatalog {
    /** Complete catalog */
    catalog: VersionCatalog;
    /** Problems which did not prevent the catalog, e.g. a source keeping its previous versions */
    warnings: string[];
}

/** File of the PyPI Simple Index */
interface PypiFile {
    filename: string;
    yanked?: boolean | string;
}

/**
 * Request a URL, trying again after a network error, a rate limit or a server error
 *
 * @param url - address
 * @param headers - request headers
 * @param delays - pauses before the further tries in ms
 * @returns the response, also one with an error status
 */
async function request(url: string, headers: Record<string, string>, delays: number[]): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        try {
            const response = await fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
            if ((response.status !== 429 && response.status < 500) || attempt >= delays.length) {
                return response;
            }
        } catch (error) {
            if (attempt >= delays.length) {
                throw error;
            }
        }
        await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
}

/**
 * Request JSON
 *
 * @param url - address
 * @param headers - request headers
 * @param delays - pauses before the further tries in ms
 * @returns the parsed body and the response
 * @throws {Error} on an error status or invalid JSON
 */
async function requestJson(
    url: string,
    headers: Record<string, string>,
    delays: number[],
): Promise<{ body: unknown; response: Response }> {
    const response = await request(url, headers, delays);
    if (!response.ok) {
        throw new Error(`${new URL(url).host} answered with HTTP ${response.status}`);
    }
    return { body: await response.json(), response };
}

/**
 * Whether a file of the Simple Index belongs to a version. The index has no version per file, only the file names
 * (e.g. esphome_device_builder-1.30.2-py3-none-any.whl, Pillow-2.0.0.win32-py2.6.exe).
 *
 * @param filename - name of the file
 * @param project - name of the project
 * @param version - version of the project
 * @returns true when it is a file of this version
 */
export function isFileOfVersion(filename: string, project: string, version: string): boolean {
    const prefix = `${project.replaceAll('-', '_')}-${version}`;
    const name = filename.slice(0, project.length).replaceAll('-', '_') + filename.slice(project.length);
    // "1.0" must not match 1.0.1 or 1.0b1
    return name.toLowerCase().startsWith(prefix.toLowerCase()) && /^(-|\.[a-z])/i.test(name.slice(prefix.length));
}

/**
 * Fetch the stable versions of a Python package from the JSON Simple Index of PyPI. It lists all of them at once.
 *
 * @param project - name of the project
 * @param delays - pauses before the further tries in ms
 * @returns versions with at least one file which was not withdrawn ("yanked"), newest first
 */
export async function fetchPypiVersions(project: string, delays = RETRY_DELAYS_MS): Promise<string[]> {
    const { body } = await requestJson(
        `https://pypi.org/simple/${project}/`,
        { Accept: 'application/vnd.pypi.simple.v1+json' },
        delays,
    );
    const { versions, files } = body as { versions?: string[]; files?: PypiFile[] };
    if (!Array.isArray(versions) || !Array.isArray(files)) {
        throw new Error(`unexpected answer of PyPI for ${project}`);
    }
    // PEP 592: "yanked" is false or the reason, which may be an empty string
    const available = files.filter(file => file.yanked === undefined || file.yanked === false);
    return sortVersions(
        versions
            .filter(isStableVersion)
            .filter(version => available.some(file => isFileOfVersion(file.filename, project, version))),
    );
}

/**
 * Fetch the version tags of the ESPHome image from the GitHub Container Registry, page by page. The token is an
 * anonymous one for public images, no account is involved.
 *
 * @param delays - pauses before the further tries in ms
 * @returns the tags of stable versions, newest first. Without moving tags like "stable" or "2025.10".
 */
export async function fetchDockerVersions(delays = RETRY_DELAYS_MS): Promise<string[]> {
    const { body } = await requestJson(`${REGISTRY}/token?service=ghcr.io&scope=repository:${IMAGE}:pull`, {}, delays);
    const headers = { Authorization: `Bearer ${(body as { token: string }).token}` };

    const tags: string[] = [];
    let url: string | undefined = `${REGISTRY}/v2/${IMAGE}/tags/list?n=1000`;
    for (let page = 0; url; page++) {
        if (page >= MAX_TAG_PAGES) {
            throw new Error(`more than ${MAX_TAG_PAGES} pages of image tags`);
        }
        const answer: Awaited<ReturnType<typeof requestJson>> = await requestJson(url, headers, delays);
        const list = (answer.body as { tags?: string[] | null }).tags;
        if (!Array.isArray(list)) {
            throw new Error('unexpected answer of the container registry');
        }
        tags.push(...list);
        const next = /<([^>]+)>\s*;\s*rel="?next"?/.exec(answer.response.headers.get('link') ?? '')?.[1];
        // The token is only for the registry
        url = next && new URL(next, REGISTRY).origin === REGISTRY ? new URL(next, REGISTRY).href : undefined;
    }
    return sortVersions(tags.filter(tag => /^\d+\.\d+\.\d+$/.test(tag)));
}

/**
 * Whether a list lacks so many of the previous versions that the source was probably incomplete. Single versions
 * disappear when they are withdrawn.
 *
 * @param versions - new list
 * @param previous - list of the previous catalog
 * @returns true when the previous list should be kept
 */
function isIncomplete(versions: string[], previous: string[]): boolean {
    const removed = previous.filter(version => !versions.includes(version)).length;
    return !versions.length || removed > Math.max(5, previous.length * 0.05);
}

/**
 * Generate the version catalog
 *
 * @param options - sources
 * @param options.requirements - content of requirements.txt
 * @param options.previous - catalog whose versions are kept for a source which fails or answers incompletely
 * @param options.acceptRemoved - take over lists lacking many of the previous versions as well
 * @param options.delays - pauses before the further tries of a request in ms
 * @returns the catalog, "updatedAt" is now
 * @throws {Error} when requirements.txt does not pin exactly one stable version
 */
export async function generateCatalog(options: {
    requirements: string;
    previous: VersionCatalog;
    acceptRemoved?: boolean;
    delays?: number[];
}): Promise<GeneratedCatalog> {
    const { previous, acceptRemoved = false, delays } = options;
    const verified = readVerifiedVersion(options.requirements);
    // For the sources keeping their previous versions: the verified version may be newer than them
    const fallback = withVerifiedVersion(previous, verified);
    const warnings: string[] = [];

    const load = async (
        name: string,
        source: Promise<string[]>,
        before: string[],
        keep: string[],
    ): Promise<string[]> => {
        try {
            const versions = await source;
            if (!isIncomplete(versions, before) || (acceptRemoved && versions.length)) {
                return versions;
            }
            warnings.push(`${name}: the list lacks many known versions, the previous one is kept`);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            warnings.push(`${name}: ${reason}, the previous versions are kept`);
        }
        return keep;
    };
    const [esphome, pillow, deviceBuilder, docker] = await Promise.all([
        load('ESPHome', fetchPypiVersions('esphome', delays), previous.esphome.versions, fallback.esphome.versions),
        load('Pillow', fetchPypiVersions('pillow', delays), previous.pillow.versions, previous.pillow.versions),
        load(
            'ESPHome Device Builder',
            fetchPypiVersions('esphome-device-builder', delays),
            previous.deviceBuilder.versions,
            previous.deviceBuilder.versions,
        ),
        load('Docker image', fetchDockerVersions(delays), previous.docker.versions, fallback.docker.versions),
    ]);

    // Still published: withdrawing a verified version is a decision of the maintainers (requirements.txt)
    if (!esphome.includes(verified)) {
        warnings.push(`the verified ESPHome version ${verified} is not available on PyPI or was withdrawn`);
    }
    if (!docker.includes(verified)) {
        warnings.push(`there is no Docker image of the verified ESPHome version ${verified}`);
    }

    const catalog = parseVersionCatalog({
        schemaVersion: CATALOG_SCHEMA_VERSION,
        updatedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
        esphome: { latest: esphome[0], latestVerified: verified, versions: esphome },
        pillow: { versions: pillow },
        deviceBuilder: { versions: deviceBuilder },
        docker: { latest: docker[0], versions: docker },
    });
    return { catalog, warnings };
}

/**
 * Load the published catalog
 *
 * @param delays - pauses before the further tries in ms
 * @returns the catalog, undefined when nothing (valid) is published yet
 * @throws {Error} when GitHub Pages cannot be reached: it is unknown then whether something changed
 */
export async function fetchPublishedCatalog(delays = RETRY_DELAYS_MS): Promise<VersionCatalog | undefined> {
    const response = await request(CATALOG_URL, {}, delays);
    if (response.status === 404) {
        return undefined;
    }
    if (!response.ok) {
        throw new Error(`the published catalog cannot be read, HTTP ${response.status}`);
    }
    try {
        return parseVersionCatalog(await response.json());
    } catch (error) {
        console.log(`::warning::The published catalog is invalid and will be replaced: ${String(error)}`);
        return undefined;
    }
}

/**
 * Text of versions.json
 *
 * @param catalog - version catalog
 * @returns formatted JSON
 */
function stringify(catalog: VersionCatalog): string {
    return `${JSON.stringify(catalog, null, 4)}\n`;
}

/**
 * Write versions.json for GitHub Pages when the versions differ from the published ones
 *
 * @param directory - target directory
 * @param force - publish in any case, also when many versions disappeared
 */
async function publish(directory: string, force: boolean): Promise<void> {
    const published = await fetchPublishedCatalog();
    const { catalog, warnings } = await generateCatalog({
        requirements: readFileSync(REQUIREMENTS_FILE, 'utf8'),
        previous: published ?? parseVersionCatalog(JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8'))),
        acceptRemoved: force,
    });
    const changed = force || !published || !sameVersions(catalog, published);
    if (changed) {
        mkdirSync(directory, { recursive: true });
        writeFileSync(path.join(directory, 'versions.json'), stringify(catalog));
    }

    for (const warning of warnings) {
        console.log(`::warning::${warning}`);
    }
    const summary = [
        changed ? 'New version catalog:' : 'Version catalog unchanged, nothing to publish:',
        '',
        `- Latest verified: ${catalog.esphome.latestVerified}`,
        `- ESPHome: ${catalog.esphome.latest} (${catalog.esphome.versions.length} versions)`,
        `- Docker image: ${catalog.docker.latest} (${catalog.docker.versions.length} versions)`,
        `- ESPHome Device Builder: ${catalog.deviceBuilder.versions[0]} (${catalog.deviceBuilder.versions.length} versions)`,
        `- Pillow: ${catalog.pillow.versions[0]} (${catalog.pillow.versions.length} versions)`,
        ...warnings.map(warning => `- ⚠️ ${warning}`),
        '',
    ].join('\n');
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    }
    if (process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
    }
}

/** Refresh the catalog shipped with the adapter, keeping it when a source cannot be reached */
async function updateSnapshot(): Promise<void> {
    try {
        const previous = parseVersionCatalog(JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8')));
        const { catalog, warnings } = await generateCatalog({
            requirements: readFileSync(REQUIREMENTS_FILE, 'utf8'),
            previous,
        });
        warnings.forEach(warning => console.warn(`Version catalog: ${warning}`));
        if (sameVersions(catalog, previous)) {
            console.log('Version catalog of the adapter is up to date');
            return;
        }
        writeFileSync(SNAPSHOT_FILE, stringify(catalog));
        console.log(`Version catalog of the adapter updated, latest verified: ${catalog.esphome.latestVerified}`);
    } catch (error) {
        console.warn(`Version catalog of the adapter not updated: ${String(error)}`);
    }
}

if (require.main === module) {
    const [command, directory] = process.argv.slice(2);
    if (command === 'snapshot') {
        void updateSnapshot();
    } else if (command === 'publish' && directory) {
        publish(directory, process.env.FORCE_PUBLISH === 'true').catch(error => {
            console.log(`::error::Version catalog not published: ${String(error)}`);
            process.exitCode = 1;
        });
    } else {
        console.error('Usage: npm run catalog -- publish <directory> | snapshot');
        process.exitCode = 1;
    }
}
