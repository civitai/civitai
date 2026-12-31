<script lang="ts">
  import RequestCard from './RequestCard.svelte';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const errorFor = (id: string) => (form?.requestId === id ? form.error : null);
</script>

<header class="page-header">
  <h1>Requests</h1>
  <p>
    Questions from the team that need a moderator's eye. An answer doesn't remove or change anything
    by itself.
  </p>
  <p>
    We save your answer with your username and the time, for one year after the question is closed.
    The agent who asked and the moderation leads can read it.
  </p>
</header>

{#if !data.available}
  <p class="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-200">
    Requests are not set up here yet.
  </p>
{:else}
  <div class="flex max-w-3xl flex-col gap-4">
    {#each data.open as request (request.id)}
      <RequestCard {request} error={errorFor(request.id)} />
    {:else}
      <p class="text-dark-2">Nothing is waiting for you.</p>
    {/each}
  </div>

  {#if data.answered.length > 0}
    <h2 class="mt-8 mb-3 text-lg font-semibold text-white">Answered by you</h2>
    <div class="flex max-w-3xl flex-col gap-3">
      {#each data.answered as request (request.id)}
        <RequestCard {request} error={errorFor(request.id)} />
      {/each}
    </div>
  {/if}
{/if}
