<script lang="ts">
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import { ToggleGroup, ToggleGroupItem } from '@civitai/ui/components/ui/toggle-group/index.js';
  import type { RefundChoice } from '$lib/refund-amounts';

  // How much of a request's Buzz to give back, posted as `refundChoice`, `refundAmount` and (for no
  // refund) `noRefundReason`. The form around it says what each choice comes to.
  let {
    choices,
    left,
    choice = $bindable('whole'),
    amount = $bindable(null),
    noRefundReason = $bindable(''),
    disabled = false,
  }: {
    choices: readonly RefundChoice[];
    /** What is left to refund, in Buzz: the set amount's ceiling. */
    left: number;
    choice?: RefundChoice;
    amount?: number | null;
    noRefundReason?: string;
    disabled?: boolean;
  } = $props();

  const LABEL: Record<RefundChoice, string> = {
    whole: 'All that is left',
    share: 'Released share',
    custom: 'Set amount',
    none: 'No refund',
  };
</script>

<input type="hidden" name="refundChoice" value={choice} />
<ToggleGroup
  type="single"
  variant="outline"
  size="sm"
  {disabled}
  bind:value={() => choice, (v) => v && (choice = v as RefundChoice)}
  class="w-full"
>
  {#each choices as c (c)}
    <ToggleGroupItem value={c} aria-label="Refund: {LABEL[c]}" class="flex-1 text-[11px]">
      {LABEL[c]}
    </ToggleGroupItem>
  {/each}
</ToggleGroup>
{#if choice === 'custom'}
  <Input
    type="number"
    name="refundAmount"
    min={1}
    max={left}
    step={1}
    bind:value={amount}
    aria-label="Buzz to refund"
    placeholder="Buzz to refund, up to {left}"
    {disabled}
  />
{:else if choice === 'none'}
  <Textarea
    name="noRefundReason"
    rows={2}
    maxlength={500}
    bind:value={noRefundReason}
    aria-label="Why it refunds nothing"
    placeholder="Why it refunds nothing (required; kept in the history, never shown to the user)"
    {disabled}
  />
{/if}
