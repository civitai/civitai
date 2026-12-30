<script lang="ts">
  import { actionError } from '$lib/post-action';
  import { untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import MarkdownField from '../../MarkdownField.svelte';

  let {
    host,
    text,
    openedSha,
    canEdit,
  }: { host: string; text: string | null; openedSha: string | null; canEdit: boolean } = $props();

  // The page re-mounts this on every new version, so the field starts from the file once.
  let body = $state(untrack(() => text?.trim() ?? ''));
  let saving = $state(false);
</script>

<form
  method="POST"
  action="?/saveSite"
  class="flex flex-col gap-2"
  use:enhance={() => {
    saving = true;
    return async ({ result, update }) => {
      saving = false;
      if (result.type === 'failure')
        toast.error(actionError(result.data, 'The site prompt was not saved.'));
      else if (result.type === 'error') toast.error('The site prompt was not saved. Try again.');
      else toast.success(`Site prompt for ${host} saved`);
      await update({ reset: false });
    };
  }}
>
  <input type="hidden" name="host" value={host} />
  <input type="hidden" name="openedSha" value={openedSha ?? ''} />
  <MarkdownField
    id="site-{host}"
    name="body"
    label="Added to the instructions on {host}. Empty it to remove it."
    rows={8}
    bind:value={body}
  />
  {#if canEdit}
    <div>
      <Button type="submit" size="sm" disabled={saving}>
        {body.trim() ? 'Save site prompt' : openedSha ? 'Remove site prompt' : 'Save site prompt'}
      </Button>
    </div>
  {/if}
</form>
