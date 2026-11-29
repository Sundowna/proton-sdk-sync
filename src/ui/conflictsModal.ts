import { App, Modal, Notice, Platform, Setting, type EventRef } from 'obsidian';

import type ProtonDriveSyncPlugin from '../main';
import type { ConflictRecord } from '../sync/conflictHistory';
import { buildConflictInbox, inboxCounts, type InboxCopy, type InboxGroup } from '../sync/conflictInbox';
import { isTextPath } from '../sync/media';
import { basename, PathFilter } from '../sync/paths';
import type { ConflictInfo, ConflictReason } from '../sync/types';
import { compareWithConflictCopy, compareWithDrive } from './compare';
import { confirmOneSided, resolveKeepingLosingVersion, type OneSidedChoice } from './conflictDecision';
import { ConfirmModal } from './confirmModal';
import { outcomeText, REASON_TEXT } from './conflictText';
import { openVaultFile } from './openFile';
import { getRuntime } from '../runtime';

const PENDING_REASON_TEXT: Record<ConflictReason, string> = {
    'both-modified': 'Edited here and on another device since the last sync.',
    'both-created': 'Created independently here and on another device.',
    'deleted-remotely-modified-locally': 'Deleted on another device, but edited here.',
    'deleted-locally-modified-remotely': 'Deleted here, but edited on another device.',
    'case-collision': 'Has the same name as another file apart from letter case.',
    'windows-name': 'Has a name Windows cannot store.',
    'name-spelling': 'Has the same name as another file, spelled with different Unicode characters.',
};

/**
 * Every conflict this device knows about, grouped by note.
 *
 * "Waiting on you" lists the files the `manual` policy left for a decision.
 * "Conflict copies" lists the other versions kept beside their notes,
 * including copies made on other devices, which have no history entry here.
 * "History" lists every conflict reported so far, however it was settled, so
 * that closing a notice never loses track of one.
 *
 * Every write path asks first and goes through the vault trash, never a
 * permanent delete: a wrong click here must not lose a file.
 */
export class ConflictsModal extends Modal {
    private query = '';
    private groups: InboxGroup[] = [];
    private pendingByPath = new Map<string, ConflictInfo>();
    private listEl: HTMLElement | null = null;
    private countsEl: HTMLElement | null = null;
    private vaultRefs: EventRef[] = [];
    /** What each listed file looked like when the list was built; see {@link fresh}. */
    private snapshot = new Map<string, { size: number; mtime: number }>();

    constructor(
        app: App,
        private readonly plugin: ProtonDriveSyncPlugin,
    ) {
        super(app);
    }

    override onOpen(): void {
        this.setTitle('Sync conflicts');
        // A copy made elsewhere only appears once the vault sees the file.
        this.vaultRefs.push(
            this.app.vault.on('create', () => this.render()),
            this.app.vault.on('delete', () => this.render()),
            this.app.vault.on('rename', () => this.render()),
        );
        this.render();
    }

    override onClose(): void {
        for (const ref of this.vaultRefs) {
            this.app.vault.offref(ref);
        }
        this.vaultRefs = [];
        this.contentEl.empty();
        this.listEl = null;
    }

    private render(): void {
        const { contentEl } = this;
        contentEl.empty();
        const runtime = getRuntime();
        const pending = runtime.state.conflicts();
        this.pendingByPath = new Map(pending.map((entry) => [entry.path, entry.conflict]));
        const files = this.app.vault
            .getFiles()
            .map((file) => ({ path: file.path, size: file.stat.size, mtime: file.stat.mtime }));
        this.groups = buildConflictInbox({
            pending,
            history: runtime.conflictHistory.entries(),
            files,
            isIgnored: this.ignoreFilter(),
        });
        this.snapshot = new Map(files.map((file) => [file.path, { size: file.size, mtime: file.mtime }]));

        const counts = inboxCounts(this.groups);
        this.countsEl = contentEl.createEl('p', {
            cls: 'proton-sdk-sync-muted pss-conflict-counts',
            text: `${counts.waiting} waiting on you · ${counts.copies} conflict ${counts.copies === 1 ? 'copy' : 'copies'} · ${counts.history} settled`,
        });

        const search = new Setting(contentEl);
        search.settingEl.addClass('pss-conflict-search');
        search.addText((text) => {
            text.setPlaceholder('Search notes or devices');
            text.setValue(this.query);
            text.onChange((value) => {
                this.query = value;
                this.renderList();
            });
        });

        this.listEl = contentEl.createDiv();
        this.renderList();
    }

    /**
     * What the inbox hides: the config folder, the trash, and whatever the
     * user excluded. Built like the engine's own filter so the dialog never
     * lists a path the sync would not touch.
     */
    private ignoreFilter(): (path: string) => boolean {
        const settings = this.plugin.settings;
        const configDir = this.app.vault.configDir;
        const filter = new PathFilter(
            settings.excludePatterns,
            settings.syncObsidianConfig,
            configDir,
            this.plugin.manifest.dir ?? `${configDir}/plugins/${this.plugin.manifest.id}`,
            settings.remoteFolderSharedBy !== null,
            Platform.isWin || Platform.isMacOS || Platform.isIosApp,
            { code: settings.syncPluginCode, settings: settings.syncPluginSettings },
        );
        return (path) => filter.isExcludedWithAncestors(path);
    }

    /** Keep the header in step with the filtered list, not only the full vault. */
    private updateCounts(groups: readonly InboxGroup[], filtered = false): void {
        if (!this.countsEl) {
            return;
        }
        const counts = inboxCounts(groups);
        this.countsEl.setText(
            `${counts.waiting} waiting on you · ${counts.copies} conflict ${counts.copies === 1 ? 'copy' : 'copies'} · ` +
                `${counts.history} settled${filtered ? ' in view' : ''}`,
        );
    }

    private renderList(): void {
        const listEl = this.listEl;
        if (!listEl) {
            return;
        }
        listEl.empty();
        if (this.groups.length === 0) {
            this.updateCounts([]);
            listEl.createEl('p', {
                cls: 'pss-conflict-empty',
                text:
                    'Nothing to review. When the same note changes in two places at once, or a conflict copy turns up — ' +
                    'including one made on another device — it is listed here until you resolve it. ' +
                    'Nothing here deletes a file without asking first.',
            });
            return;
        }
        const needle = this.query.trim().toLowerCase();
        const shown = this.groups.filter(
            (group) =>
                needle === '' ||
                group.notePath.toLowerCase().includes(needle) ||
                group.devices.some((device) => device.toLowerCase().includes(needle)),
        );
        this.updateCounts(shown, needle !== '');
        if (shown.length === 0) {
            listEl.createEl('p', {
                cls: 'pss-conflict-empty',
                text: `No matches for "${this.query.trim()}". Clear the search to see everything again.`,
            });
            return;
        }
        this.renderPending(listEl, shown.filter((group) => group.pending));
        this.renderCopies(listEl, shown.filter((group) => group.copies.length > 0));
        this.renderHistory(listEl, shown);
    }

    /**
     * False when the file is gone or changed since the list was built. Acts
     * on nothing stale: refreshes the list and says so instead.
     */
    private fresh(path: string): boolean {
        const file = this.app.vault.getFileByPath(path);
        const seen = this.snapshot.get(path);
        if (!file || !seen || file.stat.size !== seen.size || file.stat.mtime !== seen.mtime) {
            new Notice(`"${path}" changed since the list was built; the list has been refreshed.`);
            this.render();
            return false;
        }
        return true;
    }

    // -- waiting on a decision ---------------------------------------------

    private renderPending(container: HTMLElement, groups: InboxGroup[]): void {
        if (groups.length === 0) {
            return;
        }
        new Setting(container).setName('Waiting on you').setHeading();
        container.createEl('p', {
            cls: 'proton-sdk-sync-muted',
            text:
                'These files changed in two places at once. Nothing has been overwritten — ' +
                'choose which version to keep, or keep both.',
        });
        for (const group of groups) {
            const conflict = this.pendingByPath.get(group.notePath);
            if (conflict) {
                this.renderPendingEntry(container, group.notePath, conflict);
            }
        }
    }

    private renderPendingEntry(container: HTMLElement, path: string, conflict: ConflictInfo): void {
        const setting = new Setting(container).setName(path).setDesc(PENDING_REASON_TEXT[conflict.reason]);
        setting.settingEl.addClass('pss-conflict-pending');
        if (isTextPath(path)) {
            setting.addButton((button) =>
                button
                    .setButtonText('Compare')
                    .setTooltip('Show what differs between this device and Drive')
                    .onClick(() => {
                        if (this.fresh(path)) {
                            compareWithDrive(this.plugin, path, () => this.render());
                        }
                    }),
            );
        }
        setting
            .addButton((button) =>
                button
                    .setButtonText('Keep both')
                    .setCta()
                    .onClick(async () => {
                        if (!this.fresh(path)) {
                            return;
                        }
                        try {
                            await this.settle(path, 'keep-both');
                        } catch (error) {
                            new Notice(
                                `Could not resolve "${path}": ` + `${error instanceof Error ? error.message : String(error)}`,
                            );
                        }
                    }),
            )
            .addButton((button) =>
                button
                    .setButtonText('Keep this device')
                    .setTooltip('Keeps this version, and the one on Drive beside it')
                    .onClick(() => this.confirm(path, 'prefer-local')),
            )
            .addButton((button) =>
                button
                    .setButtonText('Keep Drive')
                    .setTooltip('Keeps the Drive version, and this device’s beside it')
                    .onClick(() => this.confirm(path, 'prefer-remote')),
            );
    }

    /** Ask before dropping a version, since a click here writes; see {@link confirmOneSided}. */
    private confirm(path: string, choice: OneSidedChoice): void {
        if (!this.fresh(path)) {
            return;
        }
        new ConfirmModal(this.app, {
            ...confirmOneSided(path, choice),
            run: () => this.settle(path, choice),
        }).open();
    }

    /**
     * Apply one decision, to this file only; see `SyncEngine.resolveConflict`.
     *
     * A one-sided choice goes through {@link resolveKeepingLosingVersion}, so
     * the version it drops is always kept, whatever the copies setting says.
     * A failure is thrown, for the confirmation to report and stay open on.
     */
    private async settle(path: string, policy: 'keep-both' | OneSidedChoice): Promise<void> {
        if (!this.fresh(path)) {
            return;
        }
        try {
            if (policy === 'keep-both') {
                await getRuntime().engine.resolveConflict(path, policy);
            } else {
                await resolveKeepingLosingVersion(getRuntime().engine, this.plugin.settings, path, policy);
            }
            new Notice(`Resolved "${path}".`);
        } finally {
            this.render();
        }
    }

    // -- conflict copies ---------------------------------------------------

    private renderCopies(container: HTMLElement, groups: InboxGroup[]): void {
        if (groups.length === 0) {
            return;
        }
        new Setting(container).setName('Conflict copies').setHeading();
        container.createEl('p', {
            cls: 'proton-sdk-sync-muted',
            text: 'The other versions kept beside their notes, newest first. Compare one with its note, then trash it or forget it.',
        });
        for (const group of groups) {
            this.renderCopyGroup(container, group);
        }
    }

    private renderCopyGroup(container: HTMLElement, group: InboxGroup): void {
        const wrapper = container.createDiv({ cls: 'pss-conflict-group' });
        const title = wrapper.createDiv({ cls: 'pss-conflict-group-title' });
        title.createSpan({ text: group.notePath });
        title.createSpan({ cls: 'pss-conflict-status', text: ` · ${this.copyGroupStatus(group)}` });
        for (const copy of group.copies) {
            this.renderCopy(wrapper, group, copy);
        }
    }

    private copyGroupStatus(group: InboxGroup): string {
        if (group.pending) {
            return 'waiting on you';
        }
        if (!group.noteExists && group.copies.some((copy) => copy.originalExists)) {
            return 'the note’s name was shortened; check which note this belongs to';
        }
        return group.noteExists ? 'the note is still in the vault' : 'the note is no longer in the vault';
    }

    private renderCopy(container: HTMLElement, group: InboxGroup, copy: InboxCopy): void {
        const when = copy.when !== null ? copy.when.toLocaleString() : new Date(copy.mtime).toLocaleString();
        const shortened = !group.noteExists && copy.originalExists;
        const setting = new Setting(container)
            .setName(`${basename(copy.path)} · ${copy.device ?? 'unknown device'} · ${when}`)
            .setDesc(
                shortened
                    ? 'The note’s name was shortened to fit; check which note this belongs to.'
                    : copy.originalExists
                      ? 'A version of the note above. Comparing shows what differs; trashing keeps it recoverable.'
                      : 'The note is gone, so this copy is all that is left of it.',
            );
        setting.settingEl.addClass('pss-conflict-copy');
        if (isTextPath(group.notePath) && isTextPath(copy.path)) {
            setting.addButton((button) =>
                button
                    .setButtonText('Compare')
                    .setTooltip('Show what differs between the note and its conflict copy')
                    .onClick(() => {
                        if (!this.fresh(copy.path)) {
                            return;
                        }
                        this.close();
                        compareWithConflictCopy(this.app, group.notePath, copy.path);
                    }),
            );
        }
        if (this.app.vault.getFileByPath(group.notePath)) {
            setting.addButton((button) =>
                button.setButtonText('Open note').onClick(() => {
                    this.close();
                    void this.openPath(group.notePath);
                }),
            );
        }
        if (this.app.vault.getFileByPath(copy.path)) {
            setting.addButton((button) =>
                button.setButtonText('Open copy').onClick(() => {
                    this.close();
                    void this.openPath(copy.path);
                }),
            );
        }
        const lastRemaining = !group.noteExists && group.copies.length === 1;
        setting.addButton((button) => {
            button
                .setButtonText('Move to trash')
                .setTooltip(
                    lastRemaining
                        ? 'Keeping the last copy: the note is gone, and trashing this would lose it.'
                        : 'Moves the copy to the trash, where it can be restored. The note is left alone.',
                )
                .setDisabled(lastRemaining)
                .onClick(() => this.trashCopy(copy.path));
        });
        // Forgetting drops the history entry only; the file stays. A copy
        // found on its own, such as one made on another device, has none.
        if (copy.record) {
            const entry: ConflictRecord = copy.record;
            setting.addButton((button) =>
                button
                    .setButtonText('Forget')
                    .setTooltip('Remove only the history entry; the file stays.')
                    .onClick(() => void this.forget(entry)),
            );
        }
    }

    private async openPath(path: string): Promise<void> {
        if (!(await openVaultFile(this.app, path))) {
            new Notice(`"${path}" is not in the vault any more.`);
        }
    }

    /** Move one copy to the trash, after a confirmation; the note is never touched. */
    private trashCopy(path: string): void {
        if (!this.fresh(path)) {
            return;
        }
        new ConfirmModal(this.app, {
            title: 'Move the copy to trash?',
            text:
                `"${path}" goes to the trash, where it can still be restored. ` +
                'The note itself is left alone, and the history entry stays.',
            action: 'Move to trash',
            run: async () => {
                // The confirmation takes a moment; refuse a file that moved on.
                if (!this.fresh(path)) {
                    return;
                }
                const file = this.app.vault.getFileByPath(path);
                if (!file) {
                    new Notice(`"${path}" is not in the vault any more.`);
                    this.render();
                    return;
                }
                // Always the system trash, never the vault trash or a permanent
                // delete: a trashed copy stays recoverable whatever the user's
                // deletion setting says. Passed as a variable so the choice of
                // destination is explicit at the call.
                const useSystemTrash = true;
                await this.app.vault.trash(file, useSystemTrash);
                new Notice(`Moved "${basename(path)}" to trash.`);
                this.render();
            },
        }).open();
    }

    /** Remove one history entry; the files are never touched. Ask first. */
    private forget(record: ConflictRecord): void {
        new ConfirmModal(this.app, {
            title: 'Remove this entry from the history?',
            text: `"${record.path}" leaves the list of settled conflicts. The note and any conflict copy stay where they are.`,
            action: 'Remove',
            run: async () => {
                await getRuntime().conflictHistory.remove(record);
                new Notice(`Removed "${record.path}" from the history. The files are untouched.`);
                this.render();
            },
        }).open();
    }

    // -- history -----------------------------------------------------------

    private renderHistory(container: HTMLElement, groups: InboxGroup[]): void {
        // A record a live copy still represents is settled from the copies
        // above; showing it again would list the same conflict twice.
        const live = new Set(this.groups.flatMap((group) => group.copies.map((copy) => copy.path)));
        const withHistory = groups
            .map((group) => ({
                group,
                records: group.records.filter((record) => record.copyPath === undefined || !live.has(record.copyPath)),
            }))
            .filter((entry) => entry.records.length > 0);
        if (withHistory.length === 0) {
            return;
        }

        const heading = new Setting(container).setName('History').setHeading();
        heading.addButton((button) =>
            button.setButtonText('Clear history').onClick(() => {
                new ConfirmModal(this.app, {
                    title: 'Clear the settled-conflict history?',
                    text:
                        'Removes every entry from the list of conflicts this device has seen. ' +
                        'The notes and conflict copies themselves are not touched.',
                    action: 'Clear history',
                    run: async () => {
                        await getRuntime().conflictHistory.clear();
                        this.render();
                    },
                }).open();
            }),
        );

        container.createEl('p', {
            cls: 'proton-sdk-sync-muted',
            text: 'Conflicts this device has seen, newest first. Only the most recent 200 are kept.',
        });
        for (const entry of withHistory) {
            this.renderHistoryGroup(container, entry.group, entry.records);
        }
    }

    private renderHistoryGroup(container: HTMLElement, group: InboxGroup, records: ConflictRecord[]): void {
        const wrapper = container.createDiv({ cls: 'pss-conflict-group' });
        wrapper.createDiv({ cls: 'pss-conflict-group-title', text: group.notePath });
        for (const record of records) {
            this.renderRecord(wrapper, record);
        }
    }

    private renderRecord(container: HTMLElement, record: ConflictRecord): void {
        const { vault } = this.app;
        const copyExists = record.copyPath !== undefined && vault.getFileByPath(record.copyPath) !== null;

        let description = `${new Date(record.time).toLocaleString()} · ${capitalise(REASON_TEXT[record.reason])}; ${outcomeText(record)}.`;
        if (record.copyPath !== undefined && !copyExists) {
            description += ' The copy has since been removed.';
        }

        const setting = new Setting(container).setName(description);
        setting.settingEl.addClass('pss-conflict-record');

        if (vault.getFileByPath(record.path)) {
            setting.addButton((button) =>
                button.setButtonText('Open').onClick(() => {
                    this.close();
                    void this.openPath(record.path);
                }),
            );
        }
        setting.addExtraButton((button) =>
            button
                .setIcon('x')
                .setTooltip('Remove from history')
                .onClick(() => {
                    this.forget(record);
                }),
        );
    }
}

function capitalise(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}
