<script lang="ts">
  import { FormState } from '$lib/form-state.svelte';
  import { enhance } from '$app/forms';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Checkbox } from '@civitai/ui/components/ui/checkbox/index.js';
  import BadgePicker from './BadgePicker.svelte';
  import { dateTime, num } from '$lib/format';
  import type { Account } from './user-account';
  import ListCard from './ListCard.svelte';
  import { denied } from '$lib/permissions';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import WarningAlert from '$lib/components/WarningAlert.svelte';
  import GrantedBoxesCard from './GrantedBoxesCard.svelte';

  let {
    account,
    userId,
    canAct,
    canGrantCosmetics,
    canGrantBoxes,
    onSuccess,
  }: {
    account: Promise<Account> | null;
    userId: number;
    canAct: boolean;
    canGrantCosmetics: boolean;
    canGrantBoxes: boolean;
    onSuccess: () => void;
  } = $props();

  // Called through, not captured: reading the prop inside the closure is what stops a re-passed
  // callback being ignored (svelte’s `state_referenced_locally`).
  const form = new FormState({
    onSuccess: () => {
      // The reload marks the granted badge Owned; a kept choice would leave Grant enabled for it.
      badgeId = '';
      onSuccess();
    },
  });
  let badgeId = $state('');
  // Who pays a single cosmetic's refund: on, the creator's payout is reversed; off, Civitai pays.
  let reversePayout = $state(true);
  // `reset: false`: a reset would empty the box picker's hidden input under a still-shown choice.
  const boxGranting = new FormState({ onSuccess: () => onSuccess(), reset: false });
  // Separate from boxGranting: that one sets reset: false, this one needs the default reset.
  const boxTakingBack = new FormState({ onSuccess: () => onSuccess() });
</script>

{#if form.error}
  <ErrorAlert class="mb-4" message={form.error} />
{/if}
{#if form.warning}
  <WarningAlert class="mb-4" message={form.warning} />
{/if}
<!-- Above the account load, as `form`'s are: a write reloads it, and an alert inside would go too. -->
{#each [boxGranting, boxTakingBack] as state, i (i)}
  {#if state.error}
    <ErrorAlert class="mb-4" message={state.error} />
  {/if}
  {#if state.warning}
    <WarningAlert class="mb-4" message={state.warning} />
  {/if}
{/each}

{#await account}
  <div class="rounded-xl border border-dark-4 bg-dark-6 p-5">
    <p class="text-sm text-dark-2">Loading shop purchases…</p>
  </div>
{:then result}
  {#if result}
    {@const unheld = result.badges.filter((b) => !b.owned).length}
    <section class="mb-4 grid gap-4 lg:grid-cols-2">
      <ListCard
        title="Shop purchases"
        total={result.shopPurchases.items.length} capped={result.shopPurchases.truncated}
        shown={10}
        hint="Refunding flags the purchase and takes back what it granted: the cosmetic, a pack's cosmetics, or the box (its reward, once opened). A single cosmetic or a creator's box returns the Buzz too; for a pack or a Civitai box, return the Buzz in the Buzz section."
      >
        {#snippet children(limit)}
          {#if canAct && result.shopPurchases.items.some((p) => !p.refunded)}
            <label class="mb-2 flex items-center gap-2 text-xs text-dark-2">
              <Checkbox bind:checked={reversePayout} />
              Reverse the creator's payout on a single cosmetic's refund (a creator's box always does)
            </label>
          {/if}
          <ul class="space-y-1 text-sm">
            {#each result.shopPurchases.items.slice(0, limit) as p (p.buzzTransactionId)}
              <li class="flex flex-wrap items-baseline gap-x-2">
                <span class="text-dark-0">{p.title}</span>
                <span class="tabular-nums text-dark-2">{num(p.unitAmount)} buzz</span>
                <span class="text-xs text-dark-2">{dateTime(p.purchasedAt)}</span>
                {#if p.refunded}
                  <Badge variant="secondary">refunded</Badge>
                {:else if canAct}
                  <form method="POST" action="?/refundPurchase" use:enhance={form.enhance}>
                    <input type="hidden" name="userId" value={userId} />
                    <input
                      type="hidden"
                      name="buzzTransactionId"
                      value={p.buzzTransactionId}
                    />
                    <input type="hidden" name="clawback" value={String(reversePayout)} />
                    <Button type="submit" size="xs" variant="destructive" disabled={form.submitting}>
                      Refund
                    </Button>
                  </form>
                {/if}
              </li>
            {/each}
          </ul>
        {/snippet}
      </ListCard>

      <div class="rounded-xl border border-dark-4 bg-dark-6 p-5">
        <h3 class="mb-1 text-sm font-semibold text-white">Grant a badge</h3>
        <p class="mb-3 text-xs text-dark-2">
          {unheld} of {result.badges.length} badges not yet held by this account.
        </p>
        {#if !canGrantCosmetics}
          <p class="text-sm text-dark-2">{denied('user.cosmetics.grant')}</p>
        {:else if unheld === 0}
          <p class="text-sm text-dark-2">This account already holds every badge.</p>
        {:else}
          <form method="POST" action="?/grantCosmetic" use:enhance={form.enhance}>
            <input type="hidden" name="userId" value={userId} />
            <div class="flex flex-wrap items-end gap-2">
              <input type="hidden" name="cosmeticId" value={badgeId} />
              <BadgePicker badges={result.badges} bind:value={badgeId} disabled={form.submitting} />
              <Button type="submit" size="sm" disabled={!badgeId || form.submitting}>Grant</Button>
            </div>
          </form>
        {/if}
      </div>
    </section>

    <GrantedBoxesCard
      grantedBoxes={result.grantedBoxes}
      grantableBoxes={result.grantableBoxes}
      {userId}
      {canGrantBoxes}
      granting={boxGranting}
      takingBack={boxTakingBack}
    />
  {/if}
{:catch}
  <div class="rounded-xl border border-dark-4 bg-dark-6 p-5">
    <p class="text-sm text-red-300">Could not load shop purchases.</p>
  </div>
{/await}
