/**
 * YAML File Manager Module
 * Handles upload, download, list, and delete operations for YAML configuration files
 * in the ESPHome directory.
 */

import type * as AdapterCore from '@iobroker/adapter-core';
import * as I18n from '@iobroker/adapter-core/i18n';
import { constants, cpSync, existsSync, mkdirSync, realpathSync, renameSync } from 'node:fs';
import { access, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

/** One entry of the YAML file list shown in the adapter configuration */
interface YamlFileInfo {
    filename: string;
    /** Human-readable size, e.g. "1.5 KB" */
    size: string;
    /** Last modification time, formatted with toLocaleString() */
    modified: string;
}

/** Result of upload, download and delete, sent back to the admin UI as is */
interface YamlFileResult {
    success: boolean;
    message?: string;
    content?: string;
    filename?: string;
    error?: string;
}

/**
 * Answer to a message of the "YAML Files" tab of admin/jsonConfig.json5.
 * - `text` is shown by a "textSendTo" control
 * - a list of options fills a "selectSendTo" control
 * - `native` changes the given (not saved, "_" prefixed) fields of the form, the buttons have "useNative"
 * - `error` is shown in an error dialog
 */
type AdminResponse =
    { text: string } | { label: string; value: string }[] | { native: Record<string, unknown> } | { error: string };

/** sendTo commands of the "YAML Files" tab, answered by handleAdminMessage() */
const ADMIN_COMMANDS = [
    'getYamlFileList',
    'getYamlFileOptions',
    'refreshYamlFiles',
    'uploadYamlFile',
    'loadYamlFile',
    'deleteYamlFile',
] as const;

type AdminCommand = (typeof ADMIN_COMMANDS)[number];

/**
 * Turns a caught error into the reason text of an error result
 *
 * @param error - The caught error
 */
function errorReason(error: unknown): string {
    return error instanceof Error && error.message ? error.message : String(error);
}

/**
 * Escapes a text for the HTML of the file list
 *
 * @param text - Text to escape
 */
function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

/**
 * Translates a key of src/i18n, or returns the English key if I18n.init() has not finished.
 * DeviceManagement starts init() in onReady() and does not await it; the YAML tab of admin
 * can send getYamlFileList before that, and I18n.translate() then throws.
 *
 * @param key - English text, also the key in src/i18n
 */
// I18n.translate, replaced in unit tests to simulate init() not having finished
let lookupTranslation: (key: string) => string = (key: string): string => I18n.translate(key);

function translateLabel(key: string): string {
    try {
        return lookupTranslation(key);
    } catch {
        return key;
    }
}

/**
 * Path functions of a platform, to check Windows paths on other systems in the unit tests
 *
 * @param platform - platform the paths belong to
 */
function pathApiOf(platform: NodeJS.Platform): path.PlatformPath {
    return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * ESPHome config directory of one adapter instance: `{dataDir}/esphome.{instance}`.
 * getAbsoluteDefaultDataDir() ends with a slash in a default installation (`../../iobroker-data/`), but not
 * when IOBROKER_DATA_DIR is set without one. Concatenating `dataDir + "esphome." + instance`, as the native
 * dashboard did up to 1.0.0, then looks in the wrong place, see migrateLegacyDirectory().
 *
 * @param dataDir - Result of getAbsoluteDefaultDataDir()
 * @param instance - Adapter instance number
 * @param platform - platform the paths belong to
 */
function resolveESPHomeDirectory(
    dataDir: string,
    instance: number | string,
    platform: NodeJS.Platform = process.platform,
): string {
    return pathApiOf(platform).join(dataDir, `esphome.${instance}`);
}

/** Resolves the symbolic links of an existing path, like fs.realpathSync */
type RealPath = (p: string) => string;

/**
 * Absolute path with its symbolic links resolved. A directory that does not exist yet is created later on, so the
 * nearest existing parent is resolved and the rest appended: a link anywhere above it counts as well.
 *
 * @param p - path
 * @param pathApi - path functions of the platform
 * @param realpath - resolves an existing path, null to only normalize (paths of another platform in the tests)
 */
function canonicalPath(p: string, pathApi: path.PlatformPath, realpath: RealPath | null): string {
    const resolved = pathApi.resolve(p);
    if (!realpath) {
        return resolved;
    }
    const rest: string[] = [];
    let current = resolved;
    for (;;) {
        try {
            return pathApi.join(realpath(current), ...rest);
        } catch {
            // missing, or not readable for this user: the part above it decides
            const parent = pathApi.dirname(current);
            if (parent === current) {
                return resolved;
            }
            rest.unshift(pathApi.basename(current));
            current = parent;
        }
    }
}

/**
 * realpathSync of the host for its own paths, nothing for paths of another platform (unit tests)
 *
 * @param platform - platform the paths belong to
 */
function hostRealPath(platform: NodeJS.Platform): RealPath | null {
    return platform === process.platform ? realpathSync.native : null;
}

/**
 * Why a directory chosen in the settings ("ESPHomeConfigDirectory") cannot hold the YAML files, or '' if it can.
 * The dashboard and the YAML file management create and write files there, the dashboard in Docker mounts it:
 * the root of the file system, the ioBroker data directory and the folders above it (the ioBroker installation)
 * are refused, and so is the file storage of ioBroker (`iobroker-data/files`), which admin and web serve.
 * Checked with the paths as given and with their symbolic links resolved, so a link cannot lead there either.
 *
 * @param dir - directory
 * @param dataDir - absolute ioBroker data directory
 * @param platform - platform the paths belong to (case-insensitive on Windows)
 * @param realpath - resolves symbolic links, null to compare the paths as given only
 * @returns the reason, '' if the directory can be used
 */
function checkConfigDirectory(
    dir: string,
    dataDir: string,
    platform: NodeJS.Platform = process.platform,
    realpath: RealPath | null = hostRealPath(platform),
): string {
    const pathApi = pathApiOf(platform);
    const comparable = (p: string): string => (platform === 'win32' ? p.toLowerCase() : p);
    const variants = (p: string): string[] => [
        ...new Set([pathApi.resolve(p), canonicalPath(p, pathApi, realpath)].map(comparable)),
    ];
    const below = (child: string, parent: string): boolean =>
        child.startsWith(parent.endsWith(pathApi.sep) ? parent : `${parent}${pathApi.sep}`);
    const dataVariants = variants(dataDir);
    // the file storage may be a link of its own (e.g. moved to another disk)
    const filesVariants = [
        ...new Set([
            ...dataVariants.map(data => pathApi.join(data, 'files')),
            ...variants(pathApi.join(dataDir, 'files')),
        ]),
    ];
    for (const target of variants(dir)) {
        if (pathApi.parse(target).root === target) {
            return 'it is the root of the file system';
        }
        for (const data of dataVariants) {
            if (data === target || below(data, target)) {
                return `it contains the ioBroker data directory ${pathApi.resolve(dataDir)}`;
            }
        }
        for (const files of filesVariants) {
            if (target === files || below(target, files)) {
                return 'it is part of the file storage of ioBroker';
            }
        }
    }
    return '';
}

/**
 * YAML directory of one instance: the directory chosen in the settings, or `{dataDir}/esphome.{instance}`
 * while none is chosen. A relative path is relative to the data directory. Choosing the default directory itself
 * (also through a link) counts as no choice: it keeps being handed over to the ioBroker user and is backed up.
 * Not when the default directory is a link itself, e.g. to an ESPHome installation of its own: then its target
 * belongs to that installation and BackItUp only saves the link, so choosing it is a choice like any other.
 *
 * @param dataDir - result of getAbsoluteDefaultDataDir()
 * @param instance - adapter instance number
 * @param configured - "ESPHomeConfigDirectory" of the instance configuration
 * @param platform - platform the paths belong to
 * @param realpath - resolves symbolic links, null to compare the paths as given only
 * @returns the directory and whether another one than the default was chosen in the settings
 * @throws {Error} when the chosen directory cannot be used, see checkConfigDirectory()
 */
function resolveConfigDirectory(
    dataDir: string,
    instance: number | string,
    configured: unknown,
    platform: NodeJS.Platform = process.platform,
    realpath: RealPath | null = hostRealPath(platform),
): { dir: string; custom: boolean } {
    const pathApi = pathApiOf(platform);
    const defaultDir = resolveESPHomeDirectory(dataDir, instance, platform);
    const chosen = typeof configured === 'string' ? configured.trim() : '';
    if (!chosen) {
        return { dir: defaultDir, custom: false };
    }
    const dir = pathApi.resolve(dataDir, chosen);
    const comparable = (p: string): string => (platform === 'win32' ? p.toLowerCase() : p);
    const canonicalDefault = comparable(canonicalPath(defaultDir, pathApi, realpath));
    // a directory in the data directory (or none yet), not a link leading out of it
    const defaultIsOwn =
        canonicalDefault ===
        comparable(pathApi.join(canonicalPath(dataDir, pathApi, realpath), pathApi.basename(defaultDir)));
    if (
        defaultIsOwn &&
        (comparable(dir) === comparable(pathApi.resolve(defaultDir)) ||
            comparable(canonicalPath(dir, pathApi, realpath)) === canonicalDefault)
    ) {
        return { dir: defaultDir, custom: false };
    }
    const reason = checkConfigDirectory(dir, dataDir, platform, realpath);
    if (reason) {
        throw new Error(
            `The ESPHome configuration directory ${dir} cannot be used, ${reason}. Choose another one in the advanced settings of the ESPHome Dashboard, or leave it empty for ${defaultDir}`,
        );
    }
    return { dir, custom: true };
}

/**
 * Writes a file. A file this process may not write is replaced by a new one instead, which only needs write
 * access to the directory: files a dashboard container created as root belong to root (the container of this
 * adapter runs as the ioBroker user where it can, see docker-compose.yaml).
 * Only then, as replacing would also replace a symbolic link (e.g. secrets.yaml -> common/secrets.yaml).
 *
 * @param filePath - Absolute path of the file
 * @param content - New content
 */
async function writeOrReplaceFile(filePath: string, content: string): Promise<void> {
    try {
        await writeFile(filePath, content, 'utf8');
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EACCES' && code !== 'EPERM') {
            throw error;
        }
        // The leading dot and the extension hide the temporary file from the dashboard and the file list
        const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.tmp`);
        try {
            await writeFile(tmpPath, content, 'utf8');
            await rename(tmpPath, filePath);
        } catch {
            await unlink(tmpPath).catch(() => undefined);
            // The directory cannot be written either: report why the file could not be written
            throw error;
        }
    }
}

/**
 * Reads a string property of the message admin sent, undefined if it is missing or not a string
 *
 * @param message - The message of the sendTo control
 * @param key - Name of the property
 */
function messageString(message: unknown, key: string): string | undefined {
    if (message && typeof message === 'object') {
        const value = (message as Record<string, unknown>)[key];
        return typeof value === 'string' ? value : undefined;
    }
    return undefined;
}

/**
 * YAML File Manager class for handling ESPHome YAML configuration files
 */
class YamlFileManager {
    private readonly adapter: ioBroker.Adapter;

    /**
     * Constructor for YamlFileManager
     *
     * @param adapter - The ioBroker adapter instance
     */
    constructor(adapter: ioBroker.Adapter) {
        this.adapter = adapter;
    }

    /**
     * ESPHome config directory of one adapter instance, `{dataDir}/esphome.{instance}`, also when
     * getAbsoluteDefaultDataDir() has no trailing slash (IOBROKER_DATA_DIR set without one).
     *
     * @param dataDir - Result of getAbsoluteDefaultDataDir()
     * @param instance - Adapter instance number
     */
    static resolveDirectory(dataDir: string, instance: number | string): string {
        return resolveESPHomeDirectory(dataDir, instance);
    }

    /**
     * Why a directory chosen in the settings cannot hold the YAML files, '' if it can, see checkConfigDirectory()
     *
     * @param dir - directory
     * @param dataDir - absolute ioBroker data directory
     * @param platform - platform the paths belong to
     * @param realpath - resolves symbolic links, null to compare the paths as given only
     * @returns the reason, '' if the directory can be used
     */
    static checkConfigDirectory(
        dir: string,
        dataDir: string,
        platform?: NodeJS.Platform,
        realpath?: RealPath | null,
    ): string {
        return checkConfigDirectory(dir, dataDir, platform, realpath);
    }

    /**
     * YAML directory of one instance, see resolveConfigDirectory()
     *
     * @param dataDir - result of getAbsoluteDefaultDataDir()
     * @param instance - adapter instance number
     * @param configured - "ESPHomeConfigDirectory" of the instance configuration
     * @param platform - platform the paths belong to
     * @param realpath - resolves symbolic links, null to compare the paths as given only
     * @returns the directory and whether another one than the default was chosen in the settings
     * @throws {Error} when the chosen directory cannot be used
     */
    static resolveConfigDirectory(
        dataDir: string,
        instance: number | string,
        configured: unknown,
        platform?: NodeJS.Platform,
        realpath?: RealPath | null,
    ): { dir: string; custom: boolean } {
        return resolveConfigDirectory(dataDir, instance, configured, platform, realpath);
    }

    /**
     * Move the YAML files of the native dashboard to the directory of the instance. Up to 1.0.0 the dashboard
     * concatenated `dataDir + "esphome." + instance`: the same directory in a default installation, but next to the
     * data directory (e.g. `/srv/iob-dataesphome.0`) when IOBROKER_DATA_DIR is set without a trailing slash.
     * Files already in the directory of the instance are never overwritten; the legacy directory is kept as
     * `<legacy>.migrated` when it could not be moved as a whole.
     *
     * @param dataDir - Result of getAbsoluteDefaultDataDir()
     * @param instance - Adapter instance number
     * @returns what was done: nothing, the directory was moved, or its files were copied into the existing one
     */
    static migrateLegacyDirectory(
        dataDir: string,
        instance: number | string,
    ): { result: 'none' | 'moved' | 'merged'; from: string; to: string } {
        const from = path.resolve(`${dataDir}esphome.${instance}`);
        const to = path.resolve(resolveESPHomeDirectory(dataDir, instance));
        if (from === to || !existsSync(from)) {
            return { result: 'none', from, to };
        }
        if (!existsSync(to)) {
            mkdirSync(path.dirname(to), { recursive: true });
            try {
                renameSync(from, to);
                return { result: 'moved', from, to };
            } catch {
                // e.g. EXDEV: the data directory is on another file system, copied below
            }
        }
        // verbatimSymlinks: a relative link (e.g. secrets.yaml -> common/secrets.yaml) keeps pointing into the
        // copied tree, by default it would become an absolute link into the legacy directory renamed below
        cpSync(from, to, { recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true });
        renameSync(from, `${from}.migrated`);
        return { result: 'merged', from, to };
    }

    /**
     * ESPHome config directory of this installation and instance, after moving the YAML files from where
     * versions up to 1.0.0 kept them (see migrateLegacyDirectory())
     *
     * @param log - logger of the adapter
     * @param instance - Adapter instance number
     * @returns The absolute path to the ESPHome directory
     */
    static migrateDirectory(log: ioBroker.Logger, instance: number | string): string {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const utils = require('@iobroker/adapter-core') as typeof AdapterCore;
        const dataDir = utils.getAbsoluteDefaultDataDir();
        try {
            const { result, from, to } = YamlFileManager.migrateLegacyDirectory(dataDir, instance);
            if (result === 'moved') {
                log.info(`Moved the ESPHome configuration files from ${from} to ${to}`);
            } else if (result === 'merged') {
                log.warn(
                    `Copied the ESPHome configuration files from ${from} to ${to}, files already there were kept. The old directory was renamed to ${from}.migrated, delete it once everything is in place`,
                );
            }
        } catch (error) {
            log.warn(
                `ESPHome configuration files could not be moved to the directory of the instance: ${String(error)}`,
            );
        }
        return YamlFileManager.resolveDirectory(dataDir, instance);
    }

    /**
     * Replaces I18n.translate for unit tests, or restores it when fn is omitted
     *
     * @param fn - Function that throws like I18n.translate before init(), or undefined to restore
     */
    static setTranslationLookupForTests(fn?: (key: string) => string): void {
        lookupTranslation = fn ?? ((key: string): string => I18n.translate(key));
    }

    /**
     * Get the ESPHome directory path
     *
     * @returns The absolute path to the ESPHome directory
     */
    getESPHomeDirectory(): string {
        return YamlFileManager.getDirectory(this.adapter.instance ?? 0, this.adapter.config.ESPHomeConfigDirectory).dir;
    }

    /**
     * ESPHome config directory of one adapter instance: the one chosen in the settings, otherwise the one in the
     * data directory of this ioBroker installation. Also used by the dashboard (process and container), so all of
     * them share one directory.
     *
     * @param instance - Adapter instance number
     * @param configured - "ESPHomeConfigDirectory" of the instance configuration
     * @returns The absolute path to the ESPHome directory and whether it was chosen in the settings
     * @throws {Error} when the chosen directory cannot be used, see checkConfigDirectory()
     */
    static getDirectory(instance: number | string, configured?: unknown): { dir: string; custom: boolean } {
        // Loaded on demand like before: loading adapter-core throws "Cannot find js-controller" where none
        // is installed, e.g. in the unit tests of this module
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const utils = require('@iobroker/adapter-core') as typeof AdapterCore;
        return resolveConfigDirectory(utils.getAbsoluteDefaultDataDir(), instance, configured);
    }

    /**
     * Validate filename for security (prevent path traversal attacks)
     *
     * @param filename - Name of the file to validate
     * @returns True if filename is valid
     */
    validateFilename(filename: unknown): filename is string {
        if (!filename || typeof filename !== 'string') {
            return false;
        }

        // Check for path traversal attempts
        if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
            return false;
        }

        // Ensure it's a basename (no path separators)
        if (path.basename(filename) !== filename) {
            return false;
        }

        // Check for valid YAML extension
        if (!filename.endsWith('.yaml') && !filename.endsWith('.yml')) {
            return false;
        }

        return true;
    }

    /**
     * Format file size in human-readable format
     *
     * @param bytes - File size in bytes
     * @returns Formatted file size
     */
    formatFileSize(bytes: number): string {
        if (bytes === 0) {
            return '0 Bytes';
        }

        const k = 1024;
        const sizes = ['Bytes', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));

        return `${Math.round((bytes / Math.pow(k, i)) * 100) / 100} ${sizes[i]}`;
    }

    /**
     * List all YAML files in the ESPHome directory
     *
     * @returns Array of file information objects
     */
    async listYamlFiles(): Promise<YamlFileInfo[]> {
        try {
            const espHomeDir = this.getESPHomeDirectory();

            // Check if directory exists using async access
            try {
                await access(espHomeDir, constants.F_OK);
            } catch {
                this.adapter.log.warn(`ESPHome directory does not exist: ${espHomeDir}`);
                return [];
            }

            const files = await readdir(espHomeDir);
            const yamlFiles = files.filter(file => file.endsWith('.yaml') || file.endsWith('.yml'));

            const fileInfoPromises = yamlFiles.map(async filename => {
                const filePath = path.join(espHomeDir, filename);
                const stats = await stat(filePath);

                return {
                    filename: filename,
                    size: this.formatFileSize(stats.size),
                    modified: stats.mtime.toLocaleString(),
                };
            });

            const fileInfos = await Promise.all(fileInfoPromises);
            return fileInfos.sort((a, b) => a.filename.localeCompare(b.filename));
        } catch (error) {
            this.adapter.log.error(`[yamlFileManager.listYamlFiles] ${String(error)}`);
            return [];
        }
    }

    /**
     * Upload a YAML file to the ESPHome directory
     *
     * @param filename - Name of the file
     * @param content - Content of the file
     * @returns Result of the operation
     */
    async uploadYamlFile(filename: unknown, content: string): Promise<YamlFileResult> {
        try {
            const espHomeDir = this.getESPHomeDirectory();

            // Validate filename for security
            if (!this.validateFilename(filename)) {
                return {
                    success: false,
                    error: 'Invalid filename. Only .yaml and .yml files are allowed, and filename must not contain path separators or relative path components.',
                };
            }

            // Ensure directory exists using async mkdir
            try {
                await access(espHomeDir, constants.F_OK);
            } catch {
                await mkdir(espHomeDir, { recursive: true });
                this.adapter.log.info(`Created ESPHome directory: ${espHomeDir}`);
            }

            const filePath = path.join(espHomeDir, filename);
            await writeOrReplaceFile(filePath, content);

            this.adapter.log.info(`YAML file uploaded successfully: ${filename}`);
            return {
                success: true,
                message: `File ${filename} uploaded successfully`,
            };
        } catch (error) {
            this.adapter.log.error(`[yamlFileManager.uploadYamlFile] ${String(error)}`);
            return {
                success: false,
                error: `Failed to upload file: ${errorReason(error)}`,
            };
        }
    }

    /**
     * Download a YAML file from the ESPHome directory
     *
     * @param filename - Name of the file
     * @returns Result of the operation
     */
    async downloadYamlFile(filename: unknown): Promise<YamlFileResult> {
        try {
            // Validate filename for security
            if (!this.validateFilename(filename)) {
                return {
                    success: false,
                    error: 'Invalid filename',
                };
            }

            const espHomeDir = this.getESPHomeDirectory();
            const filePath = path.join(espHomeDir, filename);

            // Check if file exists using async access
            try {
                await access(filePath, constants.F_OK);
            } catch {
                return {
                    success: false,
                    error: `File not found: ${filename}`,
                };
            }

            const content = await readFile(filePath, 'utf8');

            return {
                success: true,
                content: content,
                filename: filename,
            };
        } catch (error) {
            this.adapter.log.error(`[yamlFileManager.downloadYamlFile] ${String(error)}`);
            return {
                success: false,
                error: `Failed to download file: ${errorReason(error)}`,
            };
        }
    }

    /**
     * Delete a YAML file from the ESPHome directory
     *
     * @param filename - Name of the file
     * @returns Result of the operation
     */
    async deleteYamlFile(filename: unknown): Promise<YamlFileResult> {
        try {
            // Validate filename for security
            if (!this.validateFilename(filename)) {
                return {
                    success: false,
                    error: 'Invalid filename',
                };
            }

            const espHomeDir = this.getESPHomeDirectory();
            const filePath = path.join(espHomeDir, filename);

            // Check if file exists using async access
            try {
                await access(filePath, constants.F_OK);
            } catch {
                return {
                    success: false,
                    error: `File not found: ${filename}`,
                };
            }

            await unlink(filePath);

            this.adapter.log.info(`YAML file deleted successfully: ${filename}`);
            return {
                success: true,
                message: `File ${filename} deleted successfully`,
            };
        } catch (error) {
            this.adapter.log.error(`[yamlFileManager.deleteYamlFile] ${String(error)}`);
            return {
                success: false,
                error: `Failed to delete file: ${errorReason(error)}`,
            };
        }
    }

    /**
     * Whether a sendTo command belongs to the "YAML Files" tab
     *
     * @param command - Command of the message
     */
    isAdminCommand(command: string): command is AdminCommand {
        return (ADMIN_COMMANDS as readonly string[]).includes(command);
    }

    /**
     * Renders the file list of the "YAML Files" tab as HTML table
     */
    async renderFileList(): Promise<string> {
        const files = await this.listYamlFiles();
        if (!files.length) {
            return `<i>${escapeHtml(translateLabel('No YAML files found'))}</i>`;
        }
        const cell = 'text-align: left; padding: 4px 16px 4px 0';
        const header = [translateLabel('File name'), translateLabel('Size'), translateLabel('Modified')]
            .map(title => `<th style="${cell}">${escapeHtml(title)}</th>`)
            .join('');
        const rows = files
            .map(
                file =>
                    `<tr>${[file.filename, file.size, file.modified]
                        .map(value => `<td style="${cell}">${escapeHtml(value)}</td>`)
                        .join('')}</tr>`,
            )
            .join('');
        return `<table style="border-collapse: collapse"><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table>`;
    }

    /**
     * Answers a sendTo message of the "YAML Files" tab in admin/jsonConfig.json5
     *
     * @param command - One of ADMIN_COMMANDS
     * @param message - Data of the message, built by the jsonData of the control
     */
    async handleAdminMessage(command: AdminCommand, message: unknown): Promise<AdminResponse> {
        try {
            switch (command) {
                case 'getYamlFileList':
                    return { text: await this.renderFileList() };

                case 'getYamlFileOptions':
                    // noTranslation: file names are no translation keys (the control itself must not set it, its help is one)
                    return (await this.listYamlFiles()).map(file => ({
                        label: file.filename,
                        value: file.filename,
                        noTranslation: true,
                    }));

                case 'refreshYamlFiles':
                    // The file list and the file selection reload when this value changes
                    return { native: { _yamlFilesRefresh: Date.now() } };

                case 'uploadYamlFile': {
                    const filename = messageString(message, 'filename');
                    const content = messageString(message, 'content');
                    if (!filename || !content) {
                        return { error: 'Filename and content are required' };
                    }
                    const result = await this.uploadYamlFile(filename, content);
                    if (!result.success) {
                        return { error: result.error ?? 'Failed to upload file' };
                    }
                    return { native: { _yamlFilesRefresh: Date.now(), _selectedFilename: filename } };
                }

                case 'loadYamlFile': {
                    const filename = messageString(message, 'filename');
                    if (!filename) {
                        return { error: 'Filename is required' };
                    }
                    const result = await this.downloadYamlFile(filename);
                    if (!result.success) {
                        return { error: result.error ?? 'Failed to download file' };
                    }
                    return { native: { _uploadFilename: filename, _uploadContent: result.content ?? '' } };
                }

                case 'deleteYamlFile': {
                    const filename = messageString(message, 'filename');
                    if (!filename) {
                        return { error: 'Filename is required' };
                    }
                    const result = await this.deleteYamlFile(filename);
                    if (!result.success) {
                        return { error: result.error ?? 'Failed to delete file' };
                    }
                    return { native: { _yamlFilesRefresh: Date.now(), _selectedFilename: '' } };
                }
            }
        } catch (error) {
            this.adapter.log.error(`[yamlFileManager.handleAdminMessage] ${command}: ${String(error)}`);
            return { error: errorReason(error) };
        }
    }
}

// export = keeps the CommonJS export (module.exports = YamlFileManager) that main.ts loads with require()
export = YamlFileManager;
