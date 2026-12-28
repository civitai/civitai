<script lang="ts">
  import * as Select from '@civitai/ui/components/ui/select/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import {
    CIVBOT_CAPABILITIES,
    CIVBOT_CAPABILITY_LABELS,
    KNOWLEDGE_SITES,
  } from '@civitai/shared/civbot';
  import { Checkbox } from '@civitai/ui/components/ui/checkbox/index.js';
  import { untrack } from 'svelte';
  import TestChat from './TestChat.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  // The first persona on load; the picker owns it from then on.
  let persona = $state(untrack(() => data.personas[0] ?? 'civbot'));
  let site = $state<string>(KNOWLEDGE_SITES[0]);
  // Off: CivBot as users get it, with the switches applied. On: everything, as moderators get it.
  let asModerator = $state(false);
  const capabilities = $derived(
    asModerator
      ? (Object.fromEntries(CIVBOT_CAPABILITIES.map((key) => [key, true])) as typeof data.capabilities)
      : data.capabilities
  );
  const offForUsers = $derived(CIVBOT_CAPABILITIES.filter((key) => !data.capabilities[key]));
</script>

<section class="flex flex-col gap-4">
  <p class="text-sm text-dark-2">
    Talk to CivBot as a user would: the same model, persona, help documents and capability switches as
    the site, for the persona and site you pick. It can generate and train as the site's CivBot can;
    posting and the other page tools exist only on civitai.com. It runs on your own account, and your
    test chats are kept with your other CivBot chats.
  </p>

  <div class="flex flex-wrap items-end gap-4">
    <div class="flex flex-col gap-1">
      <Label for="civbot-test-persona" class="text-dark-2">Persona</Label>
      <Select.Root type="single" bind:value={persona}>
        <Select.Trigger id="civbot-test-persona" class="w-44">{persona}</Select.Trigger>
        <Select.Content>
          {#each data.personas as id (id)}
            <Select.Item value={id}>{id}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    </div>
    <div class="flex flex-col gap-1">
      <Label for="civbot-test-site" class="text-dark-2">Site</Label>
      <Select.Root type="single" bind:value={site}>
        <Select.Trigger id="civbot-test-site" class="w-44">{site}</Select.Trigger>
        <Select.Content>
          {#each KNOWLEDGE_SITES as host (host)}
            <Select.Item value={host}>{host}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    </div>
  </div>

  <label class="flex items-center gap-2 text-sm text-dark-1">
    <Checkbox bind:checked={asModerator} />
    Use my moderator access (every capability on)
  </label>
  {#if !asModerator && offForUsers.length}
    <p class="m-0 text-xs text-dark-2">
      Off for users: {offForUsers.map((key) => CIVBOT_CAPABILITY_LABELS[key]).join(', ')}.
    </p>
  {/if}

  {#key `${persona}:${site}:${asModerator}`}
    <TestChat {persona} {site} {capabilities} />
  {/key}
</section>
