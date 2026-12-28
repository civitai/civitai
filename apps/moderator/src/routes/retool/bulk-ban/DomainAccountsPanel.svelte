<script lang="ts">
  import { untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Checkbox } from '@civitai/ui/components/ui/checkbox/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { LINK_CLASS, num } from '$lib/format';
  import { userLookupUrl } from '$lib/entity-url';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import SelectionBar from '$lib/components/SelectionBar.svelte';
  import TipButton from '$lib/components/TipButton.svelte';
  import { clipboardFeedback } from '$lib/clipboard.svelte';
  import type { DomainAccounts } from '$lib/server/bulk-ban.service';

  let { initialDomains, onadd }: { initialDomains: string; onadd: (ids: number[]) => void } =
    $props();

  const uid = $props.id();
  const CRITERIA = ['domains', 'localPart', 'usernamePrefix', 'hideBanned'] as const;

  let domains = $state(untrack(() => initialDomains));
  let localPart = $state('');
  let usernamePrefix = $state('');
  let hideBanned = $state(false);

  // What the shown results were searched with. Paging re-sends these, never the boxes, which may
  // have been edited since: page 2 of one search must not be page 1 of another.
  let active = $state<Record<string, string> | null>(null);
  let result = $state<DomainAccounts | null>(null);
  // `before` of each page visited, so Previous returns to exactly the rows it showed.
  let pages = $state<(number | null)[]>([]);
  let total = $state<{ count: number; capped: boolean } | null>(null);
  let error = $state('');
  let notice = $state('');
  let pending = $state(false);

  // Ids, not rows, so the selection survives paging and new searches until it is sent or cleared.
  const selected = new SvelteSet<number>();

  const bannable = (a: { bannedAt: Date | null; deletedAt: Date | null }) =>
    !a.bannedAt && !a.deletedAt;
  const pageBannable = $derived(result?.accounts.filter(bannable).map((a) => a.id) ?? []);

  const submit: SubmitFunction = ({ formData, submitter }) => {
    const kind = (submitter as HTMLElement | null)?.dataset.kind ?? 'search';
    if (kind === 'search' || !active) {
      active = Object.fromEntries(CRITERIA.map((k) => [k, String(formData.get(k) ?? '')]));
      // The rows shown belong to the old criteria; if this search fails they must not stay on
      // screen for Next or Select all matching to pair with the new ones.
      result = null;
      pages = [];
      total = null;
    } else {
      for (const k of CRITERIA) formData.set(k, active[k]);
    }
    const before =
      kind === 'next' ? result?.nextCursor : kind === 'prev' ? pages.at(-2) : null;
    if (before) formData.set('before', String(before));
    else formData.delete('before');
    formData.set('mode', kind === 'all' ? 'all' : 'page');

    pending = true;
    error = '';
    notice = '';
    return async ({ result: r }) => {
      pending = false;
      if (r.type === 'failure') {
        error = String(r.data?.domainError ?? 'The search failed.');
        return;
      }
      if (r.type !== 'success') {
        error = 'The search failed.';
        return;
      }
      if (r.data?.domainIds) {
        const { ids, more } = r.data.domainIds as { ids: number[]; more: boolean };
        for (const id of ids) selected.add(id);
        notice = more
          ? `Selected the newest ${num(ids.length)} bannable accounts; more match. Ban these, then select again.`
          : `Selected all ${num(ids.length)} bannable accounts.`;
        return;
      }
      const page = r.data?.domainPage as DomainAccounts;
      result = page;
      if (kind === 'search') pages = [null];
      else if (kind === 'next') pages = [...pages, before ?? null];
      else if (kind === 'prev') pages = pages.slice(0, -1);
      if (page.total !== null) total = { count: page.total, capped: page.totalCapped };
    };
  };

  const clipboard = clipboardFeedback();

  const send = () => {
    onadd([...selected]);
    selected.clear();
  };
</script>

<!-- Builds a list rather than describing one, like Find tippers, so it is its own section. -->
<section class="mb-4 rounded-xl border border-dark-4 bg-dark-6 p-5">
  <h2 class="mb-1 text-sm font-semibold text-white">Accounts on an email domain</h2>
  <p class="mb-3 text-xs text-dark-2">
    Every account on the domain, newest first, banned and deleted ones marked. A local part matches
    ignoring dots, dashes, underscores and anything after +. Every search is logged.
  </p>
  <form method="POST" action="?/domainAccounts" use:enhance={submit}>
    <div class="grid gap-3 lg:grid-cols-3">
      <label class="flex flex-col gap-1 text-xs text-dark-2">
        Email domains (up to 5)
        <Input name="domains" bind:value={domains} placeholder="mail.example" />
      </label>
      <label class="flex flex-col gap-1 text-xs text-dark-2">
        Local part starts with
        <Input name="localPart" bind:value={localPart} placeholder="3+ characters" />
      </label>
      <label class="flex flex-col gap-1 text-xs text-dark-2">
        Username starts with
        <Input name="usernamePrefix" bind:value={usernamePrefix} placeholder="3+ characters" />
      </label>
    </div>
    <div class="mt-3 flex flex-wrap items-center gap-3">
      <Button type="submit" data-kind="search" disabled={pending}>Search</Button>
      <div class="flex items-center gap-2">
        <Checkbox id="domain-hide-banned-{uid}" name="hideBanned" value="true" bind:checked={hideBanned} />
        <Label for="domain-hide-banned-{uid}" class="text-xs font-normal text-dark-2">
          Hide banned and deleted
        </Label>
      </div>
    </div>

    {#if error}
      <ErrorAlert class="mt-3" message={error} />
    {/if}
    {#if notice}
      <p class="mt-3 text-sm text-dark-1" role="status">{notice}</p>
    {/if}

    {#if result}
      <div class="mt-4 flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-xs tracking-wide text-dark-2 uppercase">
          {#if total}{total.capped ? `${num(total.count)}+` : num(total.count)} accounts{/if}
          · page {num(pages.length)}
        </h3>
        <div class="flex flex-wrap gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={!pageBannable.length}
            onclick={() => pageBannable.forEach((id) => selected.add(id))}
          >
            Select page
          </Button>
          <Button size="xs" variant="outline" type="submit" data-kind="all" disabled={pending}>
            Select all matching
          </Button>
        </div>
      </div>
      {#if result.accounts.length === 0}
        <p class="mt-2 text-sm text-dark-2">No accounts match.</p>
      {:else}
        <ul class="mt-2 max-h-96 space-y-0.5 overflow-y-auto text-sm">
          {#each result.accounts as a (a.id)}
            <li class="flex flex-wrap items-center gap-x-2">
              <Checkbox
                aria-label="Select {a.username ?? `#${a.id}`}"
                disabled={!bannable(a)}
                checked={selected.has(a.id)}
                onCheckedChange={(on) => (on ? selected.add(a.id) : selected.delete(a.id))}
              />
              <a href={userLookupUrl(a.id)} class={LINK_CLASS}>{a.username ?? `#${a.id}`}</a>
              {#if a.bannedAt}<Badge variant="destructive">banned</Badge>{/if}
              {#if a.deletedAt}<Badge variant="secondary">deleted</Badge>{/if}
              <span class="ml-auto text-xs text-dark-2">{a.email ?? '—'}</span>
            </li>
          {/each}
        </ul>
      {/if}
      <div class="mt-2 flex gap-2">
        <Button size="xs" variant="outline" type="submit" data-kind="prev" disabled={pending || pages.length < 2}>
          Previous
        </Button>
        <Button size="xs" variant="outline" type="submit" data-kind="next" disabled={pending || !result.nextCursor}>
          Next
        </Button>
      </div>
    {/if}
  </form>
</section>

{#if selected.size}
  <SelectionBar count={selected.size} onclear={() => selected.clear()}>
    {#snippet actions()}
      <Button
        size="sm"
        variant="outline"
        class="ml-auto"
        onclick={() => clipboard.copy([...selected].join('\n'), 'ids')}
      >
        {clipboard.copied('ids') ? 'Copied' : clipboard.failed('ids') ? 'Copy failed' : 'Copy IDs'}
      </Button>
      <TipButton
        tip="Add the selected accounts to the Bulk Ban list above. Nothing is banned until you run the ban."
        size="sm"
        onclick={send}
      >
        Send {num(selected.size)} to Bulk Ban
      </TipButton>
    {/snippet}
  </SelectionBar>
{/if}
