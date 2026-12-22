import { env } from '~/env/server';
import {
  ensureFliptInitialized,
  FLIPT_FEATURE_FLAGS,
  getFliptVariantDetailSync,
} from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { createCrucibleAbuseReader } from '~/server/services/crucible-abuse-check/read';
import { runCrucibleAbuseCheck } from '~/server/services/crucible-abuse-check/run';
import { moderatorApp } from '~/server/services/moderator-app.service';
import { createJob, getJobDate } from './job';

const CURSOR_KEY = 'crucible-abuse-check:entry-close';

/** Checks each crucible once, after its entries close. Never inside finalize or the entry request. */
export const crucibleAbuseCheckJob = createJob(
  'crucible-abuse-check',
  '*/10 * * * *',
  async () => {
    const [stored, setCursor] = await getJobDate(CURSOR_KEY);
    return runCrucibleAbuseCheck({
      readGate: async () => {
        await ensureFliptInitialized();
        const detail = getFliptVariantDetailSync(FLIPT_FEATURE_FLAGS.CRUCIBLE_ABUSE_CHECK);
        return {
          on: !!detail?.match && detail.variantKey === 'shadow',
          attachment: detail?.variantAttachment,
        };
      },
      reader: createCrucibleAbuseReader(),
      cursor: {
        // getJobDate answers 1970 for a key never set: the run then looks back LOOKBACK_MS.
        get: async () => (stored.getTime() > 0 ? stored : null),
        set: (until) => setCursor(until),
      },
      sendReport: (report) => moderatorApp.abuseReport(report),
      moderatorAppUrl: env.MODERATOR_APP_URL,
      now: () => new Date(),
      log: (type, name, payload) => void logToAxiom({ type, name, payload }),
    });
  },
  { lockExpiration: 10 * 60 }
);
