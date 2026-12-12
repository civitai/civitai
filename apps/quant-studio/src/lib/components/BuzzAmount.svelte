<script lang="ts">
  import { Zap } from '@lucide/svelte';

  let { amount, class: className = '' }: { amount: number; class?: string } = $props();
</script>

<span class="inline-flex items-center gap-0.5 font-semibold text-buzz {className}"
  ><Zap size={14} class="fill-current" />{amount.toLocaleString()}</span
>
