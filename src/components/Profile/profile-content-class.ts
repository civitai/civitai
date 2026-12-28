/**
 * ProfileLayout2's content wrapper. Redesign only, keyed on its header: its own stacking context, at
 * least a screen tall, and a narrower gutter on phones so the cards run wider. Shared with the
 * panel geometry test so it measures the class that ships.
 */
export const profileContentClassName =
  'px-3 [&:has([data-profile-redesign-header])]:isolate [&:has([data-profile-redesign-header])]:min-h-full @max-sm:[&:has([data-profile-redesign-header])]:px-1.5';
