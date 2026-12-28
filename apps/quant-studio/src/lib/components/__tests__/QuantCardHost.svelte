<script lang="ts">
  import { untrack } from 'svelte';
  import { setHostContext, type HostContext } from '$lib/host';
  import QuantCard from '../QuantCard.svelte';
  import type { QuantRow } from '$lib/quant-core';

  let { row, host }: { row: QuantRow; host: HostContext } = $props();
  // The host is fixed for the render.
  setHostContext(untrack(() => host));
</script>

<QuantCard {row} />
