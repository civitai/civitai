<script lang="ts">
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { IconDownload } from '@tabler/icons-svelte';
  import { bytes } from '$lib/format';
  import { fileScanFlag, previewFileControl } from '$lib/model-preview-file';
  import type { ModelPreviewFile } from '$lib/server/model-preview.service';

  /** One file of a version in `ModelPreview`. */
  let {
    file,
    versionId,
    civitaiUrl,
    canViewTrainingData,
    onview,
  }: {
    file: ModelPreviewFile;
    versionId: number;
    civitaiUrl: string;
    canViewTrainingData: boolean;
    onview: () => void;
  } = $props();

  const control = $derived(previewFileControl(file));

  const flagged = $derived(fileScanFlag(file));
</script>

<li class="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5">
  <span class="min-w-0 flex-1 truncate font-mono" title={file.name}>{file.name}</span>
  <span class="text-muted-foreground">
    {file.type}{file.format ? ` · ${file.format}` : ''} · {bytes(file.sizeKB)}
  </span>
  {#if control.kind === 'purged'}
    <Badge variant="outline">{control.label}</Badge>
  {:else if file.visibility !== 'Public'}
    <Badge variant="outline">{file.visibility}</Badge>
  {/if}
  {#if flagged}<Badge class={flagged.class}>{flagged.label}</Badge>{/if}
  {#if control.kind === 'view'}
    {#if canViewTrainingData}
      <Button type="button" size="sm" variant="outline" class="h-6 px-2 text-xs" onclick={onview}>
        View
      </Button>
    {/if}
  {:else if control.kind === 'download'}
    <!-- The site's own download route, by file id, on the moderator's civitai.com
         session — so the file they get is the one listed, scan state and all. -->
    <a
      href={`${civitaiUrl}/api/download/models/${versionId}?fileId=${file.id}`}
      class="link inline-flex items-center"
      aria-label={`Download ${file.name}`}
      title="Download from Civitai"
    >
      <IconDownload size={14} />
    </a>
  {/if}
</li>
