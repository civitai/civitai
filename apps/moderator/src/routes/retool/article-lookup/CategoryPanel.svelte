<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import * as Select from '@civitai/ui/components/ui/select/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { FormState } from '$lib/form-state.svelte';
  import { dateTime } from '$lib/format';
  import type { ArticleCategory } from '$lib/server/article-category';

  let {
    articleId,
    category,
    canChange,
  }: { articleId: number; category: ArticleCategory; canChange: boolean } = $props();

  let picked = $state('');
  const pickedName = $derived(category.options.find((o) => String(o.id) === picked)?.name);

  const setForm = new FormState({
    onSubmit: () => (clearForm.error = null),
    onSuccess: () => {
      picked = '';
      toast.success('Category changed');
    },
    reload: true,
    reset: false,
  });
  const clearForm = new FormState({
    onSubmit: () => (setForm.error = null),
    onSuccess: () => toast.success('Moderator category removed'),
    reload: true,
  });
  // With no scanned category, lists and boards fall back to the author's pick.
  const returnLabel = $derived(
    category.scanned
      ? `Return to scanned (${category.scanned})`
      : category.authorPicked.length
        ? `Return to the author's pick (${category.authorPicked.join(', ')})`
        : 'Remove category'
  );
  const busy = $derived(setForm.submitting || clearForm.submitting);
  const error = $derived(setForm.error ?? clearForm.error);
</script>

<section class="mb-4 rounded-xl border border-dark-4 bg-dark-6 p-5">
  <h3 class="mb-3 text-sm font-semibold text-white">Category</h3>
  <dl class="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-3">
    <div>
      <dt class="text-xs tracking-wide text-dark-2 uppercase">Author picked</dt>
      <dd class="text-dark-0">{category.authorPicked.join(', ') || '—'}</dd>
    </div>
    <div>
      <dt class="text-xs tracking-wide text-dark-2 uppercase">
        {category.override ? 'Scanned, before the change' : 'Scanned'}
      </dt>
      <dd class="text-dark-0">{category.scanned ?? '—'}</dd>
    </div>
    {#if category.override}
      <div>
        <dt class="text-xs tracking-wide text-dark-2 uppercase">Set by a moderator</dt>
        <dd class="text-dark-0">
          {category.current?.name ?? '—'}
          <span class="block text-xs text-dark-2">
            by {category.override.by ?? 'unknown'}, {dateTime(category.override.at)}
          </span>
        </dd>
      </div>
    {/if}
  </dl>

  {#if canChange}
    <div class="mt-4 flex flex-wrap items-center gap-2 border-t border-dark-4 pt-4">
      <form
        method="POST"
        action="?/setCategory"
        use:enhance={setForm.enhance}
        class="flex items-center gap-2"
      >
        <input type="hidden" name="articleId" value={articleId} />
        <Select.Root type="single" name="categoryId" bind:value={picked} disabled={busy}>
          <Select.Trigger class="w-56" aria-label={pickedName ? `New category: ${pickedName}` : 'New category'}>
            {pickedName ?? 'Choose a category'}
          </Select.Trigger>
          <Select.Content>
            {#each category.options as option (option.id)}
              <Select.Item
                value={String(option.id)}
                label={option.name}
                disabled={!!category.override && option.id === category.current?.id}
              >
                {option.name}
              </Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
        <Button type="submit" disabled={busy || !picked}>Set category</Button>
      </form>
      {#if category.override}
        <form method="POST" action="?/clearCategory" use:enhance={clearForm.enhance}>
          <input type="hidden" name="articleId" value={articleId} />
          <Button type="submit" variant="outline" disabled={busy}>
            {returnLabel}
          </Button>
        </form>
      {/if}
    </div>
    {#if error}<ErrorAlert class="mt-3" message={error} />{/if}
    <p class="mt-2 text-xs text-dark-2">
      Readers, category lists and writer leaderboards get the scanned category, or the author's pick when
      the scan gave none. A category set by a moderator replaces both, and later scans don't change it.
    </p>
  {/if}
</section>
