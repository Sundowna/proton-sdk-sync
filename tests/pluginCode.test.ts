import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { comparePluginVersions, isPluginCodePath, parsePluginVersion, pluginFolderOf } from '../src/sync/pluginCode';
import { PluginCodeResolver, type PluginCodeResolverOptions } from '../src/sync/pluginCodeResolver';
import type { ConflictContext, ConflictResolver, Resolution } from '../src/sync/conflicts';
import type { Logger } from '../src/util/logger';

const CONFIG_DIR = '.obsidian';

describe('pluginFolderOf', () => {
    it('finds the plugin folder for a code file', () => {
        assert.equal(pluginFolderOf('.obsidian/plugins/foo/main.js', CONFIG_DIR), '.obsidian/plugins/foo');
    });

    it('finds the plugin folder for a nested file', () => {
        assert.equal(pluginFolderOf('.obsidian/plugins/foo/sub/helper.js', CONFIG_DIR), '.obsidian/plugins/foo');
    });

    it('finds the plugin folder for data.json too — it is still in a plugin', () => {
        assert.equal(pluginFolderOf('.obsidian/plugins/foo/data.json', CONFIG_DIR), '.obsidian/plugins/foo');
    });

    it('returns null for the plugin folder itself', () => {
        assert.equal(pluginFolderOf('.obsidian/plugins/foo', CONFIG_DIR), null);
    });

    it('returns null for a file directly under plugins/', () => {
        assert.equal(pluginFolderOf('.obsidian/plugins/README.md', CONFIG_DIR), null);
    });

    it('returns null for community-plugins.json', () => {
        assert.equal(pluginFolderOf('.obsidian/community-plugins.json', CONFIG_DIR), null);
    });

    it('returns null for a folder that merely starts with the plugins name', () => {
        assert.equal(pluginFolderOf('.obsidian/plugins-old/foo/main.js', CONFIG_DIR), null);
        assert.equal(pluginFolderOf('.obsidian/plugins2/foo/main.js', CONFIG_DIR), null);
    });

    it('returns null for an ordinary note', () => {
        assert.equal(pluginFolderOf('Notes/Plan.md', CONFIG_DIR), null);
    });
});

describe('isPluginCodePath', () => {
    it('is true for the manifest, the script and the styles', () => {
        assert.equal(isPluginCodePath('.obsidian/plugins/foo/manifest.json', CONFIG_DIR), true);
        assert.equal(isPluginCodePath('.obsidian/plugins/foo/main.js', CONFIG_DIR), true);
        assert.equal(isPluginCodePath('.obsidian/plugins/foo/styles.css', CONFIG_DIR), true);
    });

    it('is true for any other shipped file, including nested ones', () => {
        assert.equal(isPluginCodePath('.obsidian/plugins/foo/sub/helper.js', CONFIG_DIR), true);
    });

    it('is false for the top-level data.json, which is settings', () => {
        assert.equal(isPluginCodePath('.obsidian/plugins/foo/data.json', CONFIG_DIR), false);
    });

    it('treats a case-varied DATA.JSON as settings too', () => {
        assert.equal(isPluginCodePath('.obsidian/plugins/foo/DATA.JSON', CONFIG_DIR), false);
    });

    it('is false for community-plugins.json', () => {
        assert.equal(isPluginCodePath('.obsidian/community-plugins.json', CONFIG_DIR), false);
    });

    it('is false for a path that merely starts with the plugins name', () => {
        assert.equal(isPluginCodePath('.obsidian/plugins-old/foo/main.js', CONFIG_DIR), false);
    });

    it('is false outside the config folder', () => {
        assert.equal(isPluginCodePath('Notes/Plan.md', CONFIG_DIR), false);
    });
});

describe('parsePluginVersion', () => {
    it('reads the version from a manifest', () => {
        assert.equal(parsePluginVersion('{"id":"foo","version":"1.2.3"}'), '1.2.3');
    });

    it('trims whitespace around the version', () => {
        assert.equal(parsePluginVersion('{"version":"  2.0.0  "}'), '2.0.0');
    });

    it('returns null for null text', () => {
        assert.equal(parsePluginVersion(null), null);
    });

    it('returns null for invalid JSON', () => {
        assert.equal(parsePluginVersion('not json'), null);
    });

    it('returns null when the version is missing', () => {
        assert.equal(parsePluginVersion('{"id":"foo"}'), null);
    });

    it('returns null when the version is not a string', () => {
        assert.equal(parsePluginVersion('{"version":12}'), null);
    });

    it('reads a manifest that starts with a BOM', () => {
        assert.equal(parsePluginVersion('\uFEFF{"version":"1.2.3"}'), '1.2.3');
    });

    it('returns null for a blank version', () => {
        assert.equal(parsePluginVersion('{"version":"   "}'), null);
    });
});

describe('comparePluginVersions', () => {
    it('orders multi-digit segments numerically, not lexically', () => {
        assert.ok(comparePluginVersions('1.2.0', '1.10.0') < 0);
        assert.ok(comparePluginVersions('1.10.0', '1.2.0') > 0);
    });

    it('treats missing segments as zero', () => {
        assert.equal(comparePluginVersions('1.2', '1.2.0'), 0);
        assert.ok(comparePluginVersions('1.2.1', '1.2') > 0);
    });

    it('falls back to lexical order for non-numeric segments', () => {
        assert.ok(comparePluginVersions('1.0.0-alpha', '1.0.0-beta') < 0);
        assert.ok(comparePluginVersions('1.0.0-beta', '1.0.0-alpha') > 0);
    });

    it('returns zero for identical versions', () => {
        assert.equal(comparePluginVersions('2.3.4', '2.3.4'), 0);
    });

    it('puts a pre-release before the release it leads to', () => {
        assert.ok(comparePluginVersions('1.0.0-beta', '1.0.0') < 0);
        assert.ok(comparePluginVersions('1.0.0', '1.0.0-beta') > 0);
        assert.ok(comparePluginVersions('1.0.0-alpha', '1.0.0-beta') < 0);
        assert.equal(comparePluginVersions('1.0.0+build.7', '1.0.0'), 0);
    });
});

/** A base resolver that records what it was asked to decide. */
function fakeBase() {
    const calls: ConflictContext[] = [];
    const base = {
        async resolve(context: ConflictContext): Promise<Resolution> {
            calls.push(context);
            return { action: 'take-remote' };
        },
    };
    return { calls, base: base as unknown as ConflictResolver };
}

function context(path: string, reason: ConflictContext['reason'] = 'both-modified'): ConflictContext {
    return {
        path,
        reason,
        readLocalText: async () => '',
    };
}

function resolverWith(
    manifests: { local: string | null; remote: string | null } | Error,
    base: ConflictResolver,
    logged: string[],
): PluginCodeResolver {
    const read = async (side: 'local' | 'remote'): Promise<string | null> => {
        if (manifests instanceof Error) {
            throw manifests;
        }
        return manifests[side];
    };
    const logger = { info: (message: string) => void logged.push(message) } as unknown as Logger;
    const options: PluginCodeResolverOptions = {
        configDir: CONFIG_DIR,
        readLocalTextAt: () => read('local'),
        readRemoteTextAt: () => read('remote'),
        logger,
    };
    return new PluginCodeResolver(base, options);
}

const manifest = (version: string) => `{"id":"foo","version":"${version}"}`;

describe('PluginCodeResolver', () => {
    it('takes the local side when its plugin version is newer', async () => {
        const { calls, base } = fakeBase();
        const logged: string[] = [];
        const resolver = resolverWith({ local: manifest('2.0.0'), remote: manifest('1.5.0') }, base, logged);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/main.js'));
        assert.deepEqual(resolution, { action: 'take-local' });
        assert.equal(calls.length, 0);
        assert.equal(logged.length, 1);
        assert.match(logged[0], /\.obsidian\/plugins\/foo/);
        assert.match(logged[0], /2\.0\.0/);
        assert.match(logged[0], /1\.5\.0/);
    });

    it('takes the remote side when its plugin version is newer', async () => {
        const { calls, base } = fakeBase();
        const logged: string[] = [];
        const resolver = resolverWith({ local: manifest('1.2.0'), remote: manifest('1.10.0') }, base, logged);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/main.js'));
        assert.deepEqual(resolution, { action: 'take-remote' });
        assert.equal(calls.length, 0);
        assert.equal(logged.length, 1);
    });

    it('delegates when both sides run the same version', async () => {
        const { calls, base } = fakeBase();
        const resolver = resolverWith({ local: manifest('1.2.0'), remote: manifest('1.2.0') }, base, []);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/main.js'));
        assert.deepEqual(resolution, { action: 'take-remote' });
        assert.equal(calls.length, 1);
    });

    it('delegates when the versions only differ in spelling', async () => {
        const { calls, base } = fakeBase();
        const resolver = resolverWith({ local: manifest('1.2'), remote: manifest('1.2.0') }, base, []);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/main.js'));
        assert.deepEqual(resolution, { action: 'take-remote' });
        assert.equal(calls.length, 1);
    });

    it('delegates when a manifest is missing', async () => {
        const { calls, base } = fakeBase();
        const resolver = resolverWith({ local: null, remote: manifest('1.0.0') }, base, []);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/main.js'));
        assert.deepEqual(resolution, { action: 'take-remote' });
        assert.equal(calls.length, 1);
    });

    it('delegates when a manifest is invalid', async () => {
        const { calls, base } = fakeBase();
        const resolver = resolverWith({ local: 'not json', remote: manifest('1.0.0') }, base, []);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/main.js'));
        assert.deepEqual(resolution, { action: 'take-remote' });
        assert.equal(calls.length, 1);
    });

    it('delegates when a read rejects instead of throwing', async () => {
        const { calls, base } = fakeBase();
        const resolver = resolverWith(new Error('vault busy'), base, []);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/main.js'));
        assert.deepEqual(resolution, { action: 'take-remote' });
        assert.equal(calls.length, 1);
    });

    it('delegates for a non-plugin path without reading any manifest', async () => {
        const { calls, base } = fakeBase();
        let reads = 0;
        const logger = { info: () => undefined } as unknown as Logger;
        const resolver = new PluginCodeResolver(base, {
            configDir: CONFIG_DIR,
            readLocalTextAt: async () => {
                reads++;
                return null;
            },
            readRemoteTextAt: async () => {
                reads++;
                return null;
            },
            logger,
        });
        const target = context('Notes/Plan.md');
        const resolution = await resolver.resolve(target);
        assert.deepEqual(resolution, { action: 'take-remote' });
        assert.deepEqual(calls, [target]);
        assert.equal(reads, 0);
    });

    it('delegates for data.json, which is settings rather than code', async () => {
        const { calls, base } = fakeBase();
        const resolver = resolverWith({ local: manifest('2.0.0'), remote: manifest('1.0.0') }, base, []);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/data.json'));
        assert.deepEqual(resolution, { action: 'take-remote' });
        assert.equal(calls.length, 1);
    });

    it('uses the manifest version for a both-created plugin file too', async () => {
        const { calls, base } = fakeBase();
        const resolver = resolverWith({ local: manifest('2.0.0'), remote: manifest('1.0.0') }, base, []);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/main.js', 'both-created'));
        assert.deepEqual(resolution, { action: 'take-local' });
        assert.equal(calls.length, 0);
    });

    it('takes the remote version for both-created when Drive is newer', async () => {
        const { calls, base } = fakeBase();
        const resolver = resolverWith({ local: manifest('1.0.0'), remote: manifest('2.0.0') }, base, []);
        const resolution = await resolver.resolve(context('.obsidian/plugins/foo/main.js', 'both-created'));
        assert.deepEqual(resolution, { action: 'take-remote' });
        assert.equal(calls.length, 0);
    });
});
