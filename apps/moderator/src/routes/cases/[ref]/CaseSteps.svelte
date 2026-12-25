<script lang="ts">
  import type { SubmitFunction } from '@sveltejs/kit';
  import { enhance } from '$app/forms';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { dateTime, relativeTime } from '$lib/format';
  import type { ActionData } from './$types';
  import StepDialog, { type DialogTarget, type Step, type StepsView } from './StepDialog.svelte';

  let { view, targets, form }: { view: StepsView; targets: DialogTarget[]; form: ActionData } =
    $props();

  let dialog = $state<{ step: Step | null } | null>(null);
  let busy = $state(false);
  let settling = $state<number | null>(null);
  const enhancer: SubmitFunction = ({ formData }) => {
    busy = true;
    settling = Number(formData.get('owed')) || null;
    return async ({ update }) => {
      await update();
      busy = false;
    };
  };
  const SCOPES = ['undoStep', 'settle', 'markIntimate'];
  const error = $derived(
    form && 'error' in form && SCOPES.includes(String(form.scope)) ? String(form.error) : null
  );
  const early = (s: Step) => !!s.opensAt && new Date(s.opensAt).getTime() > Date.now();
  const late = (t: string | null) => !!t && new Date(t).getTime() <= Date.now();
</script>

<section class="space-y-3 rounded-xl border border-dark-4 bg-dark-6 p-5 text-sm text-dark-0">
  <h2 class="font-semibold text-white">Work this case</h2>
  <p class="text-dark-2">
    These buttons record what was done. They remove nothing and send nothing: notices still go out by
    import batch, and Legal must preview them first.
  </p>
  {#if error && settling === null}<ErrorAlert message={error} />{/if}

  <div class="flex flex-wrap items-center gap-2">
    {#each view.steps as s (s.id)}
      <Button size="sm" variant="outline" class="h-auto min-h-8 max-w-full whitespace-normal text-left" disabled={busy || early(s)} onclick={() => (dialog = { step: s })}
        >{s.label}{early(s) ? `, opens ${dateTime(s.opensAt)}` : ''}</Button
      >
    {/each}
    {#if view.decisions.length}
      <Button size="sm" variant="outline" disabled={busy} onclick={() => (dialog = { step: null })}
        >Decide without a step</Button
      >
    {/if}
    {#if !view.steps.length && !view.decisions.length}
      <span class="text-dark-2">No step is open on this case.</span>
    {/if}
  </div>

  {#if view.undo}
    {#key view.undo.eventId}
    <form method="POST" action="?/undoStep" use:enhance={enhancer} class="flex flex-wrap gap-2">
      <input type="hidden" name="eventId" value={view.undo.eventId} />
      <Input name="reason" required maxlength={1000} placeholder="Why undo?" aria-label="Why undo {view.undo.label}" class="h-8 w-64" />
      <Button type="submit" size="sm" variant="outline" class="h-auto min-h-8 max-w-full whitespace-normal text-left" disabled={busy}
        >Undo "{view.undo.label}"</Button
      >
      <span class="text-dark-2">The person who filed may already have read the state it set.</span>
    </form>
    {/key}
  {/if}

  {#if view.mark}
    <form method="POST" action="?/markIntimate" use:enhance={enhancer} class="space-y-2">
      <input type="hidden" name="on" value={view.mark.on ? '0' : '1'} />
      <p class="text-amber-300">
        {view.mark.on ? 'Treated as an intimate image: remove' : 'If this is an intimate image shared without consent, remove'}
        it by {dateTime(view.mark.deadline)}, including known identical copies.
      </p>
      <div class="flex flex-wrap gap-2">
        {#if view.mark.on}
          <Input
            name="reason"
            required
            maxlength={1000}
            placeholder="Why not?"
            aria-label="Why it is not an intimate image"
            class="h-8 w-64"
          />
        {/if}
        <Button type="submit" size="sm" variant="outline" disabled={busy}
          >{view.mark.on ? 'Stop treating as intimate image' : 'Treat as intimate image'}</Button
        >
      </div>
    </form>
  {/if}

  {#if view.owed.length}
    <h3 class="font-semibold text-white">Still to do by hand</h3>
    <ul class="space-y-3">
      {#each view.owed as o (o.id)}
        <li class="space-y-1">
          <div>
            {o.label} <span class="text-dark-2">(to {o.to}, owed since {relativeTime(o.since)})</span>
            {#if late(o.overdueAt)}<Badge variant="destructive">Overdue</Badge>{/if}
          </div>
          {#if error && settling === o.id}<ErrorAlert message={error} />{/if}
          <div class="flex flex-wrap gap-2">
            <form method="POST" action="?/settle" use:enhance={enhancer} class="flex flex-wrap gap-1">
              <input type="hidden" name="owed" value={o.id} />
              <Input name="doneAt" required maxlength={64} placeholder="Done at (UTC, ...Z)" aria-label="When done: {o.label}" class="h-8 w-48" />
              <Input name="id" required maxlength={300} placeholder="Mail or batch id" aria-label="Mail or batch id: {o.label}" class="h-8 w-40" />
              <Button type="submit" size="sm" variant="outline" disabled={busy}>Done</Button>
            </form>
            <form method="POST" action="?/settle" use:enhance={enhancer} class="flex flex-wrap gap-1">
              <input type="hidden" name="owed" value={o.id} />
              <Input name="reason" required maxlength={1000} placeholder="Why not?" aria-label="Why not: {o.label}" class="h-8 w-40" />
              <Button type="submit" size="sm" variant="outline" disabled={busy}>Not doing this</Button>
            </form>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>

{#if dialog}
  <StepDialog step={dialog.step} {view} {targets} onclose={() => (dialog = null)} />
{/if}
