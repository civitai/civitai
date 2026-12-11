<script lang="ts">
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { signInPath } from '$lib/orchestrator-sign-in';

  // Generations are read from the orchestrator as the moderator themselves, so the read needs their
  // own orchestrator sign-in; the app's credential is not used in its place.
  let { returnTo, what = 'generations' }: { returnTo: string; what?: string } = $props();
</script>

<div
  data-orchestrator-sign-in
  class="flex flex-wrap items-center gap-3 rounded-xl border border-blue-500/30 bg-blue-500/10 p-4"
>
  <p class="m-0 flex-1 text-sm text-blue-200">
    Sign in to the orchestrator as yourself to read {what}.
  </p>
  <Button size="sm" href={signInPath(returnTo)} data-sveltekit-reload>
    Sign in to the orchestrator
  </Button>
</div>
