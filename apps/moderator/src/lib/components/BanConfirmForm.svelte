<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { browser } from '$app/environment';
  import { SSR_PENDING } from '$lib/ssr-pending';
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Checkbox } from '@civitai/ui/components/ui/checkbox/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import * as Select from '@civitai/ui/components/ui/select/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import {
    BAN_REASONS,
    BAN_REASONS_REMOVING_CONTENT,
    alwaysRemovesMedia,
    type BanReasonCode,
  } from '$lib/enforcement';
  import { num } from '$lib/format';

  let {
    userId,
    username,
    action = '?/ban',
    enhancer,
    busy = false,
    canConfirm = true,
    noteRequired = false,
    onCancel,
    prompt,
    hidden,
  }: {
    userId: number;
    username: string | null;
    action?: string;
    enhancer: SubmitFunction;
    busy?: boolean;
    /** False while a field the page added through `prompt` is still unfilled. */
    canConfirm?: boolean;
    noteRequired?: boolean;
    onCancel: () => void;
    /** What the ban does on THIS page, beyond the shared consequences. */
    prompt?: Snippet;
    /** Extra hidden inputs the page's action needs alongside the ban fields. */
    hidden?: Snippet;
  } = $props();

  let reasonCode = $state('');
  let internalNote = $state('');
  let removeModels = $state(true);
  let removeMedia = $state(false);
  let removeComments = $state(false);
  const uid = $props.id();

  // A toggle the moderator touched is theirs and survives a reason change; one this preset ticked is
  // undone when they pick a reason that does not remove content. Latching both alike is how a SpamBot
  // pick followed by a switch to Harassment silently blocks every image on a reason that never asked to.
  // `removeModels` is absent on purpose: it defaults on for every ban already.
  let mediaTouched = $state(false);
  let commentsTouched = $state(false);

  const pickReason = (value: string) => {
    reasonCode = value;
    const removesContent = BAN_REASONS_REMOVING_CONTENT.includes(value as BanReasonCode);
    if (!mediaTouched) removeMedia = removesContent;
    if (!commentsTouched) removeComments = removesContent;
  };

  // No opt-out for these: the box shows ticked and locked, and the server removes the media anyway.
  const mediaLocked = $derived(alwaysRemovesMedia(reasonCode));
  const mediaRemoved = $derived(removeMedia || mediaLocked);

  const removesAnything = $derived(removeModels || mediaRemoved || removeComments);

  // What this ban actually takes down. Derived so opening the form on a different account re-asks, and
  // so a slow count never blocks the form from rendering.
  const preview = $derived(
    browser
      ? fetch(`/api/ban-preview/${userId}`).then((r): Promise<{ imageCount: number; modelCount: number }> => {
          if (!r.ok) throw new Error(String(r.status));
          return r.json();
        })
      : SSR_PENDING
  );
</script>

<form method="POST" {action} use:enhance={enhancer}>
  <!-- The SUBJECT is not posted from here. Each page supplies a key it owns (a restriction id, a model
       id, its own user id) through `hidden` and resolves the account server-side: a posted account id is
       one an edited form can change, and this action ends accounts. -->
  {@render hidden?.()}
  <div class="rounded-md border border-red-500/40 bg-red-500/10 p-3">
    <p class="mb-2 text-sm text-white">
      Ban <strong>{username ?? userId}</strong>? Unpublishes their models and notifies them. Images
      stay up unless the reason is a minor-safety one, or you tick below.
    </p>
    {@render prompt?.()}

    {#await preview}
      <p class="mb-2 text-xs text-dark-2">Counting what this would take down…</p>
    {:then counts}
      {#if counts}
        <p class="mb-2 text-sm text-dark-0">
          This account has <strong>{num(counts.modelCount)}</strong> live
          {counts.modelCount === 1 ? 'model' : 'models'} and
          <strong>{num(counts.imageCount)}</strong>
          {counts.imageCount === 1 ? 'image' : 'images'}.
        </p>
      {/if}
    {:catch}
      <p class="mb-2 text-xs text-amber-300">Could not count this account's content.</p>
    {/await}

    <!-- Function binding, not `bind:value`: picking a reason must also preset the removal toggles. -->
    <Select.Root type="single" name="reasonCode" bind:value={() => reasonCode, pickReason}>
      <Select.Trigger class="mb-2 w-full">{reasonCode || 'Reason code (optional)'}</Select.Trigger>
      <Select.Content>
        {#each BAN_REASONS as reason (reason)}
          <Select.Item value={reason}>{reason}</Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>

    <Textarea
      name="detailsInternal"
      rows={2}
      required={noteRequired}
      placeholder={noteRequired ? 'Internal notes (required)' : 'Internal notes (optional)'}
      bind:value={internalNote}
    />
    <!-- PUBLIC: the main app renders `detailsExternal` on the banned profile to every visitor. -->
    <Textarea
      name="detailsExternal"
      rows={2}
      placeholder="Public reason (optional)"
      aria-describedby="ban-public-note-{uid}"
      class="mt-2"
    />
    <p id="ban-public-note-{uid}" class="mt-1 text-xs text-amber-300">
      Anyone can read the public reason on their profile. Keep moderator notes in the internal box.
    </p>

    <div class="mt-2 flex items-center gap-2" data-touch-target>
      <Checkbox
        id="ban-remove-media-{uid}"
        name="removeMedia"
        disabled={mediaLocked}
        bind:checked={() => mediaRemoved, (v) => ((mediaTouched = true), (removeMedia = v))}
      />
      <Label for="ban-remove-media-{uid}" class="font-normal text-dark-0">
        {mediaLocked ? 'Their images are always removed for this reason' : 'Also remove their images'}
      </Label>
    </div>
    <div class="mt-2 flex items-center gap-2" data-touch-target>
      <Checkbox
        id="ban-remove-models-{uid}"
        name="removeModels"
        bind:checked={() => removeModels, (v) => (removeModels = v)}
      />
      <Label for="ban-remove-models-{uid}" class="font-normal text-dark-0">
        Unpublish their models
      </Label>
    </div>
    <div class="mt-2 flex items-center gap-2" data-touch-target>
      <Checkbox
        id="ban-remove-comments-{uid}"
        name="removeComments"
        bind:checked={() => removeComments, (v) => ((commentsTouched = true), (removeComments = v))}
      />
      <Label for="ban-remove-comments-{uid}" class="font-normal text-dark-0">
        Remove their comments
      </Label>
    </div>

    {#if removesAnything}
      <p class="mt-2 rounded border border-red-500/50 bg-red-500/15 p-2 text-sm text-white">
        <strong>Confirming takes down their content.</strong>
        {#await preview then counts}
          {#if counts}
            {[
              removeModels ? `${num(counts.modelCount)} model${counts.modelCount === 1 ? '' : 's'}` : null,
              mediaRemoved ? `${num(counts.imageCount)} image${counts.imageCount === 1 ? '' : 's'}` : null,
              removeComments ? 'every comment' : null,
            ]
              .filter(Boolean)
              .join(', ')} will be removed.
          {/if}
        {:catch}
          <!-- The count failing must not take the warning with it: what is ticked still goes. -->
        {/await}
        Untick anything you want left up.
      </p>
    {/if}
    {#if reasonCode === 'Other'}
      <p class="mt-2 text-xs text-amber-300">
        “Other” needs an internal note saying what the ban is for.
      </p>
    {/if}

    <!-- The single-account ban path. Floored for the same reason as the bulk one on
         `routes/retool/bulk-ban/+page.svelte`, which renders this form on the same page. -->
    <div class="mt-2 flex gap-2">
      <Button type="submit" size="sm" variant="destructive" disabled={busy || !canConfirm || (noteRequired && !internalNote.trim())} data-touch-target>
        {busy ? 'Working…' : 'Confirm ban'}
      </Button>
      <Button type="button" size="sm" variant="outline" onclick={onCancel} data-touch-target>
        Cancel
      </Button>
    </div>
  </div>
</form>
