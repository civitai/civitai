import type { Prisma } from '@prisma/client';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { constants } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { NsfwLevel } from '~/server/common/enums';
import { FLIPT_FEATURE_FLAGS, getFliptVariant, isFlipt } from '~/server/flipt/client';
import {
  DEFAULT_REVIEW_MODEL,
  estimateBuzzCost,
  getCompletionWithUsage,
  isCivitaiHostedModel,
} from '~/server/games/daily-challenge/generative-content';
import { logToAxiom } from '~/server/logging/client';
import { AI_MODELS, type AIModel, type SimpleMessage } from '~/server/services/ai/openrouter';
import {
  startingImageCheckPrompt,
  type StartingImageCheckReply,
} from '~/server/services/crucible-starting-image-prompt';
import {
  getStartingImages,
  isUsableStartingImage,
  pendingStartingImageCheckWhere,
  type StartingImage,
} from '~/server/services/crucible-starting-image-rules';
import {
  handBackUnreviewedFlags,
  isReviewQueueOn,
  notifyOwnerNoUsableStartingImages,
  notifyOwnersOfFlags,
  setEntryFlag,
  STARTING_IMAGE_REMOVAL_REASON,
  type StartingImageFlag,
} from '~/server/services/crucible-check-review';
import { crucibleEntryReviewReport, themeActions } from '~/server/services/crucible-theme-review';
import { MAX_UNSCORED_ATTEMPTS } from '~/server/services/crucible-theme-review-config';
import { removeCrucibleEntryForThemeReview } from '~/server/services/crucible.service';
import { createReport } from '~/server/services/report.service';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { storedSourceImageIds } from '~/server/utils/source-image-ids';
import type { CrucibleStartingImageMode } from '~/shared/constants/crucible.constants';
import { CrucibleStatus, ImageIngestionStatus, ReportReason } from '~/shared/utils/prisma/enums';
import { ReportEntity } from '~/shared/utils/report-helpers';

// Bounds a run to the job's 5-minute slot: one multi-image call per entry, CHECK_CONCURRENCY at a time.
const MAX_CHECKS_PER_RUN = 40;
const CHECK_CONCURRENCY = 4;
const CHECK_IMAGE_WIDTH = 512;

const NO_USABLE_REASON = 'No usable starting images.';

export type StartingImageVerdict =
  | { verdict: 'pass'; matchedImageId: number }
  | { verdict: 'fail'; matchedImageId?: undefined }
  | { verdict: 'unscored'; matchedImageId?: undefined };

/** An entry's verdict: one judge's, or `disputed` when an agreeing preset's judges cannot remove it. */
export type EntryVerdict =
  | StartingImageVerdict
  | { verdict: 'disputed'; matchedImageId?: undefined };

/**
 * `qualifies` with `matched` naming one of the starting images ("S1".."Sk", in `startingImageIds`
 * order) passes; `does_not_qualify` fails. Anything else is unscored, never a fail: a malformed
 * reply must not cost anyone their entry.
 */
export function startingImageVerdict(
  reply: StartingImageCheckReply | undefined,
  startingImageIds: number[]
): StartingImageVerdict {
  if (reply?.verdict === 'does_not_qualify') return { verdict: 'fail' };
  if (reply?.verdict !== 'qualifies' || typeof reply.matched !== 'string')
    return { verdict: 'unscored' };
  const position = /^s(\d+)$/i.exec(reply.matched.trim())?.[1];
  const matchedImageId = position ? startingImageIds[Number(position) - 1] : undefined;
  return matchedImageId ? { verdict: 'pass', matchedImageId } : { verdict: 'unscored' };
}

type CheckedCrucible = {
  id: number;
  userId: number;
  name: string;
  nsfwLevel: number;
  startingImageMode: CrucibleStartingImageMode;
};

/**
 * Running crucibles with a check. Like the theme review, it stops at the end: a removal after it
 * could race finalize, so an entry still unchecked then stays in.
 */
async function getCheckedCrucibles(): Promise<CheckedCrucible[]> {
  const now = new Date();
  const rows = await dbRead.crucible.findMany({
    where: {
      startingImageMode: { not: null },
      status: CrucibleStatus.Active,
      startAt: { lte: now },
      endAt: { gt: now },
    },
    select: { id: true, userId: true, name: true, nsfwLevel: true, startingImageMode: true },
  });
  return rows as CheckedCrucible[];
}

/** Undecided image entries judges can see, fewest tries first so a failing entry never crowds out the rest. */
const getPendingEntries = (crucibles: CheckedCrucible[]) =>
  dbRead.crucibleEntry.findMany({
    where: pendingStartingImageCheckWhere(crucibles),
    select: {
      id: true,
      crucibleId: true,
      userId: true,
      referenceAttempts: true,
      image: { select: { id: true, url: true, nsfwLevel: true, meta: true } },
    },
    orderBy: [{ referenceAttempts: 'asc' }, { id: 'asc' }],
    take: MAX_CHECKS_PER_RUN,
  });
type PendingEntry = Awaited<ReturnType<typeof getPendingEntries>>[number];

// An external judge sees a call only when every image in it is rated PG or PG-13; anything rated R or
// up, or unrated, goes to the self-hosted judge.
const EXTERNAL_JUDGE_LEVELS: number[] = [NsfwLevel.PG, NsfwLevel.PG13];

type JudgePreset = {
  /** Its verdict decides the entry. */
  decide: AIModel;
  /** Judges whose verdicts are only recorded, to compare against the deciding one. */
  record: AIModel[];
  /** One call per starting image instead of one with all of them. */
  perImage: boolean;
  /** The recording judges decide too: see `agreedVerdict`. */
  agree?: true;
};
/** Chosen by the `crucible-starting-images-judge` Flipt variant; anything else is `qwen`. */
export const STARTING_IMAGE_JUDGE_PRESETS: Record<string, JudgePreset> = {
  luna: { decide: AI_MODELS.GPT_5_6_LUNA, record: [], perImage: false },
  qwen: { decide: DEFAULT_REVIEW_MODEL, record: [], perImage: false },
  'qwen-per-image': { decide: DEFAULT_REVIEW_MODEL, record: [], perImage: true },
  'luna+qwen': { decide: AI_MODELS.GPT_5_6_LUNA, record: [DEFAULT_REVIEW_MODEL], perImage: false },
  'luna+qwen-agree': {
    decide: AI_MODELS.GPT_5_6_LUNA,
    record: [DEFAULT_REVIEW_MODEL],
    perImage: false,
    agree: true,
  },
};

/**
 * The verdict of judges who must agree: all pass is a pass, all fail a fail, a pass against a fail
 * `disputed`. One judge alone never fails an entry, so a lone judge's fail is `disputed` too. Any judge
 * unscored or erroring (`undefined`) leaves the entry unscored, to retry.
 */
export function agreedVerdict(
  decision: StartingImageVerdict,
  others: (StartingImageVerdict | undefined)[]
): EntryVerdict {
  const all = [decision, ...others];
  if (all.some((v) => !v || v.verdict === 'unscored')) return { verdict: 'unscored' };
  if (all.every((v) => v!.verdict === 'pass')) return decision;
  if (others.length && all.every((v) => v!.verdict === 'fail')) return decision;
  return { verdict: 'disputed' };
}

async function getJudgePreset() {
  const variant = await getFliptVariant(FLIPT_FEATURE_FLAGS.CRUCIBLE_STARTING_IMAGES_JUDGE).catch(
    () => null
  );
  return STARTING_IMAGE_JUDGE_PRESETS[variant ?? ''] ?? STARTING_IMAGE_JUDGE_PRESETS.qwen;
}

function buildMessages(entryUrl: string, startingImages: StartingImage[]): SimpleMessage[] {
  const edge = (url: string) => getEdgeUrl(url, { width: CHECK_IMAGE_WIDTH, name: 'image' });
  return [
    {
      role: 'user',
      content: [
        { type: 'text', text: startingImageCheckPrompt(startingImages.length) },
        { type: 'image_url', image_url: { url: edge(entryUrl) } },
        ...startingImages.map((image) => ({
          type: 'image_url' as const,
          image_url: { url: edge(image.url) },
        })),
      ],
    },
  ];
}

export type Judgement = {
  model: AIModel;
  verdict: StartingImageVerdict;
  reason: string;
  promptTokens: number;
  completionTokens: number;
  buzzCost: number;
};

async function judge(
  model: AIModel,
  entryUrl: string,
  startingImages: StartingImage[],
  perImage: boolean,
  complete: typeof getCompletionWithUsage
): Promise<Judgement> {
  const total = { promptTokens: 0, completionTokens: 0, buzzCost: 0 };
  const ask = async (images: StartingImage[]) => {
    const { content, usage } = await complete<StartingImageCheckReply>(
      model,
      buildMessages(entryUrl, images),
      2
    );
    total.promptTokens += usage.promptTokens;
    total.completionTokens += usage.completionTokens;
    total.buzzCost += estimateBuzzCost(model, usage);
    return {
      verdict: startingImageVerdict(
        content,
        images.map((image) => image.id)
      ),
      reason: typeof content.reason === 'string' ? content.reason.slice(0, 500) : '',
    };
  };
  let result: { verdict: StartingImageVerdict; reason: string };
  if (!perImage) {
    result = await ask(startingImages);
  } else {
    // Stops at the first image it edits; one unreadable answer keeps a miss from being a fail.
    result = { verdict: { verdict: 'fail' }, reason: '' };
    for (const image of startingImages) {
      const answer = await ask([image]);
      if (answer.verdict.verdict === 'pass') {
        result = answer;
        break;
      }
      if (answer.verdict.verdict === 'unscored' || result.verdict.verdict !== 'unscored')
        result = answer;
    }
  }
  return { model, ...result, ...total, buzzCost: Math.ceil(total.buzzCost) };
}

/** The preset's judges for a call carrying images rated `levels`. */
export function pickStartingImageJudges(preset: JudgePreset, levels: number[]) {
  const external = levels.every((level) => EXTERNAL_JUDGE_LEVELS.includes(level));
  const allowed = (model: AIModel) => isCivitaiHostedModel(model) || external;
  const decider = allowed(preset.decide) ? preset.decide : DEFAULT_REVIEW_MODEL;
  return {
    decider,
    recorders: preset.record.filter((model) => model !== decider && allowed(model)),
  };
}

export type StartingImageCheck = {
  decision: Judgement;
  recorded: (Judgement | { model: AIModel; error: string })[];
  /** The entry's verdict: the deciding judge's, or under an agreeing preset `agreedVerdict`'s. */
  verdict: EntryVerdict;
  /** Under an agreeing preset, whether a second judge was allowed to see the call. */
  agree?: 'both' | 'single-judge';
};

/** The preset's judges on one entry, as `pickStartingImageJudges` allows them. */
export async function checkEntry(
  entry: PendingEntry,
  startingImages: StartingImage[],
  complete: typeof getCompletionWithUsage = getCompletionWithUsage
): Promise<StartingImageCheck> {
  const preset = await getJudgePreset();
  const { decider, recorders } = pickStartingImageJudges(preset, [
    entry.image!.nsfwLevel,
    ...startingImages.map((image) => image.nsfwLevel),
  ]);
  const run = (model: AIModel) =>
    judge(model, entry.image!.url, startingImages, preset.perImage, complete);
  const [decision, ...recorded] = await Promise.allSettled([decider, ...recorders].map(run));
  if (decision.status === 'rejected') throw decision.reason;
  const check: StartingImageCheck = {
    decision: decision.value,
    recorded: recorded.map((r, i) =>
      r.status === 'fulfilled'
        ? r.value
        : {
            model: recorders[i],
            error: r.reason instanceof Error ? r.reason.message : String(r.reason),
          }
    ),
    verdict: decision.value.verdict,
  };
  if (preset.agree) {
    check.agree = recorders.length ? 'both' : 'single-judge';
    check.verdict = agreedVerdict(
      decision.value.verdict,
      check.recorded.map((judgement) => ('error' in judgement ? undefined : judgement.verdict))
    );
  }
  return check;
}

const reportHeading = (verdict: string, agree: StartingImageCheck['agree']) =>
  verdict === 'fail'
    ? "doesn't edit a starting image"
    : verdict !== 'disputed'
    ? 'could not check'
    : agree === 'single-judge'
    ? 'one judge failed it, and one judge alone cannot remove it'
    : 'judges disagree';

const reportEntry = (
  report: typeof createReport,
  entry: { id: number; imageId: number },
  crucible: { id: number; name: string },
  verdict: string,
  reason: string,
  agree?: StartingImageCheck['agree']
) =>
  report(
    crucibleEntryReviewReport({
      imageId: entry.imageId,
      entryId: entry.id,
      crucible,
      heading: `Crucible starting-image check: ${reportHeading(verdict, agree)}`,
      removeIf: 'it does not edit one of the starting images',
      detail: `Check: ${reason}`,
    })
  );

const reportNoUsableStartingImages = (report: typeof createReport, crucible: CheckedCrucible) =>
  report({
    type: ReportEntity.Crucible,
    id: crucible.id,
    userId: constants.system.user.id,
    isModerator: true,
    reason: ReportReason.AdminAttention,
    details: {
      reason: 'Crucible starting-image check: no usable starting images',
      comment: `None of crucible ${crucible.id}'s ("${crucible.name}") starting images can be used any more (re-rated, flagged or outside its levels), so its entries are passing unchecked. Replace them at /crucibles/${crucible.id}.`,
    },
  });

export type StartingImageReviewResult = Record<
  | EntryVerdict['verdict']
  | 'reported'
  | 'flagged'
  | 'removed'
  | 'retry'
  | 'errors'
  | 'waiting'
  | 'handedBack',
  number
> & { paused?: true };

/** A disputed entry is never removed: outside shadow it is flagged (to the owner's review queue when that is on, else to a moderator) and stays in meanwhile. */
export function startingImageActions(
  mode: CrucibleStartingImageMode,
  verdict: EntryVerdict['verdict'],
  attempt: number
) {
  if (verdict !== 'disputed') return themeActions(mode, verdict, attempt);
  return mode === 'shadow' ? (['accepted'] as const) : (['reported', 'accepted'] as const);
}

/** Each judge's verdict and reason, as the owner's review queue shows them (no model names). */
const flagJudges = (check: StartingImageCheck | undefined): StartingImageFlag['judges'] =>
  check
    ? [check.decision, ...check.recorded].flatMap((j) =>
        'error' in j
          ? []
          : [
              {
                verdict: j.verdict.verdict,
                reason: j.reason,
                matchedImageId: j.verdict.matchedImageId ?? null,
              },
            ]
      )
    : [];

/**
 * Writes a check's verdict. The detail is replaced except the review queue's flags (`flag`,
 * `themeFlag`), which are kept as they are: a flag may carry its review.
 */
export const writeVerdict = (
  entryId: number,
  data: { verdict: string; attempts: number; detail: Prisma.InputJsonObject }
) =>
  dbWrite.$executeRaw`
    UPDATE "CrucibleEntry"
    SET "referenceVerdict" = ${data.verdict},
      "referenceAttempts" = ${data.attempts},
      "referenceCheckedAt" = ${new Date()},
      "referenceDetail" = ${JSON.stringify(data.detail)}::jsonb || (
        SELECT COALESCE(jsonb_object_agg(k, v), '{}'::jsonb)
        FROM jsonb_each(COALESCE("referenceDetail", '{}'::jsonb)) AS kept(k, v)
        WHERE k IN ('flag', 'themeFlag')
      )
    WHERE id = ${entryId}
  `;

/** Each judge's verdict, matched starting image and reason, for a moderator weighing a dispute. */
function judgesSummary({ decision, recorded }: StartingImageCheck) {
  return [decision, ...recorded]
    .map((j) =>
      'error' in j
        ? `${j.model}: error (${j.error})`
        : `${j.model}: ${j.verdict.verdict}${
            j.verdict.matchedImageId ? ` (edits starting image ${j.verdict.matchedImageId})` : ''
          }: ${j.reason}`
    )
    .join(' | ');
}

/**
 * Checks each undecided entry of the crucibles with starting images once per run, then reports or
 * removes it by the crucible's mode. It never accepts: acceptance follows the verdict through the
 * accept sweep (`sweepAcceptedCrucibleEntries`). The verdict is written after its action, so an
 * action that throws leaves the entry for the next run.
 */
export async function runCrucibleStartingImageReview({
  check = checkEntry,
  remove = removeCrucibleEntryForThemeReview,
  report = createReport,
}: {
  check?: typeof checkEntry;
  remove?: typeof removeCrucibleEntryForThemeReview;
  report?: typeof createReport;
} = {}): Promise<StartingImageReviewResult> {
  const result: StartingImageReviewResult = {
    pass: 0,
    fail: 0,
    unscored: 0,
    disputed: 0,
    reported: 0,
    removed: 0,
    retry: 0,
    errors: 0,
    waiting: 0,
    flagged: 0,
    handedBack: 0,
  };
  // Before the job flag's pause return: turning the queue off must still hand its flags back.
  result.handedBack = await handBackUnreviewedFlags<StartingImageFlag>(
    'starting-image',
    (row, flag) =>
      reportEntry(
        report,
        { id: row.entryId, imageId: row.imageId },
        { id: row.crucibleId, name: row.crucibleName },
        flag.verdict,
        flag.judges.map((j) => `${j.verdict}: ${j.reason}`).join(' | ') ||
          'The check returned no answer.'
      )
  );
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.CRUCIBLE_STARTING_IMAGES_JOB)))
    return { ...result, paused: true };

  const crucibles = await getCheckedCrucibles();
  if (!crucibles.length) return result;
  const imagesByCrucible = await getStartingImages(crucibles.map((c) => c.id));
  const usable = new Map(
    crucibles.map((c) => [
      c.id,
      (imagesByCrucible.get(c.id) ?? []).filter((image) =>
        isUsableStartingImage(image, c.nsfwLevel)
      ),
    ])
  );
  // With none usable, an image still being scanned may yet become one: wait for it.
  const ready = crucibles.filter(
    (c) =>
      usable.get(c.id)!.length > 0 ||
      (imagesByCrucible.get(c.id) ?? []).every((i) => i.ingestion !== ImageIngestionStatus.Pending)
  );
  result.waiting = crucibles.length - ready.length;
  if (!ready.length) return result;
  const crucibleById = new Map(ready.map((c) => [c.id, c]));
  // Reported with the first entry passed for want of one, so each crucible is reported once.
  const unreported = new Set<number>();
  for (const crucible of ready) {
    if (usable.get(crucible.id)!.length) continue;
    const passed = await dbRead.crucibleEntry.count({
      where: {
        crucibleId: crucible.id,
        referenceDetail: { path: ['reason'], equals: NO_USABLE_REASON },
      },
    });
    if (!passed) unreported.add(crucible.id);
  }

  const queueOn = new Map(
    await Promise.all(ready.map(async (c) => [c.id, await isReviewQueueOn(c.id)] as const))
  );
  const flaggedCrucibles = new Map<number, { ownerId: number }>();

  const entries = await getPendingEntries(ready);
  const tasks = entries.map((entry) => async () => {
    const crucible = crucibleById.get(entry.crucibleId)!;
    const toQueue = !!queueOn.get(crucible.id);
    const flagCrucible = () => flaggedCrucibles.set(crucible.id, { ownerId: crucible.userId });
    const startingImages = usable.get(crucible.id)!;
    const attempt = entry.referenceAttempts + 1;
    const lineageImageIds = storedSourceImageIds(entry.image!.meta) ?? [];
    try {
      let verdict: EntryVerdict;
      let detail: Prisma.InputJsonObject;
      let reportReason: string | undefined;
      let agree: StartingImageCheck['agree'];
      let judges: StartingImageFlag['judges'] = [];
      if (!startingImages.length) {
        // Every starting image became unusable: the entrant cannot be held to them.
        verdict = { verdict: 'pass', matchedImageId: 0 };
        detail = { reason: NO_USABLE_REASON, lineageImageIds };
        if (unreported.delete(crucible.id)) {
          if (toQueue)
            notifyOwnerNoUsableStartingImages({ id: crucible.id, ownerId: crucible.userId });
          else await reportNoUsableStartingImages(report, crucible);
        }
      } else {
        const checked = await check(entry, startingImages).catch((error: unknown) => {
          logToAxiom({
            type: 'error',
            name: 'crucible-starting-image-check-failed',
            crucibleId: crucible.id,
            entryId: entry.id,
            message: error instanceof Error ? error.message : String(error),
          });
          return undefined;
        });
        const decision = checked?.decision;
        verdict = checked?.verdict ?? { verdict: 'unscored' };
        agree = checked?.agree;
        judges = flagJudges(checked);
        if (checked?.agree) reportReason = judgesSummary(checked);
        detail = {
          matchedImageId: verdict.matchedImageId ?? null,
          reason: decision?.reason || 'The check returned no answer.',
          model: decision?.model ?? null,
          ...(checked?.agree && {
            agree: checked.agree,
            deciderVerdict: decision!.verdict.verdict,
          }),
          promptTokens: decision?.promptTokens ?? null,
          completionTokens: decision?.completionTokens ?? null,
          buzzCost: decision?.buzzCost ?? null,
          // The other judges: only recorded, or under an agreeing preset deciding too.
          recorded: (checked?.recorded ?? []).map((judgement) =>
            'error' in judgement
              ? judgement
              : {
                  model: judgement.model,
                  verdict: judgement.verdict.verdict,
                  matchedImageId: judgement.verdict.matchedImageId ?? null,
                  reason: judgement.reason,
                  promptTokens: judgement.promptTokens,
                  completionTokens: judgement.completionTokens,
                  buzzCost: judgement.buzzCost,
                }
          ),
          startingImageIds: startingImages.map((image) => image.id),
          lineageImageIds,
        };
      }

      const actions = startingImageActions(crucible.startingImageMode, verdict.verdict, attempt);
      for (const action of actions) {
        if (action === 'removed')
          await remove({
            entryId: entry.id,
            reasonText: STARTING_IMAGE_REMOVAL_REASON,
          });
        else if (action === 'reported' && toQueue) {
          // Written with the verdict below, to the owner's review queue instead of a report.
          const flag: StartingImageFlag = {
            verdict: verdict.verdict,
            mode: crucible.startingImageMode,
            at: new Date().toISOString(),
            judges,
          };
          detail = { ...detail, flag };
          result.flagged++;
          flagCrucible();
          continue;
        } else if (action === 'reported')
          await reportEntry(
            report,
            { id: entry.id, imageId: entry.image!.id },
            crucible,
            verdict.verdict,
            reportReason ?? String(detail.reason),
            agree
          );
        if (action !== 'accepted') result[action]++;
      }
      // Matches no row once a removal has deleted it.
      await writeVerdict(entry.id, { verdict: verdict.verdict, attempts: attempt, detail });
      result[verdict.verdict]++;
      logToAxiom({
        type: 'info',
        name: 'crucible-starting-image-verdict',
        crucibleId: crucible.id,
        entryId: entry.id,
        payload: { mode: crucible.startingImageMode, verdict: verdict.verdict, actions, ...detail },
      });
    } catch (error) {
      result.errors++;
      const message = error instanceof Error ? error.message : String(error);
      // Counted as a try, so an entry whose action keeps failing sorts behind the rest and stops.
      await dbWrite.crucibleEntry
        .updateMany({ where: { id: entry.id }, data: { referenceAttempts: attempt } })
        .catch(() => undefined);
      // Out of tries with no verdict, the entry is never checked or accepted again: hand it to the
      // owner's review queue, or a moderator.
      if (attempt >= MAX_UNSCORED_ATTEMPTS)
        await Promise.resolve()
          .then(async () => {
            if (!toQueue)
              return reportEntry(
                report,
                { id: entry.id, imageId: entry.image!.id },
                crucible,
                'unscored',
                message
              );
            await setEntryFlag(entry.id, 'starting-image', {
              verdict: 'unscored',
              mode: crucible.startingImageMode,
              at: new Date().toISOString(),
              judges: [],
            });
            result.flagged++;
            flagCrucible();
          })
          .catch(() => undefined);
      logToAxiom({
        type: 'error',
        name: 'crucible-starting-image-entry-failed',
        crucibleId: crucible.id,
        entryId: entry.id,
        message,
      });
    }
  });
  await limitConcurrency(tasks, CHECK_CONCURRENCY);
  notifyOwnersOfFlags(flaggedCrucibles);
  return result;
}
