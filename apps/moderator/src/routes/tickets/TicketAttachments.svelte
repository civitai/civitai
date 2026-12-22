<script lang="ts">
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { SvelteSet } from 'svelte/reactivity';
  import { LINK_BUTTON, LINK_CLASS, bytes, dateTime } from '$lib/format';
  import type { TicketAttachment } from '$lib/server/freshdesk-attachments';

  let {
    attachments,
    repliesUnavailable,
    onreload,
  }: {
    attachments: TicketAttachment[];
    /** Why the customer's replies could not be read, so their files may be missing. */
    repliesUnavailable: string | null;
    onreload: () => void;
  } = $props();

  // A reply quoting an earlier message carries its inline images again.
  const unique = $derived(attachments.filter((a, i) => attachments.findIndex((b) => b.url === a.url) === i));
  const images = $derived(unique.filter((a) => a.kind === 'image'));
  const files = $derived(unique.filter((a) => a.kind === 'file'));
  // Mostly email signatures and tracking pixels, so they sit folded away rather than in the list.
  const external = $derived(unique.filter((a) => a.kind === 'external'));
  const shown = $derived(images.length + files.length);
  const broken = new SvelteSet<string>();
  const expires = $derived(unique.some((a) => a.upload));

  const shortUrl = (url: string) => {
    const { hostname, pathname } = new URL(url);
    const file = pathname.split('/').filter(Boolean).pop();
    return file ? `${hostname}/…/${file}` : hostname;
  };

  const caption = (a: TicketAttachment) =>
    a.from === 'ticket' ? 'Ticket' : `Customer reply · ${dateTime(a.at)}`;
</script>

{#if unique.length > 0 || repliesUnavailable}
  <section class="mb-5">
    <div class="mb-2 flex items-center gap-2">
      <h3 class="m-0 text-[11px] font-semibold tracking-[0.5px] text-dark-2 uppercase">
        Attachments{shown > 0 ? ` (${shown})` : ''}
      </h3>
      {#if expires}
        <span class="text-xs text-dark-2">Uploaded file links expire 5 minutes after this ticket loads.</span>
        <Button type="button" size="sm" variant="outline" class={LINK_BUTTON} onclick={onreload}>
          Reload
        </Button>
      {/if}
    </div>

    {#if repliesUnavailable}
      <div class="mb-2 flex flex-wrap items-center gap-2">
        <p class="m-0 text-xs text-dark-2">
          Files on the customer's replies can't be listed until the conversation loads.
        </p>
        <Button type="button" size="sm" variant="outline" class={LINK_BUTTON} onclick={onreload}>
          Retry
        </Button>
      </div>
    {/if}

    {#if images.length > 0}
      <ul class="m-0 mb-2 grid list-none grid-cols-[repeat(auto-fill,8rem)] gap-2 p-0">
        {#each images as a (a.url)}
          <li class="min-w-0">
            {#if broken.has(a.url) && a.upload}
              <button
                type="button"
                class="flex aspect-square w-full items-center justify-center rounded-md border border-dark-4 bg-dark-7 p-2 text-center text-xs text-dark-2 hover:border-dark-2"
                onclick={onreload}>Link expired — click to reload</button
              >
            {:else if broken.has(a.url)}
              <span
                class="flex aspect-square w-full items-center justify-center rounded-md border border-dark-4 bg-dark-7 p-2 text-center text-xs text-dark-2"
                >Could not load</span
              >
            {:else}
              <a
                href={a.url}
                target="_blank"
                rel="noreferrer noopener"
                referrerpolicy="no-referrer"
                class="block overflow-hidden rounded-md border border-dark-4 bg-dark-7 hover:border-dark-2"
                title="Open {a.name} full size"
              >
                <img
                  src={a.url}
                  alt="{a.name} · {caption(a)}"
                  loading="lazy"
                  referrerpolicy="no-referrer"
                  class="block aspect-square w-full object-contain"
                  onerror={() => broken.add(a.url)}
                />
              </a>
            {/if}
            <p class="m-0 mt-1 truncate text-xs text-dark-2" title={a.name}>{caption(a)}</p>
          </li>
        {/each}
      </ul>
    {/if}

    {#if files.length > 0}
      <ul class="m-0 flex list-none flex-col gap-1 p-0 text-sm">
        {#each files as a (a.url)}
          <li class="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <a
              class="{LINK_CLASS} min-w-0 break-all"
              href={a.url}
              target="_blank"
              rel="noreferrer noopener"
              referrerpolicy="no-referrer"
            >
              {a.name} ↗
            </a>
            {#if a.size !== null}<span class="text-xs text-dark-2">{bytes(Math.max(1, a.size / 1024))}</span>{/if}
            <span class="text-xs text-dark-2">{caption(a)}</span>
          </li>
        {/each}
      </ul>
    {/if}

    {#if external.length > 0}
      <details class="mt-2 text-xs text-dark-2">
        <summary class="cursor-pointer py-1">
          {external.length} inline {external.length === 1 ? 'image' : 'images'} on other sites, not loaded
        </summary>
        <ul class="m-0 mt-1 flex list-none flex-col gap-1 p-0">
          {#each external as a (a.url)}
            <li class="min-w-0">
              <a
                class="{LINK_CLASS} break-all"
                href={a.url}
                target="_blank"
                rel="noreferrer noopener"
                referrerpolicy="no-referrer">{shortUrl(a.url)} ↗</a
              >
              <span> · {caption(a)}</span>
            </li>
          {/each}
        </ul>
      </details>
    {/if}

  </section>
{/if}
