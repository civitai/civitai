<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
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
  const revoking = new FormState({ onSuccess: null, reload: true, reset: true });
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
    <form method="POST" action="?/revoke" use:enhance={revoking.enhance} class="space-y-2">
      <Input
        name="reason"
        required
        maxlength={500}
        placeholder="Reason (internal). For example: repeated bad-faith disputes"
        disabled={!canRevoke}
      />
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={!canRevoke || revoking.submitting}
        title={canRevoke ? undefined : denied('generation.dispute.revoke')}
      >
        Revoke disputes for {GENERATION_DISPUTE_REVOKE_DAYS} days
      </Button>
      <p class="m-0 text-[11px] text-dark-2">
        Their “Dispute this block” turns off at once. Pending disputes stay in the queue.
      </p>
    </form>
  {/if}
  {#if revoking.error || restoring.error}
    <p class="m-0 text-xs text-red-300">{revoking.error ?? restoring.error}</p>
  {/if}
</section>
