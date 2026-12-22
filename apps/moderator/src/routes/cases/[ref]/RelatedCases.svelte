<script lang="ts">
  import type { SubmitFunction } from '@sveltejs/kit';
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { dateTime as when, LINK_CLASS } from '$lib/format';

  let {
    linked,
    canAct,
    enhancer,
    busy,
    disabled,
  }: {
    linked: { ref: string; at: string; actorId: number | null }[];
    canAct: boolean;
    enhancer: SubmitFunction;
    busy: boolean;
    disabled: boolean;
  } = $props();
</script>

{#each linked as l (l.ref)}
  <div class="space-y-1">
    <p class="text-amber-400">
      Related case: <a class={LINK_CLASS} href="/cases/{l.ref}" data-sveltekit-preload-data="off"
        >{l.ref}</a
      >. Check both cases before acting on a reply or counter-notice.
    </p>
    <div class="flex flex-wrap items-center gap-2 text-xs text-dark-2">
      <span>Linked {when(l.at)}{l.actorId != null ? ` by ${l.actorId}` : ''}</span>
      {#if canAct}
        <form method="POST" action="?/unlinkCase" use:enhance={enhancer}>
          <input type="hidden" name="otherRef" value={l.ref} />
          <Button type="submit" size="xs" variant="outline" {disabled}
            >{busy ? 'Saving…' : 'Remove link'}</Button
          >
        </form>
      {/if}
    </div>
  </div>
{/each}
{#if canAct}
  <form
    method="POST"
    action="?/linkCase"
    use:enhance={enhancer}
    class="flex flex-wrap items-center gap-2"
  >
    <Label for="other-ref" class="sr-only">Case to link</Label>
    <Input
      id="other-ref"
      name="otherRef"
      required
      placeholder="TD-26-XXXXXX"
      class="w-40 font-mono text-xs"
    />
    <Button type="submit" size="xs" variant="outline" {disabled}
      >{busy ? 'Saving…' : 'Link case'}</Button
    >
  </form>
{/if}
