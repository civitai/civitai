<script lang="ts">
  import { untrack } from 'svelte';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { enhance } from '$app/forms';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { dateTime, LINK_CLASS } from '$lib/format';
  import type { ModeratorRequest } from '$lib/server/mod-requests.service';

  let { request, error }: { request: ModeratorRequest; error: string | null } = $props();

  let note = $state(untrack(() => request.mine?.note ?? ''));
  let saving = $state(false);
  let changing = $state(false);

  const myAnswer = $derived(
    request.mine ? request.options.find((o) => o.id === request.mine?.option)?.label : null
  );
  const asking = $derived(!request.mine || changing);

  const submit: SubmitFunction = () => {
    saving = true;
    return async ({ result, update }) => {
      await update({ reset: false });
      saving = false;
      if (result.type === 'success') changing = false;
    };
  };
</script>

<article class="rounded-xl border border-dark-4 bg-dark-6 p-5">
  <div class="mb-2 flex flex-wrap items-center gap-2">
    <h3 class="text-base font-semibold text-white">{request.title}</h3>
    {#if request.forYou}<Badge>For you</Badge>{/if}
    {#if request.answersNeeded > 1}
      <Badge variant="outline">
        {Math.min(request.answerCount, request.answersNeeded)} of {request.answersNeeded} answers
      </Badge>
    {/if}
    {#if request.dueAt && !request.mine}
      <Badge variant="secondary">Due {dateTime(request.dueAt)}</Badge>
    {/if}
  </div>

  {#if asking}
    <p class="mb-3 text-sm whitespace-pre-line text-dark-0">{request.body}</p>
    {#if request.links.length > 0}
      <div class="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {#each request.links as link, i (i)}
          <a href={link.url} target="_blank" rel="noopener noreferrer" class={LINK_CLASS}>
            {link.label}
          </a>
        {/each}
      </div>
    {/if}

    <form method="POST" action="?/answer" use:enhance={submit}>
      <input type="hidden" name="requestId" value={request.id} />
      {#if request.allowNote}
        <label class="mb-3 flex flex-col gap-1 text-xs text-dark-2">
          Note (optional)
          <Textarea
            name="note"
            rows={2}
            maxlength={2000}
            aria-describedby="note-help-{request.id}"
            bind:value={note}
          />
        </label>
        <p id="note-help-{request.id}" class="-mt-2 mb-3 text-xs text-dark-2">
          Please don't write names, emails or other private details here, and don't describe
          pictures. If this may involve a child, don't write it here; use the normal report.
        </p>
      {/if}
      <div class="flex flex-wrap gap-2">
        {#each request.options as option (option.id)}
          <Button
            type="submit"
            name="option"
            value={option.id}
            variant={request.mine?.option === option.id ? 'default' : 'outline'}
            disabled={saving}
            class="h-auto min-h-9 whitespace-normal text-left"
          >
            {option.label}
          </Button>
        {/each}
        {#if changing}
          <Button variant="ghost" disabled={saving} onclick={() => (changing = false)}>
            Keep my answer
          </Button>
        {/if}
      </div>
    </form>
  {:else if request.mine}
    <p class="text-sm text-dark-2">
      Your answer: <span class="text-dark-0">{myAnswer}</span>, {dateTime(request.mine.at)}
    </p>
    {#if request.mine.note}
      <p class="mt-1 text-sm whitespace-pre-line text-dark-2">{request.mine.note}</p>
    {/if}
    <Button variant="link" size="sm" class="mt-1 px-0" onclick={() => (changing = true)}>
      Change my answer
    </Button>
  {/if}

  {#if error}<ErrorAlert message={error} class="mt-3" />{/if}
</article>
