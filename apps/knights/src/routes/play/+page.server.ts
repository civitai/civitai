import { type ActionFailure, fail } from '@sveltejs/kit';
import { isBlockReason, type BlockReason } from '$lib/block-reasons';
import { db } from '$lib/server/db';
import { openItem } from '$lib/server/feed-token';
import { imageUrl, THUMBNAIL_WIDTH } from '$lib/server/image-url';
import { metrics } from '$lib/server/metrics';
import { readPress, type PressTiming } from '$lib/press';
import {
  answerHiddenCheck,
  dismissHiddenNotices,
  parseNoticeKeys,
  hiddenItemId,
  readHiddenNotices,
} from '$lib/server/hidden/hidden.service';
import { DISMISS_FAILED } from '$lib/notice-copy';
import { consented, consentFailure, requireConsent, requireMember } from '$lib/server/membership';
import { getPlayerStatus } from '$lib/server/player-status';
import type { RankPerks } from '$lib/rank-up';
import { mutedFailure } from '$lib/server/standing';
import { rankTable } from '$lib/server/progression/rating';
import { ratingGuide } from '$lib/server/rules';
import { ratingExamples, withExamples } from '$lib/server/rating-examples';
import {
  dismissGuide,
  dismissProgress,
  dismissWhatsNew,
  readNotices,
  type ProgressNotice,
} from '$lib/server/seen';
import { seenStore } from '$lib/server/seen-runtime';
import { skipStore } from '$lib/server/skip-runtime';
import { recordSkip, skippedFor } from '$lib/server/skips';
import { creditLateJudgment } from '$lib/server/queue/vote-record';
import { stagesWorkedBy } from '$lib/server/queue/ranks';
import { announceMoves, itemStages, playDaily } from '$lib/server/live/announce';
import { signalsEnabled } from '$lib/server/live/signals';
import { STALE_REASONS } from './optimistic';
import { railFor } from '$lib/server/rail-runtime';
import { castVote, type RejectReason } from '$lib/server/queue/queue.service';
import { queueDeps } from '$lib/server/queue/runtime';
import { pauseFor, voteGate } from '$lib/server/vote-limits/runtime';
import type { Pause } from '$lib/server/queue/vote-rate';
import { limitedMessage } from '$lib/vote-limit-copy';
import { hiddenSettings } from '$lib/server/hidden/runtime';
import { skillChecks } from '$lib/server/skill-check/runtime';
import { inquisitorQueueOpen } from '$lib/server/inquisitor/mode';
import { feedSecret, resetDeps } from '$lib/server/smites/runtime';
import { dismissResetNotice, hasUnseenReset } from '$lib/server/smites/smites.service';
import { castYesNoVote } from '$lib/server/yesno/vote';
import { recordUnsure } from '$lib/server/yesno/unsure';
import { reportYesNo } from '$lib/server/yesno/report';
import { recordRatingReport, reportsToday } from '$lib/server/yesno/rating-report';
import { ratingReportSettings, reportDeps } from '$lib/server/yesno/runtime';
import { isReportReason, REPORT_NOTE_MAX, reportNote } from '$lib/report-reasons';
import { apprenticeDeps } from '$lib/server/apprenticeship/runtime';
import { crossedMilestone } from '$lib/server/apprenticeship/standing';
import { acolyteLevelGoldSince } from '$lib/server/apprenticeship/level-gold';
import {
  acknowledgeCheckpoint,
  answerApprentice,
  getApprentice,
  getApprenticeProgress,
} from '$lib/server/apprenticeship/apprenticeship.service';
import { isReturningPlayer, whatsNewCopy } from '$lib/whats-new';
import { pickItem } from './next-item.server';
import { inquisitorActions, inquisitorLevel, inquisitorView } from './inquisitor.server';
import { apprenticePayload, progressPayload } from './apprentice';
import { requestStanding, requireRequestMember } from '$lib/server/request-reads';
import type { Actions, PageServerLoad } from './$types';

const REPORT_LIMIT_TEXT = "You've used all your reports for today. More open at midnight UTC.";
const REPORT_FAILED_TEXT = 'Your report could not be recorded. Try again in a moment.';

const REJECTION_TEXT: Record<RejectReason, string> = {
  'no-player': 'You have not joined the Order yet.',
  'not-eligible': 'You cannot judge this one yet.',
  'bad-answer': 'That answer is not on offer.',
  'already-voted': 'You have already judged this one.',
  'own-image': 'You cannot judge your own image.',
  'not-open': 'This one has already been settled.',
  unavailable: 'This one is not open for judging.',
  'no-weight': 'Your standing is too low for your judgment to count yet.',
  'reset-pending': 'Your career is being reset. Return in a moment.',
};

const APPRENTICE_REJECTION_TEXT = {
  'no-player': 'You have not joined the Order yet.',
  'not-acolyte': 'Your apprenticeship is over.',
  'reset-pending': 'Your career is being reset. Return in a moment.',
  'checkpoint-pending': 'Take a look at your recap first.',
  'not-current': 'That is not the image before you now.',
  'bad-answer': 'That answer is not on offer.',
} as const;

type Notice = ProgressNotice &
  Partial<RankPerks> & {
    levels?: string;
    milestone?: string;
    milestoneLevel?: number;
    levelGold?: number;
  };

// A rank-up notice says what the new rank brings; a level-up carries nothing more.
function withRankPerks(progress: ProgressNotice | null): Notice | null {
  if (progress?.kind !== 'rank') return progress;
  const perks = rankTable().find((entry) => entry.rank === progress.rank);
  if (!perks) return progress;
  return {
    ...progress,
    levels: perks.levels,
    voteWeight: perks.voteWeight,
    goldMultiplier: perks.goldMultiplier,
    dailyGoldCap: perks.dailyGoldCap,
    shieldCap: perks.shieldCap,
  };
}

// Every Acolyte level gets a card; levels 5, 10 and 15 carry the milestone words. Its gold is the levels since the one the
// player last saw, up to the level the card shows, so it does not grow while the card is open.
async function acolyteLevelCard(progress: Notice | null, userId: number): Promise<Notice | null> {
  if (progress?.kind !== 'level') return progress;
  const milestone = crossedMilestone(progress.from, progress.level);
  const shown = milestone?.level ?? progress.level;
  const levelGold = await acolyteLevelGoldSince(db, userId, progress.from, shown);
  return milestone
    ? { ...progress, milestone: milestone.copy, milestoneLevel: milestone.level, levelGold }
    : { ...progress, levelGold };
}

export const load: PageServerLoad = async ({ locals, depends, url }) => {
  depends('app:play');
  if (await inquisitorQueueOpen(locals.user))
    return inquisitorView(locals.user.id, inquisitorLevel(url.searchParams.get('level')));
  const [status, { muted }] = await Promise.all([
    requireRequestMember(db, locals),
    requestStanding(db, locals),
  ]);
  await requireConsent(locals.user.id);
  const now = queueDeps.now();
  const [resetNotice, notices, seen, examples] = await Promise.all([
    hasUnseenReset(db, locals.user.id, now),
    readHiddenNotices(db, locals.user.id),
    readNotices(seenStore, locals.user.id, status),
    ratingExamples(db),
  ]);
  const common = {
    status,
    muted,
    resetNotice,
    notices: notices.map((notice) => ({
      ...notice,
      imageSrc: notice.imageKey ? imageUrl(notice.imageKey, THUMBNAIL_WIDTH) : null,
    })),
    whatsNew: seen.whatsNew ? whatsNewCopy(isReturningPlayer(status)) : null,
    showGuide: seen.guide,
    progress: withRankPerks(seen.progress),
    ratingGuide: withExamples(ratingGuide(), examples),
  };

  // An Acolyte whose career reset is due falls through to the queue page, which serves nothing until it lands.
  if (status.rank === 'Acolyte' && !muted && !(status.smites >= status.maxSmites)) {
    const view = await getApprentice(db, locals.user.id, {
      skillCheckRate: (await hiddenSettings()).rate,
      modConfirmed: (await skillChecks()).enabled,
    });
    if (view.kind !== 'not-acolyte') {
      return {
        mode: 'apprentice' as const,
        ...common,
        progress: await acolyteLevelCard(common.progress, locals.user.id),
        apprentice: apprenticePayload(view),
      };
    }
  }

  // A muted player sees their record but is served nothing to judge: no item, no vote-pace lookup.
  const pause = !muted && !locals.user.isModerator ? await pauseFor(locals.user.id, now) : null;
  const lockedUntil = pause?.until ?? null;
  const skipped = lockedUntil || muted ? null : await skippedFor(skipStore, locals.user.id);
  const resetPending = status.smites >= status.maxSmites;
  // A muted Acolyte keeps the apprentice meter (read only: the apprenticeship serves them nothing to answer).
  const mutedApprentice = muted && status.rank === 'Acolyte';
  const [picked, daily, rail, apprenticeMeter, reportsLeft] = await Promise.all([
    lockedUntil || muted || resetPending ? null : pickItem(locals.user.id, status.rank, skipped),
    playDaily(db, locals.user.id, status, now),
    railFor(locals.user.id, now, status.fervor),
    mutedApprentice
      ? getApprenticeProgress(db, locals.user.id).then(progressPayload)
      : Promise.resolve(null),
    lockedUntil || muted || resetPending ? 0 : reportsLeftFor(locals.user.id, now),
  ]);
  const lockoutSeconds = lockedUntil
    ? Math.max(1, Math.ceil((lockedUntil.getTime() - now.getTime()) / 1000))
    : null;
  return {
    mode: 'queue' as const,
    banner: picked?.banner ?? null,
    category: picked?.category ?? null,
    ...common,
    daily,
    live: { at: now.getTime(), stages: stagesWorkedBy(status.rank) },
    rail,
    resetPending,
    apprenticeMeter,
    lockoutSeconds,
    lockoutWindowSeconds: pause?.windowSeconds ?? null,
    reportsLeft,
    question: picked?.question ?? null,
    item: picked?.item ?? null,
  };
};

/**
 * The milestone card is for the item it appeared with: the page flags an answer (or the recap's Continue) given while it
 * was on screen, and the standing it showed, read before the answer moves it, is recorded as seen. A milestone this very
 * answer crosses still gets its own card. Never fails the answer: a read or store that is down leaves the card up.
 */
async function standingOnCard(form: FormData, userId: number) {
  if (form.get('noticeShown') !== '1') return null;
  try {
    const status = await getPlayerStatus(db, userId);
    return status ? { rank: status.rank, level: status.level } : null;
  } catch (error) {
    console.error('knights: could not read the standing behind the level notice', {
      userId,
      error,
    });
    return null;
  }
}

const limitedFailure = ({ until, windowSeconds }: Pause) =>
  fail(429, {
    message: limitedMessage(windowSeconds),
    lockoutSeconds: Math.max(1, Math.ceil((until.getTime() - queueDeps.now().getTime()) / 1000)),
  });

/** The vote left a ledger row: it was recorded, or a late judgment counted toward the Watch. */
const wroteLedgerRow = (outcome: Awaited<ReturnType<typeof recordVote>>) =>
  'success' in outcome || ('watchCounted' in outcome.data && outcome.data.watchCounted === true);

const busyFailure = () =>
  fail(429, { message: 'The Order is catching up. Try that answer again.', busy: true });

type VoteEvent = { request: Request; locals: App.Locals };

type ParsedVote = {
  ref: NonNullable<ReturnType<typeof openItem>>;
  answer: string;
  itemId: number;
  press: PressTiming;
};

/** Reads and checks the form without touching the database, so only real vote attempts reach the limits. */
async function readVote(
  { request, locals }: VoteEvent,
  arrivedAt: number
): Promise<{ failure: ActionFailure<{ message: string }>; reason?: string } | ParsedVote> {
  const form = await request.formData();
  const token = form.get('item');
  const answer = form.get('answer');
  if (typeof token !== 'string') {
    return { failure: fail(400, { message: 'Pick an answer.' }), reason: 'bad-token' };
  }
  if (typeof answer !== 'string') {
    return { failure: fail(400, { message: 'Pick an answer.' }), reason: 'bad-answer' };
  }
  let ref: ReturnType<typeof openItem>;
  try {
    ref = openItem(feedSecret(), locals.user.id, token);
  } catch (error) {
    console.error('knights: the feed cannot be served', { error });
    return {
      failure: fail(500, {
        message: 'Your judgment could not be recorded. Try again in a moment.',
      }),
    };
  }
  if (!ref) return { failure: fail(400, { message: 'Pick an answer.' }), reason: 'bad-token' };
  const itemId = ref.id;
  return { ref, answer, itemId, press: readPress(form, arrivedAt) };
}

const kindOf = (ref: ParsedVote['ref']) =>
  ref.kind === 'hidden' ? 'hidden_check' : ref.kind === 'yesno' ? 'yesno' : 'rating';

/** Logs and meters a refused vote under its ledger item id: a hidden check's is the negative of its reference id. */
function refused(
  reason: string,
  vote: Pick<ParsedVote, 'ref' | 'itemId'> | null,
  userId: number,
  press?: PressTiming
) {
  metrics.voteRefused(
    reason,
    vote ? kindOf(vote.ref) : 'unknown',
    userId,
    vote ? (vote.ref.kind === 'hidden' ? hiddenItemId(vote.itemId) : vote.itemId) : null,
    'vote',
    press
  );
}

/** A rating judgment on an item that settled while it waited in the buffer still counts toward the Daily Watch. */
async function creditLate(
  userId: number,
  itemId: number,
  answer: string,
  isModerator?: boolean
): Promise<boolean> {
  try {
    return await creditLateJudgment(db, {
      userId,
      itemId,
      answer,
      now: queueDeps.now(),
      isModerator,
      voteLimits: queueDeps.voteLimits,
    });
  } catch (error) {
    console.error('knights: could not count a late judgment toward the Watch', {
      userId,
      itemId,
      error,
    });
    return false;
  }
}

async function recordVote({ ref, answer, itemId, press }: ParsedVote, { locals }: VoteEvent) {
  try {
    const before =
      ref.kind === 'hidden' || !(await signalsEnabled().catch(() => false))
        ? []
        : await itemStages(db, [itemId]).catch(() => []);
    const result =
      ref.kind === 'hidden'
        ? await answerHiddenCheck(
            db,
            {
              userId: locals.user.id,
              referenceId: itemId,
              answer,
              isModerator: locals.user.isModerator,
              servedAt: ref.sealedAt,
              serveJudged: (await skillChecks()).serveJudged,
              skillChecks: (await skillChecks()).enabled,
            },
            // Graded in this request, so the warning or smite shows on the answer that caused it.
            { ...queueDeps, grade: { settings: await hiddenSettings(), ...resetDeps } }
          )
        : ref.kind === 'yesno'
        ? await castYesNoVote(
            db,
            { userId: locals.user.id, itemId, answer, isModerator: locals.user.isModerator },
            queueDeps
          )
        : await castVote(
            db,
            {
              userId: locals.user.id,
              itemId,
              answer,
              isModerator: locals.user.isModerator,
            },
            queueDeps
          );
    void announceMoves(db, before);
    if (result.status === 'limited') {
      refused('limited', { ref, itemId }, locals.user.id);
      const pause = { until: result.until, windowSeconds: result.windowSeconds };
      return limitedFailure((await pauseFor(locals.user.id, queueDeps.now(), pause)) ?? pause);
    }
    if (result.status === 'rejected') {
      // Press timing only on not-open: it tells a vote that waited too long from an item that settled under the player.
      const timing = result.reason === 'not-open' ? press : undefined;
      refused(result.reason, { ref, itemId }, locals.user.id, timing);
      const watchCounted =
        ref.kind === 'queue' &&
        STALE_REASONS.has(result.reason) &&
        (await creditLate(locals.user.id, itemId, answer, locals.user.isModerator));
      return fail(409, {
        message: REJECTION_TEXT[result.reason],
        reason: result.reason,
        ...(watchCounted ? { watchCounted } : {}),
      });
    }
    return 'check' in result && result.check
      ? { success: true, check: result.check }
      : { success: true };
  } catch (error) {
    console.error('knights: vote failed', { itemId, error });
    return fail(500, { message: 'Your judgment could not be recorded. Try again in a moment.' });
  }
}

/**
 * Records a report of a rating image or a skill check. Refused at the daily cap or on an error, before the item is
 * skipped, so it can still be judged; every other outcome reads as a skip.
 */
async function reportRating(
  playerId: number,
  { kind, id }: { kind: 'queue' | 'hidden'; id: number },
  reason: BlockReason,
  note: string | null,
  now: Date
) {
  try {
    const before = kind === 'queue' ? await itemStages(db, [id]).catch(() => []) : [];
    const outcome = await recordRatingReport(
      db,
      { playerId, ref: { kind, id }, reason, note, now },
      await ratingReportSettings()
    );
    if (outcome.status === 'limited')
      return fail(409, { message: REPORT_LIMIT_TEXT, reportRefused: true });
    void announceMoves(db, before);
    return null;
  } catch (error) {
    console.error('knights: could not record a report', { playerId, kind, id, error });
    return fail(500, { message: REPORT_FAILED_TEXT, reportRefused: true });
  }
}

/** How many more images the player may report today; none when it cannot be read. */
async function reportsLeftFor(playerId: number, now: Date): Promise<number> {
  try {
    const { dailyCap } = await ratingReportSettings();
    return Math.max(0, dailyCap - (dailyCap > 0 ? await reportsToday(db, playerId, now) : 0));
  } catch (error) {
    console.error('knights: could not count the reports made today', { playerId, error });
    return 0;
  }
}

export const actions: Actions = {
  ...inquisitorActions,
  // Every kind of vote (rating, yes/no, hidden check) passes the Redis vote limits here, before any database work.
  vote: async (event) => {
    const arrivedAt = queueDeps.now().getTime();
    const userId = event.locals.user.id;
    if ((await requestStanding(db, event.locals)).muted) {
      refused('muted', null, userId);
      return mutedFailure();
    }
    if (!(await consented(userId))) {
      refused('no-consent', null, userId);
      return consentFailure();
    }
    const parsed = await readVote(event, arrivedAt);
    if ('failure' in parsed) {
      if (parsed.reason) refused(parsed.reason, null, userId);
      return parsed.failure;
    }
    const outcome = await voteGate.guard(userId, queueDeps.now(), () => recordVote(parsed, event), {
      moderator: event.locals.user.isModerator,
      recorded: wroteLedgerRow,
    });
    if (!('until' in outcome)) return outcome;
    refused(outcome.busy ? 'busy' : 'limited', parsed, userId);
    if (outcome.busy) return busyFailure();
    return limitedFailure({ until: outcome.until, windowSeconds: outcome.windowSeconds ?? null });
  },

  // Moves a player past an item without judging it: no vote, pay, accuracy or Watch credit, and it is not served to them
  // again. Every kind of item is handled and answered alike, so a skip does not show what the item was.
  skip: async ({ request, locals }) => {
    const skipRefused = (reason: string) =>
      metrics.voteRefused(reason, 'unknown', locals.user.id, null, 'skip');
    if ((await requestStanding(db, locals)).muted) {
      skipRefused('muted');
      return mutedFailure();
    }
    if (!(await consented(locals.user.id))) {
      skipRefused('no-consent');
      return consentFailure();
    }
    const form = await request.formData();
    const token = form.get('item');
    let ref: ReturnType<typeof openItem> = null;
    try {
      if (typeof token === 'string') ref = openItem(feedSecret(), locals.user.id, token);
    } catch (error) {
      console.error('knights: the feed cannot be served', { error });
    }
    if (!ref) {
      skipRefused('bad-token');
      return fail(400, { message: 'That one cannot be skipped.' });
    }
    // A note too long is refused before anything is recorded, whatever the item, so the reply still tells no kind apart.
    const reason = form.get('report');
    const note = reportNote(form.get('note'));
    const ratingReason = ref.kind !== 'yesno' && isBlockReason(reason) ? reason : null;
    if ((ratingReason || isReportReason(reason)) && note === false)
      return fail(400, { message: `Keep the note to ${REPORT_NOTE_MAX} characters or fewer.` });
    const now = queueDeps.now();
    if (ref.kind !== 'yesno' && ratingReason && form.get('settled') !== '1') {
      const refusal = await reportRating(
        locals.user.id,
        { kind: ref.kind, id: ref.id },
        ratingReason,
        note || null,
        now
      );
      if (refusal) return refusal;
    }
    await recordSkip(skipStore, locals.user.id, ref, now);
    // On a question the skip is the "Not sure" answer, counted per question, or a report when it carries a reason; the
    // reply stays the same for every kind and outcome. Dismissing a question other players settled posts the same skip
    // (`settled`), and is no answer at all.
    if (ref.kind === 'yesno' && form.get('settled') !== '1') {
      const answer = { playerId: locals.user.id, itemId: ref.id, now };
      if (isReportReason(reason))
        await reportYesNo(db, { ...answer, reason, note: note || null }, reportDeps);
      else await recordUnsure(db, answer);
    }
    return { success: true };
  },

  // The toast posts the keys it showed, so a check graded meanwhile stays unseen; a page without them dismisses all.
  dismissNotices: async ({ locals, request }) => {
    try {
      const posted = (await request.formData())
        .getAll('notice')
        .filter((key) => typeof key === 'string');
      const shown = posted.length > 0 ? parseNoticeKeys(posted) : undefined;
      await dismissHiddenNotices(db, locals.user.id, queueDeps.now(), shown);
    } catch (error) {
      console.error('knights: could not store the notice dismissal', { error });
      return fail(500, { message: DISMISS_FAILED, noticeFailed: true });
    }
  },

  dismissResetNotice: async ({ locals }) => {
    try {
      await dismissResetNotice(db, locals.user.id, queueDeps.now());
    } catch (error) {
      console.error('knights: could not store the reset notice dismissal', { error });
      return fail(500, {
        message: DISMISS_FAILED,
        resetNoticeFailed: true,
      });
    }
  },

  dismissGuide: async ({ locals }) => {
    const status = await requireMember(db, locals.user.id);
    if (!(await dismissGuide(seenStore, locals.user.id, status))) {
      return fail(500, { message: 'Could not dismiss the guide. Try again.', guideFailed: true });
    }
  },

  dismissWhatsNew: async ({ locals }) => {
    const status = await requireMember(db, locals.user.id);
    if (!(await dismissWhatsNew(seenStore, locals.user.id, status))) {
      return fail(500);
    }
  },

  dismissProgress: async ({ locals }) => {
    const status = await requireMember(db, locals.user.id);
    if (!(await dismissProgress(seenStore, locals.user.id, status))) {
      return fail(500, {
        message: DISMISS_FAILED,
        progressFailed: true,
      });
    }
  },

  apprentice: async ({ request, locals }) => {
    if ((await requestStanding(db, locals)).muted) return mutedFailure();
    if (!(await consented(locals.user.id))) return consentFailure();
    const form = await request.formData();
    const kind = form.get('kind');
    const referenceId = Number(form.get('referenceId'));
    const answer = form.get('answer');
    const version = form.get('version');
    if (
      (kind !== 'rating' && kind !== 'yesno') ||
      !Number.isInteger(referenceId) ||
      typeof answer !== 'string'
    ) {
      return fail(400, { message: 'Pick an answer.' });
    }

    const onCard = await standingOnCard(form, locals.user.id);
    const deps = {
      ...apprenticeDeps,
      skillCheckRate: (await hiddenSettings()).rate,
      modConfirmed: (await skillChecks()).enabled,
    };
    try {
      const result = await answerApprentice(
        db,
        {
          userId: locals.user.id,
          kind,
          referenceId,
          version: typeof version === 'string' ? version : null,
          answer,
        },
        deps
      );
      if (result.status === 'rejected') {
        return fail(409, { message: APPRENTICE_REJECTION_TEXT[result.reason] });
      }
      if (onCard) await dismissProgress(seenStore, locals.user.id, onCard);
      // Only whether the pick was right: the page plays a sound and shows no verdict.
      return { success: true, correct: result.correct, promoted: result.promoted };
    } catch (error) {
      console.error('knights: apprenticeship answer failed', { referenceId, error });
      return fail(500, { message: 'Your answer could not be recorded. Try again in a moment.' });
    }
  },

  continueCheckpoint: async ({ request, locals }) => {
    const onCard = await standingOnCard(await request.formData(), locals.user.id);
    try {
      await acknowledgeCheckpoint(db, locals.user.id, apprenticeDeps.now());
    } catch (error) {
      console.error('knights: could not move past the checkpoint', { error });
      return fail(500, { message: 'Could not continue. Try again.' });
    }
    if (onCard) await dismissProgress(seenStore, locals.user.id, onCard);
    return { success: true };
  },
};
