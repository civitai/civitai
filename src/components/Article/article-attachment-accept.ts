import { MIME_TYPES } from '~/shared/constants/mime-types';

/**
 * While a file is being dragged the browser exposes only its MIME type, not its name, so the
 * dropzone judges it by type alone. Windows reports zips and Markdown under alias types, so each
 * alias is listed or the dropzone shows the drag as rejected.
 */
export const ARTICLE_ATTACHMENT_ACCEPT: Record<string, string[]> = {
  'application/pdf': ['.pdf'],
  [MIME_TYPES.zip]: ['.zip'],
  [MIME_TYPES.xZipCompressed]: ['.zip'],
  [MIME_TYPES.xZipMultipart]: ['.zip'],
  'application/x-zip': ['.zip'],
  'application/json': ['.json'],
  'application/x-yaml': ['.yaml', '.yml'],
  'text/plain': ['.txt'],
  'text/markdown': ['.md'],
  'text/x-markdown': ['.md'],
  'text/x-python-script': ['.py'],
};
