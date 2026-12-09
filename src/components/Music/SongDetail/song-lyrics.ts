import type { LyricLine } from '~/server/schema/media.schema';

export type LyricRow =
  | { kind: 'section'; label: string }
  | { kind: 'line'; index: number; t: number | null; text: string };

const BRACKETED = /^\s*\[(.+)\]\s*$/;
// Only known section words: a sung line can end in a colon too ("And I said:").
const COLON_LABEL =
  /^\s*((?:pre-?chorus|post-?chorus|verse|chorus|bridge|intro|outro|hook|interlude|refrain|breakdown|instrumental|drop|build-?up|solo|coda)(?:\s*\d+)?)\s*:\s*$/i;

function sectionLabel(text: string) {
  return (BRACKETED.exec(text) ?? COLON_LABEL.exec(text))?.[1].trim() ?? null;
}

/**
 * The lines as the detail view shows them: `[Verse 1]` and `Bridge:` style lines become section
 * labels.
 */
export function toLyricRows(lines: LyricLine[]): LyricRow[] {
  return lines.map((line, index) => {
    const label = sectionLabel(line.text);
    return label != null
      ? { kind: 'section', label }
      : { kind: 'line', index, t: line.t, text: line.text };
  });
}

const isSung = (line: LyricLine) => sectionLabel(line.text) == null;

/** False for an instrumental's lyrics, which are only bracketed directions ("[Guitar solo]"). */
export function hasSungLines(lines: LyricLine[]) {
  return lines.some(isSung);
}

/** True when any sung line has a time: only then do lines highlight and seek. */
export function isSyncedLyrics(lines: LyricLine[]) {
  return lines.some((line) => line.t != null && isSung(line));
}

/** The index of the last timed, sung line at or before `timeMs`, or -1. */
export function currentLyricIndex(lines: LyricLine[], timeMs: number) {
  let current = -1;
  lines.forEach((line, index) => {
    if (line.t != null && line.t <= timeMs && isSung(line)) current = index;
  });
  return current;
}
