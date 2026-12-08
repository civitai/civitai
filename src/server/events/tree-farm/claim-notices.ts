import { chunk } from 'lodash-es';
import {
  MAX_NOTICE_RECIPIENTS,
  type SendSystemNoticesInput,
  type SendSystemNoticesResult,
} from '@civitai/notifications';
import { logToAxiom, safeError } from '~/server/logging/client';
import { notifications } from '~/server/notifications/client';
import { redis } from '~/server/redis/client';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';
import {
  getOpenedTreeFarmRungs,
  getUnclaimedMilestoneCounts,
  TREE_FARM_CLAIM_END,
  type TreeFarmRungId,
} from './boards.service';
import { isTreeFarmLaunched } from './live';

export const TREE_FARM_NOTICE_TITLE = 'Holiday Tree Farm';
export const TREE_FARM_NOTICE_URL = `/events/${EVENT}`;

const REWARD_NAMES: Record<TreeFarmRungId, string> = {
  badge: 'Ornament Badge',
  garland: 'Ornament Garland',
  'frame-anim': 'Twinkle Frame',
  'background-anim': 'Snowy Farm background',
  nameplate: 'Evergreen Nameplate',
  'badge-anim': 'Animated Badge',
};

export const unlockMessage = (trees: number, reward: string) =>
  `The farm shipped ${trees.toLocaleString('en-US')} ${
    trees === 1 ? 'tree' : 'trees'
  }! ${reward} is unlocked. Claim it on the Tree Farm page by January 7.`;

// The notices route pins a sendId to its type, message, url and title on the first call, so a
// changed message needs a new sendId. "one" and "many" are separate sends because the wording
// around the count changes, not just the noun.
export const CLOSING_NOTICES = [
  {
    id: 'closed-reminder',
    from: new Date('2027-01-01T16:00:00.000Z'),
    until: new Date('2027-01-02T16:00:00.000Z'),
    one: 'The Tree Farm has closed. You have 1 reward waiting. Claim it by January 7.',
    many: 'The Tree Farm has closed. You have {count} rewards waiting. Claim them by January 7.',
  },
  {
    id: 'last-call',
    from: new Date('2027-01-07T16:00:00.000Z'),
    // Claims close 00:00Z January 8, so the "8 hours" is already 7 at `until`: never widen it.
    until: new Date('2027-01-07T17:00:00.000Z'),
    one: 'Last call: claiming your Tree Farm reward closes in 8 hours.',
    many: 'Last call: claiming your {count} Tree Farm rewards closes in 8 hours.',
  },
] as const;

// A rung opened longer ago than this gets no unlock notice; until then a failed send retries each run.
const UNLOCK_WINDOW_MS = 6 * 60 * 60 * 1000;
const SENT_TTL_S = 45 * 24 * 60 * 60;
const sentKey = (sendKey: string) => `${EVENT}:notice-sent:${sendKey}`;

type OpenedRung = Awaited<ReturnType<typeof getOpenedTreeFarmRungs>>[number];
type Notice = { key: string; send: () => Promise<Record<string, number>> };

type Deps = {
  /** treeFarm2026 on for everyone: what the event page and its claim buttons need, after the end too. */
  launched: () => Promise<boolean>;
  getOpenedRungs: (now: Date) => Promise<OpenedRung[]>;
  getUnclaimed: typeof getUnclaimedMilestoneCounts;
  sendSystemNotices: (input: SendSystemNoticesInput) => Promise<SendSystemNoticesResult>;
  isSent: (key: string) => Promise<boolean>;
  markSent: (key: string) => Promise<unknown>;
};

const defaultDeps: Deps = {
  launched: isTreeFarmLaunched,
  getOpenedRungs: getOpenedTreeFarmRungs,
  getUnclaimed: getUnclaimedMilestoneCounts,
  sendSystemNotices: (input) => notifications.sendSystemNotices(input),
  isSent: async (key) => !!(await redis.get(sentKey(key) as never)),
  markSent: (key) => redis.set(sentKey(key) as never, '1', { EX: SENT_TTL_S }),
};

const common = {
  mode: 'send',
  type: 'event-reminder',
  title: TREE_FARM_NOTICE_TITLE,
  url: TREE_FARM_NOTICE_URL,
  sentBy: 'run-jobs:tree-farm-boards',
  reason: 'Holiday Tree Farm: milestone rewards to claim',
} as const;

/**
 * Sends each claim notice that is due and not yet marked sent: an unlock notice per rung opened in
 * the last UNLOCK_WINDOW_MS, and each CLOSING_NOTICES entry inside its window. Runs on every boards
 * job, so a failed send retries on the next run. The marker only saves the work: the notices route
 * never sends one sendId to a user twice.
 */
export async function sendDueTreeFarmNotices(now = new Date(), deps: Deps = defaultDeps) {
  if (now < START || now >= TREE_FARM_CLAIM_END) return [];
  // Never point at a page that would not show the claim buttons.
  if (!(await deps.launched())) return [];
  const rungs = await deps.getOpenedRungs(now);

  type Recipient = { userId: number; params: Record<string, string> };
  const send = async (
    input: Omit<SendSystemNoticesInput, keyof typeof common | 'userIds' | 'recipients'>,
    recipients: Recipient[]
  ) => {
    const totals: Record<string, number> = {};
    // Same sendId per chunk: the route skips anyone an earlier chunk or run reached.
    for (const part of chunk(recipients, MAX_NOTICE_RECIPIENTS)) {
      const { counts } = await deps.sendSystemNotices({ ...common, ...input, recipients: part });
      for (const [bucket, n] of Object.entries(counts)) totals[bucket] = (totals[bucket] ?? 0) + n;
    }
    return totals;
  };
  const noParams = (users: { userId: number }[]) =>
    users.map(({ userId }) => ({ userId, params: {} }));

  const notices: Notice[] = [];
  // As the claim path reads it (isCosmeticWindowOpen): no end means closed.
  const claimable = rungs.filter((r) => !!r.availableEnd && r.availableEnd > now);
  // Every message promises January 7; an eventOnly rung closes before it.
  const closesEarly = (r: { availableEnd: Date | null }) =>
    (r.availableEnd ?? now) < TREE_FARM_CLAIM_END;
  for (const rung of claimable) {
    if (now.getTime() - rung.availableStart.getTime() >= UNLOCK_WINDOW_MS) continue;
    const key = `unlock-${rung.rung}`;
    notices.push({
      key,
      send: async () => {
        // No number to put in the message (opened by hand with no target), or claims that close
        // before the January 7 the message promises (an eventOnly rung): skipped for good.
        if (rung.at === null || closesEarly(rung)) {
          logToAxiom({
            type: 'warning',
            name: 'tree-farm-unlock-notice-skipped',
            payload: { key },
          });
          return {};
        }
        const users = await deps.getUnclaimed([rung.cosmeticId]);
        if (!users.length) return {};
        return send(
          {
            sendId: `${EVENT}-${key}`,
            message: unlockMessage(rung.at, REWARD_NAMES[rung.rung]),
          },
          noParams(users)
        );
      },
    });
  }

  for (const closing of CLOSING_NOTICES) {
    if (now < closing.from || now >= closing.until) continue;
    notices.push({
      key: closing.id,
      send: async () => {
        const waiting = claimable.filter((r) => !closesEarly(r));
        const users = await deps.getUnclaimed(waiting.map((r) => r.cosmeticId));
        const one = users.filter((u) => u.unclaimed === 1);
        const many = users.filter((u) => u.unclaimed > 1);
        const [oneId, manyId] = [`${EVENT}-${closing.id}-one`, `${EVENT}-${closing.id}`];
        const totals: Record<string, Record<string, number>> = {};
        // Each excludes the other: a claim between two runs can move a user across.
        if (one.length)
          totals.one = await send(
            { sendId: oneId, excludeSendIds: [manyId], message: closing.one },
            noParams(one)
          );
        if (many.length)
          totals.many = await send(
            { sendId: manyId, excludeSendIds: [oneId], message: closing.many },
            many.map((u) => ({ userId: u.userId, params: { count: String(u.unclaimed) } }))
          );
        return Object.fromEntries(
          Object.entries(totals).flatMap(([arm, counts]) =>
            Object.entries(counts).map(([bucket, n]) => [`${arm}.${bucket}`, n])
          )
        );
      },
    });
  }

  const results: { notice: string; counts: Record<string, number> }[] = [];
  for (const notice of notices) {
    try {
      if (await deps.isSent(notice.key)) continue;
      const counts = await notice.send();
      await deps.markSent(notice.key);
      results.push({ notice: notice.key, counts });
    } catch (e) {
      logToAxiom({
        type: 'error',
        name: 'tree-farm-claim-notice',
        payload: { notice: notice.key },
        error: safeError(e),
      });
    }
  }
  return results;
}
