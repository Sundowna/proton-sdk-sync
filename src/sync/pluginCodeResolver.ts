import type { ConflictContext, ConflictResolver, Resolution } from './conflicts';
import type { Logger } from '../util/logger';
import { comparePluginVersions, isPluginCodePath, parsePluginVersion, pluginFolderOf } from './pluginCode';

export type PluginCodeResolverOptions = {
    configDir: string;
    /** Reads a vault-relative path, or null when it does not exist. */
    readLocalTextAt: (path: string) => Promise<string | null>;
    /** Reads the active Drive version of a path, or null when it is absent. */
    readRemoteTextAt: (path: string) => Promise<string | null>;
    logger: Logger;
};

/**
 * Settles a plugin-code conflict by version instead of by modification time.
 *
 * Two devices that update the same plugin to different releases disagree on
 * every shipped file at once, and the timestamps say nothing about which set
 * is newer — an update applied yesterday can be the older release. Comparing
 * the two `manifest.json` versions picks the side whose whole set is newer,
 * so `main.js` and `manifest.json` always come from the same release.
 *
 * Wraps a base resolver that already carries the config-folder policy
 * (`prefer-newest` with no conflict copies and no kept losing side) and only
 * overrides it when both manifests yield valid, different versions. Anything
 * else — a non-plugin path, a reason that is not a version conflict, a missing
 * or unreadable manifest on either side, or versions that match — is the base
 * resolver's decision, unchanged.
 *
 * Never writes a conflict copy here: the engine applies config-path conflicts
 * without copies by design, and the losing version stays recoverable from
 * Drive's revision history where it was uploaded.
 */
export class PluginCodeResolver {
    constructor(
        private readonly base: ConflictResolver,
        private readonly options: PluginCodeResolverOptions,
    ) {}

    async resolve(context: ConflictContext): Promise<Resolution> {
        const versioned = context.reason === 'both-modified' || context.reason === 'both-created';
        if (!versioned || !isPluginCodePath(context.path, this.options.configDir)) {
            return this.base.resolve(context);
        }
        const folder = pluginFolderOf(context.path, this.options.configDir);
        if (folder === null) {
            return this.base.resolve(context);
        }
        // The version lives in the manifests, not in the conflicting file
        // itself, which may be `main.js` or the manifest from either side.
        // Read both first so a slow side cannot leave the probe half done.
        let localText: string | null;
        let remoteText: string | null;
        try {
            [localText, remoteText] = await Promise.all([
                this.options.readLocalTextAt(`${folder}/manifest.json`),
                this.options.readRemoteTextAt(`${folder}/manifest.json`),
            ]);
        } catch {
            // A callback that rejects — a vault read racing a reload, say —
            // settles nothing; the base policy still has to decide.
            return this.base.resolve(context);
        }
        const localVersion = parsePluginVersion(localText);
        const remoteVersion = parsePluginVersion(remoteText);
        if (localVersion === null || remoteVersion === null || localVersion === remoteVersion) {
            return this.base.resolve(context);
        }
        const comparison = comparePluginVersions(localVersion, remoteVersion);
        if (comparison === 0) {
            // Spelled differently but the same version, `1.2` against `1.2.0`:
            // nothing here prefers a side, so the timestamps still decide.
            return this.base.resolve(context);
        }
        if (comparison > 0) {
            this.options.logger.info(
                `Plugin ${folder} is newer here (${localVersion}) than on Drive (${remoteVersion}); keeping this device’s version`,
            );
            return { action: 'take-local' };
        }
        this.options.logger.info(
            `Plugin ${folder} is newer on Drive (${remoteVersion}) than here (${localVersion}); taking the Drive version`,
        );
        return { action: 'take-remote' };
    }
}
