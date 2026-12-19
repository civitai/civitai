<script lang="ts">
  import { untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import { ToggleGroup, ToggleGroupItem } from '@civitai/ui/components/ui/toggle-group/index.js';
  import {
    ORCHESTRATOR_NSFW_LEVEL_LABELS,
    ORCHESTRATOR_NSFW_LEVELS,
    type OrchestratorNsfwLevel,
  } from '@civitai/shared/orchestrator-nsfw-level';
  import { withheldByRating } from '@civitai/shared/orchestrator-rating-block';
  import { orchestratorBlockedReasonLabel } from '@civitai/shared/orchestrator-blocked-reason';
  import ResolutionReasonFields from '$lib/components/ResolutionReasonFields.svelte';
  import DecisionUnavailable from '$lib/components/triage/DecisionUnavailable.svelte';
  import { reasonRefusal } from '$lib/reason-refusal';
  import { overturnBlocker, upholdBlocker } from './ruling-blockers';
  import { levelLabel, ratingChanges } from './rating-change';
  import {
    draftReplaceWarning,
    overturnDraft,
    overturnProgress,
    type StepState,
  } from './overturn-progress';
  import { resolutionReasonLabel, resolutionReasonsFor } from '@civitai/shared/resolution-reasons';
  import RatedBy from '$lib/components/RatedBy.svelte';
  import RefundChoiceFields from '$lib/components/RefundChoiceFields.svelte';
  import CopyText from '$lib/components/CopyText.svelte';
  import { FormState } from '$lib/form-state.svelte';
  import { denied } from '$lib/permissions';
  import { num, relativeTime } from '$lib/format';
  import type { GenerationDisputeRow } from '$lib/server/generation-disputes.service';
  import {
    formatRefundAmounts,
    decisionOwed,
    describeRefundRequest,
    refundAmounts,
    refundChoiceBlocker,
    refundLeft,
    type RefundChoice,
  } from '$lib/refund-amounts';
  import type { RefundState } from '$lib/workflow-refund';
  import type { BlobView } from '$lib/server/manager-blobs';

  let {
    dispute,
    workflow,
    refund,
    originals,
    outputCount = 0,
    requestProblem = null,
    overturnFailure = null,
    draftAuthor = null,
  }: {
    dispute: GenerationDisputeRow;
    /** The request's own limits, for what the user will get; null when the request could not be read. */
    workflow: { allowMatureContent: boolean; nsfwCap: string | null } | null;
    refund: RefundState | null;
    /** Each output's blob record, by blob id; null when the request could not be read. */
    originals: Record<string, BlobView> | null;
    /** The request's outputs with a blob, for the released outputs' share of the refund. */
    outputCount?: number;
    /** Why the request could not be read, and what to do; null when it was read. Overturn needs it. */
    requestProblem?: string | null;
    /** The last failed attempt of the overturn in progress, since its claim. */
    overturnFailure?: { error: string; at: Date | string } | null;
    /** Who last saved the overturn draft, and when: shown, and asked about before replacing it. */
    draftAuthor?: {
      moderatorId: number;
      by: string;
      at: Date | string;
      refund: { choice: RefundChoice; amount?: number; noRefundReason?: string | null } | null;
    } | null;
  } = $props();

  // What a claim saved, or a released claim kept: the form starts from it (the page keys this
  // component by dispute, so it is read once per dispute).
  const draft = untrack(() =>
    overturnDraft({
      ...dispute,
      overturnReasons: resolutionReasonsFor('generationDispute', 'Overturned').map((r) => r.value),
    })
  );
  // A refund this dispute already started: its request is fixed, and a resume sends only the rest.
  const started = $derived(
    refund?.kind === 'ready' ? (refund.byDecision[`dispute:${dispute.id}`] ?? null) : null
  );
  const startedOwed = $derived(
    started && refund?.kind === 'ready'
      ? decisionOwed(refund.accounts, started.paid, started.request).owed
      : null
  );
  const progress = $derived(
    dispute.status === 'Resolving'
      ? overturnProgress({
          outputs: dispute.outputs,
          claimerId: dispute.resolvingById,
          originals,
          refund,
          refundChoice: started?.request.kind ?? draftAuthor?.refund?.choice ?? 'whole',
          disputeId: dispute.id,
        })
      : null
  );
  const MARK: Record<StepState, string> = { done: '✓', todo: '✗', unknown: '?', skipped: '–' };

  // An output's rating now, from its blob record: undefined when the record could not be read, or
  // lacks the rating the dispute recorded (as `confirmsClear` reads it), null when it is unrated.
  const currentLevel = (id: string): string | null | undefined => {
    const view = originals?.[id];
    if (!view || (view.status !== 'original' && view.status !== 'withheld') || !view.recorded)
      return undefined;
    const disputedAt = dispute.outputs.find((o) => o.id === id)?.nsfwLevel;
    return view.nsfwLevel ?? (levelLabel(disputedAt) ? undefined : null);
  };

  const grants = $derived(page.data.grants ?? {});
  const canResolve = $derived(!!grants['generation.dispute.resolve']);
  const canOverturn = $derived(canResolve && !!grants['generation.refund']);
  const open = $derived(dispute.status === 'Pending' || dispute.status === 'Resolving');

  // One pick per disputed output, by blob id; reset with the dispute (the page keys this component).
  let picks = $state<Record<string, OrchestratorNsfwLevel>>(
    draft.picks as Record<string, OrchestratorNsfwLevel>
  );
  const allPicked = $derived(dispute.outputs.every((o) => picks[o.id]));
  const setAll = (level: OrchestratorNsfwLevel) =>
    (picks = Object.fromEntries(dispute.outputs.map((o) => [o.id, level])));

  // What the user will get, by the one rating rule the orchestrator and generator use.
  const staysHidden = (level: string) =>
    !!workflow &&
    !!withheldByRating({
      nsfwLevel: level,
      nsfwCap: workflow.nsfwCap,
      allowMatureContent: workflow.allowMatureContent,
    });
  const owed = $derived(
    refund?.kind === 'ready'
      ? refund.accounts
          .filter((a) => a.charged > a.refunded)
          .map((a) => `${num(a.charged - a.refunded)} ${a.accountType}`)
          .join(', ')
      : ''
  );
  const refundLine = $derived(
    refund?.kind === 'unknown'
      ? `${refund.error} Reload to try again${
          /ledger/i.test(refund.error)
            ? '; if it keeps failing, ask an infra owner to check the Buzz service'
            : ''
        }.`
      : refund?.kind === 'none'
        ? 'Nothing was charged, so there is nothing to refund.'
        : refund?.kind !== 'ready'
          ? `Whether the request can be refunded is unknown until it can be read. ${requestProblem ?? ''}`.trim()
          : refund.blocked
            ? `No refund: ${refund.blocked}`
            : refund.refunded
              ? 'Already fully refunded.'
              : `Refunds ${owed} Buzz, each to its own account.`
  );

  // The refund: everything left by default; the released outputs' share, a set amount, or none.
  // From the draft or claim, when there is one: a resume starts from the same refund choice.
  const draftRefund = untrack(() => draftAuthor?.refund ?? null);
  let refundChoice = $state<RefundChoice>(draftRefund?.choice ?? 'whole');
  let refundAmount = $state<number | null>(draftRefund?.amount ?? null);
  let noRefundReason = $state(draftRefund?.noRefundReason ?? '');
  const refundAccounts = $derived(
    refund?.kind === 'ready' && !refund.blocked && !refund.refunded && !started
      ? refund.accounts
      : null
  );
  const leftTotal = $derived(
    refundAccounts ? Object.values(refundLeft(refundAccounts)).reduce((t, n) => t + n, 0) : 0
  );
  const released = $derived(
    dispute.outputs.filter((o) => picks[o.id] && !staysHidden(picks[o.id])).length
  );
  const chosenAmounts = $derived(
    !refundAccounts || refundChoice === 'none'
      ? {}
      : refundAmounts(
          refundAccounts,
          refundChoice === 'share'
            ? { kind: 'share', released, outputs: outputCount }
            : refundChoice === 'custom'
              ? { kind: 'custom', amount: refundAmount ?? 0 }
              : { kind: 'whole' }
        )
  );
  const refundSummary = $derived(
    startedOwed
      ? refund?.kind === 'ready' && refund.blocked
        ? `No more of the refund it started can be sent: ${refund.blocked}`
        : Object.keys(startedOwed).length
          ? `Sends the rest of the refund it started: ${formatRefundAmounts(startedOwed)} Buzz.`
          : 'The refund it started is all sent.'
      : !refundAccounts
        ? refundLine
        : refundChoice === 'none'
          ? 'No refund.'
          : `Refunds ${formatRefundAmounts(chosenAmounts)} Buzz, each to its own account${
              refundChoice === 'share' ? ` (${released} of ${outputCount} outputs released)` : ''
            }.`
  );
  const refundBlocked = $derived(
    refundAccounts
      ? refundChoiceBlocker({ choice: refundChoice, amount: refundAmount, left: leftTotal, noRefundReason })
      : null
  );

  let overturnReason = $state(draft.reason);
  let overturnNote = $state(draft.note);
  let overturnMessage = $state(draft.message);
  let upholdReason = $state('');
  let upholdMessage = $state('');
  let upholdNote = $state('');
  // The server's refusal of a reason or its note, shown on the field until either changes or the form
  // is sent. `…Refused` keeps it out of the form's general error line even once it is cleared.
  let overturnReasonError = $state<string | null>(null);
  let upholdReasonError = $state<string | null>(null);
  let overturnRefused = $state(false);
  let upholdRefused = $state(false);

  const overturnBlocked = $derived(
    canOverturn && requestProblem
      ? `Overturn needs the request. ${requestProblem}`
      : (overturnBlocker({
          permitted: canOverturn,
          allPicked,
          reason: overturnReason,
          note: overturnNote,
        }) ?? (canOverturn ? refundBlocked : null))
  );
  // Overturn | Uphold: one form at a time. An overturn in progress has only the overturn.
  let ruling = $state<'overturn' | 'uphold'>('overturn');
  const upholdBlocked = $derived(
    upholdBlocker({ permitted: canResolve, reason: upholdReason, note: upholdNote })
  );

  let done = $state<{ text: string; warning: string | null } | null>(null);
  const overturn = new FormState({
    // Shown below the ruling, which replaces this form once the page reloads.
    onSuccess: (data) =>
      (done =
        data?.done === 'draft'
          ? { text: 'Draft saved.', warning: null }
          : {
              text: overturn.warning ? 'Overturned.' : 'Overturned. The user was told.',
              warning: overturn.warning,
            }),
    reload: true,
    reset: false,
    onSettled: (result) => {
      overturnReasonError = reasonRefusal(result);
      overturnRefused = !!overturnReasonError;
    },
    onSubmit: ({ cancel, action }) => {
      done = null;
      // Save draft starts nothing: confirmed only when it replaces another moderator's draft.
      if (action.search.includes('saveOverturnDraft')) {
        const replaces = draftReplaceWarning(draftAuthor, page.data.user?.id, relativeTime);
        if (replaces && !confirm(replaces)) cancel();
        return;
      }
      const hidden = dispute.outputs.filter((o) => staysHidden(picks[o.id] ?? '')).length;
      const changes = ratingChanges(dispute.outputs, currentLevel, picks).join('\n');
      if (
        !confirm(
          `Overturn dispute #${dispute.id}?\n\n${changes}\n\n${dispute.outputs.length - hidden} output(s) released${
            hidden ? `, ${hidden} stay hidden under the request's Buzz type` : ''
          }. ${refundSummary} The user is told.`
        )
      )
        cancel();
    },
  });
  const uphold = new FormState({
    onSuccess: () =>
      (done = {
        text: uphold.warning ? 'Upheld.' : 'Upheld. The user was told the reason.',
        warning: uphold.warning,
      }),
    reload: true,
    reset: false,
    onSettled: (result) => {
      upholdReasonError = reasonRefusal(result);
      upholdRefused = !!upholdReasonError;
    },
    onSubmit: ({ cancel }) => {
      done = null;
      const warning = dispute.resolvingAt
        ? ' An earlier overturn attempt may already have re-rated or refunded; that stands, and the user is told so.'
        : '';
      if (!confirm(`Uphold dispute #${dispute.id}? The user is told the reason.${warning}`)) cancel();
    },
  });
  const claim = new FormState({ onSuccess: null, reload: true, reset: false });
</script>

<section data-dispute-decision class="space-y-4 rounded-xl border border-dark-4 bg-dark-6 p-4">
  <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">RULING</h2>

  {#if !open}
    <div class="space-y-1 text-sm">
      <p class="m-0 text-white">
        {dispute.status}{dispute.resolvedBy ? ` by ${dispute.resolvedBy}` : ''}
      </p>
      {#if dispute.resolvedReason}
        <p class="m-0 text-dark-1">
          {resolutionReasonLabel(dispute.resolvedReason) ?? dispute.resolvedReason}
        </p>
      {/if}
      {#if dispute.resolvedMessage}
        <p class="m-0 text-dark-2">To the user: “{dispute.resolvedMessage}”</p>
      {/if}
      {#if dispute.internalNote}
        <p class="m-0 text-dark-2 italic">Internal: {dispute.internalNote}</p>
      {/if}
      {#if dispute.status === 'Overturned'}
        <p class="m-0 text-emerald-300">
          {Object.entries(dispute.refunded ?? {}).length
            ? `Refunded ${Object.entries(dispute.refunded ?? {})
                .map(([account, amount]) => `${num(amount)} ${account}`)
                .join(', ')}`
            : `No refund${dispute.refundNote ? `: ${dispute.refundNote}` : ''}`}
        </p>
      {/if}
    </div>
  {:else}
    {#if dispute.status === 'Resolving' && progress}
      <div
        data-overturn-banner
        class="space-y-2 rounded-md border border-blue-400/60 bg-blue-500/15 p-3 text-xs text-blue-100"
      >
        <p class="m-0 text-sm font-semibold text-white">Overturn in progress</p>
        <p class="m-0">
          Claimed by {dispute.resolvingBy ?? 'a moderator'}, {relativeTime(dispute.resolvingAt)}. Resuming
          repeats nothing already done.
        </p>
        <ul class="m-0 list-none space-y-0.5 p-0" data-overturn-steps>
          <li data-step="rerated">{MARK[progress.rerated]} Re-rated</li>
          <li data-step="refund">
            {MARK[progress.refund.state]} Refund{progress.refund.note ? `: ${progress.refund.note}` : ''}
          </li>
          <li data-step="closed">{MARK[progress.closed]} Closed</li>
        </ul>
        {#if overturnFailure}
          <p class="m-0 text-red-300" data-overturn-failure>
            Last attempt failed {relativeTime(overturnFailure.at)}: {overturnFailure.error}
          </p>
        {/if}
        <div class="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            form="overturn-form"
            size="sm"
            disabled={!canOverturn || !!overturnBlocked || overturn.submitting}
            aria-describedby={overturnBlocked ? 'overturn-unavailable' : undefined}
          >
            Resume overturn
          </Button>
          <form method="POST" action="?/releaseClaim" use:enhance={claim.enhance}>
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={!canResolve || claim.submitting}
            >
              Release to Pending
            </Button>
          </form>
        </div>
        {#if claim.error}<p class="m-0 text-red-300">{claim.error}</p>{/if}
      </div>
    {/if}

    {#if draftAuthor}
      <p class="m-0 text-xs text-dark-2" data-draft-author>
        Draft saved by <span class="text-dark-0">{draftAuthor.by}</span>, {relativeTime(
          draftAuthor.at
        )}
      </p>
    {/if}

    {#if dispute.status === 'Pending'}
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        bind:value={() => ruling, (v) => v && (ruling = v as 'overturn' | 'uphold')}
        class="w-full"
        data-ruling-toggle
      >
        <ToggleGroupItem value="overturn" aria-label="Show the overturn form" class="flex-1">
          Overturn
        </ToggleGroupItem>
        <ToggleGroupItem value="uphold" aria-label="Show the uphold form" class="flex-1">
          Uphold
        </ToggleGroupItem>
      </ToggleGroup>
    {/if}

    <!-- Overturn -->
    {#if ruling === 'overturn' || dispute.status !== 'Pending'}
      <form
        id="overturn-form"
        method="POST"
        action="?/overturn"
        use:enhance={overturn.enhance}
        class="space-y-3"
      >
        <p class="m-0 text-xs font-semibold text-dark-1">OVERTURN: SET THE CORRECT RATING</p>
        <div class="flex flex-wrap items-center gap-1 text-xs">
          <span class="text-dark-2">All:</span>
          {#each ORCHESTRATOR_NSFW_LEVELS as lv (lv)}
            <Button type="button" size="sm" variant="outline" onclick={() => setAll(lv)}>
              {ORCHESTRATOR_NSFW_LEVEL_LABELS[lv]}
            </Button>
          {/each}
        </div>
        <ul class="m-0 list-none space-y-2 p-0">
          {#each dispute.outputs as output, index (output.id)}
            {@const now = currentLevel(output.id)}
            {@const nowKey = now?.toLowerCase()}
            {@const ratedBy = originals?.[output.id]?.ratedBy}
            <li class="space-y-1 text-xs">
              <p class="m-0 flex flex-wrap items-center gap-x-1.5 text-dark-2">
                <span class="font-semibold text-dark-0">Output #{index + 1}</span>
                <CopyText
                  text={output.id}
                  label="Copy id"
                  ariaLabel="Copy output #{index + 1}'s id"
                />
                · {orchestratorBlockedReasonLabel(output.blockedReason)} · disputed at {levelLabel(
                  output.nsfwLevel
                ) ?? 'unrated'}
              </p>
              <p class="m-0 text-dark-1" data-current-rating={output.id}>
                {#if now === undefined}
                  Current rating unknown
                {:else}
                  Now: <span class="font-semibold text-white">{levelLabel(now) ?? 'unrated'}</span>
                  {#if ratedBy}
                    · <RatedBy {ratedBy} />
                  {:else if levelLabel(now)}
                    (scanner)
                  {/if}
                {/if}
              </p>
              <input type="hidden" name="level:{output.id}" value={picks[output.id] ?? ''} />
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                bind:value={
                  () => picks[output.id] ?? '',
                  (v) => (picks = { ...picks, [output.id]: v as OrchestratorNsfwLevel })
                }
                class="w-full"
              >
                {#each ORCHESTRATOR_NSFW_LEVELS as lv (lv)}
                  <ToggleGroupItem
                    value={lv}
                    class="flex-1 text-[11px] {nowKey === lv
                      ? 'outline-1 outline-offset-[-3px] outline-amber-300/70 outline-dashed'
                      : ''}"
                    title={nowKey === lv ? 'Current rating' : undefined}
                    data-current={nowKey === lv ? '' : undefined}
                  >
                    {ORCHESTRATOR_NSFW_LEVEL_LABELS[lv]}
                  </ToggleGroupItem>
                {/each}
              </ToggleGroup>
              {#if picks[output.id]}
                <p class="m-0 text-dark-2" data-rating-change={output.id}>
                  {now === undefined ? 'unknown' : (levelLabel(now) ?? 'unrated')} → {levelLabel(
                    picks[output.id]
                  )}
                </p>
                <p class="m-0 {staysHidden(picks[output.id]) ? 'text-amber-300' : 'text-emerald-300'}">
                  {staysHidden(picks[output.id])
                    ? 'Stays hidden: above what the request allows (green-paid requests allow no mature results).'
                    : 'Released to the user.'}
                </p>
              {/if}
            </li>
          {/each}
        </ul>
        {#if started && startedOwed}
          <div class="space-y-1 text-xs" data-refund-started>
            <p class="m-0 font-semibold text-dark-1">REFUND</p>
            <input type="hidden" name="refundChoice" value={started.request.kind} />
            {#if started.request.kind === 'custom'}
              <input type="hidden" name="refundAmount" value={started.request.amount} />
            {/if}
            <p class="m-0 text-dark-1">
              This overturn's refund already started as {describeRefundRequest(started.request)}:
              {formatRefundAmounts(started.paid)} Buzz sent.
              {refund?.kind === 'ready' && refund.blocked
                ? `No more can be sent: ${refund.blocked}`
                : Object.keys(startedOwed).length
                  ? `Resuming sends the rest: ${formatRefundAmounts(startedOwed)} Buzz.`
                  : 'Nothing more to send.'}
            </p>
          </div>
        {:else if refundAccounts}
          <div class="space-y-1.5 text-xs" data-refund-choice>
            <p class="m-0 font-semibold text-dark-1">REFUND</p>
            <RefundChoiceFields
              choices={['whole', 'share', 'custom', 'none']}
              left={leftTotal}
              bind:choice={refundChoice}
              bind:amount={refundAmount}
              bind:noRefundReason
            />
            <p class="m-0 text-dark-1" data-refund-summary>{refundSummary}</p>
          </div>
        {:else}
          <p class="m-0 text-xs text-dark-1">{refundLine}</p>
        {/if}
        <ResolutionReasonFields
          subject="generationDispute"
          verdict="Overturned"
          idPrefix="overturn"
          as="select"
          required
          error={overturnReasonError}
          bind:reason={
            () => overturnReason,
            (v) => ((overturnReason = v), (overturnReasonError = null))
          }
          bind:note={
            () => overturnNote,
            (v) => ((overturnNote = v), (overturnReasonError = null))
          }
        />
        <Textarea
          name="message"
          rows={2}
          maxlength={1000}
          bind:value={overturnMessage}
          placeholder="Message to the user (optional, they see this)"
        />
        <Button
          type="submit"
          disabled={!canOverturn || !!overturnBlocked || overturn.submitting}
          aria-describedby={overturnBlocked ? 'overturn-unavailable' : undefined}
          title={canOverturn ? undefined : denied(canResolve ? 'generation.refund' : 'generation.dispute.resolve')}
        >
          {dispute.status === 'Resolving' ? 'Resume overturn' : 'Overturn'}
        </Button>
        <Button
          type="submit"
          variant="outline"
          formaction="?/saveOverturnDraft"
          disabled={!canResolve || overturn.submitting}
          title={canResolve ? undefined : denied('generation.dispute.resolve')}
        >
          Save draft
        </Button>
        <DecisionUnavailable id="overturn-unavailable" reasons={[overturnBlocked]} />
        {#if !canOverturn}
          <p class="m-0 text-[11px] text-dark-2">
            {denied(canResolve ? 'generation.refund' : 'generation.dispute.resolve')}
          </p>
        {/if}
        {#if overturn.error && !overturnRefused}
          <p class="m-0 text-xs text-red-300">{overturn.error}</p>
        {/if}
      </form>
    {/if}

    <!-- Uphold -->
    {#if dispute.status === 'Pending' && ruling === 'uphold'}
      <form method="POST" action="?/uphold" use:enhance={uphold.enhance} class="space-y-3">
        <p class="m-0 text-xs font-semibold text-dark-1">UPHOLD: THE BLOCK STANDS</p>
        <ResolutionReasonFields
          subject="generationDispute"
          verdict="Upheld"
          idPrefix="uphold"
          as="select"
          required
          error={upholdReasonError}
          bind:reason={
            () => upholdReason,
            (v) => ((upholdReason = v), (upholdReasonError = null))
          }
          bind:note={
            () => upholdNote,
            (v) => ((upholdNote = v), (upholdReasonError = null))
          }
        />
        <Textarea
          name="message"
          bind:value={upholdMessage}
          rows={2}
          maxlength={1000}
          placeholder="Message to the user (optional, they see this)"
        />
        <Button
          type="submit"
          variant="outline"
          disabled={!canResolve || !!upholdBlocked || uphold.submitting}
          aria-describedby={upholdBlocked ? 'uphold-unavailable' : undefined}
          title={canResolve ? undefined : denied('generation.dispute.resolve')}
        >
          Uphold
        </Button>
        <DecisionUnavailable id="uphold-unavailable" reasons={[upholdBlocked]} />
        {#if uphold.error && !upholdRefused}
          <p class="m-0 text-xs text-red-300">{uphold.error}</p>
        {/if}
      </form>
    {/if}
  {/if}

  {#if done}
    <p class="m-0 text-xs text-emerald-300">{done.text}</p>
    {#if done.warning}<p class="m-0 text-xs text-amber-300">{done.warning}</p>{/if}
  {/if}
</section>
