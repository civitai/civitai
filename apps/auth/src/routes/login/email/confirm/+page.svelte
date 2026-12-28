<script lang="ts">
  import { buildWordmarkSvg, buildBadgeSvg, getHoliday } from '@civitai/brand';
  import { IconMailOpened } from '@tabler/icons-svelte';
  import { SYNC_PARAM } from '@civitai/auth/client';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const badgeSvg = buildBadgeSvg({ holiday: getHoliday() });
  const wordmarkSvg = buildWordmarkSvg({ base: '#e8eaed' });

  let submitting = $state(false);
</script>

<svelte:head>
  <title>Create your account · Civitai</title>
  {#if data.turnstileManagedSiteKey}
    <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
  {/if}
</svelte:head>

<svelte:window
  onpageshow={(e) => {
    if (e.persisted) submitting = false;
  }}
/>

<main>
  <div class="card">
    <div class="brand">
      <span class="badge">{@html badgeSvg}</span>
      <span class="wordmark">{@html wordmarkSvg}</span>
    </div>

    <div class="notice">
      <IconMailOpened size={40} color="#4285f4" />
      <h1>Create your account</h1>
      <p>Continue to create a Civitai account for <strong>{data.link.email}</strong>.</p>
    </div>

    <!-- A native submit so the browser follows the redirect to the destination, which may be another origin. -->
    <form
      method="POST"
      onsubmit={(e) => {
        if (submitting) e.preventDefault();
        else submitting = true;
      }}
    >
      <input type="hidden" name="token" value={data.link.token} />
      <input type="hidden" name="email" value={data.link.email} />
      <input type="hidden" name="returnUrl" value={data.link.returnUrl} />
      {#if data.link.sync}
        <input type="hidden" name={SYNC_PARAM} value={data.link.sync} />
      {/if}
      {#if data.turnstileManagedSiteKey}
        <div class="cf-turnstile" data-sitekey={data.turnstileManagedSiteKey} data-action="login"></div>
      {/if}
      {#if form?.captcha}
        <p class="error" role="alert">Complete the check above, then continue.</p>
      {/if}
      <button type="submit" class="btn primary" disabled={submitting}>
        {submitting ? 'Creating account…' : 'Continue'}
      </button>
    </form>
  </div>
</main>

<style>
  main {
    height: 100%;
    width: 100%;
    display: grid;
    place-items: center;
    background: #0b0c10;
    color: #e8eaed;
    font-family: system-ui, sans-serif;
  }
  .card {
    width: 100%;
    max-width: 380px;
    padding: 1.25rem;
    border-radius: 12px;
    background: #16181d;
    box-shadow: 0 8px 30px rgba(0, 0, 0, 0.4);
  }
  .brand {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.6rem;
    margin-bottom: 1.25rem;
  }
  .badge {
    display: inline-flex;
    width: 34px;
  }
  .wordmark {
    display: inline-flex;
    width: 118px;
  }
  .badge :global(svg),
  .wordmark :global(svg) {
    display: block;
    width: 100%;
    height: auto;
  }
  h1 {
    font-size: 1.2rem;
    font-weight: 700;
    margin: 0;
  }
  .notice {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 0.5rem;
  }
  .notice p {
    margin: 0;
    color: #9aa0a6;
    font-size: 0.9rem;
    overflow-wrap: anywhere;
  }
  .notice strong {
    color: #e8eaed;
  }
  form {
    margin-top: 1.25rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
  }
  .error {
    margin: 0;
    color: #f03e3e;
    font-size: 0.85rem;
  }
  .btn {
    width: 100%;
    padding: 0.65rem 1rem;
    border: 0;
    border-radius: 8px;
    font-weight: 600;
    font-size: 0.95rem;
    cursor: pointer;
  }
  .btn.primary {
    background: #4285f4;
    color: #fff;
  }
  .btn.primary:hover:not(:disabled) {
    background: color-mix(in srgb, #4285f4, white 8%);
  }
  .btn:disabled {
    cursor: progress;
    opacity: 0.7;
  }
</style>
