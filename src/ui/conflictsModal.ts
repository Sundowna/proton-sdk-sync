import { App, Modal, Notice, Platform, Setting, type EventRef } from 'obsidian';

import type ProtonDriveSyncPlugin from '../main';
import type { ConflictRecord } from '../sync/conflictHistory';
import { buildConflictInbox, inboxCounts, type InboxCopy, type InboxGroup } from '../sync/conflictInbox';
import { isTextPath } from '../sync/media';
import { basename, isConflictCopyOf, PathFilter } from '../sync/paths';
import type { ConflictInfo, ConflictReason } from '../sync/types';
import { compareWithConflictCopy, compareWithDrive } from './compare';
import { addButtonIcon } from './buttonIcon';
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
    private activeTab: 'waiting' | 'copies' | 'history' = 'waiting';
    private tabChosen = false;
    private focusTabOnRender = false;
    private pendingByPath = new Map<string, ConflictInfo>();
    private listEl: HTMLElement | null = null;
    private searchInput: HTMLInputElement | null = null;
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
        this.modalEl.addClass('pss-conflicts-modal');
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
        const hadSearchFocus = this.searchInput !== null && this.searchInput.ownerDocument.activeElement === this.searchInput;
        const searchSelection = hadSearchFocus
            ? ([this.searchInput?.selectionStart ?? 0, this.searchInput?.selectionEnd ?? 0] as const)
            : null;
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
        if (!this.tabChosen) {
            this.activeTab = counts.waiting > 0 ? 'waiting' : counts.copies > 0 ? 'copies' : 'history';
            this.tabChosen = true;
        }
        this.renderTabs(contentEl, counts);

        const search = new Setting(contentEl);
        search.settingEl.addClass('pss-conflict-search');
        search.addText((text) => {
            this.searchInput = text.inputEl;
            text.inputEl.setAttribute('aria-label', 'Search conflicts');
            text.setPlaceholder('Search this tab');
            text.setValue(this.query);
            text.onChange((value) => {
                this.query = value;
                this.renderList();
            });
        });

        this.listEl = contentEl.createDiv();
        this.renderList();
        if (hadSearchFocus) {
            this.searchInput?.focus();
            if (searchSelection !== null) {
                this.searchInput?.setSelectionRange(searchSelection[0], searchSelection[1]);
            }
        } else if (this.focusTabOnRender) {
            this.focusTabOnRender = false;
            this.contentEl.querySelector<HTMLButtonElement>('.pss-conflict-tab.is-active')?.focus();
        }
    }

    /** The three categories as sub-tabs, each with the number it holds. */
    private renderTabs(
        container: HTMLElement,
        counts: { waiting: number; copies: number; history: number },
    ): void {
        const tabs = container.createDiv({ cls: 'pss-conflict-tabs' });
        tabs.setAttribute('role', 'tablist');
        const tab = (id: 'waiting' | 'copies' | 'history', label: string, count: number, hint: string): void => {
            const button = tabs.createEl('button', {
                cls: 'pss-conflict-tab',
                text: `${label} (${count})`,
            });
            button.title = hint;
            button.setAttribute('role', 'tab');
            button.toggleClass('is-active', this.activeTab === id);
            button.setAttribute('aria-selected', String(this.activeTab === id));
            button.onclick = () => {
                this.activeTab = id;
                this.focusTabOnRender = true;
                this.render();
            };
        };
        // The manual policy is the only source of "needs a decision"; with
        // automatic policies the count is normally zero, so an always-visible
        // empty tab would just look like a missing feature.
        if (counts.waiting > 0 || this.activeTab === 'waiting') {
            tab('waiting', 'Needs a decision', counts.waiting, 'Files the manual conflict policy left for you.');
        }
        tab('copies', 'Conflict copies', counts.copies, 'Versions kept beside their notes by automatic conflict handling.');
        tab('history', 'Settled conflicts', counts.history, 'How conflicts ended — not the note’s version history.');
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

    private renderList(): void {
        const listEl = this.listEl;
        if (!listEl) {
            return;
        }
        listEl.empty();
        const needle = this.query.trim().toLowerCase();
        const shown = this.groups.filter(
            (group) =>
                needle === '' ||
                group.notePath.toLowerCase().includes(needle) ||
                group.devices.some((device) => device.toLowerCase().includes(needle)) ||
                group.copies.some((copy) => copy.path.toLowerCase().includes(needle)) ||
                group.records.some(
                    (record) =>
                        record.reason.toLowerCase().includes(needle) ||
                        record.outcome.toLowerCase().includes(needle) ||
                        (record.copyPath ?? '').toLowerCase().includes(needle),
                ),
        );
        if (shown.length === 0 && needle !== '') {
            listEl.createEl('p', {
                cls: 'pss-conflict-empty',
                text: `No matches for "${this.query.trim()}" in this tab. Clear the search to see everything again.`,
            });
            return;
        }
        switch (this.activeTab) {
            case 'waiting':
                this.renderWaiting(listEl, shown.filter((group) => group.pending));
                break;
            case 'copies':
                this.renderCopies(listEl, shown.filter((group) => group.copies.length > 0));
                break;
            case 'history':
                this.renderHistory(listEl, shown);
                break;
        }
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

    private renderWaiting(container: HTMLElement, groups: InboxGroup[]): void {
        if (groups.length === 0) {
            container.createEl('p', {
                cls: 'pss-conflict-empty',
                text:
                    'No file needs a decision. Automatic conflict handling keeps versions under ' +
                    'Conflict copies and records how it settled them under Settled conflicts. ' +
                    'Only the manual conflict policy leaves files here.',
            });
            return;
        }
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
            setting.addButton((button) => {
                button.setButtonText('Compare');
                addButtonIcon(button, 'git-compare');
                button.setTooltip('Show what differs between this device and Drive').onClick(() => {
                    if (this.fresh(path)) {
                        compareWithDrive(this.plugin, path, () => this.render());
                    }
                });
                return button;
            });
        }
        setting
            .addButton((button) => {
                button.setButtonText('Keep both');
                addButtonIcon(button, 'copy');
                button.setCta().setTooltip('Keeps both versions: the other one becomes a conflict copy');
                button.onClick(async () => {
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
                });
                return button;
            })
            .addButton((button) => {
                button.setButtonText('Keep this device');
                addButtonIcon(button, 'laptop');
                button
                    .setTooltip('Keeps this version, and the one on Drive beside it')
                    .onClick(() => this.confirm(path, 'prefer-local'));
                return button;
            })
            .addButton((button) => {
                button.setButtonText('Keep Drive');
                addButtonIcon(button, 'cloud');
                button
                    .setTooltip('Keeps the Drive version, and this device’s beside it')
                    .onClick(() => this.confirm(path, 'prefer-remote'));
                return button;
            });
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
            container.createEl('p', {
                cls: 'pss-conflict-empty',
                text: 'No conflict copies are sitting beside your notes.',
            });
            return;
        }
        container.createEl('p', {
            cls: 'proton-sdk-sync-muted',
            text:
                'The other versions kept beside their notes, newest first. A group can hold more than one copy. ' +
                'Compare one with its note, then trash it or forget it.',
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
        if (group.noteExists && isTextPath(group.notePath) && isTextPath(copy.path)) {
            setting.addButton((button) => {
                button.setButtonText('Compare');
                addButtonIcon(button, 'git-compare');
                button.setTooltip('Show what differs between the note and its conflict copy').onClick(() => {
                    if (!this.fresh(copy.path)) {
                        return;
                    }
                    // Keep the inbox open underneath: closing the diff returns
                    // here, not to the note or a blank workspace.
                    compareWithConflictCopy(this.app, group.notePath, copy.path);
                });
                return button;
            });
        }
        if (this.app.vault.getFileByPath(group.notePath)) {
            setting.addButton((button) => {
                button.setButtonText('Open note');
                addButtonIcon(button, 'file-text');
                button.setTooltip('Open the note this copy belongs to').onClick(() => {
                    this.close();
                    void this.openPath(group.notePath);
                });
                return button;
            });
        }
        if (this.app.vault.getFileByPath(copy.path)) {
            setting.addButton((button) => {
                button.setButtonText('Open copy');
                addButtonIcon(button, 'copy');
                button.setTooltip('Open the conflict copy').onClick(() => {
                    this.close();
                    void this.openPath(copy.path);
                });
                return button;
            });
        }
        const lastRemaining = !group.noteExists && group.copies.length === 1;
        setting.addButton((button) => {
            button.setButtonText('Move to trash');
            addButtonIcon(button, 'trash-2');
            button
                .setDestructive()
                .setTooltip(
                    lastRemaining
                        ? 'Keeping the last copy: the note is gone, and trashing this would lose it.'
                        : 'Moves the copy to the trash, where it can be restored. The note is left alone.',
                )
                .setDisabled(lastRemaining)
                .onClick(() => this.trashCopy(group, copy.path));
            return button;
        });
        // Forgetting drops the history entry only; the file stays. A copy
        // found on its own, such as one made on another device, has none.
        if (copy.record) {
            const entry: ConflictRecord = copy.record;
            setting.addButton((button) => {
                button.setButtonText('Forget');
                addButtonIcon(button, 'eraser');
                button.setTooltip('Remove only the history entry; the file stays.').onClick(() => {
                    void this.forget(entry);
                });
                return button;
            });
        }
    }

    private async openPath(path: string): Promise<void> {
        if (!(await openVaultFile(this.app, path))) {
            new Notice(`"${path}" is not in the vault any more.`);
        }
    }

    /** Move one copy to the trash, after a confirmation; the note is never touched. */
    private trashCopy(group: InboxGroup, path: string): void {
        if (!this.fresh(path)) {
            return;
        }
        new ConfirmModal(this.app, {
            title: 'Move the copy to trash?',
            text:
                `"${path}" goes to the trash, where it can still be restored. ` +
                'The note itself is left alone, and the history entry stays.',
            action: 'Move to trash',
            icon: 'trash-2',
            destructive: true,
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
                // The note may have disappeared while the dialog was open.
                // Recount the copies rather than trusting the render-time
                // button state: this is the one action that could otherwise
                // leave an orphan with nothing at all.
                const noteStillThere = this.app.vault.getFileByPath(group.notePath) !== null;
                const otherCopies = this.app.vault
                    .getFiles()
                    .filter((candidate) => candidate.path !== path && isConflictCopyOf(candidate.path, group.notePath));
                if (!noteStillThere && otherCopies.length === 0) {
                    new Notice(`"${path}" is the last copy of a note that is gone; it stays.`);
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
            icon: 'eraser',
            destructive: true,
            run: async () => {
                await getRuntime().conflictHistory.remove(record);
                new Notice(`Removed "${record.path}" from the history. The files are untouched.`);
                this.render();
            },
        }).open();
    }

    // -- history -----------------------------------------------------------

    private renderHistory(container: HTMLElement, groups: InboxGroup[]): void {
        const bar = new Setting(container)
            .setName('Settled conflicts')
            .setDesc('Conflicts this device has seen, newest first. Only the most recent 200 are kept.');
        bar.addButton((button) => {
            button.setButtonText('Clear history');
            addButtonIcon(button, 'trash-2');
            button
                .setDestructive()
                .setTooltip('Remove every settled entry; the files stay.')
                .onClick(() => {
                    new ConfirmModal(this.app, {
                        title: 'Clear the settled-conflict history?',
                        text:
                            'Removes every entry from the list of conflicts this device has seen. ' +
                            'The notes and conflict copies themselves are not touched.',
                        action: 'Clear history',
                        icon: 'trash-2',
                        destructive: true,
                        run: async () => {
                            await getRuntime().conflictHistory.clear();
                            this.render();
                        },
                    }).open();
                });
            return button;
        });
        // A record a live copy still represents is settled from the copies
        // above; showing it again would list the same conflict twice.
        const live = new Set(this.groups.flatMap((group) => group.copies.map((copy) => copy.path)));
        const withHistory = groups
            .map((group) => ({
                group,
                records: group.records.filter(
                    (record) =>
                        record.outcome !== 'deferred' &&
                        (record.copyPath === undefined || !live.has(record.copyPath)),
                ),
            }))
            .filter((entry) => entry.records.length > 0);
        if (withHistory.length === 0) {
            container.createEl('p', {
                cls: 'pss-conflict-empty',
                text: 'No settled conflicts yet. Any that happen are listed here, however they were settled.',
            });
            return;
        }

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

        let description = `${new Date(record.time).toLocaleString()} · ${capitalise(REASON_TEXT[record.reason])}.`;
        if (record.copyPath !== undefined && !copyExists) {
            description += ' The copy has since been removed.';
        }

        // The outcome is the useful part of a settled conflict ("the edits
        // were merged"), so make it the row title instead of burying it in a
        // timestamp paragraph under the note name.
        const setting = new Setting(container).setName(capitalise(outcomeText(record))).setDesc(description);
        setting.settingEl.addClass('pss-conflict-record');

        if (vault.getFileByPath(record.path)) {
            setting.addButton((button) => {
                button.setButtonText('Open');
                addButtonIcon(button, 'file-text');
                button.setTooltip('Open the note').onClick(() => {
                    this.close();
                    void this.openPath(record.path);
                });
                return button;
            });
        }
        setting.addButton((button) => {
            button.setButtonText('Forget');
            addButtonIcon(button, 'eraser');
            button.setTooltip('Remove from history; the files stay').onClick(() => {
                this.forget(record);
            });
            return button;
        });
    }
}

function capitalise(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}
