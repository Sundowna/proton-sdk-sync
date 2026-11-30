import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildConflictInbox, inboxCounts, type InboxSource } from '../src/sync/conflictInbox';
import type { ConflictRecord } from '../src/sync/conflictHistory';
import { conflictCopyPath } from '../src/sync/paths';

const CONFLICT = { detectedAt: 1000, reason: 'both-modified' as const };

function record(overrides: Partial<ConflictRecord> & { path: string }): ConflictRecord {
    return { reason: 'both-modified', outcome: 'kept-both', time: 2000, ...overrides };
}

function source(overrides: Partial<InboxSource>): InboxSource {
    return { pending: [], history: [], files: [], ...overrides };
}

describe('buildConflictInbox', () => {
    it('lists a pending conflict on its own', () => {
        const groups = buildConflictInbox(source({ pending: [{ path: 'Notes/Plan.md', conflict: CONFLICT }] }));
        assert.equal(groups.length, 1);
        assert.deepEqual(
            { ...groups[0], copies: groups[0].copies, records: groups[0].records },
            {
                notePath: 'Notes/Plan.md',
                noteExists: false,
                pending: true,
                copies: [],
                records: [],
                latest: 1000,
                devices: [],
                status: 'pending',
            },
        );
    });

    it('discovers a copy from another device with no local history', () => {
        const copy = conflictCopyPath('Notes/Plan.md', 'phone', new Date(2026, 8, 30, 14, 5));
        const groups = buildConflictInbox(
            source({ files: [{ path: 'Notes/Plan.md', size: 10, mtime: 3000 }, { path: copy, size: 12, mtime: 4000 }] }),
        );
        assert.equal(groups.length, 1);
        const [group] = groups;
        assert.equal(group.notePath, 'Notes/Plan.md');
        assert.equal(group.noteExists, true);
        assert.equal(group.status, 'copy-present');
        assert.equal(group.copies.length, 1);
        assert.equal(group.copies[0].path, copy);
        assert.equal(group.copies[0].device, 'phone');
        assert.deepEqual(group.copies[0].when, new Date(2026, 8, 30, 14, 5));
        assert.equal(group.copies[0].record, undefined);
        assert.equal(group.copies[0].originalExists, true);
        assert.deepEqual(group.devices, ['phone']);
    });

    it('marks a history record whose copy is gone as copy-missing', () => {
        const copy = conflictCopyPath('Notes/Plan.md', 'laptop', new Date(2026, 8, 30, 14, 5));
        const groups = buildConflictInbox(source({ history: [record({ path: 'Notes/Plan.md', copyPath: copy, time: 2000 })] }));
        assert.equal(groups.length, 1);
        assert.equal(groups[0].status, 'copy-missing');
        assert.deepEqual(groups[0].copies, []);
        assert.equal(groups[0].records.length, 1);
    });

    it('keeps a settled record with no copy as history-only', () => {
        const groups = buildConflictInbox(source({ history: [record({ path: 'Notes/Plan.md', outcome: 'merged', time: 2000 })] }));
        assert.equal(groups.length, 1);
        assert.equal(groups[0].status, 'history-only');
    });

    it('marks a copy whose note is gone as orphan', () => {
        const copy = conflictCopyPath('Notes/Gone.md', 'laptop', new Date(2026, 8, 30, 14, 5));
        const groups = buildConflictInbox(source({ files: [{ path: copy, size: 5, mtime: 4000 }] }));
        assert.equal(groups.length, 1);
        assert.equal(groups[0].notePath, 'Notes/Gone.md');
        assert.equal(groups[0].noteExists, false);
        assert.equal(groups[0].status, 'orphan');
        assert.equal(groups[0].copies[0].originalExists, false);
    });

    it('sorts several copies under one note newest first', () => {
        const oldCopy = conflictCopyPath('Notes/Plan.md', 'laptop', new Date(2026, 8, 29, 9, 0));
        const newCopy = conflictCopyPath('Notes/Plan.md', 'phone', new Date(2026, 8, 30, 14, 5));
        const groups = buildConflictInbox(
            source({
                files: [
                    { path: 'Notes/Plan.md', size: 10, mtime: 1000 },
                    { path: oldCopy, size: 5, mtime: 5000 },
                    { path: newCopy, size: 6, mtime: 1000 },
                ],
            }),
        );
        assert.equal(groups.length, 1);
        assert.deepEqual(
            groups[0].copies.map((copy) => copy.path),
            [newCopy, oldCopy],
        );
        assert.deepEqual(groups[0].devices, ['laptop', 'phone']);
    });

    it('does not merge two notes with copies in different folders', () => {
        const first = conflictCopyPath('Work/Plan.md', 'laptop', new Date(2026, 8, 30, 14, 5));
        const second = conflictCopyPath('Home/Plan.md', 'laptop', new Date(2026, 8, 30, 14, 5));
        const groups = buildConflictInbox(
            source({
                files: [
                    { path: 'Work/Plan.md', size: 1, mtime: 1000 },
                    { path: 'Home/Plan.md', size: 1, mtime: 1000 },
                    { path: first, size: 1, mtime: 2000 },
                    { path: second, size: 1, mtime: 2000 },
                ],
            }),
        );
        assert.deepEqual(
            groups.map((group) => group.notePath),
            ['Home/Plan.md', 'Work/Plan.md'],
        );
        for (const group of groups) {
            assert.equal(group.copies.length, 1);
        }
    });

    it('never shows ignored paths', () => {
        const copy = conflictCopyPath('Private/Secret.md', 'laptop', new Date(2026, 8, 30, 14, 5));
        const groups = buildConflictInbox(
            source({
                pending: [{ path: '.trash/Note.md', conflict: CONFLICT }],
                history: [
                    record({ path: '.obsidian/app.json', time: 2000 }),
                    record({ path: 'Notes/Plan.md', copyPath: copy, time: 2000 }),
                ],
                files: [
                    { path: copy, size: 1, mtime: 2000 },
                    { path: 'Private/Secret.md', size: 1, mtime: 1000 },
                ],
                isIgnored: (path) => path.startsWith('.trash/') || path.startsWith('.obsidian/') || path.startsWith('Private/'),
            }),
        );
        // Only the record whose own path is visible survives; its copy is
        // ignored, so it reads as missing rather than listed.
        assert.equal(groups.length, 1);
        assert.equal(groups[0].notePath, 'Notes/Plan.md');
        assert.equal(groups[0].status, 'copy-missing');
        assert.deepEqual(groups[0].copies, []);
    });

    it('dedupes a copy listed twice', () => {
        const copy = conflictCopyPath('Notes/Plan.md', 'laptop', new Date(2026, 8, 30, 14, 5));
        const groups = buildConflictInbox(
            source({
                files: [
                    { path: copy, size: 5, mtime: 2000 },
                    { path: copy, size: 5, mtime: 2000 },
                ],
            }),
        );
        assert.equal(groups.length, 1);
        assert.equal(groups[0].copies.length, 1);
    });

    it('links a history record to its live copy', () => {
        const copy = conflictCopyPath('Notes/Plan.md', 'laptop', new Date(2026, 8, 30, 14, 5));
        const entry = record({ path: 'Notes/Plan.md', copyPath: copy, time: 2000 });
        const groups = buildConflictInbox(
            source({
                history: [entry],
                files: [
                    { path: 'Notes/Plan.md', size: 1, mtime: 1000 },
                    { path: copy, size: 5, mtime: 3000 },
                ],
            }),
        );
        assert.equal(groups[0].copies[0].record, entry);
    });

    it('orders groups pending first, then newest, then path', () => {
        const oldCopy = conflictCopyPath('Notes/Old.md', 'laptop', new Date(2026, 7, 1, 9, 0));
        const newCopy = conflictCopyPath('Notes/New.md', 'laptop', new Date(2026, 9, 1, 9, 0));
        const groups = buildConflictInbox(
            source({
                pending: [{ path: 'Notes/Waiting.md', conflict: { detectedAt: 100, reason: 'both-modified' } }],
                history: [
                    record({ path: 'Notes/Settled.md', outcome: 'merged', time: Date.UTC(2026, 9, 2) }),
                    record({ path: 'Notes/Old.md', copyPath: oldCopy, time: 1000 }),
                    record({ path: 'Notes/B.md', outcome: 'merged', time: 5000 }),
                    record({ path: 'Notes/A.md', outcome: 'merged', time: 5000 }),
                ],
                files: [
                    { path: oldCopy, size: 1, mtime: 1000 },
                    { path: newCopy, size: 1, mtime: 1000 },
                ],
            }),
        );
        // Waiting is pending despite the oldest timestamp; Settled is newest
        // overall; A and B tie on recency and fall back to path.
        assert.deepEqual(
            groups.map((group) => group.notePath),
            ['Notes/Waiting.md', 'Notes/Settled.md', 'Notes/New.md', 'Notes/Old.md', 'Notes/A.md', 'Notes/B.md'],
        );
    });

    it('still calls a copy an orphan when only its history entry mentions the note', () => {
        const copy = conflictCopyPath('Notes/Gone.md', 'laptop', new Date(2026, 8, 30, 14, 5));
        const groups = buildConflictInbox(
            source({
                history: [record({ path: 'Notes/Gone.md', copyPath: copy, time: 2000 })],
                files: [{ path: copy, size: 5, mtime: 4000 }],
            }),
        );
        assert.equal(groups[0].noteExists, false);
        assert.equal(groups[0].status, 'orphan');
        assert.equal(groups[0].copies[0].originalExists, false);
    });

    it('folds a copy with a cut-to-fit name under the real note', () => {
        const note = `Deep/${'N'.repeat(240)}.md`;
        const copy = conflictCopyPath(note, 'laptop', new Date(2026, 8, 30, 14, 5));
        // The filename could not hold the whole stem beside the suffix, so
        // the name in the copy is not the note's name. The inbox still has to
        // find the note that is actually there.
        assert.notEqual(copy, `${note} (conflict)`);
        const groups = buildConflictInbox(
            source({
                files: [
                    { path: note, size: 10, mtime: 1000 },
                    { path: copy, size: 5, mtime: 2000 },
                ],
            }),
        );
        assert.equal(groups.length, 1);
        assert.equal(groups[0].notePath, note);
        assert.equal(groups[0].noteExists, true);
        assert.equal(groups[0].status, 'copy-present');
        assert.equal(groups[0].copies[0].originalExists, true);
    });

    it('counts only history entries the History section shows', () => {
        const copy = conflictCopyPath('Notes/Plan.md', 'laptop', new Date(2026, 8, 30, 14, 5));
        const groups = buildConflictInbox(
            source({
                pending: [{ path: 'Notes/Waiting.md', conflict: CONFLICT }],
                history: [
                    record({ path: 'Notes/Plan.md', copyPath: copy, time: 2000 }),
                    record({ path: 'Notes/Settled.md', outcome: 'merged', time: 3000 }),
                    record({ path: 'Notes/Waiting.md', outcome: 'deferred', time: 4000 }),
                ],
                files: [
                    { path: 'Notes/Plan.md', size: 1, mtime: 1000 },
                    { path: copy, size: 1, mtime: 2000 },
                ],
            }),
        );
        assert.deepEqual(inboxCounts(groups), { waiting: 1, copies: 1, history: 1 });
    });

    it('does not mutate its inputs', () => {
        const pending = [{ path: 'Notes/Plan.md', conflict: CONFLICT }];
        const history = [record({ path: 'Notes/Plan.md', outcome: 'merged', time: 2000 })];
        const files = [{ path: 'Notes/Plan.md', size: 1, mtime: 1000 }];
        const frozen = source({ pending, history, files });
        buildConflictInbox(frozen);
        assert.deepEqual(frozen.pending, pending);
        assert.deepEqual(frozen.history, history);
        assert.deepEqual(frozen.files, files);
        assert.equal(history[0].time, 2000);
    });
});
