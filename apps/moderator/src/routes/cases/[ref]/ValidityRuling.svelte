<script lang="ts">
  import type { SubmitFunction } from '@sveltejs/kit';
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';

  let {
    validAt,
    enhancer,
    busy,
    disabled,
  }: { validAt: string | null; enhancer: SubmitFunction; busy: boolean; disabled: boolean } =
    $props();
</script>

{#if !validAt}
  <form method="POST" action="?/recordValidity" use:enhance={enhancer} class="space-y-1.5">
    <p class="text-dark-2">Records the time Legal ruled this notice valid. It moves no deadline.</p>
    <Label for="valid-at">Legal ruled at (UTC, e.g. 2026-01-01T12:00:00Z)</Label>
    <Input
      id="valid-at"
      name="validAt"
      required
      placeholder="2026-01-01T12:00:00Z"
      class="font-mono text-xs"
    />
    <Label for="valid-note" class="sr-only">Note</Label>
    <Textarea
      id="valid-note"
      name="note"
      rows={2}
      maxlength={1000}
      required
      placeholder="Name Legal's ruling by its mail or decision id (required)"
    />
    <Button type="submit" size="xs" variant="outline" {disabled}
      >{busy ? 'Recording…' : 'Record Valid'}</Button
    >
  </form>
{:else}
  <form method="POST" action="?/clearValidity" use:enhance={enhancer} class="space-y-1.5">
    <p class="text-dark-2">
      Clear only to fix a typing mistake: say what was wrong, then enter it again from the same
      ruling. If the doubt is whether the notice is valid, ask Legal first and name their new ruling
      in the reason.
    </p>
    <Label for="valid-reason" class="sr-only">Reason</Label>
    <Textarea
      id="valid-reason"
      name="reason"
      rows={2}
      maxlength={1000}
      required
      placeholder="What was wrong, or which new Legal ruling? (required)"
    />
    <Button type="submit" size="xs" variant="outline" {disabled}
      >{busy ? 'Clearing…' : 'Clear Valid'}</Button
    >
  </form>
{/if}
