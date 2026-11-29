/**
 * Which installed plugin a vault path belongs to, and which of its versions
 * each side runs.
 *
 * Plugin code is the one place where newest-wins by modification time is the
 * wrong call: two devices updating the same plugin land on different versions
 * with unrelated timestamps, and mixing `main.js` from one with
 * `manifest.json` from the other leaves a plugin that matches neither. The
 * resolver in `./pluginCodeResolver` compares the versions instead; these are
 * the path and version helpers it builds on.
 */

/**
 * The folder of the installed plugin holding `path`, or null when it holds
 * none: a file outside every plugin folder, a plugin folder itself, a file
 * sitting directly under `plugins/` rather than in a plugin, and
 * `community-plugins.json`, which lists plugins but lives beside them.
 */
export function pluginFolderOf(path: string, configDir: string): string | null {
    const prefix = `${configDir}/plugins/`;
    if (!path.startsWith(prefix)) {
        // Also covers `community-plugins.json` and anything like
        // `.obsidian/plugins-old/…`, which merely starts with the same
        // letters but is not the plugins folder.
        return null;
    }
    const rest = path.slice(prefix.length).split('/');
    if (rest.length < 2 || rest[0] === '') {
        return null;
    }
    return `${prefix}${rest[0]}`;
}

/**
 * Whether `path` is a plugin's code rather than its settings: every file in a
 * plugin folder except the top-level `data.json`. The manifest, the scripts,
 * the styles and anything else a plugin ships count as code, and so do files
 * in subfolders — only the `data.json` at the top of the folder holds the
 * settings the settings switch covers. Draws the same line as `PathFilter`,
 * which treats a nested `data.json` as code too.
 */
export function isPluginCodePath(path: string, configDir: string): boolean {
    const folder = pluginFolderOf(path, configDir);
    if (folder === null) {
        return false;
    }
    return path.slice(folder.length + 1).toLowerCase() !== 'data.json';
}

/**
 * The `version` from a plugin manifest, or null when there is nothing usable:
 * no text at all, invalid JSON, a JSON value that is not an object, or a
 * version that is missing, not a string, or blank once trimmed.
 */
export function parsePluginVersion(manifestText: string | null): string | null {
    if (manifestText === null) {
        return null;
    }
    // A manifest written by a Windows editor may start with a BOM. The remote
    // reader strips it too, but a local file can carry it, and JSON.parse
    // rejects it even though every JSON reader accepts it.
    const text = manifestText.charCodeAt(0) === 0xfeff ? manifestText.slice(1) : manifestText;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return null;
    }
    if (typeof parsed !== 'object' || parsed === null) {
        return null;
    }
    const version = (parsed as { version?: unknown }).version;
    if (typeof version !== 'string') {
        return null;
    }
    const trimmed = version.trim();
    return trimmed === '' ? null : trimmed;
}

/**
 * Orders two plugin versions: negative when `a` is older, zero when they
 * match, positive when `a` is newer.
 *
 * Dot-separated segments compare numerically, with a missing segment counting
 * as 0 so `1.2` equals `1.2.0`; a segment that is not a number — a
 * pre-release tag or anything else a manifest may carry — falls back to plain
 * lexical order. Deliberately not semver: manifests only promise a string,
 * and pulling in a parser for that would add a dependency to settle a conflict
 * between two versions that are both right.
 */
export function comparePluginVersions(a: string, b: string): number {
    const left = splitPrerelease(a);
    const right = splitPrerelease(b);
    const core = compareCore(left.core, right.core);
    if (core !== 0) {
        return core;
    }
    // A pre-release is older than the release it leads to. The old lexical
    // segment walk compared `0-beta` with `0` and called the beta newer,
    // which is exactly backwards.
    if (left.pre === null && right.pre === null) {
        return 0;
    }
    if (left.pre === null) {
        return 1;
    }
    if (right.pre === null) {
        return -1;
    }
    return left.pre < right.pre ? -1 : left.pre > right.pre ? 1 : 0;
}

/** The numeric core and the optional `-pre` part; `+build` is not precedence. */
function splitPrerelease(version: string): { core: string; pre: string | null } {
    const withoutBuild = version.split('+', 1)[0];
    const dash = withoutBuild.indexOf('-');
    return dash === -1
        ? { core: withoutBuild, pre: null }
        : { core: withoutBuild.slice(0, dash), pre: withoutBuild.slice(dash + 1) };
}

function compareCore(a: string, b: string): number {
    const left = a.split('.');
    const right = b.split('.');
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index++) {
        const l = left[index] ?? '0';
        const r = right[index] ?? '0';
        if (l === r) {
            continue;
        }
        if (/^\d+$/.test(l) && /^\d+$/.test(r)) {
            // Compared digit by digit rather than with `Number`, which cannot
            // hold a long segment exactly, and after stripping leading zeroes
            // so `007` still equals `7`.
            const strippedL = l.replace(/^0+/, '');
            const strippedR = r.replace(/^0+/, '');
            if (strippedL.length !== strippedR.length) {
                return strippedL.length < strippedR.length ? -1 : 1;
            }
            if (strippedL !== strippedR) {
                return strippedL < strippedR ? -1 : 1;
            }
            continue;
        }
        return l < r ? -1 : 1;
    }
    return 0;
}
