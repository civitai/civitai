import { createFliptClient, type FliptFeatureFlags } from '@civitai/flipt';
import { buildFliptContext } from '@civitai/flipt/context';
import type { SessionUser } from '@civitai/auth';

// Lazily built on first evaluation (so `vite build` never instantiates it) and kept on globalThis for
// dev HMR. An unconfigured deploy evaluates every flag as absent.
const g = globalThis as unknown as { qsFlipt?: FliptFeatureFlags };

function getFlipt(): FliptFeatureFlags {
  if (!g.qsFlipt) {
    g.qsFlipt = createFliptClient({
      onInitError: (error) => console.warn('[quant-studio] flipt init error', error),
    });
  }
  return g.qsFlipt;
}

/** The rollout gate, shared with the main app's model-page entry. */
export const QUANT_STUDIO_FLAG = 'quantStudio';
/** Sharing to the model page, off until the main app serves the share routes. */
export const QUANT_SHARE_FLAG = 'quantStudioShare';

// Segment constraints match on context properties, so every evaluation passes the user's context;
// without it a segmented flag evaluates as its base `enabled`.
async function evaluate(flag: string, user: SessionUser): Promise<boolean | null> {
  const flipt = getFlipt();
  await flipt.ensureInitialized();
  return flipt.isEnabledSync(flag, String(user.id), buildFliptContext(user));
}

/** Whether this user may use the Studio. A missing flag or a Flipt outage leaves it to moderators. */
export async function isQuantStudioAllowed(user: SessionUser): Promise<boolean> {
  try {
    return (await evaluate(QUANT_STUDIO_FLAG, user)) ?? user.isModerator === true;
  } catch (error) {
    console.warn('[quant-studio] flag eval failed', error);
    return user.isModerator === true;
  }
}

/** Whether Share shows. A missing flag means off for everyone, moderators included. */
export async function isQuantShareOn(user: SessionUser): Promise<boolean> {
  try {
    return (await evaluate(QUANT_SHARE_FLAG, user)) ?? false;
  } catch (error) {
    console.warn('[quant-studio] share flag eval failed', error);
    return false;
  }
}
