/**
 * Proton's `x-pm-appversion` accepts one channel suffix after a plain
 * `x.y.z` version. A plugin pre-release such as `1.3.0-beta.8` must not be
 * pasted in whole: `...@1.3.0-beta.8-alpha` is rejected by the API, and every
 * sync fails before it starts. Keep the numeric core and the client channel;
 * the plugin's own beta identifier stays in `manifest.json`.
 */
export function appVersionFor(pluginVersion: string): string {
    const core = pluginVersion.split(/[-+]/, 1)[0] ?? pluginVersion;
    return `external-drive-obsidian_sync@${core}-alpha`;
}
