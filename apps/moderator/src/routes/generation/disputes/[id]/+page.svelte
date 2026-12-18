<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import OrchestratorSignInPrompt from '$lib/components/OrchestratorSignInPrompt.svelte';
  import { FormState } from '$lib/form-state.svelte';
  import { dateTime, LINK_CLASS, shortAge } from '$lib/format';
  import { GENERATION_DISPUTES_PATH } from '$lib/generation-dispute';
  import RequestOutputs from '../../[workflowId]/RequestOutputs.svelte';
  import RequestSidebar from '../../[workflowId]/RequestSidebar.svelte';
  import RequestSummary from '../../[workflowId]/RequestSummary.svelte';
  import DisputeDecision from './DisputeDecision.svelte';
  import DisputeHistory from './DisputeHistory.svelte';
  import SignInExpiry from '$lib/components/SignInExpiry.svelte';
  import DisputeUserPanel from './DisputeUserPanel.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const d = $derived(data.dispute);
  const r = $derived(data.record);
  const disputed = $derived(new Set(d.outputs.map((o) => o.id)));

  const expiring = new FormState({
    onSuccess: null,
    reload: true,
    reset: false,
    onSubmit: ({ cancel }) => {
      if (!confirm(`Close dispute #${d.id} as expired? The user is told it could not be reviewed.`))
        cancel();
    },
  });
</script>

<header class="page-header">
  <h1>Generation dispute #{d.id}</h1>
  <p>
    <a href={GENERATION_DISPUTES_PATH} class={LINK_CLASS}>← Generation disputes</a>
    · {d.status === 'Resolving' ? 'Overturn in progress' : d.status} · filed {shortAge(d.createdAt)} ago
  </p>
  <SignInExpiry expiresAt={data.signInExpiresAt} returnTo={data.returnTo} />
</header>

{#key d.id}
  <div class="grid gap-5 xl:grid-cols-[1fr_340px]">
    <div class="min-w-0 space-y-5">
      <section class="rounded-xl border border-dark-4 bg-dark-6 p-4 text-sm">
        <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">THE USER'S SIDE</h2>
        <p class="m-0 mt-1 text-white">{d.userNote ? `“${d.userNote}”` : 'No note.'}</p>
        <p class="m-0 mt-1 text-xs text-dark-2">
          Filed {dateTime(d.createdAt)} · {d.outputs.length === 1
            ? 'Output #1 disputed'
            : `Outputs #1–#${d.outputs.length} disputed`} (each listed under the ruling)
        </p>
      </section>

      {#if data.request.kind === 'found'}
        {@const { workflow } = data.request}
        <RequestSummary {workflow} />
        <!-- Every output of the request; the disputed ones are listed above. -->
        <RequestOutputs
          workflowId={workflow.id}
          media={workflow.media}
          withheld={[...workflow.withheld].sort(
            (a, b) => Number(disputed.has(b.id ?? '')) - Number(disputed.has(a.id ?? ''))
          )}
          originals={data.request.originals}
          numbers={Object.fromEntries(d.outputs.map((o, i) => [o.id, i + 1]))}
          history={data.request.history}
        />
      {:else if data.request.kind === 'signInRequired'}
        <OrchestratorSignInPrompt returnTo={data.returnTo} what="this request" />
      {:else if data.request.kind === 'notFound'}
        <section class="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">
          The orchestrator no longer has this request, so it cannot be re-rated or refunded.
          {#if d.status === 'Pending' || d.status === 'Resolving'}
            <form method="POST" action="?/expire" use:enhance={expiring.enhance} class="mt-2">
              <Button type="submit" size="sm" variant="outline" disabled={expiring.submitting}>
                Close as expired
              </Button>
              {#if expiring.error}<p class="m-0 mt-1 text-xs">{expiring.error}</p>{/if}
            </form>
          {/if}
          {#if expiring.warning}<p class="m-0 mt-1 text-xs text-amber-300">{expiring.warning}</p>{/if}
        </section>
      {:else}
        <section class="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">
          {data.request.kind === 'unavailable' ? data.request.error : 'Not a workflow id.'}
        </section>
      {/if}
    </div>

    <div class="space-y-4">
      <DisputeDecision
        dispute={d}
        workflow={data.request.kind === 'found' ? data.request.workflow : null}
        refund={data.request.kind === 'found' ? data.request.refund : null}
        originals={data.request.kind === 'found' ? data.request.originals : null}
        outputCount={data.outputCount}
        overturnFailure={data.overturnFailure}
        requestProblem={data.request.kind === 'found'
          ? null
          : data.request.kind === 'signInRequired'
            ? 'Sign in to the orchestrator to read the request.'
            : data.request.kind === 'notFound'
              ? 'The orchestrator no longer has this request: close the dispute as expired.'
              : data.request.kind === 'invalid'
                ? 'The dispute names no valid workflow id.'
                : 'The request could not be read; reload to try again.'}
        draftAuthor={data.draftAuthor}
      />

      <DisputeUserPanel dispute={d} record={r} />

      <DisputeHistory entries={data.history} />

      {#if data.request.kind === 'found'}
        <RequestSidebar
          owner={data.request.owner}
          ownerId={data.request.ownerId}
          charges={data.request.workflow.charges}
          refund={data.request.refund}
          refunds={data.request.history.request}
        />
      {/if}
    </div>
  </div>
{/key}
