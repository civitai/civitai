// Characters Windows, macOS or Linux refuse in a file name, and control characters.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\\/:*?"<>|\u0000-\u001f]/g;
const MAX_TITLE_LENGTH = 120;

/** A song downloads as "<title>.<ext>", keeping the stored file's extension. */
export function songDownloadName(
  title: string | null | undefined,
  fileName: string | null | undefined
) {
  if (!fileName) return undefined;
  const safeTitle = (title ?? '')
    .replace(UNSAFE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_LENGTH)
    .trim();
  if (!safeTitle) return fileName;
  const extension = fileName.match(/\.[a-zA-Z0-9]{2,5}$/)?.[0] ?? '';
  return `${safeTitle}${extension}`;
}
