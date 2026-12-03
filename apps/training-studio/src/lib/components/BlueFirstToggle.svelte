<script lang="ts">
  import type { Snippet } from 'svelte';
  import '$lib/civitai-elements';
  import type { CivitaiCheckbox } from '@civitai/components/civitai-checkbox';
  import { buzzMode } from '$lib/buzz-mode.svelte';
  import { useElementsUi } from '$lib/elements-ui';
  import { Checkbox } from '@civitai/ui/components/ui/checkbox/index.js';

  let { class: className = '', children }: { class?: string; children?: Snippet } = $props();
  const uid = $props.id();
  const id = `blue-first-${uid}`;
  const elementsUi = useElementsUi();
</script>

{#if elementsUi()}
  <div class="flex items-center gap-2 text-sm {className}">
    <civitai-checkbox
      size="sm"
      label="Spend Blue first"
      checked={buzzMode.blueFirst}
      onchange={(e: Event) => buzzMode.setBlueFirst((e.currentTarget as CivitaiCheckbox).checked)}
    ></civitai-checkbox>
    {@render children?.()}
  </div>
{:else}
  <!-- id/for, not a wrapping label: the Checkbox is a button, as elsewhere in the app. -->
  <div class="flex items-center gap-2 text-sm {className}">
    <Checkbox {id} bind:checked={() => buzzMode.blueFirst, (v) => buzzMode.setBlueFirst(v)} />
    <label for={id} class="cursor-pointer text-dark-0">
      Spend <span class="text-blue-400">Blue</span> first
    </label>
    {@render children?.()}
  </div>
{/if}
