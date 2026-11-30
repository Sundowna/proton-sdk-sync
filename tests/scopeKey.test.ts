import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_SETTINGS, type PluginSettings } from '../src/settings';
import { scopeKeyOf } from '../src/sync/engine/helpers';

function settings(overrides: Partial<PluginSettings> = {}): PluginSettings {
    return { ...DEFAULT_SETTINGS, ...overrides };
}

describe('scopeKeyOf', () => {
    it('changes when the plugin code switch changes, so the next sync rebuilds the filter', () => {
        assert.notEqual(scopeKeyOf(settings({ syncPluginCode: true })), scopeKeyOf(settings({ syncPluginCode: false })));
    });

    it('changes when the plugin settings switch changes', () => {
        assert.notEqual(
            scopeKeyOf(settings({ syncPluginSettings: true })),
            scopeKeyOf(settings({ syncPluginSettings: false })),
        );
    });

    it('keeps the same key for policy changes that do not alter scope', () => {
        assert.equal(
            scopeKeyOf(settings({ conflictPolicy: 'manual' })),
            scopeKeyOf(settings({ conflictPolicy: 'prefer-newest' })),
        );
    });
});
