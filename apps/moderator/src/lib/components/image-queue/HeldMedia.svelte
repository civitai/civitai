<script lang="ts">
  import { IconMusic } from '@tabler/icons-svelte';
  import { heldMediaUrl } from '$lib/held-media';

  // From storage through `/api/held-media`, never the public CDN. No download fallback: a file that
  // cannot be shown inline is described instead.
  let {
    item,
    class: className,
    controls = false,
  }: {
    item: {
      id: number;
      type: string | null;
      mimeType?: string | null;
      size?: string | null;
      duration?: string | null;
    };
    class?: string;
    controls?: boolean;
  } = $props();

  let failed = $state(false);
  // Svelte replays an `error` fired before hydration only for img and the like, not audio or video.
  const failedBeforeHydration = (el: HTMLMediaElement) => {
    if (el.error) failed = true;
  };

  const megabytes = (size: string | null | undefined) => {
    const n = Number(size);
    return size && Number.isFinite(n) ? `${(n / 1_048_576).toFixed(1)} MB` : null;
  };
  const seconds = (duration: string | null | undefined) => {
    const n = Number(duration);
    return duration && Number.isFinite(n) ? `${Math.round(n)} s` : null;
  };
  const facts = $derived(
    [item.mimeType ?? 'unknown type', megabytes(item.size), seconds(item.duration)]
      .filter(Boolean)
      .join(' · ')
  );
</script>

{#if failed}
  <div class="flex flex-col items-center gap-1 p-4 text-center text-xs text-dark-2">
    <span>{item.type === 'video' ? 'This video does not play in a browser.' : 'Could not load this file.'}</span>
    <span>{facts}</span>
  </div>
{:else if item.type === 'audio' && controls}
  <audio
    {@attach failedBeforeHydration}
    src={heldMediaUrl(item.id)}
    class="w-full max-w-xl"
    controls
    preload="metadata"
    onerror={() => (failed = true)}
  ></audio>
{:else if item.type === 'audio'}
  <!-- A tile sits inside the grid's select button or link, so a player there would take their clicks. -->
  <div class="flex flex-col items-center gap-1 p-4 text-center text-xs text-dark-2">
    <IconMusic size={28} />
    <span>{facts}</span>
  </div>
{:else if item.type === 'video'}
  <video
    {@attach failedBeforeHydration}
    src={heldMediaUrl(item.id)}
    class={className}
    muted
    playsinline
    {controls}
    preload="metadata"
    onerror={() => (failed = true)}
  ></video>
{:else}
  <img
    src={heldMediaUrl(item.id)}
    alt=""
    loading="lazy"
    decoding="async"
    class={className}
    onerror={() => (failed = true)}
  />
{/if}
