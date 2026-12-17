<script lang="ts">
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
  import { FormState } from '$lib/form-state.svelte';
  import { denied } from '$lib/permissions';
  import { num } from '$lib/format';
  import type { GenerationDisputeRow } from '$lib/server/generation-disputes.service';
  import type { RefundState } from '$lib/workflow-refund';

  let {
    dispute,
    workflow,
    refund,
  }: {
    dispute: GenerationDisputeRow;
    /** The request's own limits, for what the user will get; null when the request could not be read. */
    workflow: { allowMatureContent: boolean; nsfwCap: string | null } | null;
    refund: RefundState | null;
  } = $props();

  const grants = $derived(page.data.grants ?? {});
  const canResolve = $derived(!!grants['generation.dispute.resolve']);
  const canOverturn = $derived(canResolve && !!grants['generation.refund']);
  const open = $derived(dispute.status === 'Pending' || dispute.status === 'Resolving');

  // One pick per disputed output, by blob id; reset with the dispute (the page keys this component).
  let picks = $state<Record<string, OrchestratorNsfwLevel>>({});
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
    refund?.kind !== 'ready'
      ? 'Whether the request can be refunded is unknown.'
      : refund.blocked
        ? `No refund: ${refund.blocked}`
        : refund.refunded
          ? 'Already fully refunded.'
          : `Refunds ${owed} Buzz, each to its own account.`
  );

  let overturnReason = $state('');
  let overturnNote = $state('');
  let upholdReason = $state('');
  let upholdNote = $state('');

  let done = $state<{ text: string; warning: string | null } | null>(null);
  const overturn = new FormState({
    // Shown below the ruling, which replaces this form once the page reloads.
    onSuccess: () =>
      (done = {
        text: overturn.warning ? 'Overturned.' : 'Overturned. The user was told.',
        warning: overturn.warning,
      }),
    reload: true,
    reset: false,
    onSubmit: ({ cancel }) => {
      done = null;
      const hidden = dispute.outputs.filter((o) => staysHidden(picks[o.id] ?? '')).length;
      if (
        !confirm(
          `Overturn dispute #${dispute.id}? ${dispute.outputs.length - hidden} output(s) released${
            hidden ? `, ${hidden} stay hidden under the request's Buzz type` : ''
          }. ${refundLine} The user is told.`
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
      {#if dispute.resolvedReason}<p class="m-0 text-dark-1">{dispute.resolvedReason}</p>{/if}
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
    {#if dispute.status === 'Resolving'}
      <div class="rounded-md border border-blue-500/30 bg-blue-500/10 p-3 text-xs text-blue-200">
        An overturn is in progress{dispute.resolvingBy ? ` (${dispute.resolvingBy})` : ''}. Run
        Overturn again to resume it; the steps already done are not repeated. Or release it to
        Pending.
        <form method="POST" action="?/releaseClaim" use:enhance={claim.enhance} class="mt-2">
          <Button type="submit" size="sm" variant="outline" disabled={!canResolve || claim.submitting}>
            Release to Pending
          </Button>
          {#if claim.error}<p class="m-0 mt-1 text-red-300">{claim.error}</p>{/if}
        </form>
      </div>
    {/if}

    <!-- Overturn -->
    <form method="POST" action="?/overturn" use:enhance={overturn.enhance} class="space-y-3">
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
        {#each dispute.outputs as output (output.id)}
          <li class="space-y-1 text-xs">
            <p class="m-0 font-mono break-all text-dark-2">
              {output.id} · {orchestratorBlockedReasonLabel(output.blockedReason)} · was {output.nsfwLevel?.toUpperCase() ??
                'unrated'}
            </p>
            <input type="hidden" name="level:{output.id}" value={picks[output.id] ?? ''} />
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              bind:value={() => picks[output.id] ?? '', (v) => (picks = { ...picks, [output.id]: v as OrchestratorNsfwLevel })}
              class="w-full"
            >
              {#each ORCHESTRATOR_NSFW_LEVELS as lv (lv)}
                <ToggleGroupItem value={lv} class="flex-1 text-[11px]">
                  {ORCHESTRATOR_NSFW_LEVEL_LABELS[lv]}
                </ToggleGroupItem>
              {/each}
            </ToggleGroup>
            {#if picks[output.id]}
              <p class="m-0 {staysHidden(picks[output.id]) ? 'text-amber-300' : 'text-emerald-300'}">
                {staysHidden(picks[output.id])
                  ? 'Stays hidden: above what the request allows (green-paid requests allow no mature results).'
                  : 'Released to the user.'}
              </p>
            {/if}
          </li>
        {/each}
      </ul>
      <p class="m-0 text-xs text-dark-1">{refundLine}</p>
      <ResolutionReasonFields
        subject="generationDispute"
        verdict="Overturned"
        idPrefix="overturn"
        bind:reason={overturnReason}
        bind:note={overturnNote}
      />
      <Textarea
        name="message"
        rows={2}
        maxlength={1000}
        placeholder="Message to the user (optional, they see this)"
      />
      <Button
        type="submit"
        disabled={!canOverturn || !allPicked || !overturnReason || overturn.submitting}
        title={canOverturn ? undefined : denied(canResolve ? 'generation.refund' : 'generation.dispute.resolve')}
      >
        Overturn
      </Button>
      {#if !canOverturn}
        <p class="m-0 text-[11px] text-dark-2">
          {denied(canResolve ? 'generation.refund' : 'generation.dispute.resolve')}
        </p>
      {/if}
      {#if overturn.error}<p class="m-0 text-xs text-red-300">{overturn.error}</p>{/if}
    </form>

    <!-- Uphold -->
    {#if dispute.status === 'Pending'}
      <form method="POST" action="?/uphold" use:enhance={uphold.enhance} class="space-y-3 border-t border-dark-4 pt-3">
        <p class="m-0 text-xs font-semibold text-dark-1">UPHOLD: THE BLOCK STANDS</p>
        <ResolutionReasonFields
          subject="generationDispute"
          verdict="Upheld"
          idPrefix="uphold"
          bind:reason={upholdReason}
          bind:note={upholdNote}
        />
        <Textarea
          name="message"
          rows={2}
          maxlength={1000}
          placeholder="Message to the user (optional, they see this)"
        />
        <Button
          type="submit"
          variant="outline"
          disabled={!canResolve || !upholdReason || uphold.submitting}
          title={canResolve ? undefined : denied('generation.dispute.resolve')}
        >
          Uphold
        </Button>
        {#if uphold.error}<p class="m-0 text-xs text-red-300">{uphold.error}</p>{/if}
      </form>
    {/if}
  {/if}

  {#if done}
    <p class="m-0 text-xs text-emerald-300">{done.text}</p>
    {#if done.warning}<p class="m-0 text-xs text-amber-300">{done.warning}</p>{/if}
  {/if}
</section>
