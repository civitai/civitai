<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { FormState } from '$lib/form-state.svelte';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { dateTime } from '$lib/format';
  import { PARTICIPATION_BAN_REASON_MAX } from '$lib/participation-ban';

  let { userId, bannedAt }: { userId: number; bannedAt: string | null } = $props();

  let reason = $state('');

  // reset: false, since `reason` is bound state and onSuccess clears it.
  const form = new FormState({
    reload: true,
    reset: false,
    onSuccess: () => {
      reason = '';
    },
  });
</script>

<section class="mb-4 rounded-xl border border-dark-4 bg-dark-6 p-5">
  <h3 class="mb-1 text-sm font-semibold text-white">Participation ban</h3>
  <p class="mb-3 text-xs text-dark-2">
    Bars the account from contests, challenges, crucibles (entering, judging and creating), events and
    leaderboards. Tree Farm is the exception: they can still play it, but stay off its leaderboard. It
    is not a site ban. Points and results from before the ban stand. The user does not see the reason.
  </p>

  {#if form.error}
    <ErrorAlert class="mb-3" message={form.error} />
  {/if}

  <p class="mb-3 text-sm text-white">
    {bannedAt ? `Banned since ${dateTime(bannedAt)}.` : 'Not banned.'}
  </p>

  <form
    method="POST"
    action="?/setParticipationBan"
    use:enhance={form.enhance}
    class="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end"
  >
    <input type="hidden" name="userId" value={userId} />
    <input type="hidden" name="action" value={bannedAt ? 'clear' : 'set'} />
    <div>
      <Label for="participation-ban-reason">Reason (required)</Label>
      <Input
        id="participation-ban-reason"
        name="reason"
        maxlength={PARTICIPATION_BAN_REASON_MAX}
        required
        bind:value={reason}
      />
    </div>
    <Button
      type="submit"
      size="sm"
      variant={bannedAt ? 'outline' : 'destructive'}
      disabled={form.submitting || !reason.trim()}
    >
      {bannedAt ? 'Lift ban' : 'Ban from participation'}
    </Button>
  </form>
</section>
