<script lang="ts">
  import { enhance } from '$app/forms';
  import { CASE_DECISIONS, caseDecisionLabel } from '@civitai/moderation/schema';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '@civitai/ui/components/ui/table/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { dateTime, LINK_CLASS } from '$lib/format';
  import { reopenConfirmText } from '$lib/cases/reopen-confirm';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  type Result = {
    scope?: string;
    error?: string;
    cases?: number;
    notices?: number;
    publicRef?: string;
    partyNotified?: boolean;
    partyEnded?: boolean;
  };
  const PANEL = 'rounded-xl border border-dark-4 bg-dark-6 p-5';
  const NO_RUN_TEXT: Record<string, string> = {
    near_copy: 'Near-copy (not removed)',
    style_only: 'Style only (intake decides)',
  };
  const result = $derived(form as Result | null);
</script>

<svelte:head><title>Takedown Cases</title></svelte:head>

<div class="space-y-6 p-4">
  <h1 class="text-xl font-semibold text-white">Takedown cases</h1>

  {#if data.storeError}
    <ErrorAlert message={data.storeError} />
  {/if}

  <section class="space-y-2 {PANEL}">
    {#if data.brake.paused}
      <p class="text-sm">
        <Badge variant="destructive">Sends paused</Badge>
        {data.brake.reason} ({data.brake.by === 'system' ? 'automatic' : `user ${data.brake.by}`},
        {dateTime(data.brake.at)})
      </p>
      {#if data.grants.unpause}
        <form method="POST" action="?/resume" use:enhance>
          <Button type="submit" variant="outline">Resume sends</Button>
        </form>
      {:else}
        <p class="text-sm text-dark-2">Only the Mod Lead can resume sends.</p>
      {/if}
    {:else if data.grants.act}
      <form method="POST" action="?/pause" use:enhance class="flex gap-2">
        <Input name="reason" placeholder="Why pause?" required class="max-w-sm" />
        <Button type="submit" variant="destructive">Pause all sends</Button>
      </form>
    {/if}
  </section>

  {#if result?.error}
    <p class="text-sm text-red-300">{result.error}</p>
  {:else if result?.scope === 'import'}
    <p class="text-sm text-dark-0">Imported {result.cases} cases and {result.notices} notices.</p>
  {:else if result?.scope === 'undo'}
    <p class="text-sm text-dark-0">Removed the import: {result.cases} cases.</p>
  {:else if result?.scope === 'pause'}
    <p class="text-sm text-dark-0">Sends paused.</p>
  {:else if result?.scope === 'resume'}
    <p class="text-sm text-dark-0">Sends resumed.</p>
  {:else if result?.scope === 'decide'}
    <p class="text-sm text-dark-0">Closed {result.publicRef}.</p>
  {:else if result?.scope === 'reopen'}
    <p class="text-sm text-dark-0">
      Reopened {result.publicRef}.
      {#if result.partyEnded}
        A party had ended this case, so its clocks stay stopped.
      {/if}
      {#if result.partyNotified}
        A notice was sent after the decision: the parties may need to be told it is reopened.
      {/if}
    </p>
  {/if}

  <Table>
    <TableHeader>
      <TableRow>
        <TableHead>Batch</TableHead>
        <TableHead>Cases</TableHead>
        <TableHead>Sent</TableHead>
        <TableHead>Imported</TableHead>
        <TableHead></TableHead>
      </TableRow>
    </TableHeader>
    <TableBody>
      {#each data.batches as batch (batch.batchId)}
        <TableRow>
          <TableCell>
            <a class={LINK_CLASS} href="/cases/batch/{batch.batchId}">{batch.batchId}</a>
          </TableCell>
          <TableCell>{batch.cases}</TableCell>
          <TableCell>{batch.sent} of {batch.notices}</TableCell>
          <TableCell>{dateTime(new Date(batch.importedAt))}</TableCell>
          <TableCell>
            {#if data.grants.act && batch.sent === 0}
              <form
                method="POST"
                action="?/undo"
                use:enhance={({ cancel }) => {
                  if (!confirm(`Delete every case and notice of ${batch.batchId}?`)) cancel();
                }}
              >
                <input type="hidden" name="batchId" value={batch.batchId} />
                <Button type="submit" variant="outline" size="sm">Undo import</Button>
              </form>
            {/if}
          </TableCell>
        </TableRow>
      {:else}
        <TableRow><TableCell colspan={5} class="text-dark-2">No batches.</TableCell></TableRow>
      {/each}
    </TableBody>
  </Table>

  {#if data.verdictQueuesError}
    <h2 class="text-lg font-semibold text-white">Needs verdict</h2>
    <ErrorAlert message="The verdict lists did not load: {data.verdictQueuesError}" />
  {:else if data.verdictQueues}
    {@const q = data.verdictQueues}
    <h2 class="text-lg font-semibold text-white">Needs verdict</h2>
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Case</TableHead>
          <TableHead>Received</TableHead>
          <TableHead>Targets waiting</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {#each q.needsVerdict as c (c.publicRef)}
          <TableRow>
            <TableCell>
              <a class={LINK_CLASS} href="/cases/{c.publicRef}">{c.publicRef}</a>
              {#if c.isTest}<Badge variant="secondary">test</Badge>{/if}
            </TableCell>
            <TableCell>{dateTime(c.receivedAt)}</TableCell>
            <TableCell>{c.waiting}{c.unsure ? ` (${c.unsure} unsure)` : ''}</TableCell>
          </TableRow>
        {:else}
          <TableRow><TableCell colspan={3} class="text-dark-2">Nothing waits on a verdict.</TableCell></TableRow>
        {/each}
      </TableBody>
    </Table>

    <h2 class="text-lg font-semibold text-white">Verdicts awaiting intake</h2>
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Case</TableHead>
          <TableHead>Target</TableHead>
          <TableHead>Verdict</TableHead>
          <TableHead>By</TableHead>
          <TableHead>When</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {#each q.awaitingIntake as v (v.targetId)}
          <TableRow>
            <TableCell>
              <a class={LINK_CLASS} href="/cases/{v.publicRef}">{v.publicRef}</a>
              {#if v.isTest}<Badge variant="secondary">test</Badge>{/if}
            </TableCell>
            <TableCell>{v.targetId}</TableCell>
            <TableCell>{NO_RUN_TEXT[v.verdict] ?? v.verdict}</TableCell>
            <TableCell>{v.actorId ?? ''}</TableCell>
            <TableCell>{dateTime(v.at)}</TableCell>
          </TableRow>
        {:else}
          <TableRow><TableCell colspan={5} class="text-dark-2">No verdicts wait on intake.</TableCell></TableRow>
        {/each}
      </TableBody>
    </Table>
  {/if}

  <h2 class="text-lg font-semibold text-white">Filed requests</h2>
  <Table>
    <TableHeader>
      <TableRow>
        <TableHead>Case</TableHead>
        <TableHead>Request</TableHead>
        <TableHead>State</TableHead>
        <TableHead>Received</TableHead>
        <TableHead>Due</TableHead>
        <TableHead>Receipt</TableHead>
        <TableHead>Decision</TableHead>
      </TableRow>
    </TableHeader>
    <TableBody>
      {#each data.filed as c (c.publicRef)}
        <TableRow>
          <TableCell>
            <a class={LINK_CLASS} href="/cases/{c.publicRef}" data-sveltekit-preload-data="off"
              >{c.publicRef}</a
            >
            {#if c.minor}<Badge variant="destructive">Minor</Badge>{/if}
            {#if c.isTest}<Badge variant="outline">Test</Badge>{/if}
          </TableCell>
          <TableCell>{c.title}</TableCell>
          <TableCell>{c.state}</TableCell>
          <TableCell>{dateTime(new Date(c.receivedAt))}</TableCell>
          <TableCell>{c.dueAt ? dateTime(new Date(c.dueAt)) : '—'}</TableCell>
          <TableCell>{c.receiptUnsent ? 'not sent' : (c.receipt ?? '—')}</TableCell>
          <TableCell>
            {#if c.decision}
              <div>{caseDecisionLabel(c.decision)}</div>
              {#if c.decidedAt}<div class="text-xs text-dark-2">{dateTime(new Date(c.decidedAt))}</div>{/if}
              {#if data.grants.act}
                <form
                  method="POST"
                  action="?/reopen"
                  class="mt-1 flex gap-1"
                  use:enhance={({ cancel }) => {
                    if (!confirm(reopenConfirmText(c))) cancel();
                  }}
                >
                  <input type="hidden" name="publicRef" value={c.publicRef} />
                  <Input
                    name="reason"
                    placeholder="Why reopen? No names or personal details"
                    required
                    maxlength={300}
                    class="h-8 w-56"
                  />
                  <Button type="submit" variant="outline" size="sm">Reopen</Button>
                </form>
              {/if}
            {:else if data.grants.act}
              <form
                method="POST"
                action="?/decide"
                class="flex gap-1"
                use:enhance={({ formData, cancel }) => {
                  const label = caseDecisionLabel(String(formData.get('decision')));
                  if (!confirm(`Close ${c.publicRef} as "${label}"? Its clocks stop.`)) cancel();
                }}
              >
                <input type="hidden" name="publicRef" value={c.publicRef} />
                <select
                  name="decision"
                  required
                  class="rounded bg-dark-5 px-1 py-0.5 text-sm text-dark-0"
                >
                  <option value="" selected disabled>Decision…</option>
                  {#each Object.entries(CASE_DECISIONS) as [value, label] (value)}
                    <option {value}>{label}</option>
                  {/each}
                </select>
                <Button type="submit" variant="outline" size="sm">Close</Button>
              </form>
            {:else}
              —
            {/if}
          </TableCell>
        </TableRow>
      {:else}
        <TableRow><TableCell colspan={7} class="text-dark-2">No filed requests.</TableCell></TableRow>
      {/each}
    </TableBody>
  </Table>

  {#if data.grants.act}
    <form method="POST" action="?/import" enctype="multipart/form-data" use:enhance class="flex gap-2">
      <Input type="file" name="file" accept="application/json" required class="max-w-sm" />
      <Button type="submit">Import batch</Button>
    </form>
  {/if}
</div>
