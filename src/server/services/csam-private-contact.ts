import { env } from '~/env/server';
import { notifyModAlert } from '~/server/common/mod-alert';
import { logToAxiom } from '~/server/logging/client';

/** Said when `CSAM_PRIVATE_CONTACT` is unset, so a moderator is never shown a blank or a placeholder. */
export const CSAM_PRIVATE_CONTACT_FALLBACK = 'the CSAM reporting lead';

/** Who a moderator tells privately. Server only: the value is private config and reaches mods only in a response. */
export async function csamPrivateContact(): Promise<string> {
  const configured = env.CSAM_PRIVATE_CONTACT.trim();
  if (configured) return configured;
  // A failed alert must never replace the refusal the moderator is owed; an undelivered one is still logged.
  const outcome = await notifyModAlert(
    'CSAM private contact is not configured',
    `A moderator was told to contact "${CSAM_PRIVATE_CONTACT_FALLBACK}" because CSAM_PRIVATE_CONTACT is empty. Set it in server config.`
  ).catch(() => 'rejected' as const);
  if (outcome !== 'delivered')
    logToAxiom({
      name: 'csam-report',
      type: 'error',
      message: 'CSAM_PRIVATE_CONTACT is empty and the moderator alert was not delivered',
      payload: { outcome },
    });
  return CSAM_PRIVATE_CONTACT_FALLBACK;
}

/** A report with no image can't be sent, but filing it still removes the account: the wording must never invite filing. */
export async function csamImageFilingNoImageRefusal(): Promise<string> {
  return `Nothing was filed. An image report needs at least one image that still exists. Select only the images you are reporting; don't add one just to file. If there is no image to report, or it no longer exists, don't file here: tell ${await csamPrivateContact()} privately now. It may still need to be reported.`;
}

/** A generated-image report with no file URL can't produce a CyberTip, but filing it still removes the account. */
export const CSAM_GENERATED_IMAGE_FILING_NO_FILE_REFUSAL =
  'Nothing was filed: no generated file URL was given. If you saw apparent CSAM, flag the account to the CSAM reporter so a report can still be made from the account details. Otherwise add the orchestrator URLs, or use the normal ban path.';
