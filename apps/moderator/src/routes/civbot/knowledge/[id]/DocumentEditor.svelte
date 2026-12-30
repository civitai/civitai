<script lang="ts">
  import { actionError } from '$lib/post-action';
  import { untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import { KNOWLEDGE_SITES, type KnowledgeDocument } from '@civitai/shared/civbot';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Checkbox } from '@civitai/ui/components/ui/checkbox/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import ConfirmSubmit from '$lib/components/ConfirmSubmit.svelte';
  import MarkdownField from '../../MarkdownField.svelte';

  let {
    document,
    openedSha,
    creating,
    canEdit,
  }: {
    document: KnowledgeDocument | null;
    openedSha: string | null;
    creating: boolean;
    canEdit: boolean;
  } = $props();

  const known = KNOWLEDGE_SITES as readonly string[];
  // The page re-mounts this on every new version, so the fields start from the file once.
  const start = untrack(() => document);
  let title = $state(start?.title ?? '');
  let url = $state(start?.url ?? '');
  let tags = $state((start?.tags ?? []).join(', '));
  let body = $state(start?.body ?? '');
  let allSites = $state(!start?.sites.length);
  let knownSites = $state(known.filter((site) => start?.sites.includes(site)));
  let otherSites = $state((start?.sites ?? []).filter((site) => !known.includes(site)));
  let saving = $state(false);
  let deleting = $state(false);

  const toggleSite = (site: string, on: boolean) => {
    knownSites = on ? [...knownSites, site] : knownSites.filter((s) => s !== site);
  };

</script>

<form
  method="POST"
  action="?/save"
  class="flex flex-col gap-4"
  use:enhance={() => {
    saving = true;
    return async ({ result, update }) => {
      saving = false;
      if (result.type === 'failure') toast.error(actionError(result.data, 'The document was not saved.'));
      else if (result.type === 'error') toast.error('The document was not saved. Try again.');
      else toast.success(creating ? 'Document created' : 'Document saved');
      await update({ reset: false });
    };
  }}
>
  <input type="hidden" name="openedSha" value={openedSha ?? ''} />
  <input type="hidden" name="source" value={start?.source ?? ''} />
  <input type="hidden" name="fetched" value={start?.fetched ?? ''} />

  <div class="flex flex-col gap-1">
    <Label for="doc-title">Title</Label>
    <Input id="doc-title" name="title" required bind:value={title} />
  </div>

  <fieldset class="flex flex-col gap-2">
    <legend class="text-sm font-medium text-dark-0">Sites</legend>
    <label class="flex items-center gap-2 text-sm">
      <Checkbox bind:checked={allSites} />
      All sites
    </label>
    {#if allSites}<input type="hidden" name="allSites" value="on" />{/if}
    {#if !allSites}
      <div class="flex flex-wrap items-center gap-4 pl-6">
        {#each known as site (site)}
          <label class="flex items-center gap-2 text-sm">
            <Checkbox
              bind:checked={() => knownSites.includes(site), (on) => toggleSite(site, on)}
            />
            {site}
          </label>
          {#if knownSites.includes(site)}<input type="hidden" name="sites" value={site} />{/if}
        {/each}
        {#each otherSites as site (site)}
          <span class="flex items-center gap-1 rounded bg-dark-6 px-2 py-0.5 text-xs">
            {site}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-4"
              aria-label="Remove {site}"
              title="Remove {site}"
              onclick={() => (otherSites = otherSites.filter((s) => s !== site))}
            >
              &times;
            </Button>
            <input type="hidden" name="sites" value={site} />
          </span>
        {/each}
      </div>
    {/if}
  </fieldset>

  <div class="grid gap-4 sm:grid-cols-2">
    <div class="flex flex-col gap-1">
      <Label for="doc-url">Link (optional)</Label>
      <Input id="doc-url" name="url" type="url" placeholder="https://" bind:value={url} />
    </div>
    <div class="flex flex-col gap-1">
      <Label for="doc-tags">Tags, comma separated</Label>
      <Input id="doc-tags" name="tags" bind:value={tags} />
    </div>
  </div>

  <MarkdownField id="doc-body" name="body" label="Body (markdown)" bind:value={body} />

  {#if canEdit}
    <div>
      <Button type="submit" disabled={saving}>{creating ? 'Create document' : 'Save'}</Button>
    </div>
  {/if}
</form>

{#if canEdit && !creating && openedSha}
  <form
    method="POST"
    action="?/delete"
    class="flex items-center gap-2"
    use:enhance={() => {
      deleting = true;
      return async ({ result, update }) => {
        deleting = false;
        if (result.type === 'failure') toast.error(actionError(result.data, 'The document was not deleted.'));
        else if (result.type === 'error') toast.error('The document was not deleted. Try again.');
        await update({ reset: false });
      };
    }}
  >
    <input type="hidden" name="openedSha" value={openedSha} />
    <ConfirmSubmit label="Delete" name="op" value="delete" count={1} noun="document" submitting={deleting} />
    <span class="text-xs text-dark-2">CivBot stops using it; it can be restored from its history.</span>
  </form>
{/if}
