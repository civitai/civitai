<script lang="ts">
  import { tick } from 'svelte';
  import { BLOCK_REASONS } from '$lib/block-reasons';
  import { modal } from '$lib/modal';

  type Reason = { value: string; label: string };

  // The Blocked reasons unless told otherwise; the report picker passes its own title and reasons. With `noteMax`, a
  // picked reason is only selected (`selected`, which the number keys set too) and a note field opens; Send or Enter
  // hands over the reason and the note.
  let {
    onpick,
    oncancel,
    title = 'Why is it blocked?',
    reasons = BLOCK_REASONS,
    noteMax,
    selected = $bindable(null),
  }: {
    onpick: (reason: string, note?: string) => void;
    oncancel: () => void;
    title?: string;
    reasons?: readonly Reason[];
    noteMax?: number;
    selected?: string | null;
  } = $props();

  let note = $state('');
  let noteField = $state<HTMLInputElement>();

  function choose(reason: string) {
    if (noteMax === undefined) onpick(reason);
    else selected = reason;
  }

  $effect(() => {
    if (selected === null || !noteField) return;
    void tick().then(() => noteField?.focus());
  });

  function send(event: SubmitEvent) {
    event.preventDefault();
    if (selected !== null) onpick(selected, note);
  }
</script>

<!-- On a wide screen this covers the answer row in place; at 640px and under it is a bottom sheet over a dimmed page. -->
<div class="backdrop" role="presentation" onclick={(event) => event.target === event.currentTarget && oncancel()}>
  <div class="panel" role="dialog" aria-modal="true" aria-labelledby="block-reason-title" tabindex="-1" use:modal={{ onescape: oncancel }}>
    <p id="block-reason-title" class="title" class:hidden={selected !== null}>{title}</p>
    <div class="options" class:compact={selected !== null}>
      {#each reasons as reason, index (reason.value)}
        <button
          type="button"
          class="reason"
          aria-pressed={noteMax === undefined ? undefined : selected === reason.value}
          onclick={() => choose(reason.value)}
          data-autofocus={index === 0 ? '' : undefined}
        >
          <kbd class="key" aria-hidden="true">{index + 1}</kbd>
          <span>{reason.label}</span>
        </button>
      {/each}
    </div>
    {#if noteMax !== undefined && selected !== null}
      <form class="note" onsubmit={send}>
        <input
          bind:this={noteField}
          bind:value={note}
          type="text"
          maxlength={noteMax}
          placeholder="Add details (optional)"
          aria-label="Add details (optional)"
          autocomplete="off"
        />
        <button type="submit" class="send">Send</button>
      </form>
    {/if}
    <button type="button" class="cancel" onclick={oncancel}>Cancel<span class="esc">&nbsp;·&nbsp;Esc</span></button>
  </div>
</div>

<style>
  .backdrop {
    position: absolute;
    inset: 0;
    z-index: 10;
    display: flex;
  }
  .panel {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    gap: 12px;
    min-width: 0;
    padding: 0 8px;
    border: 1px solid var(--io-crimson);
    border-radius: 6px;
    background: var(--io-surface);
  }
  .title {
    flex: none;
    margin: 0;
    color: var(--io-crimson-text);
    font: 600 11px/1.2 var(--io-font-ui);
    letter-spacing: 2px;
    text-transform: uppercase;
  }
  .options {
    display: flex;
    flex: 1 1 auto;
    gap: 8px;
    min-width: 0;
  }
  .reason {
    display: flex;
    flex: 1 1 0;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-width: 0;
    height: 32px;
    padding: 0 8px;
    border: 1px solid var(--io-gold-muted);
    border-radius: 6px;
    background: var(--io-bg);
    color: var(--io-parchment);
    font: 700 13px/1 var(--io-font-ui);
  }
  .reason:hover,
  .reason:focus-visible {
    border-color: var(--io-gold);
  }
  /* The only sign of which reason Send submits once the title is hidden, so filled like the mobile tap state. */
  .reason[aria-pressed='true'] {
    border-color: var(--io-gold);
    background: var(--io-gold);
    color: var(--io-bg);
  }
  /* Out of sight once a reason is picked, to make room for the note; still the dialog's name. */
  .title.hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .options.compact {
    flex: none;
  }
  .options.compact .reason {
    flex: none;
  }
  .note {
    display: flex;
    flex: 1 1 auto;
    gap: 8px;
    min-width: 0;
  }
  .note input {
    flex: 1 1 auto;
    min-width: 0;
    height: 32px;
    padding: 0 8px;
    border: 1px solid var(--io-gold-muted);
    border-radius: 6px;
    background: var(--io-bg);
    color: var(--io-parchment);
    font: 400 13px/1 var(--io-font-ui);
  }
  .note input::placeholder {
    color: var(--io-parchment-muted);
  }
  .note input:focus-visible {
    border-color: var(--io-gold);
    outline-offset: 0;
  }
  .send {
    flex: none;
    height: 32px;
    padding: 0 12px;
    border: 1px solid var(--io-gold);
    border-radius: 6px;
    background: var(--io-gold);
    color: var(--io-bg);
    font: 700 13px/1 var(--io-font-ui);
  }
  .send:hover:not(:disabled) {
    background: color-mix(in srgb, var(--io-gold) 88%, white);
  }
  .key {
    display: grid;
    flex: none;
    place-items: center;
    width: 20px;
    height: 20px;
    border-radius: 6px;
    background: var(--io-surface);
    color: var(--io-parchment-muted);
    font: 700 12px/1 var(--io-font-ui);
  }
  .cancel {
    flex: none;
    min-height: 0;
    padding: 4px 0;
    border: 0;
    background: none;
    color: var(--io-parchment-muted);
    font: 400 12px/1.2 var(--io-font-ui);
    white-space: nowrap;
  }
  .cancel:hover {
    background: none;
    color: var(--io-parchment);
  }

  @media (max-width: 40rem) {
    .backdrop {
      position: fixed;
      z-index: 30;
      align-items: flex-end;
      background: rgb(14 12 9 / 0.82);
    }
    .panel {
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
      padding: 16px 16px max(16px, env(safe-area-inset-bottom));
      border-width: 1px 0 0;
      border-radius: 12px 12px 0 0;
    }
    .options {
      flex-direction: column;
    }
    .reason {
      flex: none;
      justify-content: flex-start;
      height: 48px;
      font-size: 15px;
    }
    .note {
      flex-direction: column;
    }
    .note input,
    .send {
      flex: none;
      height: 48px;
      font-size: 15px;
    }
    /* 16px keeps iOS from zooming in on focus. */
    .note input {
      font-size: 16px;
    }
    .cancel {
      min-height: 44px;
    }
    .esc {
      display: none;
    }
  }
  @media (max-width: 40rem), (hover: none) {
    .key {
      display: none;
    }
  }
</style>
