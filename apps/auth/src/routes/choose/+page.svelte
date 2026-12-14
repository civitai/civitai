<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { buildWordmarkSvg, buildBadgeSvg, getHoliday } from '@civitai/brand';
  import { IconX } from '@tabler/icons-svelte';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const badgeSvg = buildBadgeSvg({ holiday: getHoliday() });
  const wordmarkSvg = buildWordmarkSvg({ base: '#e8eaed' });

  // A pick is a native submit through /authorize to the app; this blocks a second click meanwhile.
  let submitting = $state(false);
  let removing = $state(false);
  let removeError = $state(false);

  // User images are sometimes bare CDN keys, not URLs: only an absolute URL becomes an <img>.
  const isUrl = (s: string | undefined) => !!s && /^https?:\/\//.test(s);
  const initial = (username: string | undefined) => (username ?? '?').charAt(0).toUpperCase();

  // Remove mode ends by itself once no other account is left to remove.
  const canRemove = $derived(data.invalid ? false : data.accounts.some((a) => !a.active));
  const removeMode = $derived(removing && canRemove);
  let removeBusy = $state(false);
  let toggleButton = $state<HTMLButtonElement>();

  async function remove(userId: number) {
    if (removeBusy) return;
    removeBusy = true;
    removeError = false;
    try {
      const res = await fetch(`/api/auth/accounts?userId=${userId}`, { method: 'DELETE' });
      if (!res.ok) removeError = true;
    } catch {
      removeError = true;
    } finally {
      removeBusy = false;
    }
    await invalidateAll();
    toggleButton?.focus();
  }
</script>

<svelte:window
  onpageshow={(e) => {
    if (e.persisted) submitting = false;
  }}
/>

<svelte:head><title>Choose an account</title></svelte:head>

<main>
  <div class="card">
    <div class="brand">
      <span class="badge">{@html badgeSvg}</span>
      <span class="wordmark">{@html wordmarkSvg}</span>
    </div>

    {#if data.invalid}
      <div class="invalid">
        <IconX size={40} color="#f03e3e" />
        <h1>Invalid request</h1>
        <p>The app that sent you here wasn't found, or its callback URL isn't registered.</p>
      </div>
    {:else}
      <h1>Choose an account</h1>
      {#if data.appName}
        <p class="sub">to continue to {data.appName}</p>
      {/if}

      {#if form?.pickError}
        <p class="error" role="alert">
          {form.pickError === 'invalid'
            ? "That request isn't valid."
            : 'retryAfter' in form && form.retryAfter
            ? `Too many attempts. Try again in ${form.retryAfter} seconds.`
            : "Couldn't use that account just now. Try again."}
        </p>
      {/if}
      {#if removeError}
        <p class="error" role="alert">Couldn't remove that account. Try again.</p>
      {/if}

      {#if data.endViewAsUrl}
        <p class="note">
          You're viewing civitai.com as another user. End view-as first to choose an account for
          {data.appName}.
        </p>
        <a class="account-option add-account end-view-as" href={data.endViewAsUrl}>
          End view-as and switch account
        </a>
      {:else}
      <ul class="account-list">
        {#each data.accounts as acc (acc.userId)}
          <li>
            <form
              method="POST"
              action="?/pick"
              onsubmit={(e) => {
                if (submitting || removeMode) e.preventDefault();
                else submitting = true;
              }}
            >
              {#each Object.entries(data.fields) as [name, value] (name)}
                <input type="hidden" {name} {value} />
              {/each}
              <input type="hidden" name="userId" value={acc.userId} />
              <button type="submit" class="account-option" disabled={submitting || removeMode}>
                <span class="avatar">
                  {#if isUrl(acc.image)}
                    <img src={acc.image} alt="" />
                  {:else}
                    {initial(acc.username)}
                  {/if}
                </span>
                <span class="account-meta">
                  <span class="account-name">{acc.username ?? `User #${acc.userId}`}</span>
                  <span class="account-tag">
                    {acc.active
                      ? data.impersonating
                        ? 'Impersonating'
                        : 'Active on civitai.com'
                      : 'Signed in'}
                  </span>
                </span>
              </button>
            </form>
            {#if removeMode && !acc.active}
              <button
                type="button"
                class="remove"
                disabled={removeBusy}
                aria-label={`Remove ${acc.username ?? `User #${acc.userId}`} from this browser`}
                onclick={() => remove(acc.userId)}
              >
                <IconX size={16} />
              </button>
            {/if}
          </li>
        {/each}
        <li>
          <a class="account-option add-account" href={data.addAccountUrl}>
            <span class="avatar">+</span>
            <span class="account-name">Use another account</span>
          </a>
        </li>
      </ul>
      {/if}

      <div class="footer">
        {#if canRemove}
          <button
            type="button"
            class="link"
            aria-pressed={removeMode}
            bind:this={toggleButton}
            onclick={() => {
              removing = !removeMode;
              removeError = false;
            }}
          >
            {removeMode ? 'Done' : 'Remove an account'}
          </button>
        {/if}
        <form method="POST" action="/logout">
          <button type="submit" class="link">Sign out of all accounts</button>
        </form>
      </div>

      {#if data.appName && !data.endViewAsUrl}
        <p class="note">
          Choosing an account here signs you in to {data.appName} only; civitai.com stays on the account
          it's using. Signing in to another account also makes it the active account on civitai.com.
        </p>
      {/if}
    {/if}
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
    margin: 0 0 0.25rem;
    text-align: center;
  }
  .sub {
    margin: 0;
    text-align: center;
    color: #9aa0a6;
    font-size: 0.9rem;
  }
  .error {
    margin: 0.75rem 0 0;
    padding: 0.5rem 0.75rem;
    border-radius: 6px;
    background: #3b1d1f;
    color: #ffa8a8;
    font-size: 0.85rem;
  }
  .account-list {
    list-style: none;
    margin: 1rem 0 0;
    padding: 0.25rem;
    border: 1px solid #2a2d34;
    border-radius: 8px;
    background: #1b1e24;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }
  .account-list li {
    display: flex;
    align-items: center;
  }
  .account-list form {
    margin: 0;
    flex: 1;
    min-width: 0;
  }
  .account-option {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.5rem;
    background: transparent;
    border: 0;
    border-radius: 6px;
    color: #e8eaed;
    cursor: pointer;
    text-align: left;
  }
  .account-option:hover:not(:disabled) {
    background: #22262d;
  }
  .account-option:disabled {
    cursor: default;
    opacity: 0.7;
  }
  .add-account {
    text-decoration: none;
    color: #c8ccd0;
  }
  .end-view-as {
    margin-top: 0.75rem;
    justify-content: center;
    border: 1px solid #2a2d34;
  }
  .account-meta {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .account-name {
    font-size: 0.9rem;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .account-tag {
    color: #9aa0a6;
    font-size: 0.75rem;
  }
  .avatar {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: #2a2d34;
    color: #e8eaed;
    font-size: 0.95rem;
    font-weight: 700;
    overflow: hidden;
  }
  .avatar img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .remove {
    flex-shrink: 0;
    display: inline-flex;
    padding: 0.4rem;
    background: transparent;
    border: 0;
    border-radius: 6px;
    color: #ffa8a8;
    cursor: pointer;
  }
  .remove:hover {
    background: #22262d;
  }
  .footer {
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    margin-top: 0.75rem;
  }
  .footer form {
    margin: 0 0 0 auto;
  }
  .link {
    background: transparent;
    border: 0;
    padding: 0.25rem 0;
    color: #74c0fc;
    font-size: 0.8rem;
    cursor: pointer;
  }
  .link:hover {
    text-decoration: underline;
  }
  .note {
    margin: 1rem 0 0;
    color: #9aa0a6;
    font-size: 0.75rem;
    text-align: center;
  }
  .invalid {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 0.5rem;
  }
  .invalid p {
    margin: 0;
    color: #9aa0a6;
    font-size: 0.9rem;
  }
</style>
