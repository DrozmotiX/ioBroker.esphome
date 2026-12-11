// #579: the reconnect interval had two defaults, 30 s in io-package.json (new installations) and 5 s in the admin
// field, its help text and the fallback in connectDevices(). All of them use 30 s now.

import { expect } from 'chai';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const adapterDir = join(__dirname, '..', '..');

/**
 * Text of a file of the adapter
 *
 * @param parts - path below the adapter directory
 */
function read(...parts: string[]): string {
    return readFileSync(join(adapterDir, ...parts), 'utf8');
}

describe('reconnect interval default (#579)', () => {
    const ioPackage = JSON.parse(read('io-package.json')) as { native: { reconnectInterval: number } };
    const expected = ioPackage.native.reconnectInterval;

    it('io-package.json gives new installations 30 seconds', () => {
        expect(expected).to.equal(30);
    });

    it('the admin field has the same default', () => {
        const field = /"reconnectInterval":\s*\{([^}]*)\}/.exec(read('admin', 'jsonConfig.json5'));
        expect(field, 'reconnectInterval field').to.be.ok;
        expect(/"default":\s*(\d+)/.exec(field![1])?.[1]).to.equal(String(expected));
    });

    it('the help text names the same default in every language', () => {
        for (const file of readdirSync(join(adapterDir, 'admin', 'i18n')).filter(name => name.endsWith('.json'))) {
            const texts = JSON.parse(read('admin', 'i18n', file)) as Record<string, string>;
            expect(texts.hlpReconnectInterval, file).to.match(new RegExp(`\\D${expected}\\D*$`));
        }
    });

    it('connectDevices() falls back to the same value', () => {
        expect(read('src', 'main.ts')).to.include(`Number(this.config.reconnectInterval) || ${expected}) * 1000`);
    });
});
