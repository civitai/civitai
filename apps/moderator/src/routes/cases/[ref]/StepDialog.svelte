<script lang="ts" module>
  import type { PageData } from './$types';

  export type StepsView = NonNullable<PageData['steps']>;
  export type Step = StepsView['steps'][number];
  export type DialogTarget = {
    id: number;
    state: string;
    entityType: string | null;
    entityId: number | null;
  };
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Checkbox } from '@civitai/ui/components/ui/checkbox/index.js';
  import * as Dialog from '@civitai/ui/components/ui/dialog/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { dateTime } from '$lib/format';

  // Mounted per opening, so every answer starts blank: an old tick can't cover new facts.
  let {
    step,
    view,
    targets,
    onclose,
  }: {
    /** null: a Decision made without a step. */
    step: Step | null;
    view: StepsView;
    targets: DialogTarget[];
    onclose: () => void;
  } = $props();

  type Answer = { sent: boolean; sentAt: string; id: string; reason: string };
  type Restored = { gone: boolean; at: string; id: string; reason: string; uploadAllowed: boolean };
  let ticks = $state<Record<string, boolean>>({});
  let notices = $state<Record<string, Answer>>(
    untrack(() =>
      Object.fromEntries(
        [...(step?.notices ?? []), ...(step?.removalNotices ?? [])].map((n) => [
          n.key,
          { sent: !!step?.marksSend, sentAt: '', id: '', reason: '' },
        ])
      )
    )
  );
  let restored = $state<Record<number, Restored>>(
    untrack(() =>
      Object.fromEntries(
        targets.map((t) => [
          t.id,
          { gone: false, at: '', id: '', reason: '', uploadAllowed: false },
        ])
      )
    )
  );
  let unreadable = $state<Record<number, string>>({});
  let copies = $state('');
  let copiesAt = $state('');
  let decision = $state('');
  let reason = $state('');
  let notAccepted = $state<Record<number, boolean>>({});
  let suit = $state({ sentAt: '', id: '' });
  let check = $state({ answer: '', at: '' });
  let busy = $state(false);
  let error = $state<string | null>(null);

  const picks = $derived(!step || step.picks === 'pick');
  const removing = $derived(decision === 'removed' || decision === 'partial');
  const asksCopies = $derived(!!step?.copies || (view.intimate && picks && removing));
  const shownNotices = $derived([
    ...(step?.notices ?? []),
    ...(removing ? (step?.removalNotices ?? []) : []),
  ]);
  const open = $derived(targets.filter((t) => t.state !== 'Removed'));
  const on = (r: Record<string, boolean>) => Object.keys(r).filter((k) => r[k]);
  const name = (t: DialogTarget) =>
    t.entityType && t.entityId != null ? `${t.entityType} ${t.entityId}` : `Item #${t.id}`;
  const payload = $derived(
    JSON.stringify({
      seen: view.seen,
      ...(asksCopies && copies
        ? { copies: copies === 'none' ? { none: true } : { downAt: copiesAt } }
        : {}),
      ...(picks && decision
        ? { decision, reason, notAccepted: decision === 'partial' ? on(notAccepted).map(Number) : [] }
        : {}),
      ...(step && {
        stepId: step.id,
        ticks: on(ticks),
        notices: Object.fromEntries(
          shownNotices.flatMap(({ key }): [string, object][] => {
            const a = notices[key];
            return a.sent
              ? [[key, { sentAt: a.sentAt, id: a.id }]]
              : a.reason.trim()
              ? [[key, { reason: a.reason }]]
              : [];
          })
        ),
        ...(step.asks === 'suit' ? { suit } : {}),
        ...(step.asks === 'restored'
          ? {
              ...(check.answer ? { lawsuitCheck: check } : {}),
              restored: Object.fromEntries(
                Object.entries(restored).map(([id, r]) => [
                  id,
                  r.gone
                    ? {
                        fileGone: true,
                        messageAt: r.at,
                        messageId: r.id,
                        reason: r.reason,
                        uploadAllowed: r.uploadAllowed,
                      }
                    : { restoredAt: r.at, reason: r.reason },
                ])
              ),
            }
          : {}),
        ...(step.asks === 'kept-down'
          ? {
              unreadable: Object.fromEntries(
                Object.entries(unreadable).filter(([, why]) => why.trim())
              ),
            }
          : {}),
      }),
    })
  );
  const SELECT = 'rounded bg-dark-5 px-1 py-0.5 text-sm text-dark-0';
</script>

{#snippet field(
  label: string,
  get: () => string,
  set: (v: string) => void,
  { time = false, optional = false }: { time?: boolean; optional?: boolean } = {}
)}
  <label class="block space-y-1">
    <span>{label}{time ? ' (UTC)' : ''}</span>
    <Input
      bind:value={get, set}
      placeholder={time ? '2026-01-01T12:00:00Z' : undefined}
      maxlength={time ? 64 : 1000}
      required={!optional}
    />
  </label>
{/snippet}

<Dialog.Root bind:open={() => true, (v) => !v && !busy && onclose()}>
  <Dialog.Content class="max-h-[85vh] overflow-y-auto sm:max-w-lg" interactOutsideBehavior="ignore">
    <Dialog.Header>
      <Dialog.Title>{step ? step.label : 'Decide this case'}</Dialog.Title>
      <Dialog.Description>
        This only records it. It does not remove, restore or send anything. The person who filed the
        request sees the case's state, its Decision and each item's state on their page at once.
      </Dialog.Description>
    </Dialog.Header>

    <form
      method="POST"
      action={step ? '?/step' : '?/decide'}
      class="space-y-4 text-sm text-dark-0"
      use:enhance={() => {
        busy = true;
        error = null;
        return async ({ result, update }) => {
          // `update` would show the error page and lose everything typed here.
          if (result.type === 'error') error = 'Not saved. Try again.';
          else await update({ reset: false });
          busy = false;
          if (result.type === 'success') onclose();
          else if (result.type === 'failure') error = String(result.data?.error ?? 'Not saved.');
        };
      }}
    >
      <input type="hidden" name="input" value={payload} />
      {#if step}
        <p>New state: <b>{step.toLabel}</b>.{step.picks === 'removed' ? ' Decision: Removed.' : ''}</p>
        {#if view.standingDecision}
          <p class="text-amber-300">The Decision {view.standingDecision} stays as it is.</p>
        {/if}
        {#each step.checklist as item (item.id)}
          <label class="flex items-start gap-2">
            <Checkbox class="mt-0.5" bind:checked={() => !!ticks[item.id], (v) => (ticks[item.id] = !!v)} />{item.label}
          </label>
        {/each}
      {/if}

      {#if picks}
        <div class="space-y-1">
          <Label for="case-decision">Decision</Label>
          <select id="case-decision" bind:value={decision} class={SELECT} required>
            <option value="" disabled>Pick one</option>
            {#each view.decisions as d (d.value)}<option value={d.value}>{d.label}</option>{/each}
          </select>
        </div>
        {#if decision === 'partial'}
          <fieldset class="space-y-1">
            <legend>Mark each item that is not Removed as not accepted</legend>
            {#each open as t (t.id)}
              <label class="flex items-start gap-2">
                <Checkbox class="mt-0.5" bind:checked={() => !!notAccepted[t.id], (v) => (notAccepted[t.id] = !!v)} />{name(t)} not accepted
              </label>
            {/each}
          </fieldset>
        {/if}
        <Label for="case-reason">Reason: items not accepted, items still up, notices not sent</Label>
        <Textarea id="case-reason" bind:value={reason} rows={2} maxlength={1000} required />
      {/if}

      {#if asksCopies}
        <fieldset class="space-y-1">
          <legend>Known identical copies were checked and are down</legend>
          <select bind:value={copies} class={SELECT} aria-label="Identical copies" required>
            <option value="" disabled>Pick one</option>
            <option value="none">None found</option>
            <option value="down">Found, and all are down</option>
          </select>
          {#if copies === 'down'}
            {@render field('Last copy came down', () => copiesAt, (v) => (copiesAt = v), { time: true })}
          {/if}
        </fieldset>
      {/if}

      {#if step?.asks === 'suit'}
        <p>The email that reported the lawsuit:</p>
        {@render field('Received', () => suit.sentAt, (v) => (suit.sentAt = v), { time: true })}
        {@render field('Mail id', () => suit.id, (v) => (suit.id = v))}
      {:else if step?.asks === 'restored'}
        <fieldset class="space-y-1">
          <legend>Did Legal find a lawsuit notice in the DMCA mailbox on the day of the restore, before it?</legend>
          <select bind:value={check.answer} class={SELECT} aria-label="Lawsuit notice" required>
            <option value="" disabled>Pick one</option>
            <option value="no">No</option>
            <option value="yes">Yes</option>
            <option value="not-checked">Not checked</option>
          </select>
          {@render field('When Legal looked', () => check.at, (v) => (check.at = v), { time: true })}
        </fieldset>
        {#each targets as t (t.id)}
          {@const r = restored[t.id]}
          <fieldset class="space-y-1 rounded border border-dark-4 p-2">
            <legend>{name(t)}</legend>
            <label class="flex items-start gap-2">
              <Checkbox class="mt-0.5" bind:checked={() => !!r.gone, (v) => (r.gone = !!v)} />We no longer have the file
            </label>
            {@render field(
              r.gone ? 'When the uploader was told they may upload it again' : 'When it was restored',
              () => r.at,
              (v) => (r.at = v),
              { time: true }
            )}
            {#if r.gone}
              {@render field('Id of that message', () => r.id, (v) => (r.id = v))}
              <label class="relative flex items-start gap-2">
                <!-- `required` only works with a `name`: without one the checkbox renders no input to validate. -->
                <Checkbox
                  name="uploadAllowed-{t.id}"
                  required
                  class="mt-0.5"
                  bind:checked={() => !!r.uploadAllowed, (v) => (r.uploadAllowed = !!v)}
                />Nothing would block
                the new upload
              </label>
            {/if}
            {@render field(
              r.gone
                ? 'Why the file is gone'
                : 'Reason, only if it was restored early, is not visible, or the site can’t be read',
              () => r.reason,
              (v) => (r.reason = v),
              { optional: !r.gone }
            )}
          </fieldset>
        {/each}
      {:else if step?.asks === 'kept-down'}
        {#each targets as t (t.id)}
          {@render field(
            `${name(t)}: how you know it is down, only if the site can’t be read`,
            () => unreadable[t.id] ?? '',
            (v) => (unreadable[t.id] = v),
            { optional: true }
          )}
        {/each}
      {/if}

      {#each shownNotices as n (n.key)}
        {@const a = notices[n.key]}
        <fieldset class="space-y-1 rounded border border-dark-4 p-2">
          <legend>{n.label}</legend>
          {#if step && !step.marksSend}
            <label class="flex items-start gap-2"><Checkbox class="mt-0.5" bind:checked={() => !!a.sent, (v) => (a.sent = !!v)} />Already sent</label>
          {/if}
          {#if a.sent}
            {@render field('Sent at', () => a.sentAt, (v) => (a.sentAt = v), { time: true })}
            {@render field('Mail or batch id', () => a.id, (v) => (a.id = v))}
          {:else}
            {@render field(
              step?.ends ? 'Why it isn’t sent yet' : 'Why it isn’t sent yet (optional)',
              () => a.reason,
              (v) => (a.reason = v),
              { optional: !step?.ends }
            )}
          {/if}
        </fieldset>
      {/each}
      {#if step?.byHand.length}
        <p class="text-dark-2">Then still to do by hand: {step.byHand.join('; ')}.</p>
      {/if}
      {#if step?.opensAt}<p class="text-dark-2">Opens {dateTime(step.opensAt)}.</p>{/if}

      {#if error}<ErrorAlert message={error} />{/if}
      <Dialog.Footer>
        <Button type="button" variant="outline" disabled={busy} onclick={onclose}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Record'}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
