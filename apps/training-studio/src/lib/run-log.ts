import { runFileStem, type EpochTrace } from '$lib/data/trainingRows';
import { followTrace, traceLogText, tracePath } from '$lib/trace';

export interface LogSection {
  epoch: number;
  path: string;
  lines: string[];
  readable: boolean;
}

// The orchestrator holds a trace request open until its first byte, so an epoch that never started
// (a canceled run) would otherwise read forever.
const FIRST_LINE_TIMEOUT_MS = 15_000;

async function readSection(
  trace: EpochTrace,
  traces: () => EpochTrace[],
  signal?: AbortSignal
): Promise<LogSection> {
  const path = tracePath(trace.url);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const stall = setTimeout(abort, FIRST_LINE_TIMEOUT_MS);
  const lines: string[] = [];
  let failures = 0;
  let readable = false;
  try {
    const attempt = await followTrace(
      // Re-read per attempt: a poll re-signs the URL.
      () => traces().find((t) => tracePath(t.url) === path)?.url ?? trace.url,
      (line) => {
        clearTimeout(stall);
        lines.push(line);
      },
      controller.signal,
      (attempt) => attempt === 'failed' && ++failures < 3
    );
    readable = attempt === 'complete';
  } catch {
    // aborted: stalled or the caller went away
  } finally {
    clearTimeout(stall);
    signal?.removeEventListener('abort', abort);
  }
  return { epoch: trace.epoch, path, lines, readable };
}

/** A finished run's log, read back from its epochs' traces one at a time: in order, and under the
 *  browser's per-host connection limit. `traces` is re-read for freshly signed URLs. */
export async function readRunLog(
  traces: () => EpochTrace[],
  signal?: AbortSignal
): Promise<LogSection[]> {
  const sections: LogSection[] = [];
  for (const trace of traces()) sections.push(await readSection(trace, traces, signal));
  return sections;
}

/** The run's log as one `.txt` download, named like its other files; null when nothing was logged.
 *  Shared by the Raw log panel and the Download row so both save the same file. */
export function runLogFile(
  sections: LogSection[],
  name: string,
  base: string
): { text: string; fileName: string } | null {
  const logged = sections.filter((s) => s.lines.length);
  if (!logged.length) return null;
  return { text: traceLogText(logged), fileName: `${runFileStem(name, base)}-training-log.txt` };
}
