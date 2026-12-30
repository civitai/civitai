import { LOCAL_OVERRIDE_SEGMENT, type FliptVariantDetail } from '@civitai/flipt';
import {
  CIVBOT_AUDIENCE_SEGMENTS,
  CIVBOT_FLIPT_ON_VARIANT,
  type CivBotAudience,
} from '@civitai/shared/civbot';
import type { NextApiRequest } from 'next';
import {
  ensureFliptInitialized,
  FLIPT_FEATURE_FLAGS,
  getFliptClientSync,
  getFliptVariantDetailSync,
  readFliptBoolean,
} from '~/server/flipt/client';
import { getCivBotSettings, readCivBotSettings } from '~/server/services/assistant/civbot-settings';
import { buildFliptContext } from '~/server/utils/flipt-context';
import type { SessionUser } from '~/types/session';

export type CivBotAccessRefusal = { status: 404 | 503; error: string; code?: 'civbot_off' };

/**
 * The `civbot` flag for this user. `segmentKeys` are the matching rule's; `null` means the flag is a
 * boolean flag, which is on but cannot say who matched. Off, or Flipt could not answer: `false`.
 */
type CivBotFlag = false | { segmentKeys: readonly string[] | null };

/** The engine's answer when a boolean flag is evaluated as a variant flag. */
const NOT_A_VARIANT_FLAG = /is not a variant flag/;

/** Whether the variant evaluation failed only because `civbot` is still a boolean flag. */
function isBooleanFlag(entityId: string, context: Record<string, string>): boolean {
  const client = getFliptClientSync();
  if (!client) return false;
  try {
    client.evaluateVariant({ flagKey: FLIPT_FEATURE_FLAGS.CIVBOT, entityId, context });
    return false;
  } catch (error) {
    return NOT_A_VARIANT_FLAG.test(String(error));
  }
}

const variantOn = (detail: FliptVariantDetail) =>
  detail.match && detail.variantKey === CIVBOT_FLIPT_ON_VARIANT;

async function evaluateCivBotFlag(
  user: SessionUser,
  host: string | undefined
): Promise<CivBotFlag> {
  await ensureFliptInitialized();
  const entityId = String(user.id);
  const context = buildFliptContext(user, host);
  const detail = getFliptVariantDetailSync(FLIPT_FEATURE_FLAGS.CIVBOT, entityId, context);
  if (detail) return variantOn(detail) && { segmentKeys: detail.segmentKeys };
  // Until flag state makes `civbot` a variant flag: its boolean answer keeps CivBot for moderators.
  if (!isBooleanFlag(entityId, context)) return false;
  const on = await readFliptBoolean(FLIPT_FEATURE_FLAGS.CIVBOT, entityId, context);
  return on === true && { segmentKeys: null };
}

/** A developer's local override counts as a match on every segment; a boolean flag matches none. */
function withinAudience(segmentKeys: readonly string[] | null, audience: CivBotAudience): boolean {
  if (!segmentKeys) return false;
  if (segmentKeys.includes(LOCAL_OVERRIDE_SEGMENT)) return true;
  const segments = CIVBOT_AUDIENCE_SEGMENTS[audience];
  return !segments || segmentKeys.some((key) => segments.includes(key));
}

/**
 * Whether CivBot is offered to this user: the `civbot` flag and the audience (moderators need only the
 * flag), from the cached settings. The brake is left out: the chat shows it is pulled.
 */
export async function isCivBotOpenTo(user: SessionUser, host?: string): Promise<boolean> {
  const flag = await evaluateCivBotFlag(user, host);
  if (!flag) return false;
  if (user.isModerator) return true;
  const { audience } = await getCivBotSettings();
  return withinAudience(flag.segmentKeys, audience);
}

/**
 * Whether this user may use CivBot now: the `civbot` flag, then the audience and the brake, which
 * moderators pass so they can test CivBot before everyone else. `user.isModerator` must be
 * the account's own.
 */
export async function civBotAccessRefusal({
  user,
  req,
}: {
  user: SessionUser;
  req: NextApiRequest;
}): Promise<CivBotAccessRefusal | null> {
  const notAvailable = { status: 404, error: 'CivBot is not available' } as const;
  const flag = await evaluateCivBotFlag(user, req.headers.host);
  if (!flag) return notAvailable;
  if (user.isModerator) return null;
  const settings = await readCivBotSettings();
  if (!withinAudience(flag.segmentKeys, settings.audience)) return notAvailable;
  if (!settings.enabled)
    return { status: 503, error: 'CivBot is off right now', code: 'civbot_off' };
  return null;
}
