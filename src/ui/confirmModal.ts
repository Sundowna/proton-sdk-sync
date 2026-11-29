import { type App, Modal, Notice, Setting, type IconName } from 'obsidian';

export type ConfirmOptions = {
    title: string;
    text: string;
    /** The label of the button that goes ahead. */
    action: string;
    /** An icon beside the action, when a label alone is easy to misread. */
    icon?: IconName;
    /** Tint the action red: removing files or an audit trail, not a neutral choice. */
    destructive?: boolean;
    run: () => Promise<void>;
};

/**
 * Ask before doing something: Cancel, or the button that does it. Closes once
 * it is done; if it fails, says why and stays open to try again.
 */
export class ConfirmModal extends Modal {
    constructor(
        app: App,
        private readonly options: ConfirmOptions,
    ) {
        super(app);
    }

    override onOpen(): void {
        this.setTitle(this.options.title);
        this.contentEl.createEl('p', { text: this.options.text });
        new Setting(this.contentEl)
            .addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
            .addButton((button) => {
                button.setButtonText(this.options.action);
                if (this.options.destructive === true) {
                    button.setDestructive();
                } else {
                    button.setCta();
                }
                if (this.options.icon !== undefined) {
                    button.setIcon(this.options.icon);
                }
                button.onClick(async () => {
                    button.setDisabled(true);
                    try {
                        await this.options.run();
                        this.close();
                    } catch (error) {
                        new Notice(
                            `${this.options.action} failed: ${error instanceof Error ? error.message : String(error)}`,
                        );
                        button.setDisabled(false);
                    }
                });
                if (this.options.destructive === true) {
                    button.setDestructive();
                }
                return button;
            });
    }

    override onClose(): void {
        this.contentEl.empty();
    }
}
