import { createFliptClient, type FliptFeatureFlags } from '@civitai/flipt';
import { buildFliptContext } from '@civitai/flipt/context';
import type { SessionUser } from '@civitai/auth';
import { logToAxiom } from './axiom';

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

/** The rollout gate. */
export const QUANT_STUDIO_FLAG = 'quantStudio';
/** Sharing to the model page; needs the main app's /api/v1/quants/share routes. */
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
  let flag: boolean | null | 'threw' = 'threw';
  try {
    flag = await evaluate(QUANT_STUDIO_FLAG, user);
  } catch (error) {
    console.warn('[quant-studio] flag eval failed', error);
  }
  const allowed = typeof flag === 'boolean' ? flag : user.isModerator === true;
  // Delete logGateDenial once a moderator gets past this gate on quant.civitai.com.
  if (!allowed) {
    try {
      logGateDenial(user, flag);
    } catch {
      // The log must never change the decision.
    }
  }
  return allowed;
}

const lastDenialLog = new Map<number, number>();
const DENIAL_LOG_EVERY_MS = 10 * 60_000;

function logGateDenial(user: SessionUser, flag: boolean | null | 'threw') {
  const now = Date.now();
  if (now - (lastDenialLog.get(user.id) ?? 0) < DENIAL_LOG_EVERY_MS) return;
  if (lastDenialLog.size > 10_000) lastDenialLog.clear();
  lastDenialLog.set(user.id, now);
  const detail = {
    userId: user.id,
    isModerator: user.isModerator === undefined ? 'undefined' : JSON.stringify(user.isModerator),
    flag: String(flag),
    hasClient: getFlipt().getClientSync() !== null,
    contextKeys: Object.keys(buildFliptContext(user)).join(','),
  };
  console.warn('[quant-studio] gate denied', detail);
  void logToAxiom({
    name: 'quant-studio-gate-denied',
    type: 'warning',
    userId: detail.userId,
    isModerator: detail.isModerator,
    message: `flag=${detail.flag} hasClient=${detail.hasClient} contextKeys=${detail.contextKeys}`,
  });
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
