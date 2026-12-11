<script lang="ts">
  import { untrack } from 'svelte';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { getHost, modelPageUrl } from '$lib/host';
  import { Live } from '$lib/live.svelte';
  import { StudioError } from '$lib/backend';
  import {
    estimatedSizeKB,
    FORMATS,
    formatLabel,
    formatSize,
    isFormat,
    parseVersionInput,
    type QuantRow,
  } from '$lib/quant-core';
  import BuzzAmount from './BuzzAmount.svelte';
  import QuantCard from './QuantCard.svelte';
  import Refusal from './Refusal.svelte';

  let { modelVersionId, format: initialFormat }: { modelVersionId?: number; format?: string } =
    $props();
  const host = getHost();

  // The props seed the picker once; later picks are local.
  let format = $state(untrack(() => (isFormat(initialFormat) ? initialFormat : 'fp8')));
  let pasted = $state('');
  let pasteError = $state<string | null>(null);

  const sourcePromise = $derived(
    modelVersionId ? host.backend.source(modelVersionId) : null
  );
  const quotePromise = $derived(modelVersionId ? host.backend.quote(modelVersionId, format) : null);

  function pick(event: SubmitEvent) {
    event.preventDefault();
    const id = parseVersionInput(pasted);
    if (!id) {
      pasteError = 'Paste a model version id, or a model page link that has ?modelVersionId= in it.';
      return;
    }
    pasteError = null;
    host.navigate({ view: 'new', modelVersionId: id });
  }

  let submitting = $state(false);
  let submitError = $state<string | null>(null);
  let submitted = $state<Live<QuantRow> | null>(null);

  async function submit() {
    if (!modelVersionId) return;
    submitting = true;
    submitError = null;
    try {
      const row = await host.backend.submit(modelVersionId, format);
      const live = new Live(() => host.backend.get(row.workflowId));
      live.value = row;
      submitted = live;
    } catch (err) {
      submitError = err instanceof StudioError ? err.message : 'Could not start the quant.';
    } finally {
      submitting = false;
    }
  }

  $effect(() => {
    const live = submitted;
    if (!live || live.value?.state !== 'running') return;
    const timer = setInterval(() => void live.refresh(), 3_000);
    return () => clearInterval(timer);
  });

  const REFUSALS = {
    'not-found': {
      icon: '🔍',
      title: "We can't find this model version",
      message: "It doesn't exist, or it isn't available to you.",
    },
    'not-quantizable': {
      icon: '📦',
      title: "This file can't be quantized",
      message:
        "Quant Studio takes full-precision (fp32, fp16 or bf16) safetensors checkpoints and diffusion models. LoRAs, GGUF files and files that are already quantized aren't supported.",
    },
    'not-allowed': {
      icon: '⛔',
      title: "You can't download this model",
      message: 'Only people who can download a model can make a quant of it.',
    },
  } as const;
</script>

<section class="mx-auto max-w-3xl">
  <h1 class="text-2xl font-bold text-white">New quant</h1>
  <p class="mb-6 text-sm text-dark-2">
    Make a smaller copy of a model for running locally. Kept while in use.
  </p>

  {#if !sourcePromise}
    <form class="rounded-lg border border-dark-4 bg-dark-6 p-4" onsubmit={pick}>
      <label for="version" class="mb-2 block text-sm font-medium text-white">Which model?</label>
      <div class="flex gap-2">
        <Input
          id="version"
          bind:value={pasted}
          placeholder="https://civitai.com/models/123?modelVersionId=456"
        />
        <Button type="submit">Continue</Button>
      </div>
      {#if pasteError}<p class="mt-2 text-sm text-red-400">{pasteError}</p>{/if}
      <p class="mt-2 text-xs text-dark-2">
        Or start from a model page: “Make a quantized copy” in its download menu.
      </p>
    </form>
  {:else}
    {#await sourcePromise}
      <p class="text-sm text-dark-2">Checking the model…</p>
    {:then answer}
      {#if !answer.ok}
        <Refusal
          {...REFUSALS[answer.reason]}
          action={{ label: '← Pick another model', href: host.hrefFor({ view: 'new' }) }}
        />
      {:else}
        {@const source = answer.source}
        <div class="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dark-4 bg-dark-6 p-4">
          <div class="min-w-0">
            <p class="truncate font-semibold text-white">
              {source.modelName} <span class="text-dark-2">· {source.versionName}</span>
            </p>
            <p class="text-sm text-dark-2">
              {source.precision} · safetensors · {formatSize(source.sizeKB)}
              {#if source.baseModel}· {source.baseModel}{/if}
            </p>
          </div>
          <div class="flex gap-3 text-sm">
            <a
              class="text-blue-400 hover:underline"
              href={modelPageUrl(host.civitaiUrl, source.modelId, source.modelVersionId)}
              >Model page ↗</a
            >
            <a class="text-blue-400 hover:underline" href={host.hrefFor({ view: 'new' })}>Change</a>
          </div>
        </div>

        {#if submitted?.value}
          <QuantCard row={submitted.value} />
          {#if submitted.error}<p class="mt-2 text-sm text-red-400">{submitted.error}</p>{/if}
          <p class="mt-4 text-sm">
            <a class="text-blue-400 hover:underline" href={host.hrefFor({ view: 'home' })}
              >Go to My quants →</a
            >
          </p>
        {:else}
          <h2 class="mb-2 text-sm font-semibold uppercase tracking-wide text-dark-2">Format</h2>
          <div class="grid grid-cols-2 gap-2 sm:grid-cols-4" role="radiogroup" aria-label="Format">
            {#each FORMATS as f (f.format)}
              <button
                type="button"
                role="radio"
                aria-checked={format === f.format}
                class="rounded-lg border p-3 text-left transition-colors {format === f.format
                  ? 'border-blue-500 bg-blue-500/10'
                  : 'border-dark-4 bg-dark-6 hover:border-dark-3'}"
                onclick={() => (format = f.format)}
              >
                <span class="block font-semibold text-white">{formatLabel(f.format)}</span>
                <span class="block text-sm text-dark-1"
                  >≈ {formatSize(estimatedSizeKB(source.sizeKB, f.format))}</span
                >
                <span class="block text-xs text-dark-2">{f.note}</span>
              </button>
            {/each}
          </div>

          <div class="mt-6 rounded-lg border border-dark-4 bg-dark-6 p-4">
            <div class="flex items-center justify-between gap-3">
              <div>
                <p class="text-sm text-dark-2">Estimate</p>
                <p class="text-sm text-white">
                  {formatLabel(format)} · {source.modelName}
                  {source.versionName}
                </p>
              </div>
              <div class="text-lg" data-testid="quote">
                {#await quotePromise}
                  <span class="text-dark-2">…</span>
                {:then total}
                  {#if total == null}<span class="text-dark-2">—</span>{:else}<BuzzAmount
                      amount={total}
                    />{/if}
                {:catch err}
                  <span class="text-sm text-red-400">{err.message}</span>
                {/await}
              </div>
            </div>
            <p class="mt-2 text-xs text-dark-2">
              Estimated by the orchestrator for the selected format. The final charge is what the run
              costs.
            </p>
            <Button class="mt-4 w-full" onclick={submit} disabled={submitting}>
              {submitting ? 'Starting…' : `Quantize as ${formatLabel(format)}`}
            </Button>
            {#if submitError}<p class="mt-2 text-sm text-red-400">{submitError}</p>{/if}
            <p class="mt-3 text-xs text-dark-2">
              Only people who can download this model can make a quant of it. A quant nobody uses goes
              away. Sharing is a separate step, after the quant is ready.
            </p>
          </div>
        {/if}
      {/if}
    {:catch err}
      <p class="text-sm text-red-400">{err.message}</p>
    {/await}
  {/if}
</section>
