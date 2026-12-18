<script lang="ts">
  import { signInPath } from '$lib/orchestrator-sign-in';
  import { LINK_CLASS } from '$lib/format';

  // When the moderator's orchestrator sign-in runs out, with a way to sign in again before it does.
  // Nothing renews it; once it lapses the page asks them to sign in.
  let { expiresAt, returnTo }: { expiresAt: Date | string | null; returnTo: string } = $props();

  // Ticks while the page stays open, so the warning appears without a reload.
  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => (now = Date.now()), 30_000);
    return () => clearInterval(timer);
  });
  const minutes = $derived(
    expiresAt ? Math.max(0, Math.floor((new Date(expiresAt).getTime() - now) / 60_000)) : null
  );
</script>

{#if minutes !== null}
  <p data-sign-in-expiry class="m-0 text-xs {minutes < 10 ? 'text-amber-300' : 'text-dark-2'}">
    Orchestrator sign-in expires in {minutes < 1 ? 'under a minute' : `${minutes} min`} ·
    <a href={signInPath(returnTo)} class={LINK_CLASS}>Sign in again</a>
  </p>
{/if}
