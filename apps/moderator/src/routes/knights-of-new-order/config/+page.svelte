<script lang="ts">
  import ConfigEditor from './ConfigEditor.svelte';
  import { changeSummary } from './config-draft';
  import RecentChanges from './RecentChanges.svelte';
  import StatusStrip from './StatusStrip.svelte';
  import TagReviewSwitch from './TagReviewSwitch.svelte';
  import VoteLimitsSection from './VoteLimitsSection.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

<div class="mx-auto flex w-full max-w-4xl flex-col gap-4">
  <header class="page-header">
    <h1>Knights of New Order config</h1>
    <p>Tune the Knights game. Changes reach the site within about 30 seconds.</p>
  </header>

  <StatusStrip context={data.context} />

  <RecentChanges lastChange={data.lastChange} summary={changeSummary} />

  <ConfigEditor settings={data.settings}>
    {#snippet afterYesNo()}
      <TagReviewSwitch on={data.settings.config.modTagReview === true} />
    {/snippet}
    {#snippet beforeDanger()}
      {#key JSON.stringify(data.voteLimits.settings)}
        <VoteLimitsSection
          settings={data.voteLimits.settings}
          lastChange={data.voteLimits.lastChange}
        />
      {/key}
    {/snippet}
  </ConfigEditor>
</div>
