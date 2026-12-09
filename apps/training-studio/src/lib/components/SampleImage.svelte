<script lang="ts">
  import { cn } from '@civitai/ui/utils.js';
  import { IconMusic } from '@tabler/icons-svelte';
  import { untrack } from 'svelte';
  import { sameBlob } from '$lib/stable-src';
  import { useSignedUrls } from '$lib/run-media.svelte';

  let {
    url,
    alt = 'training sample',
    isVideo = false,
    isAudio = false,
    pending = null,
    class: className = '',
  }: {
    url: string | null;
    alt?: string;
    isVideo?: boolean;
    isAudio?: boolean;
    /** How to read a missing sample: `true` = the run is still training (the sample is being
     *  generated), `false` = the run is terminal (this sample will never arrive — it failed),
     *  `null` = unknown, render the neutral placeholder. */
    pending?: boolean | null;
    class?: string;
  } = $props();

  // The detail page re-reads the run every few seconds while training, and each read re-signs the
  // sample URLs. Handing that fresh URL to a playing <audio>/<video> reloads it and stops playback, so
  // hold the URL we rendered until the blob itself changes — or the held signature stops working.
  let src = $state(untrack(() => url));
  // A tile that won't load (an expired signature, a dropped request) gets MAX_RETRIES more tries, each
  // with fresh signatures from a page re-read shared across the grid; then it says so.
  const MAX_RETRIES = 2;
  let retries = 0;
  let failed = $state(false);
  // The URL `src` was last taken from, before any retry param.
  let base = untrack(() => url);
  $effect.pre(() => {
    const next = url;
    untrack(() => {
      if (!src || !next || !sameBlob(src, next)) {
        src = base = next;
        retries = 0;
        failed = false;
      }
    });
  });
  const signed = useSignedUrls();
  let retrying = false;
  async function retry() {
    // A <video>/<audio> can fire error more than once for one load; one retry at a time.
    if (retrying) return;
    if (retries >= MAX_RETRIES) {
      failed = true;
      return;
    }
    retries += 1;
    retrying = true;
    const held = src;
    try {
      if ((signed?.fresh(url) ?? url) === base) await signed?.refresh();
    } finally {
      retrying = false;
    }
    // The run may have moved on to another blob meanwhile, which the $effect.pre above has handled.
    if (src !== held || !url) return;
    const next = signed?.fresh(url) ?? url;
    // Same URL after the re-read: an extra param makes the browser request it anew. The signature
    // covers only the path (see namedDownloadUrl).
    src = next !== base ? next : `${next}${next.includes('?') ? '&' : '?'}retry=${retries}`;
    base = next;
  }

  const tileClass = 'aspect-square w-full rounded object-cover ring-1 ring-inset ring-dark-4/60';

  // Play on hover, reset on leave — a lightweight preview without autoplaying every tile at once. Full
  // playback (with controls) lives in the fullscreen SampleViewer.
  import { playOnHover as play, resetOnLeave as reset } from '$lib/video-preview';
</script>

{#if src && !failed}
  {#if isAudio}
    <!-- Audio samples aren't a square thumbnail — a full-width player card, so the controls are usable. -->
    <div
      class={cn(
        'flex w-full items-center gap-2.5 rounded-lg border border-dark-4 bg-dark-7 p-3',
        className
      )}
    >
      <IconMusic size={18} stroke={2} class="shrink-0 text-dark-2" />
      <audio {src} controls preload="metadata" class="h-9 w-full" onerror={retry}></audio>
    </div>
  {:else if isVideo}
    <video
      {src}
      muted
      loop
      playsinline
      preload="metadata"
      aria-label={alt}
      class={cn(tileClass, className)}
      onmouseenter={play}
      onmouseleave={reset}
      onerror={retry}
    ></video>
  {:else}
    <img {src} {alt} loading="lazy" class={cn(tileClass, className)} onerror={retry} />
  {/if}
{:else}
  {@const tone = failed
    ? { cls: 'border-dark-4 text-dark-2', label: "couldn't load" }
    : pending === true
      ? { cls: 'animate-pulse border-dark-4 text-dark-2', label: 'generating…' }
      : pending === false
        ? { cls: 'border-red-500/25 text-red-400/80', label: 'sample failed' }
        : {
            cls: 'border-dark-4 text-dark-2',
            label: `no ${isAudio ? 'audio' : isVideo ? 'video' : 'image'}`,
          }}
  <div
    class={cn(
      'grid aspect-square w-full place-items-center rounded border border-dashed bg-dark-7 font-mono text-xs',
      tone.cls,
      className
    )}
  >
    {tone.label}
  </div>
{/if}
