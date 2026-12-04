<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import * as Card from '@civitai/ui/components/ui/card/index.js';
  import { Separator } from '@civitai/ui/components/ui/separator/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import { NEW_ORDER_VOTE_LIMIT_DEFAULTS } from '@civitai/shared/new-order-config';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import type { ConfigChange } from '$lib/server/knights/config-audit';
  import type { VoteLimitsSettings } from '$lib/server/knights/vote-limits-config.service';
  import { editable } from './editable.svelte';
  import NumberInput from './NumberInput.svelte';
  import { postAction } from './post-action';
  import RecentChanges from './RecentChanges.svelte';
  import SettingRow from './SettingRow.svelte';
  import {
    LIMIT_KEYS,
    LIMIT_ROWS,
    limitDefault,
    seedVoteLimits,
    voteLimitsChangeCount,
    voteLimitsErrors,
    voteLimitsFormData,
    voteLimitsSummary,
    type LimitKey,
  } from './vote-limits-draft';

  let {
    settings,
    lastChange,
  }: {
    /** Null when the system store could not be read: the section shows that and cannot save. */
    settings: VoteLimitsSettings | null;
    lastChange: ConfigChange<Omit<VoteLimitsSettings, 'stored'>> | null;
  } = $props();

  // Keyed on the stored JSON, so a reload that leaves these settings unchanged (a save above) keeps the draft.
  const seedKey = $derived(JSON.stringify(settings));
  const seed = $derived(JSON.parse(seedKey) as VoteLimitsSettings | null);
  let draft = $derived(seed ? editable(seedVoteLimits(seed)) : null);
  let submitting = $state(false);
  let error = $state<string | null>(null);

  const count = $derived(seed && draft ? voteLimitsChangeCount(seed, draft) : 0);
  const errors = $derived(draft ? voteLimitsErrors(draft) : null);
  const invalid = $derived(errors ? Object.values(errors).filter(Boolean).length : 0);

  async function save() {
    if (!seed || !draft) return;
    submitting = true;
    error = null;
    try {
      const result = await postAction('voteLimits', voteLimitsFormData(draft));
      if (result.type === 'failure') {
        error = String(result.data?.error ?? 'The vote limits could not be saved. Try again.');
        return;
      }
      if (result.type !== 'success') {
        error = 'The vote limits could not be saved. Nothing was changed; try again.';
        return;
      }
      toast.success('Saved');
      await invalidateAll();
      // Also clears the draft when the stored JSON came back byte-identical, so the seed did not move.
      if (seed) draft = editable(seedVoteLimits(seed));
    } catch {
      error = 'The vote limits could not be saved. Check your connection and try again.';
    } finally {
      submitting = false;
    }
  }

  const discard = () => {
    if (seed) draft = editable(seedVoteLimits(seed));
    error = null;
  };
</script>

{#snippet limitRow(key: LimitKey)}
  {#if draft && errors}
    <SettingRow
      id="vl-{key}"
      label={LIMIT_ROWS[key].label}
      description={LIMIT_ROWS[key].description}
      custom={draft.limits[key].trim().replaceAll(',', '') !== String(NEW_ORDER_VOTE_LIMIT_DEFAULTS[key])}
      defaultValue={limitDefault(key)}
      defaultHint="Knights uses this while none is saved."
      error={errors[key]}
      onreset={() => {
        if (draft) draft.limits[key] = String(NEW_ORDER_VOTE_LIMIT_DEFAULTS[key]);
      }}
    >
      <NumberInput
        id="vl-{key}"
        unit="votes"
        placeholder=""
        value={draft.limits[key]}
        invalid={Boolean(errors[key])}
        oninput={(value) => {
          if (draft) draft.limits[key] = value;
        }}
      />
    </SettingRow>
  {/if}
{/snippet}

<Card.Root id="vote-limits">
  <Card.Header>
    <Card.Title>Knights vote limits</Card.Title>
    <Card.Description class="text-dark-2">
      Per-player caps the Knights vote gate reads within a minute of a save. Saved on its own,
      separately from the settings above.
    </Card.Description>
  </Card.Header>
  <Card.Content>
    <!-- No edits while a save is in flight; `contents` keeps the layout. -->
    <fieldset disabled={submitting} class="contents">
      {#if !draft}
        <ErrorAlert
          message="The vote limits could not be read, so they cannot be edited now. Reload the page to try again."
        />
      {:else}
        {#each LIMIT_KEYS as key, i (key)}
          {#if i > 0}<Separator />{/if}
          {@render limitRow(key)}
        {/each}
      {/if}
    </fieldset>
  </Card.Content>
  <Card.Footer class="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
    <div class="min-w-0 flex-1">
      <RecentChanges {lastChange} summary={voteLimitsSummary} />
      {#if invalid}
        <p class="text-xs text-red-300">
          Fix {invalid === 1 ? 'the field' : `${invalid} fields`} marked above to save.
        </p>
      {/if}
      {#if error}<ErrorAlert message={error} />{/if}
    </div>
    {#if count > 0}
      <div class="flex gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submitting}
          onclick={discard}
          data-touch-target
        >
          Discard
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={submitting || invalid > 0 || !seed}
          onclick={save}
          data-touch-target
        >
          {submitting ? 'Saving…' : `Save ${count} ${count === 1 ? 'change' : 'changes'}`}
        </Button>
      </div>
    {/if}
  </Card.Footer>
</Card.Root>

