<script lang="ts">
  import { untrack } from 'svelte';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import { ownerStatusNote } from '$lib/cases/owner-status';
  import type { PageData } from './$types';

  type TargetLive = NonNullable<NonNullable<PageData['removalLive']>[number]>;

  let {
    target,
    live,
    validAt,
    copyVerdicts,
    enhancer,
    busy,
    disabled,
  }: {
    target: { id: number; state: string };
    /** undefined: not read (the target is not Pending); null: the read failed. */
    live: TargetLive | null | undefined;
    validAt: string | null;
    copyVerdicts: boolean;
    enhancer: SubmitFunction;
    busy: boolean;
    disabled: boolean;
  } = $props();

  /** Seconds, no milliseconds: the form the field's label shows. */
  const utcSeconds = (t: string | Date) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
  // Set once: a reload after another row's action must not overwrite a time being typed here.
  let actedAt = $state(
    untrack(() =>
      live?.kind === 'down' && live.removedAt ? utcSeconds(live.removedAt) : utcSeconds(new Date())
    )
  );
  const id = $derived(`removal-${target.id}`);
</script>

{#if target.state === 'Pending'}
  <form method="POST" action="?/recordRemoval" use:enhance={enhancer} class="space-y-1.5">
    <input type="hidden" name="targetId" value={target.id} />
    <input type="hidden" name="seen" value={target.state} />
    <p class="text-dark-2">
      Records a removal already made in the mod tools. Notices are not sent by this page.
    </p>
    {#if live === null}
      <p class="text-amber-400">Couldn't read the site just now; recording reads it again.</p>
    {:else if live?.kind === 'up'}
      <p class="text-amber-400">
        {live.ownerStatus ? ownerStatusNote(live.ownerStatus) : 'Still live on the site.'} Take it down
        in the mod tools first.
      </p>
    {:else if live?.kind === 'unreadable'}
      <p class="text-amber-400">
        This item can't be checked here. Say in the note how you confirmed it is down.
      </p>
    {/if}
    <Label for="{id}-at">Removed at (UTC, e.g. 2026-01-01T12:00:00Z)</Label>
    <Input id="{id}-at" name="actedAt" bind:value={actedAt} required class="font-mono text-xs" />
    {#if live?.kind === 'down' && live.removedAt}
      <p class="text-dark-2">Prefilled from the {live.source}.</p>
    {/if}
    <Label for="{id}-note" class="sr-only">Note</Label>
    <Textarea
      id="{id}-note"
      name="note"
      rows={2}
      maxlength={1000}
      required
      placeholder="How was it removed, and by whom? (required)"
    />
    {#if validAt}
      <Label for="{id}-why">Why was it removed before the validity ruling?</Label>
      <Textarea
        id="{id}-why"
        name="beforeValidReason"
        rows={2}
        maxlength={1000}
        placeholder="Only when the time above is before Valid ({utcSeconds(validAt)})."
      />
    {/if}
    <Button type="submit" size="xs" variant="outline" {disabled}
      >{busy ? 'Recording…' : 'Record removal'}</Button
    >
  </form>
{:else if target.state === 'Removed'}
  <form method="POST" action="?/clearRemoval" use:enhance={enhancer} class="space-y-1.5">
    <input type="hidden" name="targetId" value={target.id} />
    <p class="text-dark-2">
      Clearing puts the target back to Pending in this record only; it does not restore anything on
      the site.{#if copyVerdicts}
        A copy verdict recorded before this removal keeps its label in the label store; clearing
        does not withdraw it.{/if}
    </p>
    <Label for="{id}-reason" class="sr-only">Reason</Label>
    <Textarea
      id="{id}-reason"
      name="reason"
      rows={2}
      maxlength={1000}
      required
      placeholder="Why is this removal being cleared? (required)"
    />
    <Button type="submit" size="xs" variant="outline" {disabled}
      >{busy ? 'Clearing…' : 'Clear removal'}</Button
    >
  </form>
{/if}
