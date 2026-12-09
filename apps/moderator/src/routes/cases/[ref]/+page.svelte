<script lang="ts">
  import { caseDecisionLabel } from '@civitai/moderation/schema';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '@civitai/ui/components/ui/table/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { dateTime as when, LINK_CLASS } from '$lib/format';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
  const c = $derived(data.detail);
  const PANEL = 'rounded-xl border border-dark-4 bg-dark-6 p-5';
  // An imported target's url is unchecked text: only http(s) becomes a link.
  const linkable = (url: string) => /^https?:\/\//i.test(url);
  const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
</script>

<svelte:head><title>Case {data.ref}</title></svelte:head>

<div class="space-y-6 p-4">
  <h1 class="text-xl font-semibold text-white">Case {data.ref}</h1>

  {#if data.storeError}
    <ErrorAlert message={data.storeError} />
  {:else if c}
    <section class="{PANEL} space-y-2 text-sm">
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-white">{c.title ?? c.process}</span>
        <Badge variant="outline">{c.state.label}</Badge>
        {#if c.minor}<Badge variant="destructive">minor</Badge>{/if}
        {#if c.isTest}<Badge variant="secondary">test</Badge>{/if}
        {#if c.imported}<Badge variant="secondary">imported</Badge>{/if}
      </div>
      <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-dark-0">
        <dt class="text-dark-2">Received</dt><dd>{when(c.receivedAt)}</dd>
        <dt class="text-dark-2">Valid</dt><dd>{when(c.validAt)}</dd>
        <dt class="text-dark-2">Due</dt><dd>{when(c.dueAt)}</dd>
        {#if c.restoreWindow}
          <dt class="text-dark-2">Restore window</dt>
          <dd>{when(c.restoreWindow.earliest)} to {when(c.restoreWindow.latest)}</dd>
        {/if}
        <dt class="text-dark-2">Decision</dt>
        <dd>{c.decision ? `${caseDecisionLabel(c.decision)}, ${when(c.decisionAt)}` : 'none yet'}</dd>
        {#if c.relatedCaseRef}
          <dt class="text-dark-2">Possible duplicate</dt>
          <dd>
            <a class={LINK_CLASS} href="/cases/{c.relatedCaseRef}" data-sveltekit-preload-data="off"
              >{c.relatedCaseRef}</a
            >
            {#if c.pii}<span class="text-dark-2">(same email and item, email unverified)</span>{/if}
          </dd>
        {/if}
      </dl>
    </section>

    <section class="{PANEL} space-y-2 text-sm">
      <h2 class="font-semibold text-white">Submitted</h2>
      {#if !c.pii}
        {@const shown = Object.entries(c.details as Record<string, { label: string; value: string }>)}
        {#if shown.length}
          <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-dark-0">
            {#each shown as [k, f] (k)}
              <dt class="text-dark-2">{f.label}</dt><dd>{f.value}</dd>
            {/each}
          </dl>
        {/if}
        <p class="text-dark-2">Contact and other form details need the cases.pii grant.</p>
      {:else}
        <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-dark-0">
          {#each Object.entries((c.submitter ?? {}) as Record<string, unknown>) as [k, v] (k)}
            <dt class="text-dark-2">{k}</dt><dd class="break-all">{show(v)}</dd>
          {/each}
          {#each Object.entries(c.details) as [k, v] (k)}
            <dt class="text-dark-2">{k}</dt><dd class="whitespace-pre-wrap break-all">{show(v)}</dd>
          {/each}
        </dl>
      {/if}
      {#if c.statements.length}
        <ul class="space-y-1 text-dark-0">
          {#each c.statements as s (s.id)}
            <li>
              {'value' in s ? show(s.value) : s.given ? 'given' : 'not given'}:
              <span class="text-dark-2">{s.label}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="space-y-2">
      <h2 class="font-semibold text-white">Targets</h2>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Item</TableHead>
            <TableHead>State</TableHead>
            <TableHead>Acted</TableHead>
            <TableHead>Kept until</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {#each c.targets as t (t.id)}
            <TableRow>
              <TableCell class="break-all">
                {#if t.url == null}
                  {t.entityType ? `${t.entityType} ${t.entityId}` : 'Link hidden (needs cases.pii)'}
                {:else if linkable(t.url)}
                  <a class={LINK_CLASS} href={t.url} rel="noreferrer" target="_blank">{t.url}</a>
                {:else}
                  {t.url}
                {/if}
              </TableCell>
              <TableCell>{t.state}</TableCell>
              <TableCell>{when(t.actedAt)}</TableCell>
              <TableCell>{when(t.keptUntil)}</TableCell>
            </TableRow>
          {:else}
            <TableRow><TableCell colspan={4} class="text-dark-2">No targets.</TableCell></TableRow>
          {/each}
        </TableBody>
      </Table>
    </section>

    <section class="space-y-2">
      <h2 class="font-semibold text-white">Notices</h2>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Notice</TableHead>
            <TableHead>To</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Sent</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {#each c.notices as n (n.id)}
            <TableRow>
              <TableCell>{n.noticeId ?? "—"}{'subject' in n ? `: ${n.subject}` : ''}</TableCell>
              <TableCell>{n.role}{'to' in n && n.to ? ` (${n.to})` : ''}</TableCell>
              <TableCell>{n.status}</TableCell>
              <TableCell>{when(n.sentAt)}</TableCell>
            </TableRow>
          {:else}
            <TableRow><TableCell colspan={4} class="text-dark-2">No notices.</TableCell></TableRow>
          {/each}
        </TableBody>
      </Table>
      {#each c.notices as n (n.id)}
        {#if 'body' in n && n.body}
          <details class="{PANEL} text-sm">
            <summary class="cursor-pointer text-dark-0">{n.noticeId} text</summary>
            <pre class="mt-2 whitespace-pre-wrap break-all text-dark-0">{n.body}</pre>
          </details>
        {/if}
      {/each}
      {#if c.noticesTruncated}<p class="text-sm text-dark-2">Newest 500 shown.</p>{/if}
    </section>

    <section class="space-y-2">
      <h2 class="font-semibold text-white">Timeline</h2>
      <ul class="space-y-1 text-sm text-dark-0">
        {#each c.timeline as e (e.id)}
          <li>
            <span class="text-dark-2">{when(e.at)}</span>
            {e.type}{e.actorId ? ` by ${e.actorId}` : ''}
            {#if 'data' in e && show(e.data) !== '{}'}
              <span class="break-all text-dark-2">{show(e.data)}</span>
            {/if}
          </li>
        {/each}
      </ul>
      {#if c.timelineTruncated}<p class="text-sm text-dark-2">Newest 500 shown.</p>{/if}
    </section>
  {/if}
</div>
