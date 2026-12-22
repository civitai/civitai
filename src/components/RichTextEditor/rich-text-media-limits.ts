import { constants } from '~/server/common/constants';
import type { MediaType } from '~/shared/utils/prisma/enums';

/** A video in a rich-text body follows the general video upload limit; images keep the editor's. */
export function getRichTextMaxFileSize(type: MediaType | undefined) {
  return type === 'video'
    ? constants.mediaUpload.maxVideoFileSize
    : constants.richTextEditor.maxFileSize;
}
