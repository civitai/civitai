import { logToAxiom } from '~/server/logging/client';
import { getMimeTypeFromExt } from '~/shared/constants/mime-types';

/** The content type a filename's extension implies, or undefined. Tolerates a URI-encoded name. */
export function mimeTypeFromFilename(filename: unknown): string | undefined {
  if (typeof filename !== 'string' || !filename.includes('.')) return undefined;
  let name = filename;
  try {
    name = decodeURIComponent(filename);
  } catch {
    /* not encoded */
  }
  return getMimeTypeFromExt(name.split('.').pop()?.toLowerCase() ?? '');
}

/**
 * One event per upload whose content type is outside UPLOAD_MEDIA_MIME_TYPES, or whose declared
 * type disagrees with what the bytes or filename say. Observation only: no caller refuses on it.
 * Contained, because the upload it describes has already been accepted.
 */
export function logUploadContentType(event: {
  route: 'multipart' | 'presign' | 'relay' | 'relay-chunked';
  reason: 'unlisted' | 'mismatch' | 'unrecognised-bytes';
  userId?: number;
  key?: string;
  declared?: string;
  derived?: string;
  stored?: string;
}) {
  try {
    logToAxiom({
      name: 'upload-content-type',
      type: 'info',
      userId: event.userId,
      key: event.key,
      payload: {
        route: event.route,
        reason: event.reason,
        declared: event.declared,
        derived: event.derived,
        stored: event.stored,
      },
    });
  } catch {
    /* contained */
  }
}
