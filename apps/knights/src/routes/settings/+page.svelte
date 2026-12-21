<script lang="ts">
  import Icon from '$lib/Icon.svelte';
  import RestartCareerDialog from '$lib/RestartCareerDialog.svelte';
  import { formatDate } from '$lib/format';
  import { GROUP_SAMPLE, SOUND_GROUPS, sound, type SoundGroup } from '$lib/sound';
  import { onMount, tick } from 'svelte';
  import SettingSwitch from './SettingSwitch.svelte';
  import Switch from './Switch.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  type Status = { kind: 'saved'; text: string } | { kind: 'error'; text: string } | null;
  let questionsStatus = $state<Status>(null);
  let groupsStatus = $state<Status>(null);
  let restarting = $state(false);

  const SOUND_LABELS: Record<SoundGroup, { label: string; description: string }> = {
    ratings: { label: 'Ratings and skips', description: 'A soft tap when you rate or skip, a different one for each rating.' },
    gold: { label: 'Gold', description: 'Coins when you earn gold.' },
    bells: { label: 'Watch bell', description: 'A bell when you complete a Watch.' },
    trials: { label: 'Trial answers', description: 'A chime or a knock after each Acolyte trial answer.' },
    rank: { label: 'Rank ups', description: 'A fanfare when you rise in rank.' },
  };

  // Sound choices live in this browser, not on the server, so the page draws the defaults (all on) and the header, which
  // reads the player's saved choice on mount after this page's own onMount, fills them in a tick later.
  let soundsOn = $state(Object.fromEntries(SOUND_GROUPS.map((group) => [group, true])) as Record<SoundGroup, boolean>);
  let allOn = $state(true);
  onMount(() => {
    void tick().then(() => {
      allOn = !sound.muted;
      for (const group of SOUND_GROUPS) soundsOn[group] = !sound.groupMuted(group);
    });
  });

  // The same choice as the speaker button on /play.
  function toggleAllSounds() {
    allOn = !allOn;
    sound.setMuted(!allOn);
  }

  function toggleSoundGroup(group: SoundGroup) {
    const on = !soundsOn[group];
    soundsOn[group] = on;
    sound.setGroupMuted(group, !on);
    if (on) sound.play(GROUP_SAMPLE[group]);
  }
</script>

<svelte:head>
  <title>Settings · Knights of New Order</title>
</svelte:head>

{#snippet status(current: Status)}
  <p class="status" class:idle={!current} role="status">
    {#if current?.kind === 'error'}
      <span class="error">{current.text}</span>
    {:else if current}
      <Icon name="check" size={13} />{current.text}
    {/if}
  </p>
{/snippet}

<div class="settings">
  <header>
    <p class="eyebrow">Knights of New Order</p>
    <h1 class="page-title">Settings</h1>
    <p class="lede">Choose what Knights serves you. Changes apply from your next image.</p>
  </header>

  {#if data.questions}
    <section aria-labelledby="questions-title">
      <h2 id="questions-title">Questions</h2>
      <div class="rows">
        <div class="row">
          <div class="text">
            <p class="label">
              <span id="questions-label">Yes/no questions</span>
              <span class="beta">Beta</span>
            </p>
            {#if data.questions.available}
              <p class="description" id="questions-description">
                Between ratings, some images ask a yes or no question. Turn this off to rate only.
              </p>
              <p class="note">
                <Icon name="info" size={13} />Available while Knights is in beta. Questions may become part
                of every Watch later.
              </p>
            {:else}
              <p class="description">
                Acolytes answer practice questions as part of their training. You can turn yes/no questions
                off once you are a Knight.
              </p>
            {/if}
          </div>
          {#if data.questions.available}
            <SettingSwitch
              action="?/questions"
              field="questions"
              on={data.questions.on}
              labelledby="questions-label"
              describedby="questions-description"
              onsaved={(on) =>
                (questionsStatus = {
                  kind: 'saved',
                  text: `Saved. Questions are ${on ? 'on' : 'off'} from your next image.`,
                })}
              onerror={(text) => (questionsStatus = { kind: 'error', text })}
            />
          {/if}
        </div>
      </div>
      {@render status(questionsStatus)}
    </section>
  {/if}

  {#if data.tagGroups.available}
    <section aria-labelledby="groups-title">
      <h2 id="groups-title">Hide content</h2>
      <p class="description" id="groups-description">
        Images tagged with a group you hide are not served to you. Hiding Gore also skips the yes/no
        questions about injuries and dead bodies. Your hidden tags on Civitai don't apply here.
      </p>
      <div class="rows">
        {#each data.tagGroups.groups as group (group.key)}
          <div class="row">
            <div class="text">
              <p class="label"><span id="group-{group.key}-label">{group.label}</span></p>
              <p class="description" id="group-{group.key}-description">{group.description}</p>
            </div>
            <SettingSwitch
              action="?/tagGroup"
              field="hidden"
              fields={{ key: group.key }}
              on={group.hidden}
              labelledby="group-{group.key}-label"
              describedby="group-{group.key}-description groups-description"
              onsaved={(hidden) =>
                (groupsStatus = {
                  kind: 'saved',
                  text: `Saved. ${group.label} images are ${hidden ? 'hidden' : 'shown'} from your next image.`,
                })}
              onerror={(text) => (groupsStatus = { kind: 'error', text })}
            />
          </div>
        {/each}
      </div>
      {@render status(groupsStatus)}
    </section>
  {/if}

  <section aria-labelledby="sound-title">
    <h2 id="sound-title">Sound</h2>
    <p class="description" id="sound-description">
      Turn off the sounds you don't want and keep the rest. Saved in this browser.
    </p>
    <div class="rows">
      <div class="row">
        <div class="text">
          <p class="label"><span id="sound-all-label">All sounds</span></p>
          <p class="description" id="sound-all-description">
            {allOn
              ? 'The same as the speaker button while you play.'
              : 'Off, so no sound plays whatever the choices below.'}
          </p>
        </div>
        <Switch
          on={allOn}
          labelledby="sound-all-label"
          describedby="sound-all-description"
          onclick={toggleAllSounds}
        />
      </div>
      {#each SOUND_GROUPS as group (group)}
        <div class="row" class:overridden={!allOn}>
          <div class="text">
            <p class="label"><span id="sound-{group}-label">{SOUND_LABELS[group].label}</span></p>
            <p class="description" id="sound-{group}-description">{SOUND_LABELS[group].description}</p>
          </div>
          <Switch
            on={soundsOn[group]}
            labelledby="sound-{group}-label"
            describedby="sound-{group}-description {allOn ? 'sound-description' : 'sound-all-description'}"
            onclick={() => toggleSoundGroup(group)}
          />
        </div>
      {/each}
    </div>
  </section>

  <section aria-labelledby="career-title">
    <h2 id="career-title">Career</h2>
    <div class="rows">
      <div class="row">
        <div class="text">
          <p class="label">Restart career</p>
          {#if data.career.swornIn}
            <p class="meta">Sworn in on {formatDate(data.career.swornIn)}</p>
          {/if}
          <p class="description" id="restart-description">
            Start over as a new Acolyte. This cannot be undone.
          </p>
        </div>
        <button
          type="button"
          class="btn danger"
          aria-describedby="restart-description"
          onclick={() => (restarting = true)}
        >
          <Icon name="rotate-ccw" size={14} />Restart career…
        </button>
      </div>
    </div>
  </section>
</div>

{#if restarting}
  <RestartCareerDialog onclose={() => (restarting = false)} />
{/if}

<style>
  .settings {
    display: flex;
    flex-direction: column;
    gap: 2rem;
    max-width: 45rem;
    margin: 0 auto;
    padding-top: 1rem;
  }

  /* All sounds is off: each choice is kept and still editable, but none plays. */
  .row.overridden :global(.switch) {
    opacity: 0.5;
  }

  .row .btn {
    flex: none;
  }
  .meta {
    margin: 0;
    color: var(--io-parchment-muted);
    font: 500 0.8125rem/1.4 var(--io-font-ui);
  }

  @media (max-width: 40rem) {
    .row:has(.btn) {
      flex-direction: column;
      align-items: flex-start;
    }
  }

  header .page-title {
    margin-bottom: 0.625rem;
  }
  header .lede {
    margin: 0;
  }

  section {
    display: flex;
    flex-direction: column;
    gap: 0.875rem;
  }

  h2 {
    margin: 0;
    color: var(--io-gold);
    font: 700 0.875rem/1.3 var(--io-font-display);
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }

  .rows {
    border: 1px solid color-mix(in srgb, var(--io-gold-muted) 55%, transparent);
    border-radius: 8px;
    background: var(--io-surface);
  }

  .row + .row {
    border-top: 1px solid color-mix(in srgb, var(--io-gold-muted) 30%, transparent);
  }

  .row {
    display: flex;
    gap: 1rem;
    align-items: center;
    padding: 1rem 1.125rem;
  }

  .text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
  }

  .label {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    margin: 0;
    color: var(--io-parchment);
    font: 600 0.95rem/1.3 var(--io-font-ui);
  }

  .beta {
    padding: 0.125rem 0.5rem;
    border: 1px solid var(--io-gold-muted);
    border-radius: 999px;
    background: color-mix(in srgb, var(--io-gold) 14%, transparent);
    color: var(--io-gold);
    font: 600 0.625rem/1.3 var(--io-font-ui);
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }

  .description {
    margin: 0;
    color: var(--io-parchment-muted);
    font: 1rem/1.35 var(--io-font-body);
  }

  .note {
    display: flex;
    gap: 0.375rem;
    align-items: center;
    margin: 0.25rem 0 0;
    color: var(--io-parchment-muted);
    font: 0.75rem/1.4 var(--io-font-ui);
  }

  .note :global(svg) {
    flex: none;
    color: var(--io-gold-muted);
  }

  .status {
    display: flex;
    gap: 0.375rem;
    align-items: center;
    min-height: 1.1rem;
    margin: 0;
    color: var(--io-parchment-muted);
    font: 0.75rem/1.4 var(--io-font-ui);
  }

  /* An empty live region stays in the page for screen readers but takes no space, so it opens no gap. */
  .status.idle {
    min-height: 0;
    margin-top: -0.875rem;
  }

  .status :global(svg) {
    color: var(--io-verdigris);
  }

  .error {
    color: var(--io-crimson-text);
  }
</style>
