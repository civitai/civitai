<script lang="ts">
  import { IconMusic } from '@tabler/icons-svelte';
  import { getInferredMediaType, type EdgeUrlOptions } from '$lib/media/edge-url';
  import EdgeImage from './EdgeImage.svelte';
  import EdgeVideo from './EdgeVideo.svelte';

  type Props = EdgeUrlOptions & {
    /** Cloudflare-images key — the Image row's `url`/GUID column (NOT the numeric id). */
    src: string;
    /** Used (with `type`) to infer image vs video when `type` is not given. */
    name?: string | null;
    thumbnailUrl?: string | null;
    threshold?: number;
    muted?: boolean;
    /** Videos with `anim={false}` only: play after a second's hover. See `EdgeVideo`. */
    hoverPlay?: boolean;
    /** Videos only: the browser's native controls. Without them a click is the caller's, not the
     *  video's — it bubbles to whatever wraps it, as in the main app. */
    controls?: boolean;
    alt?: string;
    class?: string;
    /** Images only: the <img> failed to load. */
    onerror?: () => void;
  };

  let {
    src,
    name,
    type,
    thumbnailUrl,
    threshold,
    muted,
    hoverPlay,
    controls,
    alt,
    class: className,
    onerror,
    ...options
  }: Props = $props();

  const resolved = $derived(getInferredMediaType(src, { name, type }));
</script>

{#if resolved === 'audio'}
  <!-- A song has no picture of its own: a view that plays songs renders SongCard instead. -->
  <div
    class="flex aspect-square flex-col items-center justify-center gap-1 rounded-md bg-dark-6 p-4 text-xs text-dark-2 {className ??
      ''}"
  >
    <IconMusic size={28} aria-hidden="true" />
    <span>Song</span>
  </div>
{:else if resolved === 'video'}
  <EdgeVideo {src} {name} {thumbnailUrl} {threshold} {muted} {hoverPlay} {controls} class={className} {...options} />
{:else}
  <EdgeImage {src} {name} type="image" {alt} class={className} {onerror} {...options} />
{/if}
