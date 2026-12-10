import * as z from 'zod';
import {
  REMIX_UPSCALE_SCALES,
  type RemixAnswer,
  type RemixApp,
  type RemixAppSource,
  type RemixAsk,
  type RemixCtx,
  type RemixImage,
  type RemixWorkflowRequest,
  type RemixWorkflowResult,
} from '~/shared/remix-apps/define';
import { REMIX_ASPECT_RATIOS, REMIX_STEP_MAX_REFERENCES } from '~/shared/remix-apps/row.schema';

export type RemixEffect =
  | { type: 'workflow'; request: RemixWorkflowRequest }
  | { type: 'ask'; spec: RemixAsk };

export type RemixLogEntry =
  | { type: 'workflow'; result: RemixWorkflowResult }
  | { type: 'ask'; answer: RemixAnswer };

export type RemixReplayOutcome =
  | { status: 'effect'; index: number; effect: RemixEffect }
  | { status: 'done'; outputs: RemixImage[] };

/**
 * The images `image` asks were answered with, by id, as the host loaded and checked them. A user
 * app's are handles (`remixImageHandle`), never the image's url: it can write any string it is
 * given into a prompt, which reaches the post's public metadata.
 */
export type RemixReferences = ReadonlyMap<number, RemixImage>;

const REMIX_IMAGE_HANDLE = /^remix-image:([1-9]\d{0,2})$/;

/** What a user app is given for the run's `n`th reference (1-based): the host swaps in the image at submit. */
export const remixImageHandle = (n: number) => `remix-image:${n}`;

/** The reference's 1-based order in the run, when `url` is a handle. */
export function remixImageHandleOrdinal(url: string): number | undefined {
  const match = REMIX_IMAGE_HANDLE.exec(url);
  return match ? Number(match[1]) : undefined;
}

/** `request` with `swap` applied to every image it names. */
export function mapRemixRequestImages(
  request: RemixWorkflowRequest,
  swap: (image: RemixImage) => RemixImage
): RemixWorkflowRequest {
  return request.kind === 'upscale'
    ? { ...request, image: swap(request.image) }
    : { ...request, images: request.images.map(swap) };
}

/** Replays an app over a run's log: in-process for a system app, the sandbox for a user app. */
export type RemixReplayer = (
  source: RemixAppSource,
  log: readonly RemixLogEntry[],
  references?: RemixReferences
) => Promise<RemixReplayOutcome>;

export class RemixReplayError extends Error {}

/** An `image` answer in the log whose image the host has not loaded yet: load it and replay. */
export class RemixMissingReference extends RemixReplayError {
  constructor(readonly imageId: number) {
    super(`image ${imageId} is not loaded`);
  }
}

/**
 * The `image` answer that stands for the source itself: what a quote or a dry run answers with,
 * as it has the same image count, so the same price. A viewer's answer is a real image id.
 */
export const REMIX_IMAGE_STAND_IN = 0;

/** What any app may ask of the host in one run, user apps included. */
export const REMIX_RUN_LIMITS = {
  effects: 16,
  textMaxLength: 500,
  choiceOptions: 12,
  pickImages: 4,
  /** As a team app's spec allows (`row.schema.ts`), counted before any answer is loaded. */
  imageAsks: 4,
  /** The input, then as many references as a team app's step takes. */
  workflowImages: 1 + REMIX_STEP_MAX_REFERENCES,
  /** The widest or tallest image the runner's log accepts. */
  imageDimension: 100_000,
  /** The longest text answer the runner's log accepts. */
  answerLength: 1000,
} as const;

/** An image size as a log the runner replays may carry it; any other is left out. */
export const remixLogSize = (n?: number | null) =>
  Number.isInteger(n) && n! > 0 && n! <= REMIX_RUN_LIMITS.imageDimension ? n! : undefined;

// Not strict: an app may pass `ctx.source` itself, which also carries its imageId.
const image = z.object({
  url: z.string().min(1),
  width: z.number().optional(),
  height: z.number().optional(),
});

const effectSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('workflow'),
    request: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('image'),
        prompt: z.string(),
        images: z.array(image).max(REMIX_RUN_LIMITS.workflowImages),
        aspectRatio: z.enum(['source', ...REMIX_ASPECT_RATIOS]),
        quantity: z.union([z.literal(1), z.literal(2), z.literal(4)]),
      }),
      z.strictObject({
        kind: z.literal('upscale'),
        image,
        scale: z.literal(REMIX_UPSCALE_SCALES),
      }),
    ]),
  }),
  z.strictObject({
    type: z.literal('ask'),
    spec: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('choice'),
        prompt: z.string(),
        options: z
          .array(
            z.strictObject({
              // The answer it becomes goes back in the log, which takes no longer one.
              value: z.string().max(REMIX_RUN_LIMITS.answerLength),
              label: z.string(),
            })
          )
          .min(1)
          .max(REMIX_RUN_LIMITS.choiceOptions),
        image: image.optional(),
      }),
      z.strictObject({
        kind: z.literal('pick'),
        prompt: z.string(),
        images: z.array(image).min(1).max(REMIX_RUN_LIMITS.pickImages),
      }),
      z.strictObject({
        kind: z.literal('text'),
        prompt: z.string(),
        maxLength: z.number().int().min(1).max(REMIX_RUN_LIMITS.textMaxLength),
        optional: z.boolean().optional(),
      }),
      z.strictObject({
        kind: z.literal('image'),
        prompt: z.string(),
        optional: z.boolean().optional(),
      }),
    ]),
  }),
]);

function imagesOf(effect: RemixEffect): RemixImage[] {
  if (effect.type === 'workflow')
    return effect.request.kind === 'image' ? effect.request.images : [effect.request.image];
  if (effect.spec.kind === 'pick') return effect.spec.images;
  return effect.spec.kind === 'choice' && effect.spec.image ? [effect.spec.image] : [];
}

/**
 * What an `image` answer stands for: `null` for a skip, the source for the stand-in, else the
 * loaded reference, or `missing` when the host has not loaded it yet. The runner keeps a copy of
 * this rule; both run the table in `__goldens__/image-answers.json`.
 */
export function remixImageAnswer(
  answer: RemixAnswer,
  source: RemixAppSource,
  references: RemixReferences | undefined
): RemixImage | null | { missing: number } {
  if (answer === '') return null;
  if (answer === REMIX_IMAGE_STAND_IN)
    return { url: source.url, width: source.width, height: source.height };
  return references?.get(answer as number) ?? { missing: answer as number };
}

class Suspend {
  constructor(readonly index: number, readonly effect: RemixEffect) {}
}

/**
 * The host's checks over one replay, effect by effect: each effect's shape and limits, that every
 * image it names is the source or an output of this run, and that it matches the log. Outside the
 * app, so a user app's runner result goes through the same checks.
 */
export function remixReplayChecks(
  slug: string,
  source: RemixAppSource,
  log: readonly RemixLogEntry[],
  references?: RemixReferences
) {
  let next = 0;
  let imageAsks = 0;
  const made = new Set<string>();
  // Inputs a step may name, never outputs the run may return.
  const referenced = new Set<string>();
  return {
    /** The recorded result for `effect`; throws `Suspend` at the first effect with none. */
    step(effect: RemixEffect) {
      const index = next++;
      if (index >= REMIX_RUN_LIMITS.effects)
        throw new RemixReplayError(`${slug} asked for more than ${REMIX_RUN_LIMITS.effects} steps`);
      const parsed = effectSchema.safeParse(effect);
      if (!parsed.success)
        throw new RemixReplayError(
          `${slug} asked for a step the host does not run, at step ${index}`
        );
      // The checked copy, so nothing after this reads an effect other than the one checked.
      effect = parsed.data;
      if (
        effect.type === 'ask' &&
        effect.spec.kind === 'image' &&
        ++imageAsks > REMIX_RUN_LIMITS.imageAsks
      )
        throw new RemixReplayError(
          `${slug} asked for more than ${REMIX_RUN_LIMITS.imageAsks} images, at step ${index}`
        );
      if (
        imagesOf(effect).some(
          ({ url }) => url !== source.url && !made.has(url) && !referenced.has(url)
        )
      )
        throw new RemixReplayError(
          `${slug} named an image that is neither the source nor from this run, at step ${index}`
        );
      const entry = log[index];
      if (!entry) throw new Suspend(index, effect);
      if (entry.type !== effect.type)
        throw new RemixReplayError(
          `${slug} asked for a ${effect.type} at step ${index}, but the run recorded a ${entry.type}`
        );
      if (entry.type === 'workflow') {
        for (const { url } of entry.result.images) made.add(url);
        return entry.result;
      }
      // Recorded answers live in workflow metadata, which its owner can patch.
      const { spec } = effect as { spec: RemixAsk };
      const refusal = remixAnswerRefusal(spec, entry.answer);
      if (refusal) throw new RemixReplayError(`step ${index} has an answer that does not fit`);
      if (spec.kind !== 'image') return entry.answer;
      const answered = remixImageAnswer(entry.answer, source, references);
      if (answered && 'missing' in answered) throw new RemixMissingReference(answered.missing);
      if (answered && entry.answer !== REMIX_IMAGE_STAND_IN) referenced.add(answered.url);
      return answered;
    },
    finish(outputs: RemixImage[]) {
      if (next < log.length)
        throw new RemixReplayError(
          `${slug} finished after ${next} steps, but the run recorded ${log.length}`
        );
      // Parsed, so only an image's known keys reach the client.
      const parsed = z.array(image).safeParse(outputs);
      if (!parsed.success || parsed.data.some(({ url }) => !made.has(url)))
        throw new RemixReplayError(`${slug} returned an image this run did not make`);
      return parsed.data;
    },
  };
}

/** What a sandboxed replay claims: the app's calls, and its outputs when `run` returned. */
export type RemixClaimedReplay = {
  effects: readonly unknown[];
  done?: { outputs: unknown };
};

/**
 * A sandboxed replay's claim, checked against the host's own log with the same checks an
 * in-process replay gets: the runner is the app's own interpreter, so nothing it says is taken
 * on trust. With `autoAnswer`, an ask past the log may carry the runner's answer: it must be the
 * one `autoAnswer` gives, and it is recorded; those answers come back beside the outcome.
 */
export function checkRemixReplay(
  slug: string,
  source: RemixAppSource,
  log: readonly RemixLogEntry[],
  claimed: RemixClaimedReplay,
  {
    autoAnswer,
    references,
  }: {
    /** The answer the runner must have given each ask past the log; none may be given without it. */
    autoAnswer?: (spec: RemixAsk) => RemixAnswer;
    /** As the runner was sent them. */
    references?: RemixReferences;
  } = {}
): { outcome: RemixReplayOutcome; answered: RemixAnswer[] } {
  const extended = [...log];
  const answered: RemixAnswer[] = [];
  const checks = remixReplayChecks(slug, source, extended, references);
  const { effects } = claimed;
  for (let index = 0; index < effects.length; index++) {
    const raw = effects[index];
    if (typeof raw !== 'object' || raw === null)
      throw new RemixReplayError(`${slug} reported a step that is not one, at step ${index}`);
    const { answer, ...effect } = raw as { answer?: unknown };
    if (answer !== undefined) {
      if (!autoAnswer || index < extended.length || (effect as { type?: unknown }).type !== 'ask')
        throw new RemixReplayError(`${slug} answered a step itself, at step ${index}`);
      extended.push({ type: 'ask', answer: answer as RemixAnswer });
      answered.push(answer as RemixAnswer);
    }
    try {
      checks.step(effect as RemixEffect);
      // Against the checked spec: the step parsed above, never the runner's raw copy.
      if (
        answer !== undefined &&
        answer !== autoAnswer!((effectSchema.parse(effect) as { spec: RemixAsk }).spec)
      )
        throw new RemixReplayError(
          `${slug} answered step ${index} with an answer the host would not`
        );
    } catch (error) {
      if (!(error instanceof Suspend)) throw error;
      // The first step past the log is where the run stops: it must be the last one claimed.
      if (index !== effects.length - 1 || claimed.done)
        throw new RemixReplayError(`${slug} went on past step ${index}, which has no result`);
      return { outcome: { status: 'effect', index, effect: error.effect }, answered };
    }
  }
  if (!claimed.done)
    throw new RemixReplayError(`${slug} stopped without asking for a step or finishing`);
  return {
    outcome: { status: 'done', outputs: checks.finish(claimed.done.outputs as RemixImage[]) },
    answered,
  };
}

/**
 * Re-runs the app from the start against the recorded results, and returns the first effect with
 * no result yet, or the outputs once `run` returns. Pure: the same app, source and log always give
 * the same outcome.
 */
export async function replayRemixApp(
  app: RemixApp,
  source: RemixAppSource,
  log: readonly RemixLogEntry[],
  references?: RemixReferences
): Promise<RemixReplayOutcome> {
  const checks = remixReplayChecks(app.slug, source, log, references);
  // The first stop is final: an app that catches it and goes on still stops there.
  let stop: Suspend | RemixReplayError | undefined;
  const step = (effect: RemixEffect) => {
    if (stop) throw stop;
    try {
      return checks.step(effect);
    } catch (error) {
      if (error instanceof Suspend || error instanceof RemixReplayError) stop = error;
      throw error;
    }
  };

  const ctx: RemixCtx = {
    source: Object.freeze({ ...source }),
    workflow: async (request) => step({ type: 'workflow', request }) as RemixWorkflowResult,
    ask: async (spec) => step({ type: 'ask', spec }) as never,
  };

  let outputs: RemixImage[] | undefined;
  try {
    outputs = await app.run(ctx);
  } catch (error) {
    if (!stop) throw error;
  }
  if (stop instanceof Suspend) return { status: 'effect', index: stop.index, effect: stop.effect };
  if (stop) throw stop;
  return { status: 'done', outputs: checks.finish(outputs as RemixImage[]) };
}

/** Why an answer does not fit its ask, or `undefined` when it does. */
export function remixAnswerRefusal(spec: RemixAsk, answer: RemixAnswer): string | undefined {
  switch (spec.kind) {
    case 'choice':
      return spec.options.some((o) => o.value === answer) ? undefined : 'Not one of the options';
    case 'pick':
      return Number.isInteger(answer) && +answer >= 0 && +answer < spec.images.length
        ? undefined
        : 'Not one of the images';
    case 'text':
      if (typeof answer !== 'string' || answer.length > spec.maxLength)
        return `Enter up to ${spec.maxLength} characters`;
      if (answer.trim()) return undefined;
      // A skip is '' exactly, so the app never sees blank text it has to trim.
      return spec.optional && answer === ''
        ? undefined
        : `Enter up to ${spec.maxLength} characters`;
    case 'image':
      if (answer === '') return spec.optional ? undefined : 'Pick an image';
      return Number.isInteger(answer) && +answer >= 0 ? undefined : 'Not an image';
  }
}
