import { expect } from 'chai';
import type { VersionCatalog } from '../src/lib/versionCatalog';
import {
    fetchDockerVersions,
    fetchPublishedCatalog,
    fetchPypiVersions,
    generateCatalog,
    isFileOfVersion,
} from './versionCatalog';

const requirements = 'esphome==2026.11.2\n';
const previous: VersionCatalog = {
    schemaVersion: 1,
    updatedAt: '2026-12-01T00:00:00Z',
    esphome: { latest: '2026.11.1', latestVerified: '2026.11.1', versions: ['2026.11.1', '2026.10.0'] },
    pillow: { versions: ['12.1.0'] },
    deviceBuilder: { versions: ['1.29.0'] },
    docker: { latest: '2026.11.1', versions: ['2026.11.1'] },
};

describe('Version catalog generator', () => {
    const originalFetch = globalThis.fetch;
    /** Requested URLs */
    let urls: string[];
    /** Answer by start of the URL, the last one stays */
    let answers: Record<string, (() => Response)[]>;

    /**
     * Answer of the PyPI Simple Index with a wheel per version
     *
     * @param project - project name
     * @param versions - versions
     * @param yanked - withdrawn ones
     */
    const simple =
        (project: string, versions: string[], yanked: string[] = []) =>
        (): Response =>
            Response.json({
                versions,
                files: versions.map(version => ({
                    filename: `${project.replaceAll('-', '_')}-${version}-py3-none-any.whl`,
                    yanked: yanked.includes(version) ? '' : false,
                })),
            });
    const tags = (list: string[], link?: string) => (): Response =>
        Response.json({ tags: list }, link ? { headers: { Link: `<${link}>; rel="next"` } } : undefined);

    beforeEach(() => {
        urls = [];
        answers = {
            'https://pypi.org/simple/esphome/': [
                simple('esphome', ['2026.9.0', '2026.10.0', '2026.12.0b1', '2026.11.2', '2026.11.1', '2026.12.0']),
            ],
            'https://pypi.org/simple/pillow/': [simple('pillow', ['9.5.0', '12.1.0', '12.2.0'])],
            'https://pypi.org/simple/esphome-device-builder/': [
                simple('esphome-device-builder', ['1.29.0', '1.30.0', '1.30.1b1']),
            ],
            'https://ghcr.io/token': [() => Response.json({ token: 'anonymous' })],
            'https://ghcr.io/v2/esphome/esphome/tags/list?n=1000': [
                tags(['2026.10.0', 'stable', '2026.11'], '/v2/esphome/esphome/tags/list?last=2026.11&n=1000'),
            ],
            'https://ghcr.io/v2/esphome/esphome/tags/list?last=': [
                tags(['2026.11.2', '2026.11.1', '2026.12.0b1', '2026.12.0-dev20261111']),
            ],
        };
        globalThis.fetch = (input, options) => {
            const url = new Request(input).url;
            urls.push(url);
            if (url.startsWith('https://pypi.org/')) {
                expect(new Headers(options?.headers).get('Accept')).to.equal('application/vnd.pypi.simple.v1+json');
            }
            if (url.startsWith('https://ghcr.io/v2/')) {
                expect(new Headers(options?.headers).get('Authorization')).to.equal('Bearer anonymous');
            }
            const list = Object.entries(answers).find(([start]) => url.startsWith(start))?.[1];
            if (!list) {
                return Promise.reject(new Error(`unexpected request ${url}`));
            }
            return Promise.resolve((list.length > 1 ? list.shift()! : list[0])());
        };
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    const failing = [(): Response => new Response(null, { status: 503 })];

    it('assigns the files of the Simple Index to their version', () => {
        expect(isFileOfVersion('esphome-2026.11.0.tar.gz', 'esphome', '2026.11.0')).to.equal(true);
        expect(isFileOfVersion('esphome-2026.11.0b1.tar.gz', 'esphome', '2026.11.0')).to.equal(false);
        expect(isFileOfVersion('Pillow-2.0.0.win32-py2.6.exe', 'pillow', '2.0.0')).to.equal(true);
        expect(isFileOfVersion('Pillow-1.0.1.tar.gz', 'pillow', '1.0')).to.equal(false);
        const wheel = 'esphome_device_builder-1.30.2-py3-none-any.whl';
        expect(isFileOfVersion(wheel, 'esphome-device-builder', '1.30.2')).to.equal(true);
    });

    it('lists stable versions of PyPI which were not withdrawn', async () => {
        answers['https://pypi.org/simple/esphome/'] = [
            simple('esphome', ['2026.9.0', '2026.10.0', '2026.11.0', '2026.12.0b1'], ['2026.10.0']),
        ];
        expect(await fetchPypiVersions('esphome')).to.deep.equal(['2026.11.0', '2026.9.0']);
    });

    it('does not limit the number of versions', async () => {
        const versions = Array.from({ length: 250 }, (_, index) => `1.${index}.0`);
        answers['https://pypi.org/simple/pillow/'] = [simple('pillow', versions)];
        expect(await fetchPypiVersions('pillow')).to.deep.equal(versions.reverse());
    });

    it('reads all pages of the image tags', async () => {
        expect(await fetchDockerVersions()).to.deep.equal(['2026.11.2', '2026.11.1', '2026.10.0']);
        expect(urls.filter(url => url.includes('/tags/list'))).to.have.length(2);
    });

    it('generates a complete catalog', async () => {
        const { catalog, warnings } = await generateCatalog({ requirements, previous });
        expect(warnings).to.deep.equal([]);
        expect(catalog.updatedAt).to.match(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        expect({ ...catalog, updatedAt: '' }).to.deep.equal({
            schemaVersion: 1,
            updatedAt: '',
            esphome: {
                latest: '2026.12.0',
                latestVerified: '2026.11.2',
                versions: ['2026.12.0', '2026.11.2', '2026.11.1', '2026.10.0', '2026.9.0'],
            },
            pillow: { versions: ['12.2.0', '12.1.0', '9.5.0'] },
            deviceBuilder: { versions: ['1.30.0', '1.29.0'] },
            docker: { latest: '2026.11.2', versions: ['2026.11.2', '2026.11.1', '2026.10.0'] },
        });
    });

    it('tries a failed request again', async () => {
        answers['https://pypi.org/simple/pillow/'].unshift(failing[0]);
        const { catalog, warnings } = await generateCatalog({ requirements, previous, delays: [0] });
        expect(warnings).to.deep.equal([]);
        expect(catalog.pillow.versions[0]).to.equal('12.2.0');
    });

    it('keeps the previous versions of a source which fails, with the verified version', async () => {
        answers['https://pypi.org/simple/esphome/'] = failing;
        answers['https://pypi.org/simple/pillow/'] = failing;
        answers['https://ghcr.io/token'] = failing;
        const { catalog, warnings } = await generateCatalog({ requirements, previous, delays: [] });
        expect(warnings).to.have.length(3);
        expect(catalog.pillow).to.deep.equal(previous.pillow);
        expect(catalog.esphome).to.deep.equal({
            latest: '2026.11.2',
            latestVerified: '2026.11.2',
            versions: ['2026.11.2', '2026.11.1', '2026.10.0'],
        });
        expect(catalog.docker.versions).to.deep.equal(['2026.11.2', '2026.11.1']);
        // the sources which answered are updated
        expect(catalog.deviceBuilder.versions[0]).to.equal('1.30.0');
    });

    it('does not take over an empty or incomplete list, unless asked to', async () => {
        const before = {
            ...previous,
            pillow: { versions: Array.from({ length: 20 }, (_, index) => `12.${19 - index}.0`) },
        };
        const { catalog, warnings } = await generateCatalog({ requirements, previous: before });
        expect(catalog.pillow).to.deep.equal(before.pillow);
        expect(warnings).to.have.length(1);
        const forced = await generateCatalog({ requirements, previous: before, acceptRemoved: true });
        expect(forced.catalog.pillow.versions).to.deep.equal(['12.2.0', '12.1.0', '9.5.0']);

        answers['https://pypi.org/simple/pillow/'] = [simple('pillow', [])];
        const empty = await generateCatalog({ requirements, previous, acceptRemoved: true });
        expect(empty.catalog.pillow).to.deep.equal(previous.pillow);
    });

    it('never publishes another version than the pinned one as verified', async () => {
        for (const text of ['esphome\n', 'esphome==2026.12.0b1\n']) {
            let error: unknown;
            await generateCatalog({ requirements: text, previous }).catch(reason => (error = reason));
            expect(String(error)).to.include('exactly one stable ESPHome version');
        }
        const { catalog, warnings } = await generateCatalog({ requirements: 'esphome==2026.10.5\n', previous });
        expect(catalog.esphome.latestVerified).to.equal('2026.10.5');
        expect(warnings.join()).to.include('withdrawn').and.to.include('no Docker image');
    });

    it('distinguishes a missing published catalog from an unreachable one', async () => {
        const url = 'https://drozmotix.github.io/';
        answers[url] = [(): Response => Response.json(previous)];
        expect(await fetchPublishedCatalog()).to.deep.equal(previous);
        answers[url] = [(): Response => new Response(null, { status: 404 })];
        expect(await fetchPublishedCatalog()).to.equal(undefined);
        answers[url] = failing;
        let error: unknown;
        await fetchPublishedCatalog([]).catch(reason => (error = reason));
        expect(String(error)).to.include('HTTP 503');
    });
});
