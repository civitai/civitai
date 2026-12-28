import { useState, type ReactNode } from 'react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork, scriptedError } from '../../../../test/scriptedTrpcNetwork';
import { EarlyAccessAlert } from '~/components/Model/EarlyAccessAlert/EarlyAccessAlert';
import { ModelVersionWrittenReviews } from '~/components/Model/ModelVersions/ModelVersionWrittenReviews';
import { trpc } from '~/utils/trpc';

/**
 * The model page's two viewer reads — the viewer's reviews of the model and their engagement with
 * its versions — come from one `model.getViewerState` request, which fills the two reads' own
 * cache keys. Measured through two real readers of those keys, mounted as the version panel mounts
 * them: `EarlyAccessAlert` (reads `user.getEngagedModelVersions({ id })`, and shows "Remove me"
 * when the version is in the viewer's Notify list) and `ModelVersionWrittenReviews` (reads
 * `resourceReview.getUserResourceReview({ modelId })` without fetching, and asks for the review
 * list on a version with no rating counts only when the viewer reviewed it).
 */

const MODEL_ID = 4201;
const VERSION_ID = 9301;
const OTHER_VERSION_ID = 9302;
const REVIEWS = [
  {
    id: 7701,
    modelId: MODEL_ID,
    modelVersionId: VERSION_ID,
    recommended: true,
    details: null,
    createdAt: new Date('2026-01-02T00:00:00Z'),
    exclude: false,
  },
];
const ENGAGED = { Notify: [VERSION_ID], Downloaded: [OTHER_VERSION_ID] };
const FLAGS = { earlyAccessModel: true, modelPageReviews: true, canWrite: true };
const DEADLINE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
const REMOVE_ME = 'Remove me from this notification.';

type Answers = Record<string, (input: unknown) => unknown>;

function mount(
  answers: Answers,
  { muted = false, seed }: { muted?: boolean; seed?: boolean } = {}
) {
  const sent: { path: string; input: unknown }[] = [];
  const answer = (path: string, input: unknown) => {
    sent.push({ path, input });
    return answers[path]?.(input);
  };
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      {seed ? (
        <Seeded>
          <Readers />
        </Seeded>
      ) : (
        <Readers />
      )}
    </ScriptedTrpcNetwork>,
    { user: { id: 5, muted }, flags: FLAGS }
  );
  return (path: string) => sent.filter((s) => s.path === path).map((s) => s.input);
}

function Readers() {
  return (
    <>
      <EarlyAccessAlert
        modelId={MODEL_ID}
        versionId={VERSION_ID}
        modelType="LORA"
        deadline={DEADLINE}
      />
      <ModelVersionWrittenReviews
        modelId={MODEL_ID}
        modelVersionId={VERSION_ID}
        versionRatingCount={0}
      />
    </>
  );
}

/** Both keys already hold the reads' answers before the readers mount (a server prefetch). */
function Seeded({ children }: { children: ReactNode }) {
  const utils = trpc.useUtils();
  useState(() => {
    utils.resourceReview.getUserResourceReview.setData({ modelId: MODEL_ID }, REVIEWS as never);
    utils.user.getEngagedModelVersions.setData({ id: MODEL_ID }, ENGAGED as never);
    return true;
  });
  return <>{children}</>;
}

const STATE_ANSWERS: Answers = {
  'model.getViewerState': () => ({
    resourceReviews: { status: 'ok', data: REVIEWS },
    engagedModelVersions: { status: 'ok', data: ENGAGED },
  }),
  'resourceReview.getPaged': () => ({ items: [], totalItems: 0, currentPage: 1, pageSize: 4 }),
};

const settle = () => new Promise((r) => setTimeout(r, 300));

describe('the model viewer state', () => {
  test('one model.getViewerState request fills both readers; neither read is sent', async () => {
    const calls = mount(STATE_ANSWERS);

    await expect.element(page.getByText(REMOVE_ME)).toBeInTheDocument();
    // The written-reviews row saw the viewer's review of this version, so it asks for the list.
    await expect.poll(() => calls('resourceReview.getPaged').length).toBe(1);
    await settle();
    expect(calls('model.getViewerState')).toEqual([{ modelId: MODEL_ID }]);
    expect(calls('user.getEngagedModelVersions')).toEqual([]);
    expect(calls('resourceReview.getUserResourceReview')).toEqual([]);
  });

  test('if model.getViewerState fails, the engagement reader sends its own read, as before', async () => {
    const calls = mount({
      ...STATE_ANSWERS,
      'model.getViewerState': () => scriptedError('INTERNAL_SERVER_ERROR'),
      'user.getEngagedModelVersions': () => ENGAGED,
      'resourceReview.getUserResourceReview': () => REVIEWS,
    });

    await expect.element(page.getByText(REMOVE_ME)).toBeInTheDocument();
    await expect.poll(() => calls('user.getEngagedModelVersions')).toEqual([{ id: MODEL_ID }]);
    expect(calls('model.getViewerState')).toEqual([{ modelId: MODEL_ID }]);
    // `ModelVersionWrittenReviews` never fetches the viewer's reviews itself (the version panel's
    // read does), so with only these readers mounted the review row stays closed.
    expect(calls('resourceReview.getUserResourceReview')).toEqual([]);
  });

  test('one half failed: only that read is sent on its own; the other is seeded', async () => {
    const calls = mount({
      ...STATE_ANSWERS,
      'model.getViewerState': () => ({
        resourceReviews: { status: 'ok', data: REVIEWS },
        engagedModelVersions: { status: 'error', code: 'INTERNAL_SERVER_ERROR' },
      }),
      'user.getEngagedModelVersions': () => ENGAGED,
    });

    await expect.element(page.getByText(REMOVE_ME)).toBeInTheDocument();
    // The answered half was seeded: the written-reviews row saw the viewer's review.
    await expect.poll(() => calls('resourceReview.getPaged').length).toBe(1);
    await settle();
    expect(calls('model.getViewerState')).toEqual([{ modelId: MODEL_ID }]);
    expect(calls('user.getEngagedModelVersions')).toEqual([{ id: MODEL_ID }]);
    expect(calls('resourceReview.getUserResourceReview')).toEqual([]);
  });

  test('one half failed with a code that would repeat (FORBIDDEN): it is not re-sent', async () => {
    const calls = mount({
      ...STATE_ANSWERS,
      'model.getViewerState': () => ({
        resourceReviews: { status: 'ok', data: REVIEWS },
        engagedModelVersions: { status: 'error', code: 'FORBIDDEN' },
      }),
      'user.getEngagedModelVersions': () => ENGAGED,
    });

    await expect.poll(() => calls('resourceReview.getPaged').length).toBe(1);
    await settle();
    expect(calls('user.getEngagedModelVersions')).toEqual([]);
    expect(page.getByText(REMOVE_ME).query()).toBeNull();
  });

  test('model.getViewerState refused as UNAUTHORIZED: neither read is sent, once', async () => {
    const calls = mount({
      ...STATE_ANSWERS,
      'model.getViewerState': () => scriptedError('UNAUTHORIZED'),
      'user.getEngagedModelVersions': () => ENGAGED,
      'resourceReview.getUserResourceReview': () => REVIEWS,
    });

    await expect.poll(() => calls('model.getViewerState').length).toBe(1);
    await settle();
    expect(calls('model.getViewerState')).toEqual([{ modelId: MODEL_ID }]);
    expect(calls('user.getEngagedModelVersions')).toEqual([]);
    expect(calls('resourceReview.getUserResourceReview')).toEqual([]);
    expect(page.getByText(REMOVE_ME).query()).toBeNull();
  });

  test('both keys already filled (a server prefetch): nothing is sent', async () => {
    const calls = mount(STATE_ANSWERS, { seed: true });

    await expect.element(page.getByText(REMOVE_ME)).toBeInTheDocument();
    await expect.poll(() => calls('resourceReview.getPaged').length).toBe(1);
    await settle();
    expect(calls('model.getViewerState')).toEqual([]);
    expect(calls('user.getEngagedModelVersions')).toEqual([]);
  });

  test('a muted viewer (no review read): the engagement read is sent alone, as before', async () => {
    const calls = mount(
      { ...STATE_ANSWERS, 'user.getEngagedModelVersions': () => ENGAGED },
      { muted: true }
    );

    await expect.element(page.getByText(REMOVE_ME)).toBeInTheDocument();
    await settle();
    expect(calls('user.getEngagedModelVersions')).toEqual([{ id: MODEL_ID }]);
    expect(calls('model.getViewerState')).toEqual([]);
  });
});
