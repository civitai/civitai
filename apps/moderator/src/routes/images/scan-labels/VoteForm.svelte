<script lang="ts">
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import {
    BLOCK_REASONS,
    CSAM_HOLD_REASON,
    REASON_COMMENT_MAX,
    REASON_NEEDING_COMMENT,
    type BlockReason,
  } from '$lib/scan-labels';
  import { voteKeyAction } from './vote-keys';

  let {
    token,
    submitting,
    mediaFailed = false,
    onsubmit,
  }: {
    token: string;
    submitting: boolean;
    /** The card's media failed to load: Skip is offered first, and a skip says so. */
    mediaFailed?: boolean;
    onsubmit: SubmitFunction;
  } = $props();

  // Mounted per item (the parent keys it), so none of this carries over to the next image.
  let picking = $state(false);
  // The reasons that take a second step before submitting. One CSAM vote removes the image from every
  // moderator's queue, so it needs a confirming click.
  let step = $state<'comment' | 'csam' | null>(null);
  let comment = $state('');
  let confirmingSkip = $state(false);
  let form = $state<HTMLFormElement | null>(null);

  const stepFor = (id: BlockReason) =>
    id === REASON_NEEDING_COMMENT ? 'comment' : id === CSAM_HOLD_REASON ? 'csam' : null;

  const submitWith = (selector: string) => {
    if (!form || submitting) return;
    form.requestSubmit(form.querySelector<HTMLButtonElement>(selector));
  };

  const choose = (id: BlockReason) => {
    step = stepFor(id);
    if (!step) submitWith(`button[name="reason"][value="${id}"]`);
  };

  const cancel = () => {
    picking = false;
    step = null;
    confirmingSkip = false;
  };

  const onKeydown = (e: KeyboardEvent) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (
      e.key !== 'Escape' &&
      target?.closest('input, textarea, select, [role="combobox"], [role="listbox"]')
    )
      return;
    const action = voteKeyAction(e.key, { picking, confirmingSkip, reasons: BLOCK_REASONS.length });
    if (action.kind === 'cancel') cancel();
    else if (action.kind === 'pick') picking = true;
    else if (action.kind === 'clear') submitWith('button[name="block"][value="0"]');
    else if (action.kind === 'confirm-skip') {
      e.preventDefault();
      confirmingSkip = true;
    } else if (action.kind === 'reason') {
      e.preventDefault();
      choose(BLOCK_REASONS[action.index].id);
    }
  };
</script>

<svelte:window onkeydown={onKeydown} />

<form method="POST" action="?/vote" use:enhance={onsubmit} bind:this={form} class="flex flex-col gap-3">
  <input type="hidden" name="token" value={token} />
  {#if confirmingSkip}
    <div class="flex flex-col gap-2">
      <p class="text-sm text-dark-0">Skip this card? It won’t come back to you.</p>
      {#if mediaFailed}<input type="hidden" name="mediaError" value="1" />{/if}
      <div class="grid grid-cols-2 gap-3">
        <Button type="submit" formaction="?/skip" size="lg" disabled={submitting} autofocus>
          Skip <span class="ml-2 text-xs opacity-70">Enter</span>
        </Button>
        <Button type="button" variant="secondary" size="lg" onclick={cancel}>
          Cancel <span class="ml-2 text-xs opacity-70">Esc</span>
        </Button>
      </div>
    </div>
  {:else if mediaFailed}
    <Button type="button" size="lg" disabled={submitting} onclick={() => (confirmingSkip = true)}>
      Skip this card <span class="ml-2 text-xs opacity-70">S</span>
    </Button>
  {/if}
  {#if confirmingSkip}
    <!-- The confirm step stands alone: no vote control while it is open. -->
  {:else if !picking}
    <div class="grid grid-cols-2 gap-3">
      <Button
        type="button"
        variant="destructive"
        size="lg"
        disabled={submitting}
        onclick={() => (picking = true)}
      >
        Block <span class="ml-2 text-xs opacity-70">B</span>
      </Button>
      <Button
        type="submit"
        name="block"
        value="0"
        variant="secondary"
        size="lg"
        disabled={submitting}
      >
        Don’t block <span class="ml-2 text-xs opacity-70">N</span>
      </Button>
    </div>
  {:else}
    <input type="hidden" name="block" value="1" />
    <div class="flex items-center justify-between">
      <p class="text-sm text-dark-0">Why block it?</p>
      <Button type="button" variant="ghost" size="sm" onclick={cancel}>
        Cancel <span class="ml-2 text-xs opacity-70">Esc</span>
      </Button>
    </div>
    <div class="grid gap-2 sm:grid-cols-2">
      {#each BLOCK_REASONS as reason, i (reason.id)}
        {@const secondStep = stepFor(reason.id) !== null}
        <Button
          type={secondStep ? 'button' : 'submit'}
          name={secondStep ? undefined : 'reason'}
          value={secondStep ? undefined : reason.id}
          variant="outline"
          disabled={submitting}
          class="h-auto flex-col items-start gap-1 whitespace-normal py-2 text-left"
          onclick={secondStep ? () => choose(reason.id) : undefined}
        >
          <span class="text-sm text-dark-0">
            {#if i < 9}<span class="mr-2 text-xs text-dark-2">{i + 1}</span>{/if}{reason.label}
          </span>
          <span class="text-xs font-normal text-dark-2">{reason.help}</span>
        </Button>
      {/each}
    </div>
    {#if step === 'comment'}
      <div class="flex flex-col gap-2">
        <Textarea
          name="reasonComment"
          bind:value={comment}
          maxlength={REASON_COMMENT_MAX}
          placeholder="Which rule, briefly"
          autofocus
        />
        <Button
          type="submit"
          name="reason"
          value={REASON_NEEDING_COMMENT}
          variant="destructive"
          disabled={submitting || !comment.trim()}
        >
          Block as other ToS violation
        </Button>
      </div>
    {/if}
    {#if step === 'csam'}
      <div class="flex flex-col gap-2">
        <p class="text-sm text-dark-0">
          Hold this image for CSAM review? Your vote alone removes it from the queue.
        </p>
        <Button
          type="submit"
          name="reason"
          value={CSAM_HOLD_REASON}
          variant="destructive"
          disabled={submitting}
          autofocus
        >
          Hold for CSAM review
        </Button>
      </div>
    {/if}
  {/if}
  {#if !mediaFailed && !confirmingSkip}
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={submitting}
      onclick={() => (confirmingSkip = true)}
    >
      Skip, no vote <span class="ml-2 text-xs opacity-70">S</span>
    </Button>
  {/if}
</form>
