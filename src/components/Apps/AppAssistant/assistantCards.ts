/** The look the App Assistant's confirm cards share (submit, feedback status, cover). */

export const CARD_STYLE =
  'border:1px solid var(--civitai-color-border, #8884);border-radius:8px;padding:8px 12px;margin:4px 0';
export const BUTTON_STYLE =
  'min-height:44px;margin-top:8px;padding:0 16px;border-radius:6px;border:0;cursor:pointer;font:inherit;font-weight:600;color:#fff;background:var(--civitai-color-primary, #228be6)';
export const SECONDARY_STYLE =
  'min-height:44px;margin-top:8px;padding:0 16px;border-radius:6px;border:1px solid var(--civitai-color-border, #8884);cursor:pointer;font:inherit;background:transparent;color:inherit';

/**
 * Tells App Assistant, through `tell` (the page sends it as the user's chat message), that a card's
 * press did what it offered, so the assistant replies with the next step instead of waiting to be
 * asked. Best effort: the card already says it is done, so a failure here changes nothing.
 */
export function tellAssistant(tell: ((text: string) => void) | undefined, text: string): void {
  try {
    tell?.(text);
  } catch {
    // The press succeeded and the card says so; the chat message is only a nudge.
  }
}

/** One line of a card: `textContent` only, so text from the assistant is never markup. */
export function line(text: string, role: 'status' | 'alert' | null = null): HTMLDivElement {
  const el = document.createElement('div');
  el.textContent = text;
  if (role) el.setAttribute('role', role);
  return el;
}
