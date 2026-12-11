<script lang="ts">
  import type { Ban } from '@lucide/svelte';

  let {
    icon: Icon,
    title,
    message,
    action,
  }: {
    icon: typeof Ban;
    title: string;
    message: string;
    action?: { label: string; href: string };
  } = $props();
</script>

<div class="mx-auto max-w-md rounded-xl border border-dark-4 bg-dark-6 p-8 text-center">
  <Icon class="mx-auto mb-3 size-8 text-dark-2" aria-hidden="true" />
  <h2 class="mb-1 text-lg font-semibold text-white">{title}</h2>
  <p class="text-sm text-dark-2">{message}</p>
  {#if action}
    <a href={action.href} class="mt-4 inline-block text-sm text-blue-400 hover:underline"
      >{action.label}</a
    >
  {/if}
</div>
