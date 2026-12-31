import { beforeEach, describe, expect, it, vi } from 'vitest';

const escalateExpired = vi.hoisted(() => vi.fn());
const applyPendingResolutions = vi.hoisted(() => vi.fn());
const closeModeratorRuledItems = vi.hoisted(() => vi.fn());
const closeUnservableItems = vi.hoisted(() => vi.fn());
const settleFinalItems = vi.hoisted(() => vi.fn());
const expireSmites = vi.hoisted(() => vi.fn());
const settleHiddenChecks = vi.hoisted(() => vi.fn());
const resetPendingPlayers = vi.hoisted(() => vi.fn());
const retryPendingConversions = vi.hoisted(() => vi.fn());
const runLabelPass = vi.hoisted(() => vi.fn());
const retryPendingPurchases = vi.hoisted(() => vi.fn());
const closeStrandedYesNo = vi.hoisted(() => vi.fn());
const sweepMissingReviews = vi.hoisted(() => vi.fn());
const closeIneligibleReviews = vi.hoisted(() => vi.fn());
const expireBeyondCap = vi.hoisted(() => vi.fn());
const inquisitorOn = vi.hoisted(() => ({ value: true }));
const runTagReview = vi.hoisted(() => vi.fn());
const writeBackTagReviews = vi.hoisted(() => vi.fn());
const fileOpenImagePulls = vi.hoisted(() => vi.fn());
const advanceReportCases = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/db', () => ({ db: {} }));
const logToAxiom = vi.hoisted(() => vi.fn());
const buzzConfigured = vi.hoisted(() => vi.fn());
const conversionEnabled = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/axiom', () => ({ logToAxiom }));
vi.mock('$lib/server/conversion/runtime', () => ({
  getBuzzPort: () => ({}),
  buzzConfigured,
  conversionEnabled,
}));
vi.mock('$lib/server/conversion/convert', () => ({ retryPendingConversions }));
vi.mock('$lib/server/conversion/label-pass', () => ({ runLabelPass }));
vi.mock('$lib/server/shop/purchase', () => ({ retryPendingPurchases }));
vi.mock('$lib/server/shop/main-app', () => ({ getMainAppPort: () => ({}) }));
vi.mock('$lib/server/yesno/sweep', () => ({ closeStrandedYesNo }));
vi.mock('$lib/server/yesno/report', () => ({ fileOpenImagePulls }));
vi.mock('$lib/server/yesno/report-cases', () => ({ advanceReportCases }));
vi.mock('$lib/server/yesno/image-report', () => ({ reportImageToMainApp: vi.fn() }));
vi.mock('$lib/server/inquisitor/review.service', () => ({
  sweepMissingReviews,
  closeIneligibleReviews,
  expireBeyondCap,
}));
vi.mock('$lib/server/skill-check/runtime', () => ({
  skillChecks: async () => ({ enabled: true, poolCap: 500, serveJudged: false, maxOpen: 5000 }),
}));
vi.mock('$lib/server/yesno/tag-review', () => ({ runTagReview }));
vi.mock('$lib/server/yesno/tag-writeback', () => ({ writeBackTagReviews }));
vi.mock('$lib/server/yesno/runtime', () => ({
  yesNoConfig: () => ({ maxAgeDays: 14, tagReview: false }),
  tagReviewPort: () => ({}),
}));
vi.mock('$lib/server/jobs-auth', () => ({ isJobRequest: () => true }));
vi.mock('$lib/server/queue/runtime', () => ({
  queueDeps: { mirrorXp: undefined, inquisitorQueue: () => inquisitorOn.value },
}));
vi.mock('$lib/server/progression/progression', () => ({ settleFinalItems }));
const resetDeps = vi.hoisted(() => ({} as { acolyteSmites?: () => boolean }));
vi.mock('$lib/server/smites/runtime', () => ({ resetDeps }));
vi.mock('$lib/server/hidden/runtime', () => ({ hiddenSettings: () => ({}) }));
vi.mock('$lib/server/hidden/settle', () => ({ settleHiddenChecks }));
vi.mock('$lib/server/smites/smites.service', () => ({ expireSmites, resetPendingPlayers }));
vi.mock('$lib/server/queue/queue.service', () => ({
  escalateExpired,
  applyPendingResolutions,
  closeModeratorRuledItems,
  closeUnservableItems,
}));
const tickItemFailures = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/metrics', () => ({ metrics: { tickItemFailures } }));

const { POST } = await import('./+server');

const run = () =>
  POST({
    request: new Request('http://knights.test/api/jobs/tick', { method: 'POST' }),
  } as never);

beforeEach(() => {
  fileOpenImagePulls.mockReset();
  fileOpenImagePulls.mockResolvedValue({ filed: 0, failed: 0 });
  advanceReportCases.mockReset();
  advanceReportCases.mockResolvedValue({ advanced: 0, failed: 0 });
  escalateExpired.mockReset();
  applyPendingResolutions.mockReset();
  closeModeratorRuledItems.mockReset();
  closeModeratorRuledItems.mockResolvedValue({ closed: 0, failed: 0 });
  closeUnservableItems.mockReset();
  closeUnservableItems.mockResolvedValue({
    unservable: 0,
    publishesAfterExpiry: 0,
    unpublishedDrafts: 0,
    imageUnservable: 0,
  });
  settleFinalItems.mockReset();
  settleFinalItems.mockResolvedValue({ items: 0, votes: 0, failed: 0 });
  settleHiddenChecks.mockReset();
  settleHiddenChecks.mockResolvedValue({ graded: 0, failed: 0, resets: 0 });
  expireSmites.mockReset();
  expireSmites.mockResolvedValue(0);
  resetPendingPlayers.mockReset();
  resetPendingPlayers.mockResolvedValue({ due: 0, failed: 0 });
  logToAxiom.mockReset();
  buzzConfigured.mockReset();
  buzzConfigured.mockReturnValue(true);
  conversionEnabled.mockReset();
  conversionEnabled.mockReturnValue(true);
  retryPendingConversions.mockReset();
  retryPendingConversions.mockResolvedValue({ retried: 0, paid: 0, failed: 0 });
  retryPendingPurchases.mockReset();
  retryPendingPurchases.mockResolvedValue({ retried: 0, granted: 0, failed: 0 });
  closeStrandedYesNo.mockReset();
  closeStrandedYesNo.mockResolvedValue({ unplayable: 0, stale: 0, failed: 0 });
  runTagReview.mockReset();
  runTagReview.mockResolvedValue({ created: 0, ruled: 0, ended: 0, failed: 0 });
  writeBackTagReviews.mockReset();
  writeBackTagReviews.mockResolvedValue({
    applied: 0,
    skipped: 0,
    waiting: 0,
    failed: 0,
    exhausted: 0,
  });
  runLabelPass.mockReset();
  runLabelPass.mockResolvedValue({ done: true, labelsWritten: 0, labelFailures: 0 });
  sweepMissingReviews.mockReset();
  sweepMissingReviews.mockResolvedValue(0);
  closeIneligibleReviews.mockReset();
  closeIneligibleReviews.mockResolvedValue(0);
  expireBeyondCap.mockReset();
  expireBeyondCap.mockResolvedValue(0);
  tickItemFailures.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('POST /api/jobs/tick', () => {
  it('files the main-app report of image pulls that could not be filed, counting failures for the next tick', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0, toInquisitor: 0, extended: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    fileOpenImagePulls.mockResolvedValue({ filed: 2, failed: 1 });
    const response = await run();

    expect(response.status).toBe(200);
    expect(fileOpenImagePulls).toHaveBeenCalledTimes(1);
    expect((await response.json()).imagePullsFiled).toBe(2);
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'knights-tick-item-failures', details: { yesno: 1 } })
    );
  });

  it('reports both steps when both succeed', async () => {
    escalateExpired.mockResolvedValue({ escalated: 2, toInquisitor: 1, extended: 3 });
    applyPendingResolutions.mockResolvedValue({ applied: 1 });
    sweepMissingReviews.mockResolvedValue(2);
    closeIneligibleReviews.mockResolvedValue(3);
    expireBeyondCap.mockResolvedValue(4);

    const response = await run();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      escalated: 2,
      toInquisitor: 1,
      extended: 3,
      applied: 1,
      moderatorRuled: 0,
      unservable: 0,
      publishesAfterExpiry: 0,
      unpublishedDrafts: 0,
      imageUnservable: 0,
      settledVotes: 0,
      hiddenChecksGraded: 0,
      yesNoClosed: 0,
      imagePullsFiled: 0,
      reportCasesAdvanced: 0,
      tagReviewCreated: 0,
      tagReviewRuled: 0,
      tagReviewWrittenBack: 0,
      tagReviewWaiting: 0,
      expiredSmites: 0,
      resets: 0,
      conversionsRetried: 0,
      purchasesRetried: 0,
      reviewsOpened: 2,
      reviewsClosed: 3,
      reviewsExpired: 4,
      labels: { done: true, labelsWritten: 0, labelFailures: 0 },
    });
  });

  it('runs no review sweep while the inquisitor queue is switched off', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    inquisitorOn.value = false;
    try {
      expect(await (await run()).json()).toMatchObject({
        reviewsOpened: 0,
        reviewsClosed: 0,
        reviewsExpired: 0,
      });
      expect(sweepMissingReviews).not.toHaveBeenCalled();
      expect(closeIneligibleReviews).not.toHaveBeenCalled();
    } finally {
      inquisitorOn.value = true;
    }
  });

  it('fails the tick when the inquisitor review sweep throws', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    sweepMissingReviews.mockRejectedValue(new Error('db down'));
    expect((await run()).status).toBe(500);
  });

  it('closes items a moderator ruled before paying out, reports them, and counts one that failed', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    closeModeratorRuledItems.mockResolvedValue({ closed: 3, failed: 1 });

    const response = await run();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ moderatorRuled: 3 });
    expect(tickItemFailures).toHaveBeenCalledWith('moderator_ruled', 1);
    expect(closeModeratorRuledItems.mock.invocationCallOrder[0]).toBeLessThan(
      settleFinalItems.mock.invocationCallOrder[0]
    );
  });

  it('advances report cases before the moderator-ruled sweep and the filing, and counts one that failed', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    advanceReportCases.mockResolvedValue({ advanced: 2, failed: 1 });

    const response = await run();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reportCasesAdvanced: 2 });
    expect(tickItemFailures).toHaveBeenCalledWith('yesno', 1);
    const order = advanceReportCases.mock.invocationCallOrder[0];
    expect(order).toBeLessThan(closeModeratorRuledItems.mock.invocationCallOrder[0]);
    expect(order).toBeLessThan(fileOpenImagePulls.mock.invocationCallOrder[0]);
  });

  it('closes items that can never be served before paying out, and reports each kind', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    closeUnservableItems.mockResolvedValue({
      unservable: 7,
      publishesAfterExpiry: 3,
      unpublishedDrafts: 5,
      imageUnservable: 2,
    });

    const response = await run();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      unservable: 7,
      publishesAfterExpiry: 3,
      unpublishedDrafts: 5,
      imageUnservable: 2,
    });
    expect(closeUnservableItems.mock.invocationCallOrder[0]).toBeLessThan(
      settleFinalItems.mock.invocationCallOrder[0]
    );
    // A level a moderator locked is closed against that level first, never set aside as unservable.
    expect(closeModeratorRuledItems.mock.invocationCallOrder[0]).toBeLessThan(
      closeUnservableItems.mock.invocationCallOrder[0]
    );
  });

  it('hands the open items the unservable sweep closes to the same live-update list as the other moves', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });

    expect((await run()).status).toBe(200);

    const collect = escalateExpired.mock.calls[0][1].moved;
    expect(typeof collect).toBe('function');
    expect(closeUnservableItems.mock.calls[0][1].moved).toBe(collect);
    expect(closeModeratorRuledItems.mock.calls[0][1].moved).toBe(collect);
  });

  it('reports how many unvoted items the escalation closed as expired', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0, toInquisitor: 0, extended: 1, expired: 4 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });

    const response = await run();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ expired: 4, extended: 1 });
  });

  it('writes labels and retries unconfirmed conversions even when an earlier step failed', async () => {
    escalateExpired.mockRejectedValue(new Error('db down'));
    applyPendingResolutions.mockResolvedValue({ applied: 0 });

    const response = await run();

    expect(retryPendingConversions).toHaveBeenCalled();
    expect(runLabelPass).toHaveBeenCalled();
    expect(response.status).toBe(500);
  });

  it('bounds the conversion retries by count and time', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });

    await run();

    expect(retryPendingConversions).toHaveBeenCalledWith(
      {},
      {},
      expect.objectContaining({ limit: expect.any(Number), budgetMs: expect.any(Number) })
    );
  });

  it('skips the conversion retries without a warning while conversion is switched off, and still writes labels', async () => {
    conversionEnabled.mockReturnValue(false);
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });

    const response = await run();

    expect(response.status).toBe(200);
    expect(retryPendingConversions).not.toHaveBeenCalled();
    expect(logToAxiom).not.toHaveBeenCalled();
    expect(runLabelPass).toHaveBeenCalled();
  });

  it('skips the conversion retries with a warning when Buzz is not configured, and still answers 200', async () => {
    buzzConfigured.mockReturnValue(false);
    escalateExpired.mockResolvedValue({ escalated: 1 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });

    const response = await run();

    expect(response.status).toBe(200);
    expect(retryPendingConversions).not.toHaveBeenCalled();
    expect(runLabelPass).toHaveBeenCalled();
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', name: 'knights-conversion-retries-skipped' })
    );
  });

  it('answers 500 when the label pass fails', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    runLabelPass.mockRejectedValue(new Error('label store down'));

    expect((await run()).status).toBe(500);
  });

  it('still writes back settled ratings when the escalation fails, then answers 500', async () => {
    escalateExpired.mockRejectedValue(new Error('db down'));
    applyPendingResolutions.mockResolvedValue({ applied: 1 });

    const response = await run();

    expect(applyPendingResolutions).toHaveBeenCalled();
    expect(response.status).toBe(500);
  });

  it('still escalates when the write-back fails, then answers 500', async () => {
    escalateExpired.mockResolvedValue({ escalated: 2 });
    applyPendingResolutions.mockRejectedValue(new Error('main app down'));

    const response = await run();

    expect(escalateExpired).toHaveBeenCalled();
    expect(response.status).toBe(500);
  });

  it('pays out settled votes after the write-back, even when that failed, and answers 500 if the payout fails', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockRejectedValue(new Error('main app down'));
    settleFinalItems.mockRejectedValue(new Error('db down'));

    const response = await run();

    expect(settleFinalItems).toHaveBeenCalled();
    expect(response.status).toBe(500);
  });

  it('answers 200 and counts the failure when an item could not be paid out', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    settleFinalItems.mockResolvedValue({ items: 2, votes: 1, failed: 1 });

    expect((await run()).status).toBe(200);
    expect(tickItemFailures).toHaveBeenCalledWith('payout', 1);
  });

  it('retries career resets, and answers 200 while counting one that still cannot be done', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    resetPendingPlayers.mockResolvedValue({ due: 1, failed: 1 });

    const response = await run();

    expect(resetPendingPlayers).toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(tickItemFailures).toHaveBeenCalledWith('reset', 1);
  });

  it('answers 500 when grading hidden checks fails, after running the other steps', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    settleHiddenChecks.mockRejectedValue(new Error('db down'));

    const response = await run();

    expect(resetPendingPlayers).toHaveBeenCalled();
    expect(expireSmites).toHaveBeenCalled();
    expect(response.status).toBe(500);
  });

  it.each([
    [false, true],
    [true, false],
  ])(
    'with Acolyte smites %s, holds wrong-answer resets and their expiry: %s, reading the switch once for both',
    async (on, held) => {
      escalateExpired.mockResolvedValue({ escalated: 0 });
      applyPendingResolutions.mockResolvedValue({ applied: 0 });
      // A switch that flips between reads: both steps must still agree.
      let reads = 0;
      resetDeps.acolyteSmites = () => (reads++ === 0 ? on : !on);
      try {
        await run();
      } finally {
        delete resetDeps.acolyteSmites;
      }
      expect(resetPendingPlayers.mock.calls[0][1].acolyteSmites()).toBe(on);
      expect(expireSmites).toHaveBeenCalledWith(expect.anything(), expect.any(Date), {
        holdAcolyteWrongAnswer: held,
      });
    }
  );

  it('retries resets before it expires smites', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    await run();
    expect(resetPendingPlayers.mock.invocationCallOrder[0]).toBeLessThan(
      expireSmites.mock.invocationCallOrder[0]
    );
  });

  it('sweeps stranded yes/no questions with the configured age, reports them, and counts one that cannot be closed', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    closeStrandedYesNo.mockResolvedValue({ unplayable: 2, stale: 1, failed: 0 });
    const ok = await run();
    expect(closeStrandedYesNo).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ now: expect.any(Date), maxAgeDays: 14 })
    );
    expect(await ok.json()).toMatchObject({ yesNoClosed: 3 });

    closeStrandedYesNo.mockResolvedValue({ unplayable: 0, stale: 0, failed: 1 });
    expect((await run()).status).toBe(200);
    expect(tickItemFailures).toHaveBeenCalledWith('yesno', 1);
  });
});

// Per-item failures are counted (knights_tick_item_failures_total) and logged, not a failed tick: a 500 pages, and one bad
// item would page for hours and hide a real tick outage. The tick fails only when a step itself throws.
describe('POST /api/jobs/tick partial failures', () => {
  beforeEach(() => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
  });

  it('answers 200 when a rating write-back failed, counts it and logs one warning', async () => {
    applyPendingResolutions.mockResolvedValue({ applied: 1, failed: 2, rerouted: 0 });

    const response = await run();

    expect(response.status).toBe(200);
    expect(runLabelPass).toHaveBeenCalledTimes(1);
    expect(tickItemFailures).toHaveBeenCalledWith('writeback', 2);
    expect(logToAxiom).toHaveBeenCalledTimes(1);
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        name: 'knights-tick-item-failures',
        details: expect.objectContaining({ writeback: 2 }),
      })
    );
  });

  it('answers 200 when a shop Buzz grant retry failed, and counts it', async () => {
    applyPendingResolutions.mockResolvedValue({ applied: 0, failed: 0, rerouted: 0 });
    retryPendingConversions.mockResolvedValue({ retried: 2, paid: 1, failed: 1 });

    expect((await run()).status).toBe(200);
    expect(tickItemFailures).toHaveBeenCalledWith('buzz_grant', 1);
  });

  it('answers 500 when the write-back step itself throws', async () => {
    applyPendingResolutions.mockRejectedValue(new Error('db down'));

    expect((await run()).status).toBe(500);
  });

  it('counts and logs nothing when no item failed', async () => {
    applyPendingResolutions.mockResolvedValue({ applied: 2, failed: 0, rerouted: 1 });
    retryPendingConversions.mockResolvedValue({ retried: 2, paid: 2, failed: 0 });

    expect((await run()).status).toBe(200);
    expect(tickItemFailures).not.toHaveBeenCalled();
    expect(logToAxiom).not.toHaveBeenCalled();
  });
});

describe('POST /api/jobs/tick shop purchases', () => {
  it('retries membership purchases even while the Buzz kill switch is on', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    conversionEnabled.mockReturnValue(false);
    retryPendingPurchases.mockResolvedValue({ retried: 3, granted: 3, failed: 0 });

    const response = await run();

    expect(response.status).toBe(200);
    expect(retryPendingPurchases).toHaveBeenCalledTimes(1);
    expect(retryPendingConversions).not.toHaveBeenCalled();
    expect((await response.json()).purchasesRetried).toBe(3);
  });

  it('fails the tick when a purchase retry throws, after the other steps ran', async () => {
    escalateExpired.mockResolvedValue({ escalated: 0 });
    applyPendingResolutions.mockResolvedValue({ applied: 0 });
    retryPendingPurchases.mockRejectedValue(new Error('db down'));

    const response = await run();

    expect(response.status).toBe(500);
    expect(runLabelPass).toHaveBeenCalledTimes(1);
  });
});
