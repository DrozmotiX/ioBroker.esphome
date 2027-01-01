import { expect } from 'chai';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { VersionCatalog } from './versionCatalog';
import VersionManager, { CACHE_TTL_MS, CATALOG_URL, RETRY_MIN_MS } from './versionManager';

/**
 * Catalog with the given verified version
 *
 * @param latestVerified - verified ESPHome version
 */
function createCatalog(latestVerified: string): VersionCatalog {
    return {
        schemaVersion: 1,
        updatedAt: '2026-12-14T06:00:00Z',
        esphome: { latest: '2026.12.1', latestVerified, versions: ['2026.12.1', '2026.11.2', '2026.10.1'] },
        pillow: { versions: ['12.2.0'] },
        deviceBuilder: { versions: ['1.30.2'] },
        docker: { latest: '2026.12.1', versions: ['2026.12.1', '2026.11.2'] },
    };
}

describe('Version manager', () => {
    const originalFetch = globalThis.fetch;
    const originalNow = Date.now;
    const published = createCatalog('2026.11.2');
    const older = createCatalog('2026.10.1');
    const bundled = createCatalog('2026.9.1');

    let dir: string;
    let now: number;
    /** Persistent cache */
    let stored: string | undefined;
    let logs: { debug: string[]; warn: string[]; error: string[] };
    /** If-None-Match of each request */
    let requests: (string | null)[];
    /** Answers of GitHub Pages, one per request */
    let answers: (() => Response | Promise<Response>)[];

    beforeEach(() => {
        dir = mkdtempSync(path.join(tmpdir(), 'esphome-catalog-'));
        writeFileSync(path.join(dir, 'versions.json'), JSON.stringify(bundled));
        now = originalNow();
        Date.now = () => now;
        stored = undefined;
        logs = { debug: [], warn: [], error: [] };
        requests = [];
        answers = [];
        globalThis.fetch = async (input, options) => {
            expect(input).to.equal(CATALOG_URL);
            expect(options?.signal, 'timeout').to.be.instanceOf(AbortSignal);
            requests.push(new Headers(options?.headers).get('If-None-Match'));
            const answer = answers.shift();
            if (!answer) {
                throw new Error('unexpected request');
            }
            return answer();
        };
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        Date.now = originalNow;
        rmSync(dir, { recursive: true, force: true });
    });

    /** Create a version manager, like a start of the adapter */
    function createManager(): VersionManager {
        return new VersionManager({
            loadCache: () => Promise.resolve(stored),
            saveCache: cache => {
                stored = cache;
                return Promise.resolve();
            },
            log: {
                debug: (message: string) => logs.debug.push(message),
                warn: (message: string) => logs.warn.push(message),
                error: (message: string) => logs.error.push(message),
            },
            bundledCatalog: path.join(dir, 'versions.json'),
        });
    }

    /**
     * Fill the persistent cache
     *
     * @param catalog - cached catalog
     * @param ageMs - time since the last check
     * @param etag - ETag of the cached catalog
     */
    function fillCache(catalog: unknown, ageMs: number, etag: string | null = '"old"'): void {
        stored = JSON.stringify({ etag, checkedAt: now - ageMs, catalog });
    }

    /**
     * Answer with a catalog
     *
     * @param catalog - body
     * @param etag - ETag header
     */
    const ok =
        (catalog: unknown, etag = '"new"') =>
        (): Response =>
            Response.json(catalog, { headers: { ETag: etag } });
    /**
     * Answer without body
     *
     * @param code - HTTP status
     * @param headers - response headers
     */
    const status =
        (code: number, headers: Record<string, string> = {}) =>
        (): Response =>
            new Response(null, { status: code, headers });

    it('requests nothing until the versions are needed', () => {
        createManager();
        expect(requests).to.deep.equal([]);
    });

    it('uses a cache checked within the last 24 hours without a request', async () => {
        fillCache(older, CACHE_TTL_MS - 1000);
        expect(await createManager().getCatalog()).to.deep.equal(older);
        expect(requests).to.deep.equal([]);
    });

    it('loads and stores the published catalog without a cache', async () => {
        answers = [ok(published)];
        expect(await createManager().getCatalog()).to.deep.equal(published);
        expect(requests).to.deep.equal([null]);
        expect(JSON.parse(stored!)).to.deep.equal({ etag: '"new"', checkedAt: now, catalog: published });
        // the next start of the adapter uses the cache
        expect(await createManager().getCatalog()).to.deep.equal(published);
        expect(requests).to.have.length(1);
    });

    it('replaces an expired cache on HTTP 200', async () => {
        fillCache(older, CACHE_TTL_MS);
        answers = [ok(published)];
        expect(await createManager().getCatalog()).to.deep.equal(published);
        expect(requests).to.deep.equal(['"old"']);
        expect(JSON.parse(stored!).etag).to.equal('"new"');
    });

    it('extends an expired cache by another day on HTTP 304', async () => {
        fillCache(older, CACHE_TTL_MS);
        answers = [status(304)];
        const manager = createManager();
        expect(await manager.getCatalog()).to.deep.equal(older);
        expect(JSON.parse(stored!)).to.deep.equal({ etag: '"old"', checkedAt: now, catalog: older });

        now += CACHE_TTL_MS - 1000;
        expect(await manager.getCatalog()).to.deep.equal(older);
        expect(requests).to.deep.equal(['"old"']);
    });

    it('checks again when the clock was set back', async () => {
        fillCache(older, -60000);
        answers = [ok(published)];
        expect(await createManager().getCatalog()).to.deep.equal(published);
    });

    it('asks once more without ETag on HTTP 304 without a usable cache', async () => {
        fillCache({ schemaVersion: 1 }, 1000);
        answers = [status(304), ok(published)];
        expect(await createManager().getCatalog()).to.deep.equal(published);
        // the ETag of an unusable cache is never sent
        expect(requests).to.deep.equal([null, null]);
    });

    it('uses the shipped catalog when HTTP 304 is all it gets', async () => {
        answers = [status(304), status(304)];
        expect(await createManager().getCatalog()).to.deep.equal(bundled);
        expect(requests).to.have.length(2);
        expect(stored).to.equal(undefined);
    });

    const failures: Record<string, () => Response | Promise<Response>> = {
        'HTTP 403': status(403),
        'HTTP 404': status(404),
        'HTTP 429': status(429, { 'Retry-After': '60' }),
        'HTTP 500': status(500),
        'a network error': () => Promise.reject(new TypeError('fetch failed')),
        'a timeout': () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
        'invalid JSON': () => new Response('<html>'),
        'an invalid catalog': ok({ ...published, esphome: { versions: [] } }),
        'an unknown schema version': ok({ ...published, schemaVersion: 2 }),
    };
    for (const [name, answer] of Object.entries(failures)) {
        it(`keeps an expired cache on ${name}`, async () => {
            fillCache(older, 10 * CACHE_TTL_MS);
            const before = stored;
            answers = [answer];
            expect(await createManager().getCatalog()).to.deep.equal(older);
            expect(stored).to.equal(before);
            expect(logs.warn).to.have.length(1);
            expect(logs.warn[0]).to.include('the one of 2026-12-14T06:00:00Z is used');
        });

        it(`uses the shipped catalog without a cache on ${name}`, async () => {
            answers = [answer];
            expect(await createManager().getCatalog()).to.deep.equal(bundled);
            expect(stored).to.equal(undefined);
            expect(logs.warn).to.have.length(1);
            expect(logs.warn[0]).to.include('shipped with the adapter');
        });
    }

    for (const [name, content] of Object.entries({
        'invalid JSON': '{',
        'an invalid catalog': JSON.stringify({ etag: '"x"', checkedAt: originalNow(), catalog: { schemaVersion: 1 } }),
        'an unknown schema version': JSON.stringify({
            etag: '"x"',
            checkedAt: originalNow(),
            catalog: { ...older, schemaVersion: 2 },
        }),
    })) {
        it(`ignores a cache with ${name}`, async () => {
            stored = content;
            answers = [ok(published)];
            expect(await createManager().getCatalog()).to.deep.equal(published);
            expect(requests).to.deep.equal([null]);
        });
    }

    it('returns nothing only when the shipped catalog is broken as well', async () => {
        writeFileSync(path.join(dir, 'versions.json'), '{}');
        answers = [status(500)];
        expect(await createManager().getCatalog()).to.equal(undefined);
        expect(logs.error).to.have.length(1);
    });

    it('sends one request for simultaneous lookups', async () => {
        let answer: (response: Response) => void = () => {};
        answers = [() => new Promise<Response>(resolve => (answer = resolve))];
        const manager = createManager();
        const lookups = [manager.getCatalog(), manager.getCatalog(), manager.refresh(), manager.getCatalog()];
        await new Promise(resolve => setImmediate(resolve));
        answer(ok(published)());
        expect(await Promise.all(lookups)).to.deep.equal([published, published, true, published]);
        expect(requests).to.have.length(1);
    });

    it('waits longer after every failed update and warns once', async () => {
        const manager = createManager();
        answers = [status(500)];
        await manager.getCatalog();
        now += RETRY_MIN_MS - 1;
        await manager.getCatalog();
        expect(requests).to.have.length(1);

        now += 1;
        answers = [status(500)];
        await manager.getCatalog();
        now += RETRY_MIN_MS;
        await manager.getCatalog();
        expect(requests).to.have.length(2);

        now += RETRY_MIN_MS;
        answers = [ok(published)];
        expect(await manager.getCatalog()).to.deep.equal(published);
        expect(requests).to.have.length(3);
        expect(logs.warn).to.have.length(1);
    });

    it('waits as long as Retry-After asks for, also on a manual update', async () => {
        const manager = createManager();
        answers = [status(429, { 'Retry-After': '3600' })];
        expect(await manager.refresh()).to.equal(false);
        now += 3600 * 1000 - 1;
        expect(await manager.refresh()).to.equal(false);
        expect(await manager.getCatalog()).to.deep.equal(bundled);
        expect(requests).to.have.length(1);

        now += 1;
        answers = [ok(published)];
        expect(await manager.getCatalog()).to.deep.equal(published);
    });

    it('reads Retry-After as HTTP date', async () => {
        const manager = createManager();
        answers = [status(429, { 'Retry-After': new Date(now + 3600 * 1000).toUTCString() })];
        await manager.refresh();
        now += 3500 * 1000;
        expect(await manager.refresh()).to.equal(false);
        expect(requests).to.have.length(1);
    });

    it('updates a fresh cache on request, also right after an ordinary error', async () => {
        fillCache(older, 1000);
        const manager = createManager();
        answers = [status(500), ok(published)];
        expect(await manager.refresh()).to.equal(false);
        expect(await manager.refresh()).to.equal(true);
        expect(await manager.getCatalog()).to.deep.equal(published);
        expect(requests).to.deep.equal(['"old"', '"old"']);
    });

    it('uses a new catalog although it cannot be stored', async () => {
        const manager = new VersionManager({
            loadCache: () => Promise.reject(new Error('no database')),
            saveCache: () => Promise.reject(new Error('no database')),
            log: { debug: () => {}, error: () => {}, warn: (message: string) => logs.warn.push(message) },
        });
        answers = [ok(published)];
        expect(await manager.getCatalog()).to.deep.equal(published);
        expect(logs.warn).to.have.length(1);
    });
});
