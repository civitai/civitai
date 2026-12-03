import {
  BLOCK_SLUG,
  manifestResubmitSource,
  ownVersionInReview,
  type AppFeedbackSource,
  type ResubmitSource,
} from '@civitai/app-assistant';

import { exactTextOf } from './platform-updates';
import type { SdkPinSandbox } from './sdk-pin';

/**
 * What submit_for_review reads and bumps on the runner (`ResubmitSource`): the user's own version
 * of the open app in review, through the run's feedback source (civitai's author reads, as the
 * user), and the open app's block.manifest.json, through its sandbox tools.
 */
export function openAppResubmitSource(
  sandbox: SdkPinSandbox,
  feedback: AppFeedbackSource,
  signal?: AbortSignal
): ResubmitSource {
  const manifestPath = () => {
    const app = sandbox.active?.app;
    if (!app || !BLOCK_SLUG.test(app)) throw new Error('no app is open');
    return `${app}/block.manifest.json`;
  };
  return manifestResubmitSource({
    inReview: async () => {
      const app = sandbox.active?.app;
      return app ? ownVersionInReview(await feedback.review(app)) : null;
    },
    readManifest: async () => {
      const read = await sandbox.call('read_file', { path: manifestPath() }, signal);
      const text = read.isError ? null : exactTextOf(read.text);
      if (text === null) throw new Error('block.manifest.json could not be read');
      return text;
    },
    writeManifest: async (content) => {
      const wrote = await sandbox.call('write_file', { path: manifestPath(), content }, signal);
      if (wrote.isError) throw new Error('block.manifest.json could not be written');
    },
  });
}
