<script lang="ts">
  import { dateTime, relativeTime } from '$lib/format';
  import type { BlobView } from '$lib/server/manager-blobs';

  let { ratedBy }: { ratedBy: NonNullable<BlobView['ratedBy']> } = $props();
</script>

Rated by {ratedBy.username ?? ratedBy.id}
{#if ratedBy.at}
  <time datetime={ratedBy.at} title={dateTime(ratedBy.at)}>{relativeTime(ratedBy.at)}</time>
{/if}
