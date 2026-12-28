import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RemixReplayRequest } from '../../../../apps/storage-hook-runner/src/contract';
import {
  defineRemixApp,
  type RemixAnswer,
  type RemixAppSource,
  type RemixCtx,
  type RemixImage,
} from '~/shared/remix-apps/define';
import {
  checkRemixReplay,
  REMIX_RUN_LIMITS,
  remixImageAnswer,
  remixImageHandle,
  remixImageHandleOrdinal,
  RemixMissingReference,
  RemixReplayError,
  replayRemixApp,
  type RemixLogEntry,
} from '~/shared/remix-apps/replay';
import { DEFAULT_ENGINE } from '~/shared/constants/remix-apps.constants';

/**
 * The host's checks on every replay. Each case runs the same app twice: once at the limit, which
 * replays (the positive control), and once past it, which is refused.
 */

const source = { imageId: 7, url: 'https://image.example/source.png', width: 1200, height: 800 };
const take = (n: number): RemixImage => ({ url: `https://blobs.example/take-${n}.png` });
const takes = (count: number): RemixLogEntry => ({
  type: 'workflow',
  result: { workflowId: 'wf', images: Array.from({ length: count }, (_, i) => take(i)) },
});

const appOf = (run: (ctx: RemixCtx) => Promise<RemixImage[]>) =>
  defineRemixApp({
    slug: 'probe',
    name: 'Probe',
    icon: 'sparkles',
    version: 1,
    engine: DEFAULT_ENGINE,
    run,
  });

/** Runs one workflow on the source, then hands its images to `then`. */
const afterTakes = (
  count: number,
  then: (ctx: RemixCtx, images: RemixImage[]) => Promise<unknown>
) =>
  appOf(async (ctx) => {
    const { images } = await ctx.workflow({
      kind: 'image',
      prompt: 'takes',
      images: [ctx.source],
      aspectRatio: 'source',
      quantity: count === 4 ? 4 : 1,
    });
    await then(ctx, images);
    return images;
  });

const refused = (promise: Promise<unknown>) =>
  expect(promise).rejects.toBeInstanceOf(RemixReplayError);

describe('replay checks', () => {
  it(`refuses a run past ${REMIX_RUN_LIMITS.effects} effects, asks included`, async () => {
    const asker = appOf(async (ctx) => {
      for (let i = 0; i < 20; i++) await ctx.ask({ kind: 'text', prompt: 'More?', maxLength: 10 });
      return [];
    });
    const answers = (n: number): RemixLogEntry[] =>
      Array.from({ length: n }, () => ({ type: 'ask', answer: 'yes' }));
    await expect(
      replayRemixApp(asker, source, answers(REMIX_RUN_LIMITS.effects - 1))
    ).resolves.toMatchObject({
      status: 'effect',
      index: REMIX_RUN_LIMITS.effects - 1,
    });
    await refused(replayRemixApp(asker, source, answers(REMIX_RUN_LIMITS.effects)));
  });

  it(`refuses a text ask longer than ${REMIX_RUN_LIMITS.textMaxLength}`, async () => {
    const ask = (maxLength: number) =>
      replayRemixApp(
        appOf(async (ctx) => {
          await ctx.ask({ kind: 'text', prompt: 'Say', maxLength });
          return [];
        }),
        source,
        []
      );
    await expect(ask(REMIX_RUN_LIMITS.textMaxLength)).resolves.toMatchObject({ status: 'effect' });
    await refused(ask(REMIX_RUN_LIMITS.textMaxLength + 1));
  });

  it(`refuses a choice of more than ${REMIX_RUN_LIMITS.choiceOptions} options`, async () => {
    const ask = (count: number) =>
      replayRemixApp(
        appOf(async (ctx) => {
          const options = Array.from({ length: count }, (_, i) => ({
            value: `o${i}`,
            label: `O${i}`,
          }));
          await ctx.ask({ kind: 'choice', prompt: 'Which?', options });
          return [];
        }),
        source,
        []
      );
    await expect(ask(REMIX_RUN_LIMITS.choiceOptions)).resolves.toMatchObject({ status: 'effect' });
    await refused(ask(REMIX_RUN_LIMITS.choiceOptions + 1));
  });

  it(`refuses a pick of more than ${REMIX_RUN_LIMITS.pickImages} images`, async () => {
    // Every image is the run's own, so only the count can refuse it.
    const pick = (count: number) =>
      replayRemixApp(
        afterTakes(1, (ctx) =>
          ctx.ask({
            kind: 'pick',
            prompt: 'Pick',
            images: [take(0), take(1), take(2), take(3), take(4)].slice(0, count),
          })
        ),
        source,
        [takes(5)]
      );
    await expect(pick(REMIX_RUN_LIMITS.pickImages)).resolves.toMatchObject({ status: 'effect' });
    await refused(pick(REMIX_RUN_LIMITS.pickImages + 1));
  });

  it('refuses an effect the schema does not know, such as an extra field sent on to the viewer', async () => {
    const ask = (extra: object) =>
      replayRemixApp(
        appOf(async (ctx) => {
          await ctx.ask({ kind: 'text', prompt: 'Say', maxLength: 10, ...extra });
          return [];
        }),
        source,
        []
      );
    await expect(ask({ optional: true })).resolves.toMatchObject({ status: 'effect' });
    await refused(ask({ html: '<img src=x>' }));
  });

  it('refuses an image that is neither the source nor an output of this run', async () => {
    const foreign = { url: 'https://elsewhere.example/a.png' };
    const edit = (image: RemixImage) =>
      replayRemixApp(
        afterTakes(1, (ctx) => ctx.workflow({ kind: 'upscale', image, scale: 2 })),
        source,
        [takes(1)]
      );
    await expect(edit(take(0))).resolves.toMatchObject({ status: 'effect', index: 1 });
    await expect(edit(source)).resolves.toMatchObject({ status: 'effect', index: 1 });
    await refused(edit(foreign));
  });

  it('refuses outputs this run did not make, the source included', async () => {
    const returning = (outputs: (images: RemixImage[]) => RemixImage[]) =>
      replayRemixApp(
        appOf(async (ctx) => {
          const { images } = await ctx.workflow({
            kind: 'image',
            prompt: 'one',
            images: [ctx.source],
            aspectRatio: 'source',
            quantity: 1,
          });
          return outputs(images);
        }),
        source,
        [takes(1)]
      );
    await expect(returning((images) => images)).resolves.toEqual({
      status: 'done',
      outputs: [take(0)],
    });
    await refused(returning(() => [source]));
    // Only an image's known keys reach the client.
    await expect(
      returning((images) => images.map((image) => ({ ...image, onclick: 'x' })))
    ).resolves.toEqual({ status: 'done', outputs: [take(0)] });
  });

  it('stays refused when the app catches the refusal and goes on', async () => {
    const stubborn = appOf(async (ctx) => {
      try {
        await ctx.ask({
          kind: 'text',
          prompt: 'Say',
          maxLength: REMIX_RUN_LIMITS.textMaxLength + 1,
        });
      } catch {
        // swallowed: the replay must still refuse
      }
      return [];
    });
    await refused(replayRemixApp(stubborn, source, []));
  });

  it('stays suspended when the app catches the suspension and finishes', async () => {
    const stubborn = appOf(async (ctx) => {
      try {
        await ctx.workflow({ kind: 'upscale', image: ctx.source, scale: 2 });
      } catch {
        // swallowed: the replay must still stop here, never finish
      }
      return [];
    });
    await expect(replayRemixApp(stubborn, source, [])).resolves.toMatchObject({
      status: 'effect',
      index: 0,
    });
  });
});

describe('an image answer', () => {
  const ref = { url: 'https://image.example/jacket.png', width: 600, height: 900 };
  const references = new Map([[21, ref]]);
  const asks = (then: (ctx: RemixCtx, picked: RemixImage) => Promise<RemixImage[]>) =>
    appOf(async (ctx) => then(ctx, (await ctx.ask({ kind: 'image', prompt: 'Jacket' }))!));
  const log: RemixLogEntry[] = [{ type: 'ask', answer: 21 }];

  it('reaches a step as an input, never the run as an output', async () => {
    // POSITIVE CONTROL: the same reference is accepted as a step's input.
    const asInput = asks(async (ctx, picked) => {
      const { images } = await ctx.workflow({
        kind: 'image',
        prompt: 'Wear it',
        images: [ctx.source, picked],
        aspectRatio: 'source',
        quantity: 1,
      });
      return images;
    });
    expect(await replayRemixApp(asInput, source, log, references)).toMatchObject({
      status: 'effect',
      effect: { type: 'workflow', request: { images: [{ url: source.url }, ref] } },
    });
    await expect(
      replayRemixApp(
        asks(async (_, picked) => [picked]),
        source,
        log,
        references
      )
    ).rejects.toThrow('returned an image this run did not make');
  });

  it('is checked from a user app as from a team app, against the handle it was sent', () => {
    const handle = { url: 'remix-image:1', width: 600, height: 900 };
    const claimed = {
      effects: [
        { type: 'ask', spec: { kind: 'image', prompt: 'Jacket' } },
        {
          type: 'workflow',
          request: {
            kind: 'image',
            prompt: 'Wear it',
            images: [{ url: source.url }, handle],
            aspectRatio: 'source',
            quantity: 1,
          },
        },
      ],
    };
    const log: RemixLogEntry[] = [{ type: 'ask', answer: 21 }];
    const { outcome } = checkRemixReplay('probe', source, log, claimed, {
      references: new Map([[21, handle]]),
    });
    expect(outcome).toMatchObject({ status: 'effect', index: 1, effect: { type: 'workflow' } });
    // Not loaded: the host loads it and replays again.
    expect(() => checkRemixReplay('probe', source, log, claimed)).toThrow(RemixMissingReference);
    // A handle the answer did not name is no input of this run.
    expect(() =>
      checkRemixReplay('probe', source, log, claimed, {
        references: new Map([[21, { ...handle, url: 'remix-image:2' }]]),
      })
    ).toThrow('neither the source nor from this run');
  });
});

describe('remixImageAnswer', () => {
  // The runner's copy of the rule runs this table too (apps/storage-hook-runner remix.test.ts).
  const table = JSON.parse(
    readFileSync(join(__dirname, '__goldens__/image-answers.json'), 'utf8')
  ) as {
    source: RemixAppSource;
    references: { imageId: number; url: string; width: number; height: number }[];
    cases: { name: string; answer: RemixAnswer; expect: unknown }[];
  };
  const references = new Map(
    table.references.map(({ imageId, ...image }) => [imageId, image] as const)
  );

  it.each(table.cases)('maps $name as the shared table says', ({ answer, expect: expected }) => {
    expect(remixImageAnswer(answer, table.source, references)).toEqual(
      expected === 'missing' ? { missing: answer } : expected
    );
  });
});

describe('image limits', () => {
  const imageAsks = (n: number) =>
    appOf(async (ctx) => {
      const picked = [];
      for (let i = 0; i < n; i++) picked.push(await ctx.ask({ kind: 'image', prompt: 'One?' }));
      const { images } = await ctx.workflow({
        kind: 'image',
        prompt: 'p',
        images: [ctx.source],
        aspectRatio: 'source',
        quantity: 1,
      });
      return images;
    });
  const answered = (n: number): RemixLogEntry[] =>
    Array.from({ length: n }, () => ({ type: 'ask', answer: 0 }));

  it(`refuses an image ask past ${REMIX_RUN_LIMITS.imageAsks}, before its answer is loaded`, async () => {
    const at = REMIX_RUN_LIMITS.imageAsks;
    // POSITIVE CONTROL: at the limit it goes on to its workflow.
    await expect(replayRemixApp(imageAsks(at), source, answered(at))).resolves.toMatchObject({
      index: at,
      effect: { type: 'workflow' },
    });
    // An answer that would need a load (42), refused by its position, never raised as missing.
    const log = [...answered(at), { type: 'ask', answer: 42 } as const];
    await expect(replayRemixApp(imageAsks(at + 1), source, log)).rejects.toThrow(
      `more than ${at} images`
    );
  });

  it(`refuses a workflow with more than ${REMIX_RUN_LIMITS.workflowImages} images`, async () => {
    const withImages = (n: number) =>
      appOf(async (ctx) => {
        const { images } = await ctx.workflow({
          kind: 'image',
          prompt: 'p',
          images: Array.from({ length: n }, () => ctx.source),
          aspectRatio: 'source',
          quantity: 1,
        });
        return images;
      });
    const at = REMIX_RUN_LIMITS.workflowImages;
    await expect(replayRemixApp(withImages(at), source, [])).resolves.toMatchObject({
      effect: { type: 'workflow' },
    });
    await expect(replayRemixApp(withImages(at + 1), source, [])).rejects.toThrow(
      'a step the host does not run'
    );
  });

  it("names a handle exactly as the runner's contract accepts one", () => {
    const parses = (url: string) =>
      RemixReplayRequest.shape.input.safeParse({
        source,
        base: [],
        references: [{ imageId: 1, url, width: 1, height: 1 }],
      }).success;
    for (const n of [1, 4, 999]) {
      expect(remixImageHandleOrdinal(remixImageHandle(n))).toBe(n);
      expect(parses(remixImageHandle(n))).toBe(true);
    }
    for (const url of ['remix-image:0', 'remix-image:1000', 'remix-image:01', source.url]) {
      expect(remixImageHandleOrdinal(url)).toBeUndefined();
      expect(parses(url)).toBe(false);
    }
  });
});
