/**
 * Copies files the TypeScript build does not emit into build/:
 * - the translations (src/i18n -> build/i18n), loaded by I18n.init()
 * - the version catalog shipped with the adapter (src/data -> build/data), loaded by versionManager.ts
 *
 * Works offline: the catalog lists are those in the repository, "latestVerified" always comes from requirements.txt,
 * so every build and release ships the version verified for it.
 */

const fs = require('node:fs/promises');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '..');

/**
 * Copies the translations
 *
 * @returns {Promise<void>}
 */
async function copyTranslations() {
    await fs.cp(path.join(rootDir, 'src', 'i18n'), path.join(rootDir, 'build', 'i18n'), {
        recursive: true,
        force: true,
    });
}

/**
 * Writes the version catalog with the verified version of requirements.txt
 *
 * @returns {Promise<void>}
 */
async function writeVersionCatalog() {
    const { parseVersionCatalog, readVerifiedVersion, withVerifiedVersion } = require('../build/lib/versionCatalog');
    const snapshot = await fs.readFile(path.join(rootDir, 'src', 'data', 'versions.json'), 'utf8');
    const requirements = await fs.readFile(path.join(rootDir, 'requirements.txt'), 'utf8');
    const catalog = withVerifiedVersion(parseVersionCatalog(JSON.parse(snapshot)), readVerifiedVersion(requirements));

    await fs.mkdir(path.join(rootDir, 'build', 'data'), { recursive: true });
    await fs.writeFile(path.join(rootDir, 'build', 'data', 'versions.json'), JSON.stringify(catalog));
}

Promise.all([copyTranslations(), writeVersionCatalog()]).catch(error => {
    console.error(`postbuild failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
});
