import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { native } from '../../io-package.json';
import {
    ALWAYS_LAST_AVAILABLE,
    dynamicVersion,
    isStableVersion,
    LATEST_VERIFIED,
    parseVersionCatalog,
    readVerifiedVersion,
    resolveVersion,
    sameVersions,
    sortVersions,
    type VersionCatalog,
    withVerifiedVersion,
} from './versionCatalog';

/** Valid catalog where the newest version is not verified and has no Docker image yet */
const catalog: VersionCatalog = {
    schemaVersion: 1,
    updatedAt: '2026-12-14T06:00:00Z',
    esphome: { latest: '2026.12.1', latestVerified: '2026.11.2', versions: ['2026.12.1', '2026.12.0', '2026.11.2'] },
    pillow: { versions: ['12.2.0', '12.1.1'] },
    deviceBuilder: { versions: ['1.30.2', '1.9.0'] },
    docker: { latest: '2026.12.0', versions: ['2026.12.0', '2026.11.2'] },
};

describe('Version catalog', () => {
    describe('isStableVersion()', () => {
        it('accepts releases only', () => {
            for (const version of ['2026.11.2', '12.2.0', '1.0']) {
                expect(isStableVersion(version), version).to.equal(true);
            }
            for (const version of [
                '2026.12.0b1',
                '1.0a2',
                '1.0rc1',
                '2026.8.0-dev20260812',
                'stable',
                '2026',
                '',
                null,
            ]) {
                expect(isStableVersion(version), String(version)).to.equal(false);
            }
        });
    });

    describe('sortVersions()', () => {
        it('sorts numerically, newest first, without duplicates', () => {
            expect(sortVersions(['2026.9.1', '2026.10.0', '2025.12.4', '2026.9.10', '2026.10.0'])).to.deep.equal([
                '2026.10.0',
                '2026.9.10',
                '2026.9.1',
                '2025.12.4',
            ]);
        });
    });

    describe('parseVersionCatalog()', () => {
        /**
         * Copy of the valid catalog with some fields replaced
         *
         * @param changes - replaced fields
         */
        const changed = (changes: Record<string, unknown>): unknown => ({ ...catalog, ...changes });

        it('accepts a valid catalog, ignoring unknown fields', () => {
            expect(parseVersionCatalog(changed({ future: true }))).to.deep.equal(catalog);
        });

        it('sorts the lists', () => {
            const parsed = parseVersionCatalog(changed({ pillow: { versions: ['9.5.0', '12.2.0', '10.0.1'] } }));
            expect(parsed.pillow.versions).to.deep.equal(['12.2.0', '10.0.1', '9.5.0']);
        });

        it('accepts a verified version ESPHome withdrew afterwards', () => {
            const parsed = parseVersionCatalog(
                changed({ esphome: { ...catalog.esphome, latestVerified: '2026.11.3' } }),
            );
            expect(parsed.esphome.latestVerified).to.equal('2026.11.3');
        });

        it('refuses an unknown schema version', () => {
            for (const schemaVersion of [2, '1', undefined]) {
                expect(() => parseVersionCatalog(changed({ schemaVersion }))).to.throw('schema version');
            }
        });

        it('refuses incomplete and invalid catalogs', () => {
            const invalid: [unknown, string][] = [
                [null, 'not an object'],
                ['<html>', 'not an object'],
                [changed({ updatedAt: 'yesterday' }), 'updatedAt'],
                [changed({ pillow: undefined }), 'pillow'],
                [changed({ deviceBuilder: { versions: [] } }), 'deviceBuilder.versions'],
                [changed({ docker: { latest: 'stable', versions: ['stable'] } }), 'docker.versions'],
                [changed({ pillow: { versions: ['12.2.0', '13.0.0b1'] } }), 'pillow.versions'],
                [changed({ pillow: { versions: ['12.2.0; os_name'] } }), 'pillow.versions'],
                [changed({ esphome: { ...catalog.esphome, latest: '2026.12.0' } }), 'esphome.latest'],
                [changed({ esphome: { ...catalog.esphome, latestVerified: undefined } }), 'latestVerified'],
                [changed({ esphome: { ...catalog.esphome, latestVerified: '2026.12.0b1' } }), 'latestVerified'],
            ];
            for (const [data, reason] of invalid) {
                expect(() => parseVersionCatalog(data), JSON.stringify(data)).to.throw(reason);
            }
        });
    });

    describe('readVerifiedVersion()', () => {
        it('reads the pinned version', () => {
            expect(readVerifiedVersion('# esphome==1.0.0\nesphome==2026.11.2 # comment\n')).to.equal('2026.11.2');
        });

        it('refuses anything but one pinned stable version', () => {
            for (const text of [
                '',
                'esphome',
                'esphome>=2026.11.2',
                'esphome==2026.12.0b1',
                'esphome==1.0\nesphome==1.1',
            ]) {
                expect(() => readVerifiedVersion(text), text).to.throw('exactly one stable');
            }
        });
    });

    describe('withVerifiedVersion()', () => {
        it('adds a verified version newer than the lists', () => {
            const updated = withVerifiedVersion(catalog, '2027.1.0');
            expect(updated.esphome).to.deep.equal({
                latest: '2027.1.0',
                latestVerified: '2027.1.0',
                versions: ['2027.1.0', ...catalog.esphome.versions],
            });
            expect(updated.docker.latest).to.equal('2027.1.0');
            expect(parseVersionCatalog(updated)).to.deep.equal(updated);
        });

        it('sets a verified version older than the previous one', () => {
            const updated = withVerifiedVersion(catalog, '2026.12.0');
            expect(withVerifiedVersion(updated, '2026.11.2')).to.deep.equal(catalog);
        });
    });

    describe('sameVersions()', () => {
        it('ignores the time of the update only', () => {
            expect(sameVersions(catalog, { ...catalog, updatedAt: '2027-01-01T00:00:00Z' })).to.equal(true);
            expect(sameVersions(catalog, withVerifiedVersion(catalog, '2026.12.0'))).to.equal(false);
        });
    });

    describe('dynamicVersion()', () => {
        it('recognizes the options, also when the label of the selection was saved', () => {
            expect(dynamicVersion(LATEST_VERIFIED)).to.equal(LATEST_VERIFIED);
            expect(dynamicVersion('Latest verified (recommended): 2026.11.2')).to.equal(LATEST_VERIFIED);
            expect(dynamicVersion(' always last available ')).to.equal(ALWAYS_LAST_AVAILABLE);
        });

        it('leaves fixed versions alone', () => {
            for (const version of ['2026.6.5', '2026.12.0b1', '']) {
                expect(dynamicVersion(version), version).to.equal(undefined);
            }
        });
    });

    describe('resolveVersion()', () => {
        it('uses the verified version, not the newest one', () => {
            expect(resolveVersion(catalog, LATEST_VERIFIED, false)).to.equal('2026.11.2');
            expect(resolveVersion(catalog, LATEST_VERIFIED, true)).to.equal('2026.11.2');
        });

        it('uses the newest version, in Docker the newest one with an image', () => {
            expect(resolveVersion(catalog, ALWAYS_LAST_AVAILABLE, false)).to.equal('2026.12.1');
            expect(resolveVersion(catalog, ALWAYS_LAST_AVAILABLE, true)).to.equal('2026.12.0');
        });
    });

    it('is shipped with the adapter, "Latest verified" is the default of new installations', () => {
        const snapshot = parseVersionCatalog(
            JSON.parse(readFileSync(path.join(__dirname, '..', 'data', 'versions.json'), 'utf8')),
        );
        const requirements = readFileSync(path.join(__dirname, '..', '..', 'requirements.txt'), 'utf8');
        expect(snapshot.esphome.versions.length).to.be.greaterThan(30);
        // what scripts/postbuild.js writes to build/data/versions.json
        const shipped = withVerifiedVersion(snapshot, readVerifiedVersion(requirements));
        expect(shipped.esphome.versions).to.include(shipped.esphome.latestVerified);
        expect(native.ESPHomeDashboardVersion).to.equal(LATEST_VERIFIED);
    });
});
