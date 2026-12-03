import { randomBytes } from 'node:crypto';

import { BLOCK_SLUG } from '@civitai/app-assistant';
import {
  nativeDialogFindings,
  type NativeDialogFinding,
} from '@civitai/app-assistant/native-dialogs';

import { exitCodeOf, outputOf } from './preview';
import type { SdkPinSandbox } from './sdk-pin';
import { filesOfThemeRead, themeReadCommand } from './theme-evidence';

/** The sandbox's own bound on the read's command. */
const NATIVE_DIALOG_READ_TIMEOUT_MS = 10_000;

/**
 * The native browser dialogs the open app's own source calls (`nativeDialogFindings`), from one
 * read-only command in its sandbox: the theme read's (`themeReadCommand`), which lists every script
 * and markup file with the same skip list. Empty when no app is open, the read fails, its output
 * was cut, or the app has more source files than that read takes: the check then refuses nothing,
 * and the rule in the assistant's instructions still says the same.
 */
export async function openAppNativeDialogs(
  sandbox: SdkPinSandbox,
  signal?: AbortSignal
): Promise<NativeDialogFinding[]> {
  const app = sandbox.active?.app;
  if (!app || !BLOCK_SLUG.test(app)) return [];
  const mark = `@@dialogs-${randomBytes(8).toString('hex')}@@`;
  try {
    const read = await sandbox.call(
      'run_command',
      { command: themeReadCommand(app, mark), timeout_ms: NATIVE_DIALOG_READ_TIMEOUT_MS },
      signal
    );
    if (read.isError || exitCodeOf(read.text) !== 0) return [];
    const files = filesOfThemeRead(outputOf(read.text), mark);
    return files ? nativeDialogFindings(files) : [];
  } catch {
    return [];
  }
}
