// From `@civitai/telemetry/client`, not the `~/server/prom/client` shim the unit setup replaces.
import { registerCounterWithLabels } from '@civitai/telemetry/client';

/**
 * Shared app data served with orchestrator media links taken out (`redactPrivateMediaUrls`), one
 * per redacted document, row or card. Labelled by app only: never a field name or a value.
 */
export const sharedMediaRedactionCounter = registerCounterWithLabels({
  name: 'app_shared_media_redacted_total',
  help: 'Shared app data reads that had orchestrator media links removed, by app.',
  labelNames: ['app_id'] as const,
});

export function noteSharedMediaRedaction(appId: string): void {
  sharedMediaRedactionCounter.inc({ app_id: appId });
}
