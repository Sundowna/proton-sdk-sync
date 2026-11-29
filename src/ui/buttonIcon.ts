import { setIcon, type ButtonComponent, type IconName } from 'obsidian';

/**
 * Put an icon before a button's label.
 *
 * `ButtonComponent.setIcon()` replaces the button's text, and `setButtonText()`
 * replaces an icon set before it; neither keeps both. Building the icon span
 * ourselves leaves the label in place.
 */
export function addButtonIcon(button: ButtonComponent, icon: IconName): void {
    const iconEl = button.buttonEl.createSpan({ cls: 'pss-button-icon' });
    setIcon(iconEl, icon);
    button.buttonEl.prepend(iconEl);
}
