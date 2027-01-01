import client from 'prom-client';
import type { Counter } from 'prom-client';
import {
  PROM_PREFIX,
  instrumentationRegistry,
  registerInstrumentationMetric,
} from '@civitai/telemetry/client';

/**
 * Whether a static shell's page data named the page's main image for the shell to preload, and if
 * not, why: counted once per 200 answer, by route and `outcome` (`sent`, or the reason there is
 * none, from the route's fixed set — for the model page `ModelDetailMainImageOutcome`).
 *
 * It tells the conservative "none" outcomes (an NSFW, animated or hidden-setting-dependent first
 * image, a gated page…) from `read_failed`, where the data the choice is made from could not be
 * read back — which would otherwise look the same from outside: no header.
 */
export const SHELL_MAIN_IMAGE_METRIC = PROM_PREFIX + 'shell_main_image_total';

type Labels = 'route' | 'outcome';

function shellMainImageCounter(): Counter<Labels> {
  return registerInstrumentationMetric(
    SHELL_MAIN_IMAGE_METRIC,
    () =>
      new client.Counter({
        name: SHELL_MAIN_IMAGE_METRIC,
        help:
          'Static shell page-data answers (200) by route and main-image outcome: sent (the main ' +
          'image was named for the shell to preload) or the fixed reason it was not ' +
          '(read_failed: the data it is decided from could not be read back)',
        labelNames: ['route', 'outcome'] as const,
        registers: [instrumentationRegistry],
      })
  );
}

export function recordShellMainImage(route: string, outcome: string) {
  try {
    shellMainImageCounter().inc({ route, outcome });
  } catch {
    // Metrics must never fail the request they observe.
  }
}
