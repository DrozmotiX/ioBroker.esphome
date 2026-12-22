/**
 * Loads the version catalog (versionCatalog.ts) from GitHub Pages
 *
 * Order: cache checked within the last 24 hours, GitHub Pages, older cache, catalog shipped with the adapter. Nothing
 * is requested before a version is needed: a dynamic version setting at the start of the dashboard or the version
 * lists of the adapter configuration. Documentation: docs/en/05.hintergrund/03.versionskatalog.md
 */

import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { parseVersionCatalog, type VersionCatalog } from './versionCatalog';

/** Published by .github/workflows/version-catalog.yml */
export const CATALOG_URL = 'https://drozmotix.github.io/ioBroker.esphome/versions.json';
/** Catalog shipped with the adapter, build/data/versions.json written by scripts/postbuild.js */
const BUNDLED_CATALOG = path.join(__dirname, '..', 'data', 'versions.json');

/** How long a checked catalog is used without asking GitHub Pages again */
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5000;
/** Pause after the first failed request, doubled with every further one */
export const RETRY_MIN_MS = 5 * 60 * 1000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;

/** Persistent cache */
interface CachedCatalog {
    /** ETag of the response, for If-None-Match */
    etag: string | null;
    /** Time of the last answer (200 or 304) of GitHub Pages in ms */
    checkedAt: number;
    /** Validated catalog */
    catalog: VersionCatalog;
}

/** What the version manager needs from the adapter */
export interface VersionManagerOptions {
    /** Read what saveCache() stored, null or undefined when there is nothing */
    loadCache: () => Promise<ioBroker.StateValue | undefined>;
    /** Store the cache, also gets the catalog in it */
    saveCache: (cache: string, catalog: VersionCatalog) => Promise<void>;
    /** Log of the dashboard */
    log: Pick<ioBroker.Logger, 'debug' | 'warn' | 'error'>;
    /** Catalog used when neither cache nor GitHub Pages have one, only changed by tests */
    bundledCatalog?: string;
}

/** GitHub Pages answered with an error status */
class HttpError extends Error {
    /**
     * @param status - HTTP status
     * @param retryAfterMs - pause the server asks for (Retry-After), 0 without
     */
    constructor(
        status: number,
        public readonly retryAfterMs: number,
    ) {
        super(status === 429 ? 'rate limit reached (HTTP 429)' : `HTTP ${status}`);
    }
}

/**
 * Read the Retry-After header
 *
 * @param value - seconds or an HTTP date
 * @returns pause in ms, at most one day, 0 when there is none
 */
function parseRetryAfter(value: string | null): number {
    if (!value) {
        return 0;
    }
    const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), CACHE_TTL_MS) : 0;
}

/** Version catalog of one adapter instance */
class VersionManager {
    private readonly options: VersionManagerOptions;
    /** Last valid catalog of GitHub Pages */
    private cached: CachedCatalog | undefined;
    /** The persistent cache is only read once */
    private cacheLoaded: Promise<void> | undefined;
    private bundled: Promise<VersionCatalog | undefined> | undefined;
    /** Update while it runs, shared by everyone who needs the catalog meanwhile */
    private update: Promise<boolean> | undefined;
    /** Failed updates in a row */
    private failures = 0;
    /** No automatic update before this time */
    private retryAt = 0;
    /** No update at all before this time, GitHub Pages asked for it */
    private blockedUntil = 0;

    /**
     * @param options - storage of the cache and log
     */
    constructor(options: VersionManagerOptions) {
        this.options = options;
    }

    /**
     * Get the version catalog, asking GitHub Pages only when the cached one was not checked for 24 hours
     *
     * @returns the best catalog available, undefined only when even the shipped one cannot be read
     */
    async getCatalog(): Promise<VersionCatalog | undefined> {
        await this.loadCache();
        const age = this.cached ? Date.now() - this.cached.checkedAt : Infinity;
        // Negative after the clock was set back
        if ((age < 0 || age >= CACHE_TTL_MS) && (this.update || Date.now() >= this.retryAt)) {
            await this.runUpdate();
        }
        return this.cached?.catalog ?? (await this.loadBundledCatalog());
    }

    /**
     * Ask GitHub Pages now, however old the cache is (button in the adapter configuration)
     *
     * @returns false when there was no valid answer, the catalog used so far is kept then
     */
    async refresh(): Promise<boolean> {
        await this.loadCache();
        if (!this.update && Date.now() < this.blockedUntil) {
            return false;
        }
        return this.runUpdate();
    }

    /**
     * Update the cache, joining an update already running
     *
     * @returns whether GitHub Pages answered with a valid catalog or confirmed the cached one
     */
    private runUpdate(): Promise<boolean> {
        this.update ??= this.updateCache().finally(() => {
            this.update = undefined;
        });
        return this.update;
    }

    /**
     * Update the cache from GitHub Pages. It only changes after a valid answer.
     *
     * @returns whether GitHub Pages answered with a valid catalog or confirmed the cached one
     */
    private async updateCache(): Promise<boolean> {
        let updated: CachedCatalog;
        try {
            updated = await this.request(this.cached);
            this.failures = 0;
            this.retryAt = 0;
            this.blockedUntil = 0;
            this.cached = updated;
        } catch (error) {
            this.onFailure(error);
            return false;
        }
        try {
            await this.options.saveCache(JSON.stringify(updated), updated.catalog);
        } catch (error) {
            this.options.log.warn(`The ESPHome version catalog could not be stored: ${String(error)}`);
        }
        return true;
    }

    /**
     * Request the catalog
     *
     * @param cached - catalog to compare with, undefined to request it unconditionally
     * @param retry - whether to ask again without the ETag when GitHub Pages reports an unknown catalog as unchanged
     * @returns new content of the cache
     * @throws {Error} when there is no valid catalog
     */
    private async request(cached: CachedCatalog | undefined, retry = true): Promise<CachedCatalog> {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (cached?.etag) {
            headers['If-None-Match'] = cached.etag;
        }
        const response = await fetch(CATALOG_URL, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (response.status === 304) {
            if (cached) {
                this.options.log.debug('ESPHome version catalog is unchanged');
                return { ...cached, checkedAt: Date.now() };
            }
            if (!retry) {
                throw new Error('HTTP 304 without a cached catalog');
            }
            // Nothing the answer could refer to, e.g. sent by a proxy
            return this.request(undefined, false);
        }
        if (!response.ok) {
            throw new HttpError(response.status, parseRetryAfter(response.headers.get('retry-after')));
        }
        const catalog = parseVersionCatalog(await response.json());
        this.options.log.debug(`ESPHome version catalog of ${catalog.updatedAt} loaded`);
        return { etag: response.headers.get('etag'), checkedAt: Date.now(), catalog };
    }

    /**
     * Pause after a failed update, longer every time or as long as GitHub Pages asks for
     *
     * @param error - reason
     */
    private onFailure(error: unknown): void {
        const backoff = Math.min(RETRY_MIN_MS * 2 ** this.failures, RETRY_MAX_MS);
        const retryAfterMs = error instanceof HttpError ? error.retryAfterMs : 0;
        this.retryAt = Date.now() + Math.max(backoff, retryAfterMs);
        this.blockedUntil = Date.now() + retryAfterMs;

        const reason = error instanceof Error && error.message ? error.message : String(error);
        const fallback = this.cached
            ? `the one of ${this.cached.catalog.updatedAt} is used`
            : 'the one shipped with the adapter is used';
        const message = `The ESPHome version catalog could not be updated, ${fallback}: ${reason}`;
        // Only once, an installation without internet access would repeat it all the time
        if (this.failures++) {
            this.options.log.debug(message);
        } else {
            this.options.log.warn(message);
        }
    }

    /**
     * Read the persistent cache once. An invalid one is ignored and replaced by the next valid answer.
     */
    private loadCache(): Promise<void> {
        this.cacheLoaded ??= (async () => {
            try {
                const stored = await this.options.loadCache();
                if (!stored) {
                    return;
                }
                const { etag, checkedAt, catalog } = JSON.parse(String(stored)) as Partial<CachedCatalog>;
                this.cached = {
                    catalog: parseVersionCatalog(catalog),
                    etag: typeof etag === 'string' ? etag : null,
                    checkedAt: Number(checkedAt) || 0,
                };
            } catch (error) {
                this.options.log.debug(`Cached ESPHome version catalog cannot be used: ${String(error)}`);
            }
        })();
        return this.cacheLoaded;
    }

    /**
     * Read the catalog shipped with the adapter once
     *
     * @returns the catalog, undefined (error logged) when the installation is broken
     */
    private loadBundledCatalog(): Promise<VersionCatalog | undefined> {
        this.bundled ??= (async () => {
            const file = this.options.bundledCatalog ?? BUNDLED_CATALOG;
            try {
                return parseVersionCatalog(JSON.parse(await readFile(file, 'utf8')));
            } catch (error) {
                this.options.log.error(
                    `The ESPHome version catalog shipped with the adapter cannot be read, reinstall the adapter: ${String(error)}`,
                );
                return undefined;
            }
        })();
        return this.bundled;
    }
}

export default VersionManager;
