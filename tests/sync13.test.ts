/**
 * End-to-end sync checks for the 1.3 changes, through the real engine and the
 * in-memory Drive: two devices, one vault, what actually lands on the other
 * side.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ProtonDriveClient } from '@protontech/drive-sdk';

import { DEFAULT_SETTINGS, type PluginSettings } from '../src/settings';
import { SyncEngine } from '../src/sync/engine';
import { SyncState } from '../src/sync/state';
import { Logger } from '../src/util/logger';
import { FakeDrive, MemoryVault, SYNC_ROOT } from './support/fakes';

const SILENT = new Logger('error');
const PLUGIN_DIR = '.obsidian/plugins/proton-sdk-sync';

class Device {
    engine!: SyncEngine;
    readonly vault = new MemoryVault();

    constructor(
        readonly name: string,
        private readonly drive: FakeDrive,
        private readonly overrides: Partial<PluginSettings> = {},
    ) {
        this.vault.mkdir(PLUGIN_DIR);
    }

    async start(): Promise<void> {
        const state = new SyncState(this.vault.adapter(), `${PLUGIN_DIR}/sync-state.json`, SILENT);
        await state.load('me@proton.me', SYNC_ROOT);
        const settings: PluginSettings = {
            ...DEFAULT_SETTINGS,
            uploadDebounceMs: 0,
            deviceName: this.name,
            transferConcurrency: 2,
            ...this.overrides,
        };
        this.engine = new SyncEngine(
            this.vault.app(),
            state,
            settings,
            SILENT,
            { onChange: () => undefined, onConflict: () => undefined },
            { configDir: '.obsidian', pluginDir: PLUGIN_DIR, pluginId: 'proton-sdk-sync' },
        );
        await this.engine.start(this.drive.client() as unknown as ProtonDriveClient, SYNC_ROOT);
        await this.settle();
    }

    async settle(): Promise<void> {
        for (let i = 0; i < 4; i++) {
            await new Promise((resolve) => setTimeout(resolve, 2));
            await (this.engine as unknown as { queue: Promise<void> }).queue;
        }
    }

    async stop(): Promise<void> {
        await this.engine.stop();
    }

    write(path: string, text: string, mtime?: number): void {
        this.vault.write(path, text);
        if (mtime !== undefined) {
            this.vault.files.get(path)!.mtime = mtime;
        }
        this.engine?.onVaultChange(path);
    }
}

async function sync(device: Device): Promise<void> {
    await device.engine.syncNow();
    await device.settle();
}

describe('1.3 — both-created daily note', () => {
    it('combines the longer version when only one side adds text', async () => {
        const drive = new FakeDrive();
        const a = new Device('laptop', drive, { autoMergeBothCreated: true });
        const b = new Device('phone', drive, { autoMergeBothCreated: true });

        const path = 'Daily/2026-11-29.md';
        const frontmatter = '---\ntitle: Sunday\n---\n';
        const shorter = `${frontmatter}- coffee\n`;
        const longer = `${frontmatter}- coffee\n- walk\n`;

        // Both devices create the note before either sees the other.
        a.vault.write(path, shorter);
        b.vault.write(path, longer);

        try {
            await a.start();
            await b.start();
            await sync(a);
            await sync(b);
            await sync(a);

            assert.equal(a.vault.read(path), longer, 'the laptop has the combined note');
            assert.equal(b.vault.read(path), longer, 'the phone has the combined note');
            assert.equal(drive.text(path), longer, 'Drive has the combined note');
            assert.deepEqual(
                a.vault.notePaths().filter((candidate) => candidate.includes('conflict')),
                [],
                'no conflict copy was left behind',
            );
            assert.deepEqual(
                drive.filePaths().filter((candidate) => candidate.includes('conflict')),
                [],
                'no conflict copy reached Drive',
            );
        } finally {
            await a.stop();
            await b.stop();
        }
    });

    it('keeps both when the flag is off', async () => {
        const drive = new FakeDrive();
        const a = new Device('laptop', drive);
        const b = new Device('phone', drive);

        const path = 'Daily/2026-11-30.md';
        const frontmatter = '---\ntitle: Monday\n---\n';
        a.vault.write(path, `${frontmatter}- coffee\n`);
        b.vault.write(path, `${frontmatter}- coffee\n- walk\n`);

        try {
            await a.start();
            await b.start();
            await sync(a);
            await sync(b);
            await sync(a);

            const copies = a.vault.notePaths().filter((candidate) => candidate.includes('conflict'));
            assert.equal(copies.length, 1, 'the old behaviour keeps a conflict copy');
            assert.match(copies[0], /conflict/);
        } finally {
            await a.stop();
            await b.stop();
        }
    });
});

describe('1.3 — plugin code and settings switches', () => {
    it('syncs plugin settings but keeps plugin code local when code is off', async () => {
        const drive = new FakeDrive();
        const settings: Partial<PluginSettings> = {
            syncPluginCode: false,
            syncPluginSettings: true,
        };
        const a = new Device('laptop', drive, settings);
        const b = new Device('phone', drive, settings);

        try {
            await a.start();
            await b.start();

            const files = {
                '.obsidian/plugins/other/main.js': 'console.log("code")',
                '.obsidian/plugins/other/styles.css': '.x{}',
                '.obsidian/plugins/other/manifest.json': '{"id":"other","version":"1.0.0"}',
                '.obsidian/plugins/other/data.json': '{"setting":true}',
                '.obsidian/community-plugins.json': '["other"]',
                '.obsidian/appearance.json': '{"theme":"moonstone"}',
            };
            for (const [path, text] of Object.entries(files)) {
                a.vault.write(path, text);
                a.engine.onVaultChange(path);
            }
            await a.settle();
            await sync(a);
            await sync(b);

            assert.equal(b.vault.read('.obsidian/plugins/other/data.json'), '{"setting":true}', 'settings alone travel');
            assert.equal(b.vault.read('.obsidian/appearance.json'), '{"theme":"moonstone"}', 'the rest of the config still travels');
            assert.equal(b.vault.read('.obsidian/plugins/other/main.js'), undefined, 'plugin code stays local');
            assert.equal(b.vault.read('.obsidian/plugins/other/styles.css'), undefined, 'plugin styles stay local');
            assert.equal(b.vault.read('.obsidian/plugins/other/manifest.json'), undefined, 'the plugin manifest stays local');
            assert.equal(b.vault.read('.obsidian/community-plugins.json'), undefined, 'the enabled list stays local');
        } finally {
            await a.stop();
            await b.stop();
        }
    });

    it('syncs plugin code but leaves plugin settings local when settings are off', async () => {
        const drive = new FakeDrive();
        const settings: Partial<PluginSettings> = {
            syncPluginCode: true,
            syncPluginSettings: false,
        };
        const a = new Device('laptop', drive, settings);
        const b = new Device('phone', drive, settings);

        try {
            await a.start();
            await b.start();

            const files = {
                '.obsidian/plugins/other/main.js': 'console.log("code")',
                '.obsidian/plugins/other/data.json': '{"setting":true}',
                '.obsidian/community-plugins.json': '["other"]',
            };
            for (const [path, text] of Object.entries(files)) {
                a.vault.write(path, text);
                a.engine.onVaultChange(path);
            }
            await a.settle();
            await sync(a);
            await sync(b);

            assert.equal(b.vault.read('.obsidian/plugins/other/main.js'), 'console.log("code")', 'plugin code travels');
            assert.equal(b.vault.read('.obsidian/plugins/other/data.json'), undefined, 'settings stay local');
            const enabled = JSON.parse(b.vault.read('.obsidian/community-plugins.json') ?? '[]') as string[];
            assert.ok(enabled.includes('other'), 'the enabled list still travels');
            assert.ok(enabled.includes('proton-sdk-sync'), 'this plugin keeps itself enabled');
        } finally {
            await a.stop();
            await b.stop();
        }
    });

    it('settles two plugin updates by manifest version, not by mtime', async () => {
        const drive = new FakeDrive();
        const a = new Device('laptop', drive);
        const b = new Device('phone', drive);

        try {
            // Both devices start on the same release.
            a.write('.obsidian/plugins/other/manifest.json', '{"id":"other","version":"1.0.0"}', 100);
            a.write('.obsidian/plugins/other/main.js', '// v1', 100);
            await a.start();
            await b.start();
            await sync(a);
            await sync(b);
            assert.equal(b.vault.read('.obsidian/plugins/other/manifest.json'), '{"id":"other","version":"1.0.0"}');

            // The first sync holds config changes until Obsidian reloads; restart
            // both devices to model that reload before testing a later update.
            await a.stop();
            await a.start();
            await b.stop();
            await b.start();

            // A updates to 2.0.0 with an older mtime; B updates to 1.5.0 with a
            // newer one. mtime-wins would pick 1.5.0; the manifest version must win.
            a.write('.obsidian/plugins/other/manifest.json', '{"id":"other","version":"2.0.0"}', 1000);
            a.write('.obsidian/plugins/other/main.js', '// v2', 1000);
            b.write('.obsidian/plugins/other/manifest.json', '{"id":"other","version":"1.5.0"}', 2000);
            b.write('.obsidian/plugins/other/main.js', '// v1.5', 2000);

            await sync(a);
            await sync(b);
            await sync(a);
            await sync(b);

            assert.equal(a.vault.read('.obsidian/plugins/other/manifest.json'), '{"id":"other","version":"2.0.0"}');
            assert.equal(b.vault.read('.obsidian/plugins/other/manifest.json'), '{"id":"other","version":"2.0.0"}');
            assert.equal(a.vault.read('.obsidian/plugins/other/main.js'), '// v2');
            assert.equal(b.vault.read('.obsidian/plugins/other/main.js'), '// v2');
            assert.equal(drive.text('.obsidian/plugins/other/main.js'), '// v2');
            assert.deepEqual(
                [...a.vault.notePaths(), ...b.vault.notePaths()].filter((path) => path.includes('conflict')),
                [],
                'no conflict copies of plugin code',
            );
        } finally {
            await a.stop();
            await b.stop();
        }
    });
});
