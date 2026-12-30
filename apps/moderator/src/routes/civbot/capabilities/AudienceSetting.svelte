<script lang="ts">
  import { tick } from 'svelte';
  import { enhance } from '$app/forms';
  import {
    CIVBOT_AUDIENCE_LABELS,
    CIVBOT_AUDIENCES,
    CIVBOT_UNAVAILABLE_AUDIENCES,
    type CivBotAudience,
  } from '@civitai/shared/civbot';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { RadioGroup, RadioGroupItem } from '@civitai/ui/components/ui/radio-group/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import { actionError } from '$lib/post-action';

  let { audience, canEdit }: { audience: CivBotAudience; canEdit: boolean } = $props();

  // The value posted while a save is in flight; the page data takes over again once it settles.
  let pending = $state<CivBotAudience | null>(null);
  const selected = $derived(pending ?? audience);
  let form: HTMLFormElement;

  async function choose(value: string) {
    if (value === selected) return;
    pending = value as CivBotAudience;
    // The hidden input must show the new value before the form posts it.
    await tick();
    form.requestSubmit();
  }
</script>

<form
  bind:this={form}
  method="POST"
  action="?/audience"
  use:enhance={() => {
    return async ({ result, update }) => {
      if (result.type === 'success') toast.success('Audience saved');
      else
        toast.error(
          result.type === 'failure'
            ? actionError(result.data, 'The audience could not be saved.')
            : 'The audience could not be saved. Try again.'
        );
      await update({ reset: false });
      pending = null;
    };
  }}
>
  <input type="hidden" name="audience" value={selected} />
  <fieldset class="grid gap-2 py-3">
    <legend id="civbot-audience-label" class="text-sm font-medium text-dark-0">Audience</legend>
    <p class="text-xs text-dark-2">
      Who, of the users the Flipt flag <code>civbot</code> is on for, may use CivBot; moderators
      always may. The audience applies only once <code>civbot</code> is a variant flag whose rules
      include its segment; while it is a boolean flag, only moderators get CivBot. Takes effect
      within about 2 minutes.
    </p>
    <RadioGroup
      class="mt-1 gap-2"
      aria-labelledby="civbot-audience-label"
      bind:value={() => selected, choose}
      disabled={!canEdit || pending !== null}
    >
      {#each CIVBOT_AUDIENCES as option (option)}
        {@const unavailable = CIVBOT_UNAVAILABLE_AUDIENCES[option]}
        <div class="flex items-start gap-2">
          <RadioGroupItem
            value={option}
            id="civbot-audience-{option}"
            class="mt-0.5"
            disabled={!!unavailable}
          />
          <Label for="civbot-audience-{option}" class="flex flex-col font-normal text-dark-1">
            <span>{CIVBOT_AUDIENCE_LABELS[option]}</span>
            {#if unavailable}<span class="text-xs text-dark-2">{unavailable}</span>{/if}
          </Label>
        </div>
      {/each}
    </RadioGroup>
  </fieldset>
</form>
