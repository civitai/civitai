<script lang="ts">
  import LookupSearch from '$lib/components/LookupSearch.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

<header class="page-header">
  <h1>Generation Requests</h1>
  <p>Open one generation request by its workflow id: its prompt, settings and every output.</p>
</header>

<LookupSearch q={data.q} placeholder="A workflow id, or a link that contains one" />

{#if data.unrecognised}
  <section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
    <p class="text-sm text-dark-2">
      No workflow id in <code>{data.q}</code>. A workflow id looks like
      <code>1234-20261206183012345-k2xq</code>: the generator's "Copy Workflow ID" button copies one.
    </p>
  </section>
{/if}
