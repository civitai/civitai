<script lang="ts">
  import { LINK_CLASS, dateTime } from '$lib/format';
  import type { AppealLinkNotice } from '$lib/tickets/appeals';

  let {
    notice,
    shown = null,
    queueHref,
    class: className = '',
  }: {
    /** Why the linked appeal is not open. */
    notice: AppealLinkNotice | null;
    /** The one appeal the page is narrowed to, when it is open. */
    shown?: number | null;
    /** The whole queue, on a page narrowed to one appeal. */
    queueHref?: string;
    class?: string;
  } = $props();

  const OUTCOME: Record<string, string> = { Approved: 'approved', Rejected: 'rejected' };
</script>

{#if notice || shown}
  <p class="m-0 text-sm text-dark-2 {className}" role="status">
    {#if notice?.state === 'decided'}
      Appeal #{notice.id} is already decided: {OUTCOME[notice.status] ?? 'closed'}{notice.at
        ? `, ${dateTime(notice.at)}`
        : ''}.
    {:else if notice}
      This appeal isn't available here.
    {:else}
      Showing appeal #{shown} only.
    {/if}
    {#if queueHref}<a href={queueHref} class={LINK_CLASS}>Back to the queue</a>{/if}
  </p>
{/if}
