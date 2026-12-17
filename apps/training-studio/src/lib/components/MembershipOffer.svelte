<script lang="ts">
  import { IconArrowRight, IconDiamond } from '@tabler/icons-svelte';
  import type { MembershipOffer } from '$lib/backend';

  let { offer, pricingUrl }: { offer: MembershipOffer | null; pricingUrl: string | undefined } =
    $props();
</script>

<!-- A new tab, not hostLink (which keeps a relative URL same-tab): leaving would drop the configured run. -->
{#if offer && pricingUrl}
  <div
    class="mt-3 flex items-center gap-3 rounded-md border border-dark-4 bg-dark-6 px-3 py-2.5 text-left"
    data-testid="membership-offer"
  >
    <IconDiamond size={18} stroke={2} class="shrink-0 text-violet-400" />
    <div class="min-w-0 flex-1">
      <p class="text-sm font-semibold">{offer.headline}</p>
      <p class="truncate text-xs text-dark-2" title={offer.detail}>{offer.detail}</p>
    </div>
    <a
      href={pricingUrl}
      target="_blank"
      rel="noopener"
      class="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-primary hover:underline"
    >
      {offer.priceLabel} — See plans<IconArrowRight size={12} stroke={2} />
    </a>
  </div>
{/if}
