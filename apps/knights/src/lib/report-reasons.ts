import {
  isKnightsReportReason,
  KNIGHTS_REPORT_REASONS,
  type KnightsReportReason,
} from '@civitai/shared/new-order';

export const REPORT_REASONS = KNIGHTS_REPORT_REASONS;

export type ReportReason = KnightsReportReason;

export const isReportReason = isKnightsReportReason;

export const REPORT_NOTE_MAX = 500;

/** A report's optional note, trimmed, with blank as none; false when it is longer than `REPORT_NOTE_MAX`. */
export function reportNote(raw: unknown): string | null | false {
  const note = typeof raw === 'string' ? raw.trim() : '';
  if (note.length > REPORT_NOTE_MAX) return false;
  return note || null;
}
