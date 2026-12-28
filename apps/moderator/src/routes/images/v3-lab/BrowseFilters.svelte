<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import * as Select from '@civitai/ui/components/ui/select/index.js';
  import { urlWith } from '$lib/url';
  import { DAY_OPTIONS, type Browse, type BrowseOptions } from '$lib/v3-lab';

  let { filters, options }: { filters: Browse; options: BrowseOptions } = $props();

  // Any filter change restarts paging: `page` counts into the set being replaced.
  const navigate = (params: Record<string, string>) =>
    goto(urlWith(page.url, { page: null, ...params }), { keepFocus: true, noScroll: true });

  const ALL = '__all__';
</script>

<div class="mb-5 flex flex-wrap items-end gap-3">
  <div>
    <Label for="v3-days" class="text-xs text-dark-2">Window</Label>
    <Select.Root type="single" bind:value={() => String(filters.days), (v) => navigate({ days: v })}>
      <Select.Trigger id="v3-days" class="mt-1 w-36">Last {filters.days} days</Select.Trigger>
      <Select.Content>
        {#each DAY_OPTIONS as days (days)}
          <Select.Item value={String(days)}>Last {days} days</Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
  </div>
  <div>
    <Label for="v3-ref" class="text-xs text-dark-2">Head</Label>
    <Select.Root type="single" bind:value={() => options.ref ?? '', (v) => navigate({ ref: v, surface: '' })}>
      <Select.Trigger id="v3-ref" class="mt-1 w-64 font-mono">{options.ref}</Select.Trigger>
      <Select.Content>
        {#each options.refs as ref (ref)}
          <Select.Item value={ref} class="font-mono">{ref}</Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
  </div>
  <div>
    <Label for="v3-surface" class="text-xs text-dark-2">Surface</Label>
    <Select.Root
      type="single"
      bind:value={() => filters.surface || ALL, (v) => navigate({ surface: v === ALL ? '' : v })}
    >
      <Select.Trigger id="v3-surface" class="mt-1 w-44">{filters.surface || 'All surfaces'}</Select.Trigger>
      <Select.Content>
        <Select.Item value={ALL}>All surfaces</Select.Item>
        {#each options.surfaces as surface (surface)}
          <Select.Item value={surface}>{surface}</Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
  </div>
</div>
