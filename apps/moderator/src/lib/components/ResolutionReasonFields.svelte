<script lang="ts" generics="S extends ResolutionSubject">
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import * as Select from '@civitai/ui/components/ui/select/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import { cn } from '@civitai/ui/utils.js';
  // Used by the `generics=` attribute above, which ESLint cannot see.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  import type { ResolutionSubject } from '@civitai/shared/resolution-reasons';
  import {
    RESOLUTION_NOTE_MAX_LENGTH,
    reasonRequiresNote,
    resolutionReasonsFor,
    type ResolutionVerdict,
    type TextScanLabel,
  } from '@civitai/shared/resolution-reasons';

  let {
    subject,
    verdict,
    idPrefix,
    reason = $bindable(''),
    note = $bindable(''),
    showNote = true,
    labels,
    as = 'chips',
    required = false,
    error = null,
  }: {
    subject: S;
    verdict: ResolutionVerdict<S>;
    /** Unique per mounted picker, so two on one page do not share label targets. */
    idPrefix: string;
    reason?: string;
    note?: string;
    /** Off where the surrounding form already has the note field (the ban form's `detailsInternal`). */
    showNote?: boolean;
    /** The flags being ruled on; reasons bound to another flag are not offered. */
    labels?: readonly TextScanLabel[];
    /** `select`: one dropdown that starts on "Choose a reason…", where a chosen chip is not obvious. */
    as?: 'chips' | 'select';
    /** Says so in the legend; the form's submit stays the one gate. */
    required?: boolean;
    /** The server's refusal of the reason, shown on the field. */
    error?: string | null;
  } = $props();

  const reasons = $derived(resolutionReasonsFor(subject, verdict, labels));
  const chosen = $derived(reasons.find((r) => r.value === reason));
</script>

<fieldset class="grid gap-1.5">
  <legend class="mb-1 text-xs tracking-wide text-dark-2 uppercase">
    Reason{required ? ' (required)' : ''}
  </legend>
  <input type="hidden" name="resolvedReason" value={reason} />
  {#if as === 'select'}
    <Select.Root type="single" bind:value={reason}>
      <Select.Trigger
        id="{idPrefix}-reason"
        class="w-full"
        aria-label="Reason"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${idPrefix}-reason-error` : undefined}
      >
        {#if chosen}{chosen.label}{:else}<span class="text-dark-2">Choose a reason…</span>{/if}
      </Select.Trigger>
      <Select.Content>
        {#each reasons as r (r.value)}
          <Select.Item value={r.value} label={r.label} title={r.description}>{r.label}</Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
  {:else}
    <div class="flex flex-wrap gap-1.5">
      {#each reasons as r (r.value)}
        <button
          type="button"
          title={r.description}
          onclick={() => (reason = r.value)}
          aria-pressed={reason === r.value}
          class={cn(
            'rounded-md border px-2 py-1 text-xs',
            reason === r.value
              ? 'border-primary bg-primary/15 text-white'
              : 'border-dark-4 text-dark-2 hover:bg-dark-5 hover:text-dark-0'
          )}
        >
          {r.label}
        </button>
      {/each}
    </div>
  {/if}
  {#if error}
    <p id="{idPrefix}-reason-error" class="m-0 text-xs text-red-300">{error}</p>
  {/if}
  {#if chosen}
    <p class="text-xs text-dark-2">{chosen.description}</p>
  {/if}
  {#if showNote}
    <Label for="{idPrefix}-note" class="sr-only">Internal note</Label>
    <Textarea
      id="{idPrefix}-note"
      name="internalNotes"
      rows={2}
      maxlength={RESOLUTION_NOTE_MAX_LENGTH}
      bind:value={note}
      required={reasonRequiresNote(reason)}
      placeholder={reasonRequiresNote(reason)
        ? 'Say why (required for Other). Never shown to the user.'
        : 'Internal note (optional). Never shown to the user.'}
    />
  {/if}
</fieldset>
