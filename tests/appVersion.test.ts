import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { appVersionFor } from '../src/proton/appVersion';

describe('appVersionFor', () => {
    it('keeps a stable version and adds the client channel', () => {
        assert.equal(appVersionFor('1.3.0'), 'external-drive-obsidian_sync@1.3.0-alpha');
    });

    it('drops a plugin pre-release before adding the channel', () => {
        assert.equal(appVersionFor('1.3.0-beta.8'), 'external-drive-obsidian_sync@1.3.0-alpha');
    });

    it('drops build metadata too', () => {
        assert.equal(appVersionFor('1.3.0+sha.abc'), 'external-drive-obsidian_sync@1.3.0-alpha');
        assert.equal(appVersionFor('1.3.0-beta.8+sha.abc'), 'external-drive-obsidian_sync@1.3.0-alpha');
    });
});
