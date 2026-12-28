<script lang="ts">
  import { actionError } from '$lib/post-action';
  import { untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import type { KnowledgePersona } from '@civitai/shared/civbot';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import MarkdownField from '../../MarkdownField.svelte';

  let {
    persona,
    openedSha,
    creating,
    canEdit,
  }: {
    persona: KnowledgePersona | null;
    openedSha: string | null;
    creating: boolean;
    canEdit: boolean;
  } = $props();

  // The page re-mounts this on every new version, so the fields start from the file once.
  const start = untrack(() => persona);
  let newId = $state('');
  let name = $state(start?.name ?? '');
  let description = $state(start?.description ?? '');
  let examples = $state((start?.examples ?? []).join('\n'));
  let prompt = $state(start?.prompt ?? '');
  let saving = $state(false);
</script>

<form
  method="POST"
  action="?/save"
  class="flex flex-col gap-4"
  use:enhance={() => {
    saving = true;
    return async ({ result, update }) => {
      saving = false;
      if (result.type === 'failure')
        toast.error(actionError(result.data, 'The persona was not saved.'));
      else if (result.type === 'error') toast.error('The persona was not saved. Try again.');
      else toast.success('Persona saved');
      await update({ reset: false });
    };
  }}
>
  <input type="hidden" name="openedSha" value={openedSha ?? ''} />
  {#if creating}
    <div class="flex flex-col gap-1">
      <Label for="persona-id">Id (lowercase, e.g. civchan; it never changes)</Label>
      <Input id="persona-id" name="newId" required pattern="[a-z0-9][a-z0-9-]*" bind:value={newId} />
    </div>
  {/if}
  <div class="grid gap-4 sm:grid-cols-2">
    <div class="flex flex-col gap-1">
      <Label for="persona-name">Name</Label>
      <Input id="persona-name" name="name" required bind:value={name} />
    </div>
    <div class="flex flex-col gap-1">
      <Label for="persona-description">Description (optional)</Label>
      <Input id="persona-description" name="description" bind:value={description} />
    </div>
  </div>
  <div class="flex flex-col gap-1">
    <Label for="persona-examples">Example questions, one per line</Label>
    <Textarea id="persona-examples" name="examples" rows={4} bind:value={examples} />
  </div>
  <MarkdownField id="persona-prompt" name="prompt" label="Instructions (markdown)" bind:value={prompt} />
  {#if canEdit}
    <div><Button type="submit" disabled={saving}>{creating ? 'Create persona' : 'Save persona'}</Button></div>
  {/if}
</form>
