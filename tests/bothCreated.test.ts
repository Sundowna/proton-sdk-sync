import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mergeBothCreated } from '../src/sync/bothCreated';

const NOTE = 'daily/2026-09-18.md';

describe('mergeBothCreated', () => {
    it('returns the local text when both versions are identical', () => {
        const text = '---\ntitle: Friday\n---\n- morning coffee\n';
        const result = mergeBothCreated(NOTE, text, text);
        assert.deepEqual(result, { merged: true, text, reason: 'identical' });
    });

    it('takes the longer side when one body is empty', () => {
        const local = '---\ntitle: Friday\n---\n';
        const remote = '---\ntitle: Friday\n---\n- evening walk\n';
        const result = mergeBothCreated(NOTE, local, remote);
        assert.deepEqual(result, { merged: true, text: remote, reason: 'one-empty' });
    });

    it('takes the longer side when one body adds lines at the end', () => {
        const local = '- morning coffee\n- standup\n';
        const remote = '- morning coffee\n- standup\n- evening walk\n';
        const result = mergeBothCreated(NOTE, local, remote);
        assert.deepEqual(result, { merged: true, text: remote, reason: 'prefix' });
    });

    it('takes the longer side whichever device wrote more', () => {
        const local = '- morning coffee\n- standup\n- evening walk\n';
        const remote = '- morning coffee\n- standup\n';
        const result = mergeBothCreated(NOTE, local, remote);
        assert.deepEqual(result, { merged: true, text: local, reason: 'prefix' });
    });

    it('refuses a prefix that ends in the middle of a line', () => {
        const result = mergeBothCreated(NOTE, '- morning', '- morning coffee\n');
        assert.deepEqual(result, { merged: false, reason: 'not-prefix' });
    });

    it('refuses divergent additions past the shared lines', () => {
        const result = mergeBothCreated(NOTE, '- morning\nLOCAL\n', '- morning\nREMOTE\n');
        assert.deepEqual(result, { merged: false, reason: 'not-prefix' });
    });

    it('refuses different frontmatter', () => {
        const result = mergeBothCreated(
            NOTE,
            '---\ntitle: Friday\n---\n- morning\n',
            '---\ntitle: Saturday\n---\n- morning\n- evening\n',
        );
        assert.deepEqual(result, { merged: false, reason: 'frontmatter-mismatch' });
    });

    it('refuses when only one side has frontmatter', () => {
        const result = mergeBothCreated(NOTE, '---\ntitle: Friday\n---\n- morning\n', '- morning\n- evening\n');
        assert.deepEqual(result, { merged: false, reason: 'frontmatter-mismatch' });
    });

    it('refuses non-markdown files even when one side is a prefix', () => {
        const result = mergeBothCreated('daily/2026-09-18.txt', '- morning\n', '- morning\n- evening\n');
        assert.deepEqual(result, { merged: false, reason: 'not-markdown' });
    });

    it('refuses text with a null byte as binary', () => {
        const result = mergeBothCreated(NOTE, '- morning\n', '- morning\0\n- evening\n');
        assert.deepEqual(result, { merged: false, reason: 'binary' });
    });

    it('merges across CRLF and LF line endings', () => {
        const local = '- morning\r\n- standup\r\n';
        const remote = '- morning\n- standup\n- evening\n';
        const result = mergeBothCreated(NOTE, local, remote);
        assert.deepEqual(result, { merged: true, text: remote, reason: 'prefix' });
    });

    it('treats frontmatter with CRLF endings as the same block', () => {
        const local = '---\r\ntitle: Friday\r\n---\r\n- morning\r\n';
        const remote = '---\ntitle: Friday\n---\n- morning\n- evening\n';
        const result = mergeBothCreated(NOTE, local, remote);
        assert.deepEqual(result, { merged: true, text: remote, reason: 'prefix' });
    });

    it('ignores trailing spaces inside the frontmatter block', () => {
        const local = '---\ntitle: Friday   \n---\n- morning\n';
        const remote = '---\ntitle: Friday\n---\n- morning\n- evening\n';
        const result = mergeBothCreated(NOTE, local, remote);
        assert.deepEqual(result, { merged: true, text: remote, reason: 'prefix' });
    });

    it('treats a leading rule without a closing delimiter as having no frontmatter', () => {
        const local = '---\n- morning\n';
        const remote = '---\n- morning\n- evening\n';
        const result = mergeBothCreated(NOTE, local, remote);
        assert.deepEqual(result, { merged: true, text: remote, reason: 'prefix' });
    });

    it('matches the .md extension case-insensitively', () => {
        const result = mergeBothCreated('daily/2026-09-18.MD', '- morning\n', '- morning\n- evening\n');
        assert.equal(result.merged, true);
    });
});
