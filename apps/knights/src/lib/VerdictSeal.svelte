<script lang="ts">
  import Icon from './Icon.svelte';

  type Status = 'pending' | 'correct' | 'wrong' | 'inconclusive' | 'reported' | 'under-review';
  // `stamp` presses the seal in (the design's M2); a list staggers its seals with `delay`. Pending never stamps.
  let { status, label, stamp = false, delay = 0 }: { status: Status; label: string; stamp?: boolean; delay?: number } = $props();

  const ICONS = {
    correct: 'check',
    wrong: 'x',
    pending: 'hourglass',
    inconclusive: 'minus',
    reported: 'flag',
    'under-review': 'hourglass',
  } as const;
</script>

<span class="verdict {status}">
  <span
    class="seal"
    class:stamp={stamp && (status === 'correct' || status === 'wrong')}
    style:--seal-delay="{delay}ms"
    aria-hidden="true"
  ><Icon name={ICONS[status]} size={18} /></span>
  <span class="label">{label}</span>
</span>

<style>
  .verdict {
    display: inline-flex;
    align-items: center;
    gap: 0.75rem;
    font: 500 1rem/1.3 var(--io-font-ui);
  }
  .seal {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 50%;
    color: var(--io-parchment);
    box-shadow: inset 0 0 0 3px color-mix(in srgb, var(--io-bg) 55%, transparent);
  }
  .seal.stamp {
    animation: mo-stamp var(--motion-milestone-min) var(--ease-out-quart) var(--seal-delay) both;
  }
  .correct .seal {
    background: var(--io-verdigris);
  }
  .correct {
    color: var(--io-verdigris);
  }
  .wrong .seal {
    background: var(--io-crimson);
  }
  .wrong {
    color: var(--io-crimson-text);
  }
  .pending .seal,
  .under-review .seal {
    background: var(--io-gold-muted);
    color: var(--io-gold);
  }
  .pending,
  .under-review {
    color: var(--io-gold);
  }
  .inconclusive .seal,
  .reported .seal {
    background: #b8ac92;
    color: var(--io-bg);
  }
  .inconclusive,
  .reported {
    color: #b8ac92;
  }
</style>
