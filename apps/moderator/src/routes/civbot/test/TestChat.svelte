<script lang="ts">
  import { onMount } from 'svelte';
  import type { CivitaiChat } from '@civitai/components-chat/civitai-chat';
  import {
    CIVBOT_AI_DISCLOSURE,
    CIVBOT_DAILY_BUZZ_CAP,
    CIVBOT_EXCLUDED_ORCHESTRATION_TOOLS,
    civBotHoldsScopes,
    civBotOffInstructions,
    civBotToolDecision,
    watchChatEmpty,
    type CivBotCapability,
  } from '@civitai/shared/civbot';
  import {
    CIVBOT_CHAT_MODEL,
    createKnowledgeRegistry,
    knowledgeInstructions,
    knowledgeTools,
    loadVoice,
    speakingAs,
  } from '@civitai/shared/civbot-knowledge';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { ChatTokenError, createChatTokens } from './chat-token';

  // The parent re-mounts this for each persona, site and set of capabilities, so each starts fresh.
  let {
    persona,
    site,
    capabilities,
  }: { persona: string; site: string; capabilities: Record<CivBotCapability, boolean> } = $props();

  let host: HTMLDivElement;
  let phase = $state<'loading' | 'consent' | 'ready' | 'failed'>('loading');
  let failure = $state('');
  let chatEmpty = $state(true);
  const tokens = createChatTokens();

  let start = () => {};

  onMount(() => {
    let cancelled = false;
    let stopWatching: (() => void) | undefined;
    // Same origin: the registry sends browsers no CORS headers (`registry/subscribe/+server.ts`).
    const registry = createKnowledgeRegistry('/civbot/test/registry');

    start = () => {
      phase = 'loading';
      (async () => {
        // Client-only: the element and its SDK touch `customElements` and `window` at import.
        const [{ initialize }, { configureChat }, voice] = await Promise.all([
          import('@civitai/sdk'),
          import('@civitai/components-chat/civitai-chat'),
          loadVoice(registry, persona, site),
          import('@civitai/components-chat/civitai-chat/define'),
          tokens.get(),
        ]);
        configureChat({
          name: voice.name,
          model: CIVBOT_CHAT_MODEL,
          models: [],
          maxSteps: 10,
          orchestrationMcpUrl: `/civbot/test/mcp?site=${encodeURIComponent(site)}`,
        });
        await customElements.whenDefined('civitai-chat');
        const app = await initialize({
          token: () => tokens.get(),
          refresh: () => tokens.get({ refresh: true }),
          requestGrants: (scopes: readonly string[]) => civBotHoldsScopes(scopes),
        });
        if (cancelled) return;
        // Created after the element is defined, so the properties below land on its accessors.
        const chat = document.createElement('civitai-chat') as CivitaiChat;
        chat.setAttribute('scope', 'civbot-test');
        chat.setAttribute('layout', 'compact');
        chat.setAttribute('tool-calls', 'details');
        chat.className = 'block h-full';
        host.replaceChildren(chat);
        // As the site's CivBot builds it (`src/components/Assistant/CivBotChat.tsx`), minus the
        // page's own tools, which only exist on civitai.com.
        chat.systemPrompt = (rules: string) => speakingAs(voice, rules);
        chat.instructions = [knowledgeInstructions(site), civBotOffInstructions(capabilities)]
          .filter(Boolean)
          .join('\n\n');
        chat.tools = knowledgeTools(registry, site);
        chat.beforeToolCall = (name, input) => civBotToolDecision(name, input, capabilities);
        chat.examples = voice.questions.map((question) => ({ title: question, prompt: question }));
        chat.mcp = {
          site: false,
          orchestration: { exclude: [...CIVBOT_EXCLUDED_ORCHESTRATION_TOOLS] },
        };
        // Before `app`: starting the chat opens the last one, which may already have messages.
        stopWatching?.();
        stopWatching = watchChatEmpty(chat, (empty) => (chatEmpty = empty));
        chat.app = app;
        phase = 'ready';
      })().catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ChatTokenError && error.code === 'consent_required') {
          phase = 'consent';
          return;
        }
        failure = error instanceof Error ? error.message : 'The test chat could not start.';
        phase = 'failed';
      });
    };
    start();

    return () => {
      cancelled = true;
      stopWatching?.();
      host?.replaceChildren();
    };
  });

  function turnOn() {
    tokens.enable().then(start, (error: unknown) => {
      failure = error instanceof Error ? error.message : 'CivBot could not be turned on.';
      phase = 'failed';
    });
  }
</script>

{#if phase === 'failed'}
  <ErrorAlert message={failure} />
{:else if phase === 'loading'}
  <p class="text-sm text-dark-2">Loading {persona} for {site}…</p>
{:else if phase === 'consent'}
  <div class="flex flex-col items-start gap-2 rounded-xl border border-dark-4 p-4">
    <p class="m-0 text-sm text-dark-1">
      CivBot runs on your own account, as it would for a user: replies use your free daily allowance,
      and making things can spend up to {CIVBOT_DAILY_BUZZ_CAP.toLocaleString()} Buzz a day.
    </p>
    <Button size="sm" onclick={turnOn}>Turn on CivBot</Button>
  </div>
{/if}
{#if phase === 'ready' && chatEmpty}
  <p class="m-0 text-center text-xs text-dark-2">{CIVBOT_AI_DISCLOSURE}</p>
{/if}
<div
  bind:this={host}
  class="h-[70vh] min-h-[480px] overflow-hidden rounded-xl border border-dark-4"
  class:hidden={phase !== 'ready'}
></div>
