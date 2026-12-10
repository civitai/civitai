<script lang="ts">
  import { browser } from '$app/environment';
  import { tick } from 'svelte';
  import {
    IconFlag,
    IconLoader2,
    IconMusic,
    IconPlayerPauseFilled,
    IconPlayerPlayFilled,
    IconVolume,
  } from '@tabler/icons-svelte';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Slider } from '@civitai/ui/components/ui/slider/index.js';
  import { formatPlaybackTime } from '@civitai/shared';
  import { cn } from '@civitai/ui/utils.js';
  import EdgeImage from '$lib/components/EdgeImage.svelte';
  import TriageCard from '$lib/components/triage/TriageCard.svelte';
  import { getEdgeUrl } from '$lib/media/edge-url';
  import {
    heldMediaUrl,
    probeRetractedRefusal,
    RETRACTED_REFUSED,
    retractedMediaUrl,
  } from '$lib/held-media';
  import { fetchJson } from '$lib/fetch-json';
  import { SSR_PENDING } from '$lib/ssr-pending';
  import { songCardUrl, type SongCard } from '$lib/music/song-card';
  import { removedCovers } from '$lib/music/removed-covers';
  import { shownCover } from '$lib/music/song-tos';
  import {
    createPlayIntent,
    isLyricSection,
    isSeek,
    markerLabels,
    nextReportTime,
    playingLyricIndex,
    playSongAt,
    reportedLyricCounts,
    seekMarkers,
    songLoading,
    songPlayer,
    uniqueCardKey,
    type SongLoadEvent,
    type SongCardKey,
  } from '$lib/music/song-player';

  // Like CdnOrRetractedMedia: the public CDN first, then storage via /api/retracted-media for a song
  // the CDN refuses (a removed one). A `held` card (the CSAM queue) streams the song only from
  // /api/held-media, which audits every response, and asks that route for the cover first; only a
  // cover it does not hold falls back to the CDN.
  let {
    item,
    cardKey,
    variant = 'card',
    reports = [],
    held = false,
    class: className,
  }: {
    item: { id: number; url: string };
    /** Which card this is where the same song shows twice (the grid's item key); see `playSongAt`. */
    cardKey?: SongCardKey;
    variant?: 'card' | 'detail';
    /** Reports on the song: each with a time is a marker; on the detail card, its label, the jump
     *  buttons and its lyric line's tint. `also` counts merged reporters. */
    reports?: readonly { timeSec: number | null; label: string; also?: number }[];
    held?: boolean;
    class?: string;
  } = $props();
  const detail = $derived(variant === 'detail');
  const PANEL = 'rounded-lg border border-dark-4 bg-dark-7 p-3.5';

  const card = $derived(browser ? fetchJson<SongCard>(songCardUrl(item.id)) : SSR_PENDING);

  let audio = $state<HTMLAudioElement>();
  let paused = $state(true);
  let time = $state(0);
  let duration = $state(NaN);
  let volume = $state(1);
  let barWidth = $state(0);
  // From a play until the song can play: a removed song from storage starts loading only then.
  let loading = $state(false);
  const loadEvent = (event: SongLoadEvent) => (loading = songLoading(loading, event));

  // Per id, so an instance reused for another song starts on the CDN again.
  let fallback = $state<{ id: number; mode: 'retracted' | 'failed' } | null>(null);
  const mode = $derived(fallback?.id === item.id ? fallback.mode : 'cdn');
  let reason = $state(RETRACTED_REFUSED);
  const intent = createPlayIntent();
  // So this card's controls never drive another card showing the same song.
  const fallbackKey = uniqueCardKey();
  const ownKey = $derived(cardKey ?? fallbackKey);

  const src = $derived(
    held
      ? heldMediaUrl(item.id)
      : mode === 'cdn'
        ? getEdgeUrl(item.url, { type: 'audio' })
        : retractedMediaUrl(item.id)
  );
  // The held cover that failed to load, by id, so it shows the placeholder instead.
  let heldCoverFailed = $state<number | null>(null);

  function register(el: HTMLAudioElement) {
    const unregister = songPlayer.register(item.id, el, ownKey, {
      wantPlay: (at) => {
        if (mode === 'failed') return false;
        intent.requested(at);
        return true;
      },
    });
    volume = el.volume;
    return unregister;
  }

  async function onError() {
    const id = item.id;
    if (held) {
      fallback = { id, mode: 'failed' };
      reason = 'Could not load this song.';
      return;
    }
    if (mode === 'cdn') {
      const resume = intent.resumeAfterSwap();
      const at = intent.resumeAt();
      fallback = { id, mode: 'retracted' };
      if (!resume) return;
      await tick();
      intent.requested(at ?? undefined);
      if (audio && at != null) audio.currentTime = at;
      audio?.play().catch(() => undefined);
      return;
    }
    fallback = { id, mode: 'failed' };
    reason = RETRACTED_REFUSED;
    probeRetractedRefusal(id)
      .then((line) => {
        if (fallback?.id === id) reason = line;
      })
      .catch(() => null);
  }

  function toggle() {
    if (!audio) return;
    if (audio.paused) {
      intent.requested();
      audio.play().catch(() => undefined);
    } else audio.pause();
  }

  function seek(seconds: number) {
    if (audio && isSeek(seconds, audio.currentTime)) audio.currentTime = seconds;
  }

  function setVolume(value: number) {
    if (audio) audio.volume = value;
  }

  function lengthOf(song: SongCard | null) {
    return Number.isFinite(duration) && duration > 0 ? duration : (song?.durationSec ?? 0);
  }
</script>

{#snippet clock(song: SongCard | null)}
  {formatPlaybackTime(time)} / {formatPlaybackTime(lengthOf(song))}
{/snippet}

{#snippet playButton(look: string)}
  <Button
    size="icon-lg"
    class={cn('shrink-0 rounded-full', look)}
    aria-label={loading ? 'Loading' : paused ? 'Play' : 'Pause'}
    aria-busy={loading}
    disabled={mode === 'failed'}
    onclick={toggle}
  >
    {#if loading}
      <IconLoader2 size={16} class="animate-spin" />
    {:else if paused}
      <IconPlayerPlayFilled size={16} />
    {:else}
      <IconPlayerPauseFilled size={16} />
    {/if}
  </Button>
{/snippet}

{#snippet volumeControl()}
  <IconVolume size={14} class="shrink-0 text-dark-2" aria-hidden="true" />
  <Slider
    type="single"
    min={0}
    max={1}
    step={0.05}
    aria-label="Volume"
    class="h-6 max-w-24"
    trackClass="bg-dark-4"
    disabled={mode === 'failed'}
    bind:value={() => volume, setVolume}
  />
{/snippet}

{#snippet lyrics(lines: SongCard['lines'])}
  {@const playing = detail ? playingLyricIndex(lines, time) : -1}
  {@const reported = detail ? reportedLyricCounts(lines, reports) : new Map<number, number>()}
  {#each lines as line, i (i)}
    {@const reportCount = reported.get(i)}
    {#if isLyricSection(line.text)}
      <p class="mt-1 text-xs font-semibold uppercase tracking-wide text-dark-2">{line.text}</p>
    {:else if line.t != null}
      {@const at = line.t / 1000}
      <button
        type="button"
        aria-current={i === playing ? 'true' : undefined}
        class={cn(
          'flex w-full items-baseline text-left hover:bg-dark-5',
          detail ? 'gap-2 rounded-md px-2 py-1.5' : 'min-h-6 gap-2 rounded px-1 py-0.5',
          reportCount && 'bg-red-500/[0.13] font-medium text-white hover:bg-red-500/20',
          i === playing && 'bg-blue-500/10 font-medium text-white'
        )}
        title="Play from {formatPlaybackTime(at)}"
        onclick={() => playSongAt(item.id, at, ownKey)}
      >
        <span
          class={cn(
            'shrink-0 tabular-nums',
            i === playing ? 'text-blue-300' : 'text-dark-2',
            detail && 'w-[34px] text-xs font-semibold'
          )}>{formatPlaybackTime(at)}</span
        >
        <span class="min-w-0 flex-1">{line.text}</span>
        {#if reportCount}
          <span
            class="inline-flex shrink-0 items-center gap-1 self-center rounded bg-red-500/20 px-1.5 py-px text-[11px] font-medium text-red-300"
          >
            <IconFlag size={11} aria-hidden="true" />Reported ×{reportCount}
          </span>
        {/if}
      </button>
    {:else}
      <p class={detail ? 'm-0 px-2 py-1.5' : 'px-1'}>{line.text}</p>
    {/if}
  {/each}
{/snippet}

{#snippet coverArt(cover: SongCard['cover'], heldCoverId: number | null, fit: string)}
  {#if heldCoverId != null}
    <!-- Tried on the held route first even when the player would show it: a cover can be held for
         its owner alone. A 404 means not held, so a shown cover falls back to the CDN. -->
    <img
      src={heldMediaUrl(heldCoverId)}
      alt="Cover"
      class={fit}
      onerror={() => (heldCoverFailed = heldCoverId)}
    />
  {:else if cover}
    <EdgeImage src={cover.url} width={320} alt="" class="size-full {fit}" />
  {:else}
    <IconMusic size={28} class="text-dark-2" aria-label="No cover" />
  {/if}
{/snippet}

{#snippet player(song: SongCard | null, phase: 'loading' | 'loaded' | 'failed')}
  {@const cover = shownCover(song?.cover ?? null, removedCovers)}
  {@const tryHeld = held ? (cover?.id ?? song?.hiddenCoverId ?? null) : null}
  {@const heldCoverId = tryHeld !== heldCoverFailed ? tryHeld : null}
  {@const marks = mode === 'failed' ? [] : seekMarkers(reports, lengthOf(song))}
  {@const labels = detail ? markerLabels(marks, barWidth) : []}
  {@const next = nextReportTime(marks, time)}
  <div
    class={cn(
      'flex w-full flex-col text-left',
      detail ? 'gap-3' : 'h-full gap-2 p-2',
      className
    )}
  >
    {#if held && (heldCoverId != null || cover)}
      <!-- The cover is what a held song is most likely held for, so it gets the room a thumbnail lacks. -->
      <div
        class={cn(
          'flex items-center justify-center overflow-hidden rounded-md bg-dark-6',
          detail ? 'h-96' : 'min-h-0 shrink-0 basis-2/5'
        )}
      >
        {@render coverArt(cover, heldCoverId, 'max-h-full max-w-full object-contain')}
      </div>
    {/if}
    <div class={cn('flex flex-col gap-2', detail && PANEL)}>
      <div class="flex items-center gap-2">
        {#if !held || (heldCoverId == null && !cover)}
          <div class="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-md bg-dark-6">
            {@render coverArt(cover, null, 'object-cover')}
          </div>
        {/if}
        <div class="min-w-0 flex-1">
          <p
            class={cn('truncate font-semibold', detail ? 'text-[15px] text-white' : 'text-sm text-dark-0')}
            title={song?.title ?? undefined}
          >
            {#if phase === 'loading'}
              Loading song…
            {:else if phase === 'failed'}
              Song #{item.id}
            {:else}
              {song?.title || 'Untitled song'}
            {/if}
          </p>
          {#if mode === 'failed'}
            <p class="text-xs text-dark-2">{reason}</p>
          {:else if !detail}
            <p class="text-xs tabular-nums text-dark-2">{@render clock(song)}</p>
          {/if}
        </div>
        {#if !detail}{@render playButton('')}{/if}
      </div>

      <div class={cn('relative', labels.some((l) => l.text) && 'pt-4')} bind:clientWidth={barWidth}>
        {#each labels as label (label.timeSec)}
          {#if label.text}
            <span
              class="pointer-events-none absolute top-0 text-[11px] leading-none font-semibold whitespace-nowrap text-red-300"
              style:left="{label.left}px"
              aria-hidden="true">{label.text}</span
            >
          {/if}
        {/each}
        <Slider
          type="single"
          min={0}
          max={lengthOf(song) || 1}
          step={0.1}
          aria-label="Seek"
          class="h-6"
          trackClass="bg-dark-4"
          disabled={mode === 'failed'}
          bind:value={() => time, seek}
        />
        {#if mode !== 'failed'}
          {#each marks as mark (mark.timeSec)}
            <!-- The line lets pointer events through to the slider, so the thumb still drags across
                 a marker; the marker is clicked by the cap above the track. -->
            <span
              class="pointer-events-none absolute top-1/2 h-4 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-sm bg-red-500"
              style:left="{mark.percent}%"
            ></span>
            <button
              type="button"
              class="group absolute -top-1 flex h-2.5 w-3 -translate-x-1/2 justify-center"
              style:left="{mark.percent}%"
              title={mark.title}
              aria-label={mark.title}
              onclick={() => playSongAt(item.id, mark.timeSec, ownKey)}
            >
              <span class="size-2 rounded-full bg-red-500 group-hover:bg-red-400"></span>
            </button>
          {/each}
        {/if}
      </div>
      {#if detail}
        <div class="flex items-center gap-3">
          {@render playButton('size-9 bg-blue-600 text-white hover:bg-blue-700')}
          <span class="text-[13px] font-medium tabular-nums text-white">{@render clock(song)}</span>
          <div class="ml-auto flex w-32 items-center gap-2">{@render volumeControl()}</div>
        </div>
        {#if marks.length}
          <div class="flex gap-1.5">
            <Button
              variant="outline"
              size="sm"
              class="h-7 flex-1 text-xs"
              onclick={() => playSongAt(item.id, marks[0].timeSec, ownKey)}
            >
              <IconFlag aria-hidden="true" /> Jump to {formatPlaybackTime(marks[0].timeSec)}
            </Button>
            <Button
              variant="outline"
              size="sm"
              class="h-7 flex-1 text-xs"
              disabled={next == null}
              title={next == null ? 'No report after the playhead' : undefined}
              onclick={() => next != null && playSongAt(item.id, next, ownKey)}
            >
              {next == null ? 'Next report' : `Next report ${formatPlaybackTime(next)}`}
            </Button>
          </div>
        {/if}
      {:else}
        <div class="flex items-center gap-2">{@render volumeControl()}</div>
      {/if}
    </div>

    {#if song?.lines.length}
      {#if detail}
        <TriageCard title="Lyrics · click a line to seek" dense>
          <div class="text-sm leading-snug">{@render lyrics(song.lines)}</div>
        </TriageCard>
      {:else}
        <div
          class="min-h-0 flex-1 overflow-y-auto rounded-md bg-dark-7 p-2 text-xs leading-relaxed"
        >
          {@render lyrics(song.lines)}
        </div>
      {/if}
    {:else if song}
      <p class="text-xs text-dark-2">No lyrics.</p>
    {:else if phase === 'failed'}
      <p class="text-xs text-dark-2">Couldn't load this song's cover and lyrics.</p>
    {/if}
  </div>
{/snippet}

<!-- Client-only, so a failed load cannot fire before the error handler is attached. -->
{#if browser}
  {#key `${item.id}:${mode}`}
    <!-- From storage, nothing loads until play: every response from that route is an audit row. -->
    <audio
      {src}
      preload={mode === 'cdn' && !held ? 'metadata' : 'none'}
      bind:this={audio}
      bind:paused
      ontimeupdate={(e) => (time = e.currentTarget.currentTime)}
      bind:duration
      onplay={(e) => {
        loadEvent('play');
        songPlayer.played(e.currentTarget);
      }}
      onpause={(e) => {
        // The element a swap removed reports its pause late; only this card's current one counts.
        if (e.currentTarget !== audio) return;
        loadEvent('pause');
        intent.paused();
      }}
      onwaiting={() => loadEvent('waiting')}
      onplaying={() => {
        loadEvent('playing');
        intent.started();
      }}
      oncanplay={() => loadEvent('canplay')}
      onvolumechange={(e) => {
        volume = e.currentTarget.volume;
        songPlayer.volumeChanged(e.currentTarget);
      }}
      onerror={() => {
        loadEvent('error');
        void onError();
      }}
      {@attach register}
    ></audio>
  {/key}
{/if}

{#await card}
  {@render player(null, 'loading')}
{:then song}
  {@render player(song, 'loaded')}
{:catch}
  {@render player(null, 'failed')}
{/await}
