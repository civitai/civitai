<script lang="ts">
  import { untrack } from 'svelte';
  import { Ban, Boxes, PackageX, SearchX } from '@lucide/svelte';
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
  import QuantCard from './QuantCard.svelte';
  import Quote from './Quote.svelte';
  import Refusal from './Refusal.svelte';

  let { modelVersionId, format: initialFormat }: { modelVersionId?: number; format?: string } =
    $props();
  const host = getHost();

  // The props seed the picker once; later picks are local.
  let format = $state(untrack(() => (isFormat(initialFormat) ? initialFormat : 'fp8')));
  let pasted = $state('');
  let pasteError = $state<string | null>(null);

  const sourcePromise = $derived(modelVersionId ? loadSource(modelVersionId) : null);

  async function loadSource(id: number) {
    const answer = await host.backend.source(id);
    if (answer.ok && !answer.formats.includes(format)) {
      const first = FORMATS.find((f) => answer.formats.includes(f.format));
      if (first) format = first.format;
    }
    return answer;
  }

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
      submitted = new Live(() => host.backend.get(row.workflowId), row);
    } catch (err) {
      submitError = err instanceof StudioError ? err.message : 'Could not start the quant.';
    } finally {
      submitting = false;
    }
  }

  $effect(() => {
    const live = submitted;
    if (live?.value?.state === 'running') return live.poll(3_000);
  });

  const REFUSALS = {
    'not-found': {
      icon: SearchX,
      title: "We can't find this model version",
      message: "It doesn't exist, or it isn't available to you.",
    },
    'not-quantizable': {
      icon: PackageX,
      title: "This file can't be quantized",
      message:
        "Quant Studio takes full-precision (fp32, fp16 or bf16) safetensors checkpoints. LoRAs, GGUF files and files that are already quantized aren't supported.",
    },
    'not-allowed': {
      icon: Ban,
      title: "You can't download this model",
      message: 'Only people who can download a model can make a quant of it.',
    },
    'no-format': {
      icon: Boxes,
      title: "This kind of model can't be converted yet",
      message: 'No format is known to open in ComfyUI and Forge Neo for it yet.',
    },
  } as const;
</script>

<section class="mx-auto max-w-3xl">
  <h1 class="text-2xl font-bold text-white">New quant</h1>
  <p class="mb-6 text-sm text-dark-2">
    Make a smaller copy of a model for running locally.
  </p>

  {#if !sourcePromise}
    <form class="rounded-xl border border-dark-4 bg-dark-6 p-5" onsubmit={pick}>
      <label for="version" class="mb-2 block text-sm font-medium text-white">Which model?</label>
      <div class="flex gap-2">
        <Input
          id="version"
          bind:value={pasted}
          aria-invalid={pasteError ? true : undefined}
          aria-describedby={pasteError ? 'version-error' : undefined}
          placeholder="https://civitai.com/models/123?modelVersionId=456"
        />
        <Button type="submit">Continue</Button>
      </div>
      {#if pasteError}<p id="version-error" class="mt-2 text-sm text-red-400" role="alert">
          {pasteError}
        </p>{/if}
      <p class="mt-2 text-xs text-dark-2">
        Or start from a model page: “Make a quantized copy” in its download menu.
      </p>
    </form>
  {:else}
    {#await sourcePromise}
      <p class="text-sm text-dark-2" role="status">Checking the model…</p>
    {:then answer}
      {#if !answer.ok}
        <Refusal
          {...REFUSALS[answer.reason]}
          action={{ label: '← Pick another model', href: host.hrefFor({ view: 'new' }) }}
        />
      {:else}
        {@const source = answer.source}
        <div class="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dark-4 bg-dark-6 p-5">
          <div class="min-w-0">
            <p class="truncate font-semibold text-white">
              {source.modelName} <span class="text-dark-2">· {source.versionName}</span>
            </p>
            <p class="text-sm text-dark-2">
              safetensors · {formatSize(source.sizeKB)}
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
          {#if submitted.error}<p class="mt-2 text-sm text-red-400" role="alert">{submitted.error}</p>{/if}
          <p class="mt-4 text-sm">
            <a class="text-blue-400 hover:underline" href={host.hrefFor({ view: 'home' })}
              >Go to My quants →</a
            >
          </p>
        {:else}
          <fieldset>
            <legend class="mb-2 text-sm font-semibold uppercase tracking-wide text-dark-2">Format</legend>
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {#each FORMATS.filter((f) => answer.formats.includes(f.format)) as f (f.format)}
              <label
                class="cursor-pointer rounded-lg border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-blue-400 {format ===
                f.format
                  ? 'border-blue-500 bg-blue-500/10'
                  : 'border-dark-4 bg-dark-6 hover:border-dark-3'}"
              >
                <input class="sr-only" type="radio" name="format" value={f.format} bind:group={format} />
                <span class="block font-semibold text-white">{formatLabel(f.format)}</span>
                <span class="block text-sm text-dark-1"
                  >≈ {formatSize(estimatedSizeKB(source.sizeKB, f.format))}</span
                >
                <span class="block text-xs text-dark-2">{f.note}</span>
              </label>
            {/each}
            </div>
          </fieldset>

          <div class="mt-6 rounded-xl border border-dark-4 bg-dark-6 p-5">
            <div class="flex items-center justify-between gap-3">
              <div>
                <p class="text-sm text-dark-2">Estimate</p>
                <p class="text-sm text-white">
                  {formatLabel(format)} · {source.modelName}
                  {source.versionName}
                </p>
              </div>
              <div class="text-lg" data-testid="quote">
                <Quote modelVersionId={source.modelVersionId} {format} />
              </div>
            </div>
            <p class="mt-2 text-xs text-dark-2">
              Estimated by the orchestrator for the selected format. The final charge is what the run
              costs.
            </p>
            <Button class="mt-4 w-full" onclick={submit} disabled={submitting}>
              {submitting ? 'Starting…' : `Quantize as ${formatLabel(format)}`}
            </Button>
            {#if submitError}<p class="mt-2 text-sm text-red-400" role="alert">{submitError}</p>{/if}
            <p class="mt-3 text-xs text-dark-2">
              Only people who can download this model can make a quant of it. A quant nobody downloads
              may go away. Sharing is a separate step, after the quant is ready.
            </p>
          </div>
        {/if}
      {/if}
    {:catch err}
      <p class="text-sm text-red-400" role="alert">{err.message}</p>
    {/await}
  {/if}
</section>
