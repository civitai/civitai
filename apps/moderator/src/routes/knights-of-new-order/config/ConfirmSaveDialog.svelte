<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as AlertDialog from '@civitai/ui/components/ui/alert-dialog/index.js';

  let {
    open = $bindable(false),
    onconfirm,
    children,
  }: { open?: boolean; onconfirm: () => void; children: Snippet } = $props();
</script>

<AlertDialog.Root bind:open>
  <AlertDialog.Content>
    <AlertDialog.Header>
      <AlertDialog.Title>Save these changes?</AlertDialog.Title>
      <AlertDialog.Description>{@render children()}</AlertDialog.Description>
    </AlertDialog.Header>
    <AlertDialog.Footer>
      <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
      <AlertDialog.Action
        onclick={() => {
          open = false;
          onconfirm();
        }}>Save</AlertDialog.Action
      >
    </AlertDialog.Footer>
  </AlertDialog.Content>
</AlertDialog.Root>
