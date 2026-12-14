import { isFeedbackCaptureOwner } from '@civitai/shared/feedback-capture';
import { ruleBlockNotice } from '@civitai/shared/rule-hold-review';
import { NotificationCategory } from '~/server/common/enums';
import { logToAxiom } from '~/server/logging/client';
import { createNotification } from '~/server/services/notification.service';

/** Tells the owner a moderation rule blocked their image: at scan, and on a lift that applies the
 *  rule's Block. Best-effort: a failure is logged under `logName`. */
export async function notifyImageAutoBlocked({
  imageId,
  userId,
  reason,
  logName,
  type,
}: {
  imageId: number;
  userId: number;
  reason?: string | null;
  logName: string;
  type?: string | null;
}) {
  if (isFeedbackCaptureOwner(userId)) return;
  await createNotification({
    ...ruleBlockNotice({ imageId, reason, type }),
    category: NotificationCategory.System,
    userId,
  }).catch((error) =>
    logToAxiom({
      name: logName,
      type: 'error',
      message: 'Could not create notification when blocking image',
      data: {
        imageId,
        error: error.message,
        cause: error.cause,
        stack: error.stack,
      },
    })
  );
}
