// One list for every caller of `resemblesReservedUsername` (the main app's identity edit, restore and
// signup checks, and the auth hub's derived usernames), so no caller can drift to a narrower rule.

export const RESERVED_FIXTURE_NAME = 'CivitaiModeration';

export const RESERVED_LOOKALIKES = [
  'CivitaiModerati0n',
  'Civitai Moderation',
  'Civitai.Moderation',
  'Civitai-Moderation',
  'Civitai_Moderation',
  'Civ1taiModeration',
  'CivitaiModerat\u0456on',
  'Civitai\u200bModeration',
  'CivitaiModeration482',
  'TheCivitaiModeration',
];

/** Names holding only one part of the reserved name, or none of it. */
export const NOT_RESERVED_LOOKALIKES = [
  'someone',
  'moderation',
  'ModerationFan',
  'civit',
  'CivitFan',
  'civitai_mod',
  'Civitai Moderatio',
];
