<script lang="ts">
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import { renderMarkdown } from '$lib/markdown';

  let {
    id,
    name,
    label,
    value = $bindable(),
    rows = 18,
  }: { id: string; name: string; label: string; value: string; rows?: number } = $props();

  const preview = $derived(renderMarkdown(value));
</script>

<div class="grid gap-2 lg:grid-cols-2">
  <div class="flex flex-col gap-1">
    <Label for={id}>{label}</Label>
    <Textarea {id} {name} {rows} class="font-mono text-xs" bind:value />
  </div>
  <div class="flex flex-col gap-1">
    <span class="text-sm font-medium text-dark-0">Preview</span>
    <!-- Escaped by `renderMarkdown` before its own tags are added. -->
    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
    <div class="markdown-preview min-h-24 overflow-auto rounded-md border border-dark-4 p-3 text-sm">{@html preview}</div>
  </div>
</div>

<style>
  .markdown-preview :global(p) {
    margin: 0 0 0.5rem;
  }
  .markdown-preview :global(ul),
  .markdown-preview :global(ol) {
    margin: 0 0 0.5rem 1.25rem;
  }
  .markdown-preview :global(ul) {
    list-style: disc;
  }
  .markdown-preview :global(ol) {
    list-style: decimal;
  }
  .markdown-preview :global(h4) {
    margin: 0.75rem 0 0.25rem;
    font-weight: 600;
    color: white;
  }
  .markdown-preview :global(code) {
    font-size: 0.8em;
    overflow-wrap: anywhere;
  }
  .markdown-preview :global(pre) {
    max-width: 100%;
    overflow-x: auto;
  }
</style>
