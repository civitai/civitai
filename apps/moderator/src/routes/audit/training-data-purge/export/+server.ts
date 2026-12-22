import type { RequestHandler } from './$types';
import { exportDueTrainingFiles } from '$lib/server/training-data-purge.service';

const csvCell = (value: unknown) => {
  const raw = value == null ? '' : value instanceof Date ? value.toISOString() : String(value);
  // A leading formula character would run as a formula in a spreadsheet.
  const text = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export const GET: RequestHandler = async () => {
  const rows = await exportDueTrainingFiles();
  const lines = [
    ['fileId', 'modelVersionId', 'url', 'dueBy', 'dueSince', 'reason'].join(','),
    ...rows.map((r) =>
      [r.id, r.modelVersionId, r.url, r.dueBy, r.dueSince, r.reason].map(csvCell).join(',')
    ),
  ];
  return new Response(lines.join('\n'), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="training-data-due.csv"',
    },
  });
};
