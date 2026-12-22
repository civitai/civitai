<script lang="ts">
  import { orchestratorBlockedReasonLabel } from '@civitai/shared/orchestrator-blocked-reason';
  import { orchestratorNsfwLevelLabel } from '@civitai/shared/orchestrator-nsfw-level';
  import { SvelteSet } from 'svelte/reactivity';
  import Lightbox from '$lib/components/Lightbox.svelte';
  import ZoomPan from '$lib/components/ZoomPan.svelte';
  import { generationOriginalUrl } from '$lib/generation-original';
  import type { LightboxItem } from '$lib/lightbox';
  import { dateTime, relativeTime } from '$lib/format';
  import type { OutputHistoryEntry } from '$lib/server/generation-output-history';
  import type { BlobView } from '$lib/server/manager-blobs';
  import type { GeneratedMedia, WithheldOutput } from '$lib/server/user-workflows.service';
  import { unservedCopy } from '$lib/unserved-output';
  import OutputActions from './OutputActions.svelte';

  let {
    workflowId,
    media,
    withheld,
    originals,
    history,
    numbers = {},
  }: {
    workflowId: string;
    media: GeneratedMedia[];
    withheld: WithheldOutput[];
    /** What each output's blob offers a moderator (withheld and served), by blob id. */
    originals: Record<string, BlobView>;
    /** What moderators did to each output, newest first, by blob id. */
    history: { entries: Record<string, OutputHistoryEntry[]>; unavailable: boolean };
    /** A dispute's numbering of its outputs ("Output #1"), by blob id, shown on each tile. */
    numbers?: Record<string, number>;
  } = $props();

  const originalOf = (o: WithheldOutput) => (o.id ? (originals[o.id] ?? null) : null);

  // A level this list does not know is shown as written: reading it as "Unrated" would be false.
  const levelLabel = (level: string | null) => orchestratorNsfwLevelLabel(level) ?? 'Unrated';

  // No original for moderators: the route withholds it (moderation-blocked, CSAM-reviewed).
  const withheldOriginals = $derived(
    withheld.filter((o) => o.reason && originalOf(o)?.status === 'withheld').length
  );
  // The route could not be asked: whether an original exists is unknown, and a reload may show it.
  const unreadable = $derived(
    withheld.filter((o) => originalOf(o)?.status === 'unreadable').length
  );
  // Originals the proxy refused when the browser asked (the output changed, or the orchestrator failed).
  const failed = new SvelteSet<string>();

  /** One output the lightbox can show: a withheld one with an original, or a shown one. */
  type Viewable =
    | { kind: 'withheld'; output: WithheldOutput & { id: string }; view: BlobView; src: string }
    | { kind: 'shown'; output: GeneratedMedia; view: BlobView | null; src: string };

  const viewables = $derived<Viewable[]>([
    ...withheld.flatMap((output): Viewable[] => {
      const view = originalOf(output);
      return output.id && view?.status === 'original' && !failed.has(output.id)
        ? [
            {
              kind: 'withheld',
              output: output as WithheldOutput & { id: string },
              view,
              src: generationOriginalUrl(workflowId, output.id),
            },
          ]
        : [];
    }),
    ...media.map(
      (output): Viewable => ({
        kind: 'shown',
        output,
        view: originals[output.id] ?? null,
        src: output.url,
      })
    ),
  ]);
  const isVideo = (v: Viewable) =>
    v.kind === 'shown' ? v.output.type === 'video' : !!v.view.contentType?.startsWith('video/');
  // The lightbox draws its own frame, so `id` here is only identity, never rendered as a media key.
  const items = $derived<LightboxItem[]>(
    viewables.map((v) => ({
      id: v.output.id ?? '',
      caption: v.output.id ?? '',
      type: isVideo(v) ? 'video' : 'image',
    }))
  );
  // The open output by id, not position: `viewables` changes under an open lightbox (an original that
  // fails to load, a reload after a write), and a position would then point at another output.
  let openId = $state<string | null>(null);
  const openIndex = $derived.by(() => {
    const at = openId === null ? -1 : viewables.findIndex((v) => v.output.id === openId);
    return at >= 0 ? at : null;
  });
  const openOutput = (id: string | null) => (openId = id);
</script>

{#snippet frame(index: number)}
  {@const v = viewables[index]}
  {#if v && isVideo(v)}
    <!-- svelte-ignore a11y_media_has_caption -->
    <video src={v.src} controls autoplay class="mx-auto max-h-[70vh] w-auto max-w-full rounded-lg"
    ></video>
  {:else if v}
    <ZoomPan>
      <img src={v.src} alt="" draggable="false" class="max-h-full max-w-full object-contain" />
    </ZoomPan>
  {/if}
{/snippet}

<!-- Only where the blob's record offers its original: never a prohibited, CSAM-reviewed, gone or
     unread blob. The server checks the same again. -->
{#snippet actionsFor(id: string | null, view: BlobView | null, withheld: boolean)}
  {#if id && view?.status === 'original'}
    <OutputActions blobId={id} {view} {withheld} />
  {/if}
  {#if id && history.entries[id]?.length}
    <div data-output-history class="border-t border-dark-4 pt-2">
      <p class="mb-1 text-dark-2">History</p>
      <ul class="m-0 list-none space-y-0.5 p-0 text-[11px] text-dark-2">
        {#each history.entries[id] as entry (entry.key)}
          <li>
            <span class="text-white">{entry.moderator ?? 'Someone'}</span>
            {entry.from ? 'changed' : 'rated'}
            {#if entry.from}{levelLabel(entry.from)} →{/if}
            <span class="text-white">{levelLabel(entry.to)}</span>{#if entry.at},
              <time datetime={entry.at} title={dateTime(entry.at)}>{relativeTime(entry.at)}</time>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}
{/snippet}

{#snippet blobRecord(view: BlobView | null)}
  {#if view?.blockedReason}
    <p data-blob-blocked class="break-all text-dark-2">
      Blob blocked: <span class="text-red-300"
        >{orchestratorBlockedReasonLabel(view.blockedReason)}</span
      >
    </p>
  {/if}
  {#if view?.review}
    <p data-blob-review class="break-all text-dark-2">
      Review: <span class="text-white">{view.review}</span>
    </p>
  {/if}
{/snippet}

{#snippet aside(index: number)}
  {@const v = viewables[index]}
  {#if v}
    <div class="space-y-2 text-xs">
      {#if v.kind === 'withheld' && v.output.reason}
        <span class="rounded bg-red-600/90 px-1.5 py-px text-[11px] font-semibold text-white">
          Blocked for the user
        </span>
        <p class="break-all text-red-300">
          {orchestratorBlockedReasonLabel(v.output.reason)}
          <code class="ml-1 font-mono text-[10px] text-dark-2">{v.output.reason}</code>
        </p>
      {/if}
      <p class="text-dark-2">
        Scanner rating <span class="text-white">{levelLabel(v.output.nsfwLevel)}</span>
      </p>
      {@render blobRecord(v.view)}
      {#if v.output.id && numbers[v.output.id]}
        <p class="m-0 font-semibold text-dark-0">Output #{numbers[v.output.id]}</p>
      {/if}
      <p class="font-mono break-all text-dark-2">{v.output.id}</p>
      {@render actionsFor(v.output.id, v.view, v.kind === 'withheld')}
    </div>
  {/if}
{/snippet}

<section aria-label="Outputs" class="space-y-2">
  <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">OUTPUTS</h2>
  {#if !media.length && !withheld.length}
    <p class="text-sm text-dark-2">This request has no outputs.</p>
  {:else}
    {#if withheldOriginals}
      <p data-blocked-note class="text-xs text-dark-2">
        {withheldOriginals === 1
          ? 'One blocked output has'
          : `${withheldOriginals} blocked outputs have`}
        no original moderators can view, so {withheldOriginals === 1 ? 'it shows' : 'they show'} as a
        placeholder.
      </p>
    {/if}
    {#if history.unavailable}
      <p data-history-unavailable class="text-xs text-red-300">
        The moderation history could not be read; reload to try again.
      </p>
    {/if}
    {#if unreadable}
      <p data-unreadable-note class="text-xs text-red-300">
        The orchestrator could not be asked for {unreadable === 1
          ? "one withheld output's original"
          : `${unreadable} withheld outputs' originals`}; reload to try again.
      </p>
    {/if}
    <ul
      class="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3 p-0"
    >
      {#each withheld as output, i ((output.id ?? '') + '@b' + i)}
        {@const original = originalOf(output)}
        <li
          data-blocked={output.reason ? '' : undefined}
          data-unserved={output.reason ? undefined : (output.unserved ?? 'unknown')}
          class={[
            'overflow-hidden rounded-xl border bg-dark-6',
            output.reason || output.unserved !== 'generating' ? 'border-red-500/40' : 'border-dark-4',
          ]}
        >
          {#if original?.status === 'original' && output.id && !failed.has(output.id)}
            <!-- Streamed from this app per view (resolved fresh, never cached, every view recorded):
                 the orchestrator's link never reaches the browser. -->
            <button
              type="button"
              class="relative block w-full cursor-zoom-in"
              aria-label="Open this output large"
              onclick={() => openOutput(output.id)}
            >
              {#if original.contentType?.startsWith('video/')}
                <video
                  src={generationOriginalUrl(workflowId, output.id)}
                  onerror={() => output.id && failed.add(output.id)}
                  muted
                  preload="metadata"
                  class="pointer-events-none aspect-square w-full bg-dark-7 object-contain"
                ></video>
              {:else}
                <img
                  src={generationOriginalUrl(workflowId, output.id)}
                  onerror={() => output.id && failed.add(output.id)}
                  alt=""
                  loading="lazy"
                  class="aspect-square w-full bg-dark-7 object-contain"
                />
              {/if}
              {#if output.reason}
                <span
                  class="absolute top-2 left-2 rounded bg-red-600/90 px-1.5 py-px text-[11px] font-semibold text-white"
                >
                  Blocked for the user
                </span>
              {/if}
            </button>
          {:else}
            <div
              class="flex aspect-square flex-col items-center justify-center gap-1 bg-dark-7 p-3 text-center"
            >
              {#if output.reason}
                <span
                  class="rounded bg-red-500/20 px-1.5 py-px text-[11px] font-semibold text-red-200"
                >
                  Blocked for the user
                </span>
              {:else}
                {@const copy = unservedCopy(output.unserved)}
                <span
                  class={[
                    'rounded px-1.5 py-px text-[11px] font-semibold',
                    output.unserved === 'generating'
                      ? 'bg-blue-500/20 text-blue-200'
                      : 'bg-red-500/20 text-red-200',
                  ]}
                >
                  {copy.badge}
                </span>
                <span class="text-xs text-dark-2">{copy.detail}</span>
              {/if}
              {#if output.id && failed.has(output.id)}
                <span class="text-xs text-red-300">The original didn't load; reload to try again.</span>
              {/if}
            </div>
          {/if}
          <div class="space-y-0.5 p-3 text-xs">
            {#if output.reason}
              <p data-reason class="break-all text-red-300">
                {orchestratorBlockedReasonLabel(output.reason)}
                <code class="ml-1 font-mono text-[10px] text-dark-2">{output.reason}</code>
              </p>
            {/if}
            <p class="text-dark-2">
              Scanner rating <span class="text-white">{levelLabel(output.nsfwLevel)}</span>
            </p>
            {@render blobRecord(original)}
            {#if output.id && numbers[output.id]}
              <p class="m-0 font-semibold text-dark-0" data-output-number>Output #{numbers[output.id]}</p>
            {/if}
            {#if output.id}<p class="font-mono break-all text-dark-2">{output.id}</p>{/if}
            {@render actionsFor(output.id, original, true)}
          </div>
        </li>
      {/each}
      {#each media as output, i (output.id + '@s' + i)}
        <li data-shown class="overflow-hidden rounded-xl border border-dark-4 bg-dark-6">
          <!-- Signed URLs expire; a stale page shows broken tiles by design (nothing is proxied). -->
          <button
            type="button"
            class="block w-full cursor-zoom-in"
            aria-label="Open this output large"
            onclick={() => openOutput(output.id)}
          >
            {#if output.type === 'video'}
              <video
                src={output.url}
                muted
                preload="metadata"
                class="pointer-events-none aspect-square w-full bg-dark-7 object-contain"
              ></video>
            {:else}
              <img
                src={output.url}
                alt=""
                loading="lazy"
                class="aspect-square w-full bg-dark-7 object-contain"
              />
            {/if}
          </button>
          <div class="space-y-0.5 p-3 text-xs">
            <p class="text-dark-2">
              Scanner rating <span class="text-white">{levelLabel(output.nsfwLevel)}</span>
            </p>
            {@render blobRecord(originals[output.id] ?? null)}
            <p class="font-mono break-all text-dark-2">{output.id}</p>
            {@render actionsFor(output.id, originals[output.id] ?? null, false)}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<Lightbox
  {items}
  index={openIndex}
  onIndex={(next) => (openId = viewables[next]?.output.id ?? null)}
  onClose={() => (openId = null)}
  label="Output"
  {frame}
  {aside}
/>
