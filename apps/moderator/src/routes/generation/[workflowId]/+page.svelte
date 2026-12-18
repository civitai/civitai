<script lang="ts">
  import SignInExpiry from '$lib/components/SignInExpiry.svelte';
  import LookupSearch from '$lib/components/LookupSearch.svelte';
  import OrchestratorSignInPrompt from '$lib/components/OrchestratorSignInPrompt.svelte';
  import { userLookupUrl } from '$lib/entity-url';
  import { LINK_CLASS } from '$lib/format';
  import type { PageData } from './$types';
  import RequestOutputs from './RequestOutputs.svelte';
  import RequestSidebar from './RequestSidebar.svelte';
  import RequestSummary from './RequestSummary.svelte';

  let { data }: { data: PageData } = $props();
</script>

<header class="page-header">
  <h1>Generation request</h1>
  <p>One request's prompt, settings and every output, blocked or not.</p>
  <SignInExpiry expiresAt={data.signInExpiresAt} returnTo={data.returnTo} />
</header>

<LookupSearch
  q=""
  path="/generation"
  placeholder="Open another: a workflow id, or a link that contains one"
/>

{#if data.request.kind === 'invalid'}
  <section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
    <p class="text-sm text-dark-2">That is not a workflow id.</p>
  </section>
{:else if data.request.kind === 'notFound'}
  <section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
    <p class="text-sm text-dark-2">
      The orchestrator has no such request for
      <a href={userLookupUrl(data.request.ownerId)} class={LINK_CLASS}
        >user #{data.request.ownerId}</a
      >. Requests are kept for about 30 days, so an older one is gone; a deleted one is too.
    </p>
  </section>
{:else if data.request.kind === 'signInRequired'}
  <OrchestratorSignInPrompt returnTo={data.returnTo} what="this request" />
{:else if data.request.kind === 'unavailable'}
  <section class="rounded-xl border border-red-500/30 bg-red-500/10 p-5">
    <p class="text-sm text-red-300">
      {data.request.error} Whether this request exists is unknown; reload to try again.
    </p>
  </section>
{:else}
  {@const { workflow, owner, ownerId } = data.request}
  <!-- Keyed: the lookup box navigates within this route, so per-request state must not carry over. -->
  {#key workflow.id}
    <div class="grid gap-5 xl:grid-cols-[1fr_320px]">
      <div class="min-w-0 space-y-5">
        <RequestSummary {workflow} />
        <RequestOutputs
          workflowId={workflow.id}
          media={workflow.media}
          withheld={workflow.withheld}
          originals={data.request.originals}
          history={data.request.history}
        />
      </div>
      <RequestSidebar
        {owner}
        {ownerId}
        charges={workflow.charges}
        refund={data.request.refund}
        refunds={data.request.history.request}
      />
    </div>
  {/key}
{/if}
