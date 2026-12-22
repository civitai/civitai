<script lang="ts">
  let {
    on,
    labelledby,
    describedby,
    busy = false,
    type = 'button',
    onclick,
  }: {
    on: boolean;
    labelledby: string;
    describedby?: string;
    busy?: boolean;
    /** `submit` inside a form that saves the choice; `button` with `onclick` otherwise. */
    type?: 'button' | 'submit';
    onclick?: () => void;
  } = $props();
</script>

<button
  {type}
  class="switch"
  role="switch"
  aria-checked={on}
  aria-labelledby={labelledby}
  aria-describedby={describedby}
  aria-busy={busy}
  {onclick}
>
  <span class="knob"></span>
</button>

<style>
  .switch {
    display: flex;
    flex: none;
    align-items: center;
    width: 2.75rem;
    min-width: 0;
    height: 1.5rem;
    min-height: 0;
    padding: 2px;
    border: 1px solid color-mix(in srgb, var(--io-gold-muted) 55%, transparent);
    border-radius: 999px;
    background: var(--io-matte);
    cursor: pointer;
  }

  .switch[aria-checked='true'] {
    justify-content: flex-end;
    border-color: var(--io-gold);
    background: var(--io-gold);
  }

  .switch:hover {
    border-color: var(--io-gold);
    background: var(--io-matte);
  }

  .switch[aria-checked='true']:hover {
    border-color: var(--io-parchment);
    background: var(--io-gold);
  }

  .switch:focus-visible {
    outline: 2px solid var(--io-gold);
    outline-offset: 2px;
  }

  .knob {
    width: 1.125rem;
    height: 1.125rem;
    border-radius: 50%;
    background: var(--io-parchment-muted);
  }

  .switch[aria-checked='true'] .knob {
    background: var(--io-bg);
  }
</style>
