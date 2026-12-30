<script lang="ts">
  import type { Snippet } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import * as Card from '@civitai/ui/components/ui/card/index.js';
  import { Separator } from '@civitai/ui/components/ui/separator/index.js';
  import { Switch } from '@civitai/ui/components/ui/switch/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import { KNIGHTS_GAME_SETTINGS, type KnightsGameSettingKey } from '@civitai/shared/new-order';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import type { SourcesSettings } from '$lib/server/knights/sources-config.service';
  import {
    changeCount,
    changedKillSwitches,
    changedSettingLabels,
    DRIP_LABEL,
    dripError,
    gameFormData,
    isCount,
    killSwitchConfirmText,
    MAX_OPEN_DEFAULT,
    MAX_OPEN_LABEL,
    NUMBER_ROWS,
    maxOpenCustom,
    maxOpenError,
    numberCustom,
    numberDefault,
    numberError,
    numberPlaceholder,
    percentError,
    saveError,
    seedDraft,
    sourcesFormData,
    startsFilling,
    TOGGLE_ROWS,
    toggleDefault,
    toggleDraft,
    toggleShown,
    YES_NO_DEFAULT_LABEL,
    YES_NO_LABEL,
    yesNoDraft,
    yesNoShown,
    type NumberKey,
    type ToggleKey,
  } from './config-draft';
  import ConfirmSaveDialog from './ConfirmSaveDialog.svelte';
  import { editable } from './editable.svelte';
  import NumberInput from './NumberInput.svelte';
  import { postForResult } from './post-action';
  import SaveActions from './SaveActions.svelte';
  import SettingRow from '$lib/components/config/SettingRow.svelte';

  let {
    settings,
    afterYesNo,
    beforeDanger,
  }: {
    settings: SourcesSettings;
    /** Rendered after the yes/no card (the tag review switch, which saves on its own). */
    afterYesNo?: Snippet;
    /** Rendered just above the danger card, so it stays last. */
    beforeDanger?: Snippet;
  } = $props();

  // `seed` derives from the stored JSON string, so a reload that leaves these settings unchanged (a vote-limits save) keeps the draft.
  const seedKey = $derived(JSON.stringify(settings));
  const seed = $derived(JSON.parse(seedKey) as SourcesSettings);
  let draft = $derived(editable(seedDraft(seed)));
  let submitting = $state(false);
  let error = $state<string | null>(null);
  let confirmOpen = $state(false);

  const count = $derived(changeCount(seed, draft));
  const changedLabels = $derived(changedSettingLabels(seed, draft));
  const sourcesTouched = $derived(sourcesFormData(seed, draft) !== null);
  const errors = $derived({
    sfw: sourcesTouched ? percentError(draft.sources.sfw, true) : null,
    nsfw: sourcesTouched ? percentError(draft.sources.nsfw, true) : null,
    maxOpen: maxOpenError(draft.sources.maxOpen),
    restrictedReviewDrip: dripError(draft.sources.restrictedReviewDrip),
    ...Object.fromEntries(
      (Object.keys(NUMBER_ROWS) as NumberKey[]).map((key) => [
        key,
        draft.numbers[key].reset ? null : numberError(key, draft.numbers[key].text),
      ])
    ),
  } as Record<string, string | null>);
  const invalid = $derived(Object.values(errors).filter(Boolean).length);
  const killSwitches = $derived(changedKillSwitches(seed, draft));
  const needsConfirm = $derived(killSwitches.length > 0 || startsFilling(seed, draft));

  const SKILL_CHECKS: KnightsGameSettingKey[] = [
    'inquisitorQueue',
    'restrictDownRating',
    'hiddenCheckRate',
    'skillCheckServeJudged',
    'hiddenCheckProbationShare',
    'skillCheckRetireFailureRate',
    'skillCheckRetireMissRate',
    'apprenticeSmites',
  ];
  const REPORTS: KnightsGameSettingKey[] = ['reportDailyCap', 'imageReportThreshold'];
  const DANGER: ToggleKey[] = ['shopDisabled', 'conversionDisabled', 'signalsDisabled'];

  // Through the page's two existing actions, so validation, carry-over and the audit stay the server's.
  async function save(confirmed: boolean) {
    submitting = true;
    error = null;
    const saved: string[] = [];
    const steps: [string, string, FormData | null][] = [
      ['save', 'Queue intake and yes/no questions', sourcesFormData(seed, draft)],
      ['game', 'game settings', gameFormData(seed, draft, confirmed)],
    ];
    try {
      for (const [action, name, body] of steps) {
        if (!body) continue;
        const reason = await postForResult(action, body, 'settings');
        if (reason !== null) {
          error = saveError(saved, name, reason);
          if (saved.length > 0) {
            // Show what was stored, and keep the game edits that were not.
            const { numbers, toggles } = $state.snapshot(draft);
            await invalidateAll();
            draft = editable({ ...seedDraft(seed), numbers, toggles });
          }
          return;
        }
        saved.push(name);
      }
      toast.success('Saved');
      await invalidateAll();
      // Also clears the draft when the stored JSON came back byte-identical, so the seed did not move.
      draft = editable(seedDraft(seed));
    } catch {
      error = 'The settings were saved, but the page could not reload them. Reload to see them.';
    } finally {
      submitting = false;
    }
  }

  const discard = () => {
    draft = editable(seedDraft(seed));
    error = null;
  };

  const setNumber = (key: NumberKey, text: string) => (draft.numbers[key] = { text, reset: false });
  const resetNumber = (key: NumberKey) => (draft.numbers[key] = { text: '', reset: true });
  const isToggle = (key: KnightsGameSettingKey): key is ToggleKey =>
    KNIGHTS_GAME_SETTINGS[key].kind === 'toggle';
  const setToggle = (key: ToggleKey, on: boolean) => (draft.toggles[key] = toggleDraft(seed, key, on));
</script>

{#snippet numberRow(key: NumberKey)}
  <SettingRow
    id="cfg-{key}"
    label={KNIGHTS_GAME_SETTINGS[key].label}
    description={NUMBER_ROWS[key].description}
    custom={numberCustom(seed, draft, key)}
    defaultValue={numberDefault(key)}
    error={errors[key]}
    onreset={() => resetNumber(key)}
  >
    <NumberInput
      id="cfg-{key}"
      unit={isCount(key) ? undefined : '%'}
      placeholder={numberPlaceholder(key)}
      value={draft.numbers[key].text}
      invalid={Boolean(errors[key])}
      oninput={(value) => setNumber(key, value)}
    />
  </SettingRow>
{/snippet}

{#snippet toggleRow(key: ToggleKey)}
  <SettingRow
    id="cfg-{key}"
    label={KNIGHTS_GAME_SETTINGS[key].label}
    description={TOGGLE_ROWS[key].description}
    custom={draft.toggles[key] !== undefined}
    defaultValue={toggleDefault(key)}
    onreset={() => (draft.toggles[key] = undefined)}
  >
    <Switch
      id="cfg-{key}"
      aria-labelledby="cfg-{key}-label"
      checked={toggleShown(key, draft.toggles[key])}
      onCheckedChange={(on) => setToggle(key, on)}
    />
  </SettingRow>
{/snippet}

{#snippet rows(keys: KnightsGameSettingKey[])}
  {#each keys as key, i (key)}
    {#if i > 0}<Separator />{/if}
    {#if isToggle(key)}
      {@render toggleRow(key)}
    {:else}
      {@render numberRow(key)}
    {/if}
  {/each}
{/snippet}

<div class="flex flex-col gap-4">
  <!-- No edits while a save is in flight; `contents` keeps the layout. The snippets save on their own. -->
  <fieldset disabled={submitting} class="contents">
    <Card.Root id="queue-sources">
      <Card.Header>
        <Card.Title>Queue intake</Card.Title>
      </Card.Header>
      <Card.Content>
        <SettingRow
          id="cfg-enabled"
          label="Sources on"
          description="Send a share of newly scanned images, and every owner rating, to the Knights."
        >
          <Switch
            id="cfg-enabled"
            aria-labelledby="cfg-enabled-label"
            bind:checked={draft.sources.enabled}
          />
        </SettingRow>
        <Separator />
        <SettingRow
          id="cfg-sfw"
          label="SFW rate"
          description="Share of safe-looking scanned images that are queued."
          error={errors.sfw}
        >
          <NumberInput
            id="cfg-sfw"
            unit="%"
            placeholder=""
            value={draft.sources.sfw}
            invalid={Boolean(errors.sfw)}
            oninput={(value) => (draft.sources.sfw = value)}
          />
        </SettingRow>
        <Separator />
        <SettingRow
          id="cfg-nsfw"
          label="NSFW rate"
          description="Share of NSFW scanned images that are queued."
          error={errors.nsfw}
        >
          <NumberInput
            id="cfg-nsfw"
            unit="%"
            placeholder=""
            value={draft.sources.nsfw}
            invalid={Boolean(errors.nsfw)}
            oninput={(value) => (draft.sources.nsfw = value)}
          />
        </SettingRow>
        <Separator />
        <SettingRow
          id="cfg-max-open"
          label={MAX_OPEN_LABEL}
          description="Scan intake pauses while more Knight-stage rating items than this are open. Owner ratings always queue. Blank keeps the stored cap."
          custom={maxOpenCustom(seed, draft)}
          defaultValue="{MAX_OPEN_DEFAULT} items"
          defaultHint="The built-in cap, used while none is saved."
          error={errors.maxOpen}
        >
          <NumberInput
            id="cfg-max-open"
            unit="items"
            placeholder={MAX_OPEN_DEFAULT}
            value={draft.sources.maxOpen}
            invalid={Boolean(errors.maxOpen)}
            oninput={(value) => (draft.sources.maxOpen = value)}
          />
        </SettingRow>
        <Separator />
        <SettingRow
          id="cfg-restricted-drip"
          label={DRIP_LABEL}
          description="Older images restricted by their base model are topped up hourly while fewer than this many are open. Players get these first, so keep it small. Runs only while Sources on is on. 0 turns it off; blank keeps what is stored."
          error={errors.restrictedReviewDrip}
        >
          <NumberInput
            id="cfg-restricted-drip"
            unit="items"
            placeholder="0"
            value={draft.sources.restrictedReviewDrip}
            invalid={Boolean(errors.restrictedReviewDrip)}
            oninput={(value) => (draft.sources.restrictedReviewDrip = value)}
          />
        </SettingRow>
      </Card.Content>
    </Card.Root>

    <Card.Root id="yes-no">
      <Card.Header>
        <Card.Title>Yes/no questions</Card.Title>
      </Card.Header>
      <Card.Content>
        <SettingRow
          id="cfg-yesno"
          label={YES_NO_LABEL}
          description="Knights and above get bursts of yes/no questions between ratings. Off, none are served (Paladin tag review has its own switch)."
          custom={draft.sources.yesNo !== undefined}
          defaultValue={YES_NO_DEFAULT_LABEL}
          onreset={() => (draft.sources.yesNo = undefined)}
        >
          <Switch
            id="cfg-yesno"
            aria-labelledby="cfg-yesno-label"
            checked={yesNoShown(draft)}
            onCheckedChange={(on) => (draft.sources.yesNo = yesNoDraft(seed, on))}
          />
        </SettingRow>
        <Separator />
        {@render rows(['yesNoPlayerDefault'])}
      </Card.Content>
    </Card.Root>
  </fieldset>

  {@render afterYesNo?.()}

  <fieldset disabled={submitting} class="contents">
    <Card.Root id="skill-checks">
      <Card.Header>
        <Card.Title>Skill checks &amp; smites</Card.Title>
      </Card.Header>
      <Card.Content>
        {@render rows(SKILL_CHECKS)}
      </Card.Content>
    </Card.Root>

    <Card.Root id="image-reports">
      <Card.Header>
        <Card.Title>Image reports</Card.Title>
      </Card.Header>
      <Card.Content>
        {@render rows(REPORTS)}
      </Card.Content>
    </Card.Root>
  </fieldset>

  {@render beforeDanger?.()}

  <fieldset disabled={submitting} class="contents">
    <Card.Root id="shop-and-conversion" class="ring-destructive/40">
      <Card.Header>
        <Card.Title class="text-destructive">Shop and conversion</Card.Title>
        <Card.Description class="text-dark-2">
          These switch player-facing spending off. Saving a change asks first.
        </Card.Description>
      </Card.Header>
      <Card.Content>
        {@render rows(DANGER)}
      </Card.Content>
    </Card.Root>
  </fieldset>

  {#if count > 0}
    <div
      class="sticky bottom-4 z-10 flex flex-col gap-2 rounded-xl border border-dark-4 bg-dark-6 p-3 shadow-lg sm:flex-row sm:items-center"
      role="region"
      aria-label="Unsaved changes"
    >
      <div class="min-w-0 flex-1">
        <p class="text-sm font-medium text-dark-0">
          {count} unsaved {count === 1 ? 'change' : 'changes'}: {changedLabels.join(', ')}
        </p>
        {#if error}<ErrorAlert message={error} />{/if}
      </div>
      <SaveActions
        {count}
        {invalid}
        {submitting}
        onsave={() => (needsConfirm ? (confirmOpen = true) : save(false))}
        ondiscard={discard}
      />
    </div>
  {/if}
</div>

<ConfirmSaveDialog bind:open={confirmOpen} onconfirm={() => save(true)}>
  {#if killSwitches.length > 0}{killSwitchConfirmText(killSwitches)}{/if}
  {#if startsFilling(seed, draft)}Turning the sources on starts filling the queue.{/if}
</ConfirmSaveDialog>
