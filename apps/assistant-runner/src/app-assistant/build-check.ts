import { randomBytes } from 'node:crypto';

import { BLOCK_SLUG } from '@civitai/app-assistant';
import {
  BUILD_CHECK_TIMEOUT_MS,
  buildCheckCommand,
  buildCheckOutcomeOf,
  type BuildCheckOutcome,
} from '@civitai/app-assistant/build-check';

import { CALL_SLACK_MS } from './npm-install';
import { outputOf } from './preview';
import type { SdkPinSandbox } from './sdk-pin';

/**
 * The pre-submit build check for the open app (`buildCheckCommand`): the platform build's strict
 * install and build, in a throwaway copy of the app in its sandbox, as one `run_command` bounded
 * by the sandbox (`BUILD_CHECK_TIMEOUT_MS`, which kills the whole process group) and by this
 * call's own wait past it. Anything that is about the sandbox and not the app — no app open, no
 * answer, a timeout, an error result — is `skipped`, which refuses nothing.
 */
export async function openAppBuildCheck(
  sandbox: SdkPinSandbox,
  signal?: AbortSignal
): Promise<BuildCheckOutcome> {
  const app = sandbox.active?.app;
  if (!app || !BLOCK_SLUG.test(app)) return { kind: 'skipped', reason: 'no app is open' };
  const mark = `@@build-${randomBytes(8).toString('hex')}@@`;
  try {
    const result = await sandbox.call(
      'run_command',
      { command: buildCheckCommand(app, mark), timeout_ms: BUILD_CHECK_TIMEOUT_MS },
      signal,
      { timeoutMs: BUILD_CHECK_TIMEOUT_MS + CALL_SLACK_MS }
    );
    if (result.isError) return { kind: 'skipped', reason: 'the sandbox could not run it' };
    if (/^timed_out: true$/m.test(result.text))
      return {
        kind: 'skipped',
        reason: `it did not finish within ${BUILD_CHECK_TIMEOUT_MS / 1000} s`,
      };
    return buildCheckOutcomeOf(outputOf(result.text), mark);
  } catch {
    return { kind: 'skipped', reason: 'the sandbox did not answer' };
  }
}
