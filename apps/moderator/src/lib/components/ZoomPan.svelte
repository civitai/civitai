<script lang="ts">
  import type { Snippet } from 'svelte';
  import { CLICK_ZOOM, FIT, panBy, zoomAt, type View } from '$lib/zoom-pan';

  // Fit to the frame; click to zoom in (again to fit), scroll to zoom around the pointer, drag to pan.
  // The parent keys it on what it shows, so a new frame starts fitted.
  let { children }: { children: Snippet } = $props();

  let view = $state<View>(FIT);
  let frame = $state<HTMLDivElement | null>(null);
  let drag: { x: number; y: number; moved: boolean } | null = null;

  const fromCentre = (event: MouseEvent) => {
    const rect = frame!.getBoundingClientRect();
    return [event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2];
  };

  function onwheel(event: WheelEvent) {
    event.preventDefault();
    const [px, py] = fromCentre(event);
    view = zoomAt(view, event.deltaY < 0 ? 1.2 : 1 / 1.2, px, py);
  }

  function onpointerdown(event: PointerEvent) {
    drag = { x: event.clientX, y: event.clientY, moved: false };
    frame?.setPointerCapture(event.pointerId);
  }

  function onpointermove(event: PointerEvent) {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    drag.x = event.clientX;
    drag.y = event.clientY;
    view = panBy(view, dx, dy);
  }

  function onpointerup(event: PointerEvent) {
    const wasClick = drag && !drag.moved;
    drag = null;
    if (!wasClick) return;
    const [px, py] = fromCentre(event);
    view = view.scale === 1 ? zoomAt(view, CLICK_ZOOM, px, py) : FIT;
  }
</script>

<div
  bind:this={frame}
  role="img"
  aria-label="Click or scroll to zoom, drag to pan"
  class="relative flex h-[70vh] touch-none items-center justify-center overflow-hidden rounded-lg bg-dark-8 select-none"
  class:cursor-zoom-in={view.scale === 1}
  class:cursor-grab={view.scale > 1}
  {onwheel}
  {onpointerdown}
  {onpointermove}
  {onpointerup}
  onpointercancel={() => (drag = null)}
>
  <div
    class="flex h-full w-full items-center justify-center"
    style="transform: translate({view.x}px, {view.y}px) scale({view.scale}); transform-origin: center"
  >
    {@render children()}
  </div>
  {#if view.scale > 1}
    <span class="absolute right-2 bottom-2 rounded bg-black/60 px-1.5 py-px text-[11px] text-white">
      {Math.round(view.scale * 100)}% · click to fit
    </span>
  {/if}
</div>
