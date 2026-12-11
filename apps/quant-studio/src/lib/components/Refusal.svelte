<script lang="ts">
  let {
    icon,
    title,
    message,
    action,
  }: {
    icon: string;
    title: string;
    message: string;
    action?: { label: string; href: string };
  } = $props();
</script>

<div class="mx-auto max-w-md rounded-lg border border-dark-4 bg-dark-6 p-8 text-center">
  <div class="mb-3 text-3xl" aria-hidden="true">{icon}</div>
  <h2 class="mb-1 text-lg font-semibold text-white">{title}</h2>
  <p class="text-sm text-dark-2">{message}</p>
  {#if action}
    <a href={action.href} class="mt-4 inline-block text-sm text-blue-400 hover:underline"
      >{action.label}</a
    >
  {/if}
</div>
