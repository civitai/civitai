<script lang="ts">
  import type { QuantNotice } from '@civitai/shared/quant-license';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Progress } from '@civitai/ui/components/ui/progress/index.js';
  import { formatLabel, formatSize, type QuantRow } from '$lib/quant-core';
  import { getHost, modelPageUrl } from '$lib/host';
  import { StudioError } from '$lib/backend';

  let { row }: { row: QuantRow } = $props();
  const host = getHost();

  const STATE_LABEL = {
    running: 'Converting',
    ready: 'Ready',
    expired: 'Expired',
    blocked: 'Blocked',
    failed: 'Failed',
  };
  const STATE_CLASS = {
    running: 'bg-blue-500/15 text-blue-300',
    ready: 'bg-emerald-500/15 text-emerald-300',
    expired: 'bg-dark-5 text-dark-2',
    blocked: 'bg-red-500/15 text-red-300',
    failed: 'bg-red-500/15 text-red-300',
  };

  let downloading = $state(false);
  let downloadError = $state<string | null>(null);
  let notice = $state<QuantNotice | null>(null);
  let shareOpen = $state(false);
  let sharing = $state(false);
  let shareResult = $state<{ ok: true } | { ok: false; message: string } | null>(null);
  let copied = $state(false);

  const percent = $derived(row.progress != null ? Math.round(row.progress * 100) : null);
  // The estimate runs out before the step does; a bare 100% that never moves reads as stuck.
  const finishing = $derived(percent != null && percent >= 100);

  async function copyWorkflowId() {
    await navigator.clipboard.writeText(row.workflowId);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }

  async function download() {
    downloading = true;
    downloadError = null;
    try {
      const answer = await host.backend.download(row.workflowId);
      notice = answer.notice;
      window.location.href = answer.url;
    } catch (err) {
      downloadError = (err as Error).message;
    } finally {
      downloading = false;
    }
  }

  async function share() {
    sharing = true;
    try {
      await host.backend.share(row.workflowId);
      shareResult = { ok: true };
    } catch (err) {
      shareResult = {
        ok: false,
        message: err instanceof StudioError ? err.message : 'Sharing failed. Try again later.',
      };
    } finally {
      sharing = false;
    }
  }

  const rerun = $derived(
    row.modelVersionId
      ? host.hrefFor({ view: 'new', modelVersionId: row.modelVersionId, format: row.format })
      : null
  );
</script>

<article class="rounded-xl border border-dark-4 bg-dark-6 p-5" data-testid="quant-card">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="min-w-0">
      <h3 class="truncate font-semibold text-white">{row.modelName}</h3>
      <p class="text-sm text-dark-2">
        {row.versionName}{row.versionName ? ' · ' : ''}{formatLabel(row.format)}
        {#if row.state === 'ready' && row.estimatedSizeKB}
          · ≈ {formatSize(row.estimatedSizeKB)}
        {/if}
      </p>
    </div>
    <span class="rounded-full px-2 py-0.5 text-xs font-semibold {STATE_CLASS[row.state]}"
      >{row.state === 'running' && row.queued ? 'Queued' : STATE_LABEL[row.state]}</span
    >
  </div>

  {#if row.state === 'running' && row.queued}
    <p class="mt-3 text-xs text-dark-2">
      Waiting for a worker to start it. You can leave this page and find it in My quants.
    </p>
  {:else if row.state === 'running'}
    <div class="mt-3">
      <Progress
        class="h-1.5"
        value={percent}
        aria-label="Conversion progress"
      />
      <p class="mt-1 text-xs text-dark-2">
        {finishing ? 'Finishing… · ' : percent != null ? `${percent}% · ` : ''}Running on the
        orchestrator. You can leave this page and find it in My quants.
      </p>
    </div>
  {:else}
    <div class="mt-3 flex flex-wrap items-center gap-2">
      {#if row.state === 'ready'}
        <Button size="sm" onclick={download} disabled={downloading}
          >{downloading ? 'Preparing…' : 'Download'}</Button
        >
        {#if host.shareEnabled && !shareResult?.ok}
          <Button
            size="sm"
            variant="outline"
            aria-expanded={shareOpen}
            onclick={() => (shareOpen = !shareOpen)}
            >Share on model page</Button
          >
        {/if}
      {:else if rerun && row.state !== 'blocked'}
        <Button size="sm" variant="outline" href={rerun}
          >{row.state === 'expired' ? 'Re-create' : 'Retry'}</Button
        >
      {/if}
      {#if row.modelId && row.modelVersionId}
        <a
          class="text-sm text-blue-400 hover:underline"
          href={modelPageUrl(host.civitaiUrl, row.modelId, row.modelVersionId)}>Model page ↗</a
        >
      {/if}
    </div>
    {#if row.state === 'expired'}
      <p class="mt-2 text-xs text-dark-2">Nobody used this quant, so it went away. Re-create it to download it again.</p>
    {:else if row.state === 'blocked'}
      <p class="mt-2 text-xs text-dark-2">This quant was blocked, so it can't be downloaded.</p>
    {:else if row.state === 'failed'}
      <p class="mt-2 text-xs text-dark-2">The conversion failed. Retry it to try again.</p>
    {/if}
    {#if notice}
      <p class="mt-3 text-sm text-dark-2" data-testid="quant-notice">
        {notice.before}<a
          class="text-blue-400 hover:underline"
          href={notice.license.url}
          target="_blank"
          rel="nofollow noreferrer">{notice.license.name}</a
        >{notice.after}
      </p>
      {#if notice.filePath}
        <a
          class="mt-1 inline-block text-sm text-blue-400 hover:underline"
          href={new URL(notice.filePath, host.civitaiUrl).href}
          download>Download license file</a
        >
      {/if}
    {/if}
    {#if downloadError}
      <p class="mt-2 text-sm text-red-400" role="alert">{downloadError}</p>
    {/if}
  {/if}

  <button
    type="button"
    class="mt-3 block text-xs text-dark-2 hover:text-white"
    onclick={copyWorkflowId}
    title="For a support report"
    >{copied ? 'Copied' : 'Copy workflow id'}</button
  >

  {#if shareResult?.ok}
    <p class="mt-3 text-sm text-emerald-300">Shared. It is listed on the model page.</p>
  {:else if shareOpen}
    <div class="mt-3 rounded-md border border-dark-4 bg-dark-7 p-3 text-sm" data-testid="share-panel">
      <p class="text-white">
        List this quant on the model page as “{formatLabel(row.format)} by you”?
      </p>
      <ul class="mt-2 list-disc space-y-1 pl-5 text-dark-2">
        <li>It isn't your model, so it earns no Buzz.</li>
        <li>The creator and moderators can remove it at any time.</li>
        <li>Anyone who can download {row.modelName} can download this copy.</li>
      </ul>
      {#if shareResult && !shareResult.ok}
        <p class="mt-2 text-red-400" role="alert">{shareResult.message}</p>
      {/if}
      <div class="mt-3 flex gap-2">
        <Button size="sm" onclick={share} disabled={sharing}
          >{sharing ? 'Sharing…' : 'Share on model page'}</Button
        >
        <Button size="sm" variant="ghost" onclick={() => (shareOpen = false)}>Cancel</Button>
      </div>
    </div>
  {/if}
</article>
