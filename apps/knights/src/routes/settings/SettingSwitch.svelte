<script lang="ts">
  import { enhance } from '$app/forms';
  import Switch from './Switch.svelte';

  let {
    action,
    field,
    fields = {},
    on: stored,
    labelledby,
    describedby,
    onsaved,
    onerror,
  }: {
    action: string;
    /** The form field carrying `on` or `off`. */
    field: string;
    /** Other fields the action needs, sent as they are. */
    fields?: Record<string, string>;
    on: boolean;
    labelledby: string;
    describedby?: string;
    onsaved: (on: boolean) => void;
    onerror: (message: string) => void;
  } = $props();

  let saving = $state(false);
  // Optimistic: the switch shows the player's choice at the click, at full strength, and only a failure flips it back.
  // A click while a save is on its way changes what is shown at once; the latest choice is sent when that save returns.
  let pending = $state<boolean | null>(null);
  let savedOn = $state<boolean | null>(null);
  let form = $state<HTMLFormElement>();
  let resend = false;
  // The value a resend carries: the choice on screen, not the flip a click asks for.
  let forced: boolean | null = null;
  const on = $derived(pending ?? savedOn ?? stored);
</script>

<form
  method="POST"
  {action}
  bind:this={form}
  use:enhance={({ formData, cancel }) => {
    if (forced !== null) formData.set(field, forced ? 'on' : 'off');
    forced = null;
    const wanted = formData.get(field) === 'on';
    if (saving) {
      pending = wanted;
      resend = true;
      return cancel();
    }
    pending = wanted;
    saving = true;
    return async ({ result, update }) => {
      let saved = false;
      try {
        if (result.type === 'success') {
          savedOn = wanted;
          saved = true;
        } else if (result.type === 'failure') {
          onerror(String(result.data?.message ?? 'Your choice was not saved. Try again.'));
        } else if (result.type === 'error') {
          onerror('Your choice was not saved. Check your connection and try again.');
        } else {
          await update();
        }
      } catch {
        onerror('Your choice was not saved. Try again.');
      } finally {
        saving = false;
        const latest = pending;
        pending = null;
        // A click made during the save: send the choice now shown, unless it is what was just stored.
        if (saved && resend && latest !== null && latest !== savedOn) {
          pending = latest;
          resend = false;
          forced = latest;
          form?.requestSubmit();
        } else {
          resend = false;
          if (saved) onsaved(savedOn === true);
        }
      }
    };
  }}
>
  {#each Object.entries(fields) as [name, value] (name)}
    <input type="hidden" {name} {value} />
  {/each}
  <input type="hidden" name={field} value={on ? 'off' : 'on'} />
  <Switch type="submit" {on} {labelledby} {describedby} busy={saving} />
</form>

