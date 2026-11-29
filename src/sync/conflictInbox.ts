import type { ConflictRecord } from './conflictHistory';
import type { ConflictInfo } from './types';
import { conflictCopyInfo, isConflictCopyOf } from './paths';

export type InboxFile = { path: string; size: number; mtime: number };

export type InboxSource = {
    pending: readonly { path: string; conflict: ConflictInfo }[];
    history: readonly ConflictRecord[];
    files: readonly InboxFile[];
    /** UI passes a filter so hidden/config/trashed paths never reach the list. */
    isIgnored?: (path: string) => boolean;
};

export type InboxCopy = {
    path: string;
    size: number;
    mtime: number;
    device: string | null;
    when: Date | null;
    /** The history record that mentions this copy, when there is one. */
    record?: ConflictRecord;
    originalExists: boolean;
};

export type InboxGroup = {
    notePath: string;
    noteExists: boolean;
    pending: boolean;
    copies: InboxCopy[];
    records: ConflictRecord[];
    /** Epoch ms used for sorting; newest pending/copy/history entry. */
    latest: number;
    devices: string[];
    status: 'pending' | 'copy-present' | 'orphan' | 'copy-missing' | 'history-only';
};

type GroupDraft = {
    notePath: string;
    pendingAt: number | null;
    copies: InboxCopy[];
    records: ConflictRecord[];
    latest: number;
};

/**
 * Group everything the inbox shows by the original note path.
 *
 * A copy is discovered from `files` even when it has no local history
 * record — that is what makes copies written on another device appear. A
 * history record whose copy is gone stays listed so the conflict is not
 * forgotten once its notice is closed.
 *
 * Reads only; the inputs are never mutated.
 */
export function buildConflictInbox(source: InboxSource): InboxGroup[] {
    const ignored = source.isIgnored ?? (() => false);
    const groups = new Map<string, GroupDraft>();
    // Every path on screen, so a copy whose name was cut to fit beside the
    // suffix can still find the note it belongs to; see `isConflictCopyOf`.
    const knownNotes = new Set<string>();
    for (const entry of source.pending) {
        if (!ignored(entry.path)) {
            knownNotes.add(entry.path);
        }
    }
    for (const record of source.history) {
        if (!ignored(record.path)) {
            knownNotes.add(record.path);
        }
    }

    const draftFor = (notePath: string): GroupDraft => {
        let draft = groups.get(notePath);
        if (!draft) {
            draft = { notePath, pendingAt: null, copies: [], records: [], latest: 0 };
            groups.set(notePath, draft);
        }
        return draft;
    };

    // Pending first, so copies found below can join their note's group.
    for (const entry of source.pending) {
        if (ignored(entry.path)) {
            continue;
        }
        const draft = draftFor(entry.path);
        draft.pendingAt = draft.pendingAt === null ? entry.conflict.detectedAt : Math.max(draft.pendingAt, entry.conflict.detectedAt);
        draft.latest = Math.max(draft.latest, entry.conflict.detectedAt);
    }

    const seenFiles = new Set<string>();
    // Every path actually in the vault, used both to resolve a copy whose
    // filename was cut to fit beside the suffix and to say whether a note
    // still exists. Built before the copy loop so the grouping can use it.
    const present = new Set<string>();
    for (const file of source.files) {
        if (!ignored(file.path)) {
            present.add(file.path);
        }
    }
    /**
     * The note a copy belongs under. Usually the name in the filename; when
     * that name was shortened to fit beside the suffix, the filename only
     * carries the cut stem, so a unique present note that the copy is a
     * conflict copy of is the real key. Ambiguous matches keep the cut name
     * rather than folding two notes together.
     */
    const noteForCopy = (copyPath: string, cutOriginal: string): string => {
        if (present.has(cutOriginal)) {
            return cutOriginal;
        }
        const candidates = [...present].filter(
            (candidate) => candidate !== copyPath && isConflictCopyOf(copyPath, candidate),
        );
        return candidates.length === 1 ? candidates[0] : cutOriginal;
    };
    for (const file of source.files) {
        if (ignored(file.path) || seenFiles.has(file.path)) {
            continue;
        }
        seenFiles.add(file.path);
        const info = conflictCopyInfo(file.path);
        if (info === null) {
            continue;
        }
        const draft = draftFor(noteForCopy(file.path, info.original));
        const when = info.when;
        draft.copies.push({
            path: file.path,
            size: file.size,
            mtime: file.mtime,
            device: info.device,
            when,
            // Whether the note is still there is settled once every path is
            // known; see below.
            originalExists: false,
        });
        draft.latest = Math.max(draft.latest, when !== null ? when.getTime() : file.mtime);
    }

    for (const record of source.history) {
        if (ignored(record.path)) {
            continue;
        }
        const draft = draftFor(record.path);
        draft.records.push(record);
        draft.latest = Math.max(draft.latest, record.time);
    }

    // Link each record to its live copy, so the copy row can offer to forget
    // just that entry and the history section can skip entries a live copy
    // already represents. An ignored copy path is treated as gone: it can
    // never be shown or acted on. The copy may sit in another group when its
    // name was cut to fit beside the suffix, so this runs across groups.
    const liveCopies = new Map<string, InboxCopy>();
    for (const draft of groups.values()) {
        for (const copy of draft.copies) {
            liveCopies.set(copy.path, copy);
        }
    }
    for (const draft of groups.values()) {
        for (const record of draft.records) {
            if (record.copyPath === undefined || ignored(record.copyPath)) {
                continue;
            }
            const copy = liveCopies.get(record.copyPath);
            if (copy !== undefined && copy.record === undefined) {
                copy.record = record;
            }
        }
    }

    const result: InboxGroup[] = [];
    for (const draft of groups.values()) {
        const noteExists = present.has(draft.notePath);
        for (const copy of draft.copies) {
            // Besides the plain case, a copy whose name was cut to fit
            // beside the suffix still belongs to its note; see
            // `isConflictCopyOf`. The group keeps the filename's original so
            // the list never merges two notes that only share a prefix.
            copy.originalExists =
                noteExists ||
                [...knownNotes, ...present].some(
                    (candidate) => candidate !== copy.path && isConflictCopyOf(copy.path, candidate),
                );
        }
        draft.copies.sort((a, b) => copyRecency(b) - copyRecency(a) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const devices = [...new Set(draft.copies.map((copy) => copy.device).filter((device): device is string => device !== null))].sort(
            (a, b) => a.localeCompare(b),
        );
        const pending = draft.pendingAt !== null;
        result.push({
            notePath: draft.notePath,
            noteExists,
            pending,
            copies: draft.copies,
            records: draft.records,
            latest: draft.latest,
            devices,
            status: pending
                ? 'pending'
                : draft.copies.length > 0
                  ? draft.copies.some((copy) => copy.originalExists)
                      ? 'copy-present'
                      : 'orphan'
                  : draft.records.some((record) => record.copyPath !== undefined)
                    ? 'copy-missing'
                    : 'history-only',
        });
    }

    result.sort(
        (a, b) =>
            Number(b.pending) - Number(a.pending) || b.latest - a.latest || (a.notePath < b.notePath ? -1 : a.notePath > b.notePath ? 1 : 0),
    );
    return result;
}

/** What a copy sorts by: the time in its name, falling back to the file's mtime. */
function copyRecency(copy: { when: Date | null; mtime: number }): number {
    return copy.when !== null ? copy.when.getTime() : copy.mtime;
}

/**
 * The three numbers in the inbox header. `history` counts only records the
 * History section actually shows: a record whose copy is still on disk is
 * represented by that copy above, and counting it again made the header say
 * "4 settled" over a section with one entry.
 */
export function inboxCounts(groups: readonly InboxGroup[]): { waiting: number; copies: number; history: number } {
    const live = new Set(groups.flatMap((group) => group.copies.map((copy) => copy.path)));
    return {
        waiting: groups.filter((group) => group.pending).length,
        copies: live.size,
        history: groups.reduce(
            (total, group) =>
                total +
                group.records.filter((record) => record.copyPath === undefined || !live.has(record.copyPath)).length,
            0,
        ),
    };
}
