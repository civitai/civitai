<script lang="ts">
  import {
    CIVBOT_AUDIENCE_LABELS,
    CIVBOT_CAPABILITIES,
    CIVBOT_CAPABILITY_LABELS,
    type CivBotSettings,
  } from '@civitai/shared/civbot';
  import * as Card from '@civitai/ui/components/ui/card/index.js';
  import RecentChanges from '$lib/components/config/RecentChanges.svelte';
  import { capabilityGates, hasNoTools } from '$lib/civbot/capabilities';
  import AudienceSetting from './AudienceSetting.svelte';
  import CapabilitySwitch from './CapabilitySwitch.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const canEdit = $derived(!!data.grants['civbot.capabilities.edit']);

  const describe = (settings: CivBotSettings | null) =>
    settings
      ? [
          `CivBot ${settings.enabled ? 'on' : 'off'}`,
          `Audience: ${CIVBOT_AUDIENCE_LABELS[settings.audience]}`,
          ...CIVBOT_CAPABILITIES.map(
            (key) => `${CIVBOT_CAPABILITY_LABELS[key]} ${settings.capabilities[key] ? 'on' : 'off'}`
          ),
        ].join(', ')
      : 'nothing saved';
  const summary = (before: CivBotSettings | null, after: CivBotSettings | null) =>
    `Before: ${describe(before)}. After: ${describe(after)}`;
</script>

<Card.Root>
  <Card.Header>
    <Card.Title>Capabilities</Card.Title>
    <Card.Description class="text-dark-2">
      Each switch saves as soon as you flip it. Switches take effect within about 2 minutes. They
      don't stop web search, voice transcription, or spend from a modified client. Moderators always
      keep every capability.
    </Card.Description>
  </Card.Header>
  <Card.Content class="divide-y divide-dark-4">
    <CapabilitySwitch
      name="civbot"
      label="CivBot on"
      description="The brake. Off, or never saved: the chat won't open for users, and an open chat closes itself."
      gates={[]}
      on={data.settings.enabled}
      {canEdit}
    />
    <AudienceSetting audience={data.settings.audience} {canEdit} />
    {#each CIVBOT_CAPABILITIES as capability (capability)}
      <CapabilitySwitch
        name={capability}
        label={CIVBOT_CAPABILITY_LABELS[capability]}
        description="Off: CivBot refuses these and tells the user it is turned off."
        gates={capabilityGates(capability)}
        noTools={hasNoTools(capability)}
        on={data.settings.capabilities[capability]}
        {canEdit}
      />
    {/each}
  </Card.Content>
  <Card.Footer>
    <RecentChanges lastChange={data.lastChange} {summary} />
  </Card.Footer>
</Card.Root>
