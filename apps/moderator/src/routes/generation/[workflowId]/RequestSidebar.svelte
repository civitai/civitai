<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import { userLookupUrl } from '$lib/entity-url';
  import { FormState } from '$lib/form-state.svelte';
  import { dateTime, LINK_CLASS, num, relativeTime } from '$lib/format';
  import { denied } from '$lib/permissions';
  import type { RequestHistoryEntry } from '$lib/server/generation-output-history';
  import type { RequestOwner } from '$lib/server/generation-request';
  import type { WorkflowCharge } from '$lib/server/user-workflows.service';
  import RefundChoiceFields from '$lib/components/RefundChoiceFields.svelte';
  import { formatRefundAmounts, refundAmounts, type RefundChoice } from '$lib/refund-amounts';
  import { REFUND_REASON_MAX, WORKFLOW_REFUND, type RefundState } from '$lib/workflow-refund';

  let {
    owner,
    ownerId,
    charges,
    refund,
    refunds,
  }: {
    owner: RequestOwner | null;
    ownerId: number;
    charges: WorkflowCharge[] | null;
    refund: RefundState;
    /** Refunds made from here, newest first. */
    refunds: RequestHistoryEntry[];
  } = $props();

  const canRefund = $derived(!!page.data.grants?.['generation.refund']);
  // What a refund would give back now, per account.
  const owed = $derived(
    refund.kind === 'ready'
      ? refund.accounts
          .filter((a) => a.charged > a.refunded)
          .map((a) => ({ accountType: a.accountType, amount: a.charged - a.refunded }))
      : []
  );
  const refundedAt = $derived(
    refund.kind === 'ready'
      ? refund.accounts.map((a) => a.refundedAt).filter((at): at is string => !!at).sort().at(-1)
      : undefined
  );
  const offered = $derived(
    refund.kind === 'ready' && !refund.refunded && !refund.blocked && WORKFLOW_REFUND.ready
  );
  const why = $derived(
    !WORKFLOW_REFUND.ready ? WORKFLOW_REFUND.note : denied('generation.refund')
  );
  const amounts = (byAccount: { accountType: string; amount: number }[]) =>
    byAccount.map((a) => `${num(a.amount)} ${a.accountType}`).join(', ');

  // All of what is left (the default), or a set amount split across the accounts by their charges.
  let refundChoice = $state<RefundChoice>('whole');
  // One per submit: a resubmit after a lost answer reuses it, so the server pays it once.
  let refundKey = $state(crypto.randomUUID());
  let refundAmount = $state<number | null>(null);
  let refundReason = $state('');
  const leftTotal = $derived(owed.reduce((t, a) => t + a.amount, 0));
  const chosen = $derived(
    refund.kind === 'ready'
      ? refundAmounts(
          refund.accounts,
          refundChoice === 'custom' ? { kind: 'custom', amount: refundAmount ?? 0 } : { kind: 'whole' }
        )
      : {}
  );
  const amountProblem = $derived(
    refundChoice !== 'custom'
      ? null
      : !refundAmount || !Number.isInteger(refundAmount) || refundAmount <= 0
        ? 'Enter a whole number of Buzz.'
        : refundAmount > leftTotal
          ? `Only ${num(leftTotal)} Buzz is left to refund.`
          : null
  );

  let done = $state<string | null>(null);
  const refunding = new FormState({
    onSuccess: (data) => {
      // A fresh decision next time: new key, nothing carried over.
      refundKey = crypto.randomUUID();
      refundChoice = 'whole';
      refundAmount = null;
      refundReason = '';
      done = data?.alreadyRefunded ? 'It was already refunded.' : 'Refunded.';
    },
    reload: true,
    // The choice is posted from a hidden input a reset would blank while the toggle still shows it.
    reset: false,
    onSubmit: ({ cancel }) => {
      done = null;
      if (
        !confirm(
          `Refund ${formatRefundAmounts(chosen)} Buzz to this request's owner, as you? Each account gets back its own part.`
        )
      )
        cancel();
    },
  });

  const ACCOUNT_DOT: Record<string, string> = {
    blue: 'bg-blue-500',
    green: 'bg-green-500',
    yellow: 'bg-yellow-400',
    red: 'bg-red-500',
  };
</script>

<aside class="space-y-4">
  <section class="rounded-xl border border-dark-4 bg-dark-6 p-4">
    <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">USER</h2>
    <a href={userLookupUrl(ownerId)} class="mt-1 block text-sm font-semibold {LINK_CLASS}">
      {owner?.username ?? `#${ownerId}`}
    </a>
    <p class="text-xs text-dark-2">#{ownerId}</p>
    <div class="mt-2 flex flex-wrap gap-1.5">
      {#if !owner}
        <Badge variant="destructive">No such account</Badge>
      {:else}
        {#if owner.deletedAt}<Badge variant="secondary">Deleted</Badge>{/if}
        {#if owner.bannedAt}<Badge variant="destructive">Banned</Badge>{/if}
        {#if owner.muted}<Badge variant="destructive">Muted</Badge>{/if}
      {/if}
    </div>
    <a
      href={userLookupUrl(ownerId, 'generation')}
      class="mt-3 inline-block text-xs {LINK_CLASS}">Their other generations →</a
    >
  </section>

  <section class="rounded-xl border border-dark-4 bg-dark-6 p-4">
    <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">BUZZ</h2>
    {#if charges === null}
      <p class="mt-1 text-sm text-dark-2">The orchestrator's answer carried no charges.</p>
    {:else if !charges.length}
      <p class="mt-1 text-sm text-dark-2">Nothing was charged.</p>
    {:else}
      <ul data-charges class="mt-1 space-y-1 text-sm">
        {#each charges as charge (charge.accountType)}
          <li class="flex items-center justify-between gap-2">
            <span class="flex items-center gap-1.5 capitalize">
              <span class="size-2 rounded-full {ACCOUNT_DOT[charge.accountType] ?? 'bg-dark-3'}"
              ></span>
              {charge.accountType}
            </span>
            <span class="text-white">
              {num(charge.debited)}
              {#if charge.credited}
                <span class="text-xs text-emerald-300">({num(charge.credited)} refunded)</span>
              {/if}
            </span>
          </li>
        {/each}
      </ul>
    {/if}

    <div data-refund class="mt-3 space-y-2 border-t border-dark-4 pt-3 text-xs">
      {#if refund.kind === 'unknown'}
        <p class="text-red-300">{refund.error}</p>
      {:else if refund.kind === 'ready'}
        {#if refund.blocked}
          <p class="text-dark-2">{refund.blocked}</p>
        {:else if refund.refunded}
          <p data-refunded class="text-emerald-300">
            Refunded {amounts(
              refund.accounts.map((a) => ({ accountType: a.accountType, amount: a.refunded }))
            )}{#if refundedAt},
              <time datetime={refundedAt} title={dateTime(refundedAt)}>{relativeTime(refundedAt)}</time
              >{/if}
          </p>
        {:else}
          <form method="POST" action="?/refund" use:enhance={refunding.enhance} class="space-y-2">
            <input type="hidden" name="refundKey" value={refundKey} />
            <RefundChoiceFields
              choices={['whole', 'custom']}
              left={leftTotal}
              bind:choice={refundChoice}
              bind:amount={refundAmount}
              disabled={!offered || !canRefund || refunding.submitting}
            />
            {#if amountProblem}<p class="m-0 text-[11px] text-amber-300">{amountProblem}</p>{/if}
            <Textarea
              name="reason"
              bind:value={refundReason}
              required
              maxlength={REFUND_REASON_MAX}
              rows={2}
              placeholder="Why it is refunded (kept in the history)"
              disabled={!offered || !canRefund || refunding.submitting}
            />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={!offered || !canRefund || refunding.submitting || !!amountProblem}
              title={offered && canRefund ? undefined : why}
            >
              Refund {formatRefundAmounts(chosen)}
            </Button>
            {#if !(offered && canRefund)}<p class="text-[11px] text-dark-2">{why}</p>{/if}
            {#if refunding.error}<p class="text-red-300">{refunding.error}</p>{/if}
          </form>
        {/if}
      {/if}
      {#if done}<p class="text-emerald-300">{done}</p>{/if}
      {#if refunds.length}
        <ul data-refund-history class="m-0 list-none space-y-0.5 p-0 text-[11px] text-dark-2">
          {#each refunds as entry (entry.key)}
            <li>
              <span class="text-white">{entry.moderator ?? 'Someone'}</span> refunded
              {amounts(
                Object.entries(entry.refunded).map(([accountType, amount]) => ({
                  accountType,
                  amount,
                }))
              )},
              <time datetime={entry.at} title={dateTime(entry.at)}>{relativeTime(entry.at)}</time
              >{#if entry.reason}: “{entry.reason}”{/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </section>
</aside>
