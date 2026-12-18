<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import DecisionUnavailable from '$lib/components/triage/DecisionUnavailable.svelte';
  import { reasonRefusal } from '$lib/reason-refusal';
  import { revokeBlocker } from './ruling-blockers';
  import { GENERATION_DISPUTE_REVOKE_DAYS } from '@civitai/shared/generation-dispute';
  import { userLookupUrl } from '$lib/entity-url';
  import { FormState } from '$lib/form-state.svelte';
  import { dateTime, LINK_CLASS } from '$lib/format';
  import { denied } from '$lib/permissions';
  import type {
    GenerationDisputeRow,
    UserDisputeRecord,
  } from '$lib/server/generation-disputes.service';

  // The disputing user, their record, and turning their disputes off or back on.
  let { dispute: d, record: r }: { dispute: GenerationDisputeRow; record: UserDisputeRecord } =
    $props();

  const canRevoke = $derived(!!page.data.grants?.['generation.dispute.revoke']);
  let revokeReason = $state('');
  let revokeReasonError = $state<string | null>(null);
  let revokeRefused = $state(false);
  const revokeBlocked = $derived(revokeBlocker({ permitted: canRevoke, reason: revokeReason }));
  const revoking = new FormState({
    onSuccess: () => (revokeReason = ''),
    reload: true,
    reset: false,
    onSettled: (result) => {
      revokeReasonError = reasonRefusal(result);
      revokeRefused = !!revokeReasonError;
    },
  });
  const restoring = new FormState({ onSuccess: null, reload: true, reset: false });
</script>

<section data-dispute-user class="space-y-2 rounded-xl border border-dark-4 bg-dark-6 p-4 text-sm">
  <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">USER</h2>
  <a href={userLookupUrl(d.userId)} class="font-semibold {LINK_CLASS}">
    {d.username ?? `#${d.userId}`}
  </a>
  <p class="m-0 text-xs text-dark-2">
    Disputes: {r.filed30d} in 30 days · {r.overturned30d} overturned · {r.upheld30d} upheld ·
    {r.today} today
  </p>
  {#if r.revokedUntil}
    <p class="m-0 text-xs text-red-300">Disputes turned off until {dateTime(r.revokedUntil)}</p>
    <form method="POST" action="?/restore" use:enhance={restoring.enhance}>
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={!canRevoke || restoring.submitting}
        title={canRevoke ? undefined : denied('generation.dispute.revoke')}
      >
        Restore disputes
      </Button>
    </form>
  {:else}
    <form
      method="POST"
      action="?/revoke"
      use:enhance={revoking.enhance}
      class="space-y-2 border-t border-dark-4 pt-2"
    >
      <h3 class="m-0 text-xs font-semibold text-dark-1">Turn this user's disputes off</h3>
      <Label for="revoke-reason" class="text-xs tracking-wide text-dark-2 uppercase">
        Reason (required)
      </Label>
      <Input
        id="revoke-reason"
        name="reason"
        required
        maxlength={500}
        placeholder="Why, never shown to the user. For example: repeated bad-faith disputes"
        disabled={!canRevoke}
        aria-invalid={revokeReasonError ? true : undefined}
        aria-describedby={revokeReasonError ? 'revoke-reason-error' : undefined}
        bind:value={
          () => revokeReason,
          (v) => ((revokeReason = v), (revokeReasonError = null))
        }
      />
      {#if revokeReasonError}
        <p id="revoke-reason-error" class="m-0 text-xs text-red-300">{revokeReasonError}</p>
      {/if}
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={!canRevoke || !!revokeBlocked || revoking.submitting}
        aria-describedby={revokeBlocked ? 'revoke-unavailable' : undefined}
        title={canRevoke ? undefined : denied('generation.dispute.revoke')}
      >
        Revoke disputes for {GENERATION_DISPUTE_REVOKE_DAYS} days
      </Button>
      <DecisionUnavailable id="revoke-unavailable" reasons={[revokeBlocked]} />
      <p class="m-0 text-[11px] text-dark-2">
        Their “Dispute this block” turns off at once. Pending disputes stay in the queue.
      </p>
    </form>
  {/if}
  {#if (revoking.error && !revokeRefused) || restoring.error}
    <p class="m-0 text-xs text-red-300">{restoring.error ?? revoking.error}</p>
  {/if}
</section>
