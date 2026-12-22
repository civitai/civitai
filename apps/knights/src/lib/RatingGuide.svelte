<script lang="ts">
  import { page } from '$app/state';
  import Icon from './Icon.svelte';
  import { levelExamples, levelName, prohibitedContentUrl } from './rating-guide';

  type Example = { id: number; src: string; width: number | null; height: number | null };

  // `inline` lists each level's examples under its description (the Codex, read on purpose); otherwise they sit
  // behind an info button (the /play guide, glanced at mid-game).
  let {
    guide,
    inline = false,
  }: {
    guide: { level: number; label: string; description: string; examples?: Example[] }[];
    inline?: boolean;
  } = $props();

  const uid = $props.id();
  const GUTTER = 16;
  let openLabel = $state<string | null>(null);

  const popoverId = (label: string) => `${uid}-examples-${label}`;
  const trigger = (pop: HTMLElement) => document.querySelector<HTMLElement>(`[popovertarget="${pop.id}"]`);
  const openPopover = () => document.querySelector<HTMLElement>('.examples-pop:popover-open');

  // Popovers sit in the top layer, so they escape the /play guide's scroll box and stack over its modal; they are
  // placed by hand from the button because CSS anchor positioning is not yet in every browser.
  function place(pop: HTMLElement) {
    const button = trigger(pop);
    if (!button || matchMedia('(max-width: 40rem)').matches) return;
    const b = button.getBoundingClientRect();
    const width = Math.min(320, innerWidth - 2 * GUTTER);
    const height = pop.offsetHeight;
    const left = Math.min(Math.max(GUTTER, b.left), innerWidth - GUTTER - width);
    const flip = height > 0 && b.bottom + 8 + height > innerHeight - GUTTER && b.top - 8 - height >= GUTTER;
    pop.style.setProperty('--left', `${left}px`);
    pop.style.setProperty('--top', `${flip ? b.top - 8 - height : b.bottom + 8}px`);
  }

  function onbeforetoggle(event: ToggleEvent, label: string) {
    const pop = event.currentTarget as HTMLElement;
    if (event.newState === 'open') {
      place(pop);
      openLabel = label;
    } else if (openLabel === label) {
      openLabel = null;
    }
  }

  function ontoggle(event: ToggleEvent) {
    const pop = event.currentTarget as HTMLElement;
    if (event.newState === 'open') return place(pop);
    const focus = document.activeElement;
    if (!openPopover() && (!focus || focus === document.body || pop.contains(focus))) trigger(pop)?.focus();
  }

  // Captured on window so the /play guide's own Escape handler (which closes the guide) never sees it.
  function onkeydowncapture(event: KeyboardEvent) {
    const pop = event.key === 'Escape' ? openPopover() : null;
    if (!pop) return;
    event.preventDefault();
    event.stopPropagation();
    pop.hidePopover();
    trigger(pop)?.focus();
  }

  function onscroll() {
    const pop = openPopover();
    if (pop) place(pop);
  }
</script>

<svelte:window {onkeydowncapture} onscrollcapture={onscroll} onresize={onscroll} />

<ul class="guide" class:inline>
  {#each guide as entry (entry.level)}
    {@const blocked = entry.label.toLowerCase() === 'blocked'}
    {@const name = levelName(entry.label)}
    {@const examples = levelExamples(entry.label)}
    <li class="row" class:blocked>
      <span class="chip">{entry.label}</span>
      <div class="meaning">
        {#if name || examples.length}
          <p class="name">
            {name}
            {#if examples.length && !inline}
              <button
                type="button"
                class="info"
                popovertarget={popoverId(entry.label)}
                aria-expanded={openLabel === entry.label}
                aria-controls={popoverId(entry.label)}
                aria-haspopup="dialog"
                aria-label={`Examples of ${entry.label}`}
              >
                <Icon name="info" size={16} />
              </button>
            {/if}
          </p>
        {/if}
        <p class="description">{entry.description}</p>
        {#if examples.length && inline}
          <ul class="examples-inline" aria-label={`${entry.label} examples`}>
            {#each examples as item (item)}<li>{item}</li>{/each}
          </ul>
        {:else if examples.length}
          <div
            class="examples-pop"
            id={popoverId(entry.label)}
            popover="auto"
            role="dialog"
            aria-labelledby={`${popoverId(entry.label)}-title`}
            onbeforetoggle={(event) => onbeforetoggle(event, entry.label)}
            {ontoggle}
          >
            <p class="pop-title" id={`${popoverId(entry.label)}-title`}>{entry.label} examples</p>
            <ul>
              {#each examples as item (item)}<li>{item}</li>{/each}
            </ul>
            <button
              type="button"
              class="close"
              popovertarget={popoverId(entry.label)}
              popovertargetaction="hide"
              aria-label="Close"
            >
              <Icon name="x" size={18} />
            </button>
          </div>
        {/if}
        {#if blocked && page.data.civitaiUrl}
          <a class="rules" href={prohibitedContentUrl(page.data.civitaiUrl)} target="_blank" rel="noopener noreferrer"
            >See the full list of prohibited content</a
          >
        {/if}
      </div>
      {#if entry.examples?.length}
        <ul class="examples" aria-label={`${entry.label} examples`}>
          {#each entry.examples as example (example.id)}
            <li>
              <img
                src={example.src}
                alt={`An image rated ${entry.label}`}
                width={example.width ?? undefined}
                height={example.height ?? undefined}
                loading="lazy"
                decoding="async"
              />
            </li>
          {/each}
        </ul>
      {/if}
    </li>
  {/each}
</ul>

<style>
  .guide {
    display: flex;
    flex-direction: column;
    gap: 14px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 18px;
  }
  /* With the examples listed, a level's block is taller than its chip, so the chip sits beside the heading. */
  .inline .row {
    align-items: flex-start;
  }
  .chip {
    display: grid;
    flex: none;
    place-items: center;
    width: 85px;
    height: 49px;
    border: 1px solid var(--io-gold-muted);
    border-radius: 4px;
    background: var(--io-bg);
    color: var(--io-parchment);
    font: 700 20px/1 var(--io-font-display);
  }
  .blocked .chip {
    border-color: var(--io-crimson);
    color: var(--io-crimson-text);
    font-size: 15px;
    font-variant: small-caps;
  }
  .meaning {
    flex: 1 1 0;
    min-width: 0;
  }
  /* A swipeable strip of examples under the meaning, as the original game's guide had. */
  .examples {
    display: flex;
    flex-basis: 100%;
    gap: 8px;
    margin: -6px 0 0;
    padding: 0 0 6px;
    overflow-x: auto;
    list-style: none;
    scroll-snap-type: x mandatory;
    overscroll-behavior-x: contain;
  }
  .examples li {
    flex: none;
    scroll-snap-align: start;
  }
  .examples img {
    display: block;
    width: auto;
    height: 160px;
    max-width: 240px;
    border: 1px solid var(--io-gold-muted);
    border-radius: 4px;
    background: var(--io-bg);
    object-fit: cover;
  }
  .meaning p {
    margin: 0;
  }
  .info {
    display: inline-grid;
    place-items: center;
    width: 28px;
    min-height: 28px;
    margin: -6px 0 -6px 2px;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: none;
    color: var(--io-gold-muted);
    vertical-align: middle;
  }
  .info:hover:not(:disabled),
  .info[aria-expanded='true'] {
    background: none;
    color: var(--io-gold);
  }
  .examples-pop {
    position: fixed;
    inset: auto;
    top: var(--top, 50%);
    left: var(--left, 50%);
    box-sizing: border-box;
    width: min(320px, calc(100vw - 32px));
    max-height: calc(100dvh - 32px);
    margin: 0;
    padding: 16px;
    overflow-y: auto;
    border: 1px solid var(--io-gold);
    border-radius: 12px;
    background: var(--io-surface);
    box-shadow: 0 12px 32px #000000aa;
    color: var(--io-parchment);
  }
  .examples-pop .pop-title {
    margin: 0 0 8px;
    color: var(--io-gold);
    font: 600 12px/1.3 var(--io-font-ui);
    letter-spacing: 3px;
    text-transform: uppercase;
  }
  /* Nested in the guide's list, so the marker is set explicitly to match QuestionRules' gold discs. */
  .examples-pop ul {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding-left: 18px;
    list-style: disc;
    font: 400 15px/1.35 var(--io-font-body);
  }
  .examples-pop li::marker,
  .examples-inline li::marker {
    color: var(--io-gold);
  }
  .examples-inline {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 8px 0 0;
    padding-left: 18px;
    list-style: disc;
    color: var(--io-parchment-muted);
    font: 400 15px/1.35 var(--io-font-body);
  }
  .examples-pop .close {
    display: none;
  }
  .rules {
    display: inline-block;
    margin-top: 4px;
    color: var(--io-crimson-text);
    font: 600 14px/1.4 var(--io-font-ui);
  }
  .name {
    color: var(--io-gold);
    font: 600 12px/1.3 var(--io-font-ui);
    letter-spacing: 3px;
    text-transform: uppercase;
  }
  .blocked .name {
    color: var(--io-crimson-text);
  }
  .description {
    color: var(--io-parchment);
    font: 400 18px/1.35 var(--io-font-body);
  }

  @media (max-width: 40rem) {
    .guide {
      gap: 12px;
    }
    .row {
      gap: 12px;
    }
    .chip {
      width: 65px;
      height: 41px;
      font-size: 17px;
    }
    .blocked .chip {
      font-size: 12px;
    }
    .name {
      font-size: 13px;
      letter-spacing: 2.5px;
    }
    .description {
      font-size: 17px;
      line-height: 1.3;
    }
    .examples img {
      height: 132px;
      max-width: 180px;
    }
    .examples-pop {
      top: auto;
      right: 0;
      bottom: 0;
      left: 0;
      width: auto;
      max-height: 85dvh;
      padding: 20px 20px max(20px, env(safe-area-inset-bottom));
      border-width: 1px 0 0;
      border-radius: 16px 16px 0 0;
    }
    .examples-pop::backdrop {
      background: #14110dd9;
    }
    .examples-pop .close {
      position: absolute;
      top: 8px;
      right: 8px;
      display: grid;
      place-items: center;
      width: 44px;
      min-height: 44px;
      padding: 0;
      border: 0;
      background: none;
      color: var(--io-parchment-muted);
    }
  }
</style>
