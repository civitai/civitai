<script lang="ts">
  import { untrack } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import * as Card from '@civitai/ui/components/ui/card/index.js';
  import { Separator } from '@civitai/ui/components/ui/separator/index.js';
  import { Switch } from '@civitai/ui/components/ui/switch/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import {
    NEW_ORDER_ABUSE_DETECTION_DEFAULTS,
    NEW_ORDER_VOTE_LIMIT_DEFAULTS,
  } from '@civitai/shared/new-order-config';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import type { ConfigChange } from '$lib/server/knights/config-audit';
  import type { VoteLimitsSettings } from '$lib/server/knights/vote-limits-config.service';
  import ConfirmSaveDialog from './ConfirmSaveDialog.svelte';
  import NumberInput from './NumberInput.svelte';
  import { postAction } from './post-action';
  import RecentChanges from './RecentChanges.svelte';
  import SettingRow from './SettingRow.svelte';
  import {
    FLAG_KEYS,
    LIMIT_KEYS,
    LIMIT_ROWS,
    limitDefault,
    needsSmiteConfirm,
    seedVoteLimits,
    SMITE_KEYS,
    THRESHOLD_ROWS,
    thresholdDefault,
    voteLimitsChangeCount,
    voteLimitsErrors,
    voteLimitsFormData,
    voteLimitsSummary,
    type LimitKey,
    type ThresholdKey,
  } from './vote-limits-draft';

  let {
    settings,
    lastChange,
  }: {
    /** Null when the system store could not be read: the section shows that and cannot save. */
    settings: VoteLimitsSettings | null;
    lastChange: ConfigChange<Omit<VoteLimitsSettings, 'stored'>> | null;
  } = $props();

  // Seeded once: the page re-keys this component when the stored settings change after a save.
  const seed = untrack(() => settings);
  let draft = $state(seed ? seedVoteLimits(seed) : null);
  let submitting = $state(false);
  let error = $state<string | null>(null);
  let confirmOpen = $state(false);

  const count = $derived(seed && draft ? voteLimitsChangeCount(seed, draft) : 0);
  const errors = $derived(seed && draft ? voteLimitsErrors(seed, draft) : null);
  const invalid = $derived(errors ? Object.values(errors).filter(Boolean).length : 0);
  const DEFAULT_HINT = 'Built-in default, used while none is saved.';

  async function save(confirmed: boolean) {
    if (!seed || !draft) return;
    submitting = true;
    error = null;
    try {
      const result = await postAction('voteLimits', voteLimitsFormData(seed, draft, confirmed));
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
    } catch {
      error = 'The vote limits could not be saved. Check your connection and try again.';
    } finally {
      submitting = false;
    }
  }

  const discard = () => {
    if (seed) draft = seedVoteLimits(seed);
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
      defaultHint="Both games use this while none is saved."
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

{#snippet thresholdRow(key: ThresholdKey)}
  {#if draft && errors}
    {@const row = THRESHOLD_ROWS[key]}
    <SettingRow
      id="vl-{key}"
      label={row.label}
      description={row.description}
      custom={!draft.thresholds[key].reset && draft.thresholds[key].text.trim() !== ''}
      defaultValue={thresholdDefault(key)}
      defaultHint={DEFAULT_HINT}
      error={errors[key]}
      onreset={() => {
        if (draft) draft.thresholds[key] = { text: '', reset: true };
      }}
    >
      <NumberInput
        id="vl-{key}"
        unit={row.unit}
        placeholder={String(NEW_ORDER_ABUSE_DETECTION_DEFAULTS[key])}
        value={draft.thresholds[key].text}
        invalid={Boolean(errors[key])}
        oninput={(value) => {
          if (draft) draft.thresholds[key] = { text: value, reset: false };
        }}
      />
    </SettingRow>
  {/if}
{/snippet}

{#snippet group(title: string, first: boolean)}
  <h3 class="pb-1 text-sm font-medium text-dark-1 {first ? '' : 'mt-2 border-t border-dark-4 pt-4'}">
    {title}
  </h3>
{/snippet}

<Card.Root id="vote-limits">
  <Card.Header>
    <Card.Title>Vote limits & abuse detection</Card.Title>
    <Card.Description class="text-dark-2">
      Saved on its own, separately from the settings above.
    </Card.Description>
  </Card.Header>
  <Card.Content>
    {#if !draft}
      <ErrorAlert
        message="The vote limits could not be read, so they cannot be edited now. Reload the page to try again."
      />
    {:else}
      {@render group('Vote limits (both games)', true)}
      {#each LIMIT_KEYS as key, i (key)}
        {#if i > 0}<Separator />{/if}
        {@render limitRow(key)}
      {/each}

      {@render group('Flag thresholds', false)}
      {#each FLAG_KEYS as key, i (key)}
        {#if i > 0}<Separator />{/if}
        {@render thresholdRow(key)}
      {/each}

      {@render group('Auto-smite (old game only)', false)}
      <SettingRow
        id="vl-autoSmite"
        label="Auto-smite"
        description="The old game's abuse scan smites flagged players who meet the smite thresholds below. Off, it only flags them."
      >
        <Switch
          id="vl-autoSmite"
          aria-labelledby="vl-autoSmite-label"
          bind:checked={draft.autoSmite}
        />
      </SettingRow>
      {#each SMITE_KEYS as key (key)}
        <Separator />
        {@render thresholdRow(key)}
      {/each}
    {/if}
  </Card.Content>
  <Card.Footer class="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
    <div class="min-w-0 flex-1">
      <RecentChanges {lastChange} summary={voteLimitsSummary} />
      {#if invalid}
        <p class="text-xs text-red-400">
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
          onclick={() =>
            seed && draft && needsSmiteConfirm(seed, draft) ? (confirmOpen = true) : save(false)}
          data-touch-target
        >
          {submitting ? 'Saving…' : `Save ${count} ${count === 1 ? 'change' : 'changes'}`}
        </Button>
      </div>
    {/if}
  </Card.Footer>
</Card.Root>

<ConfirmSaveDialog bind:open={confirmOpen} onconfirm={() => save(true)}>
  This changes which players the old game's abuse scan smites automatically.
</ConfirmSaveDialog>
