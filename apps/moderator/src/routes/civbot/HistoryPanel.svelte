<script lang="ts">
  import { actionError } from '$lib/post-action';
  import { browser } from '$app/environment';
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Spinner } from '@civitai/ui/components/ui/spinner/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import { cn } from '@civitai/ui/utils.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { lineDiff } from '$lib/line-diff';
  import { SSR_PENDING } from '$lib/ssr-pending';

  type Commit = { sha: string; message: string; date: string | null; author: string | null };

  let {
    history,
    current,
    versionUrl,
    restoreFields,
    canRestore,
  }: {
    history: Commit[];
    /** The file as it is now; null when it is deleted. */
    current: string | null;
    versionUrl: (sha: string) => string;
    /** Posted with the restore, beside `ref`. */
    restoreFields: Record<string, string>;
    canRestore: boolean;
  } = $props();

  let selected = $state<string | null>(null);
  let restoring = $state(false);

  const version = $derived.by((): Promise<{ text: string | null }> | null => {
    if (!selected) return null;
    if (!browser) return SSR_PENDING;
    return fetch(versionUrl(selected)).then(async (response) => {
      if (!response.ok) throw new Error('That version could not be read. Try again.');
      return (await response.json()) as { text: string | null };
    });
  });

  const when = (date: string | null) => (date ? date.slice(0, 16).replace('T', ' ') + ' UTC' : '');
</script>

<section aria-label="History" class="flex flex-col gap-2">
  <h2 class="text-sm font-semibold text-dark-0">History</h2>
  {#if !history.length}
    <p class="text-xs text-dark-2">No commits touch this file yet.</p>
  {:else}
    <ul class="divide-y divide-dark-4 rounded-md border border-dark-4 text-xs">
      {#each history as commit (commit.sha)}
        <li class={cn('flex items-center gap-2 px-2 py-1.5', selected === commit.sha && 'bg-dark-6')}>
          <span class="min-w-0 flex-1 truncate text-dark-0" title={commit.message}>{commit.message}</span>
          <span class="shrink-0 text-dark-2">{commit.author ?? 'unknown'} · {when(commit.date)}</span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onclick={() => (selected = selected === commit.sha ? null : commit.sha)}
          >
            {selected === commit.sha ? 'Hide' : 'View'}
          </Button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if version}
    {#await version}
      <p class="flex items-center gap-2 text-xs text-dark-2"><Spinner class="size-4" /> Reading that version…</p>
    {:then found}
      {#if found.text === null}
        <p class="text-xs text-dark-2">The file did not exist after this commit (it was deleted here).</p>
      {:else}
        {@const diff = lineDiff(current ?? '', found.text)}
        <p class="text-xs text-dark-2">
          {current === null
            ? 'Restoring brings the file back with this content.'
            : 'What restoring this version changes, from the file as it is now:'}
        </p>
        <pre class="max-h-96 overflow-auto rounded-md border border-dark-4 bg-dark-8 p-2 text-xs">{#each diff as line, index (index)}<span
              class={cn(
                'block whitespace-pre-wrap',
                line.kind === 'added' && 'bg-green-500/15 text-green-200',
                line.kind === 'removed' && 'bg-red-500/15 text-red-200'
              )}>{line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}{line.text}</span
            >{/each}</pre>
        {#if canRestore && found.text !== current}
          <form
            method="POST"
            action="?/restore"
            use:enhance={() => {
              restoring = true;
              return async ({ result, update }) => {
                restoring = false;
                if (result.type === 'failure')
                  toast.error(actionError(result.data, 'The version could not be restored.'));
                else if (result.type === 'error') toast.error('The version could not be restored. Try again.');
                await update({ reset: false });
              };
            }}
          >
            <input type="hidden" name="ref" value={selected} />
            {#each Object.entries(restoreFields) as [name, value] (name)}
              <input type="hidden" {name} {value} />
            {/each}
            <Button type="submit" size="sm" disabled={restoring}>Restore this version</Button>
          </form>
        {/if}
      {/if}
    {:catch error}
      <ErrorAlert message={error instanceof Error ? error.message : 'That version could not be read.'} />
    {/await}
  {/if}
</section>
