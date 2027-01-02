<script lang="ts">
  import {
    Card,
    CardHeader,
    CardTitle,
    CardContent,
  } from '@civitai/ui/components/ui/card/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import {
    CREATOR_PROGRAM_URL,
    CIVITAI_MEMBERSHIP_URL,
    CIVITAI_MANAGE_MEMBERSHIP_URL,
    MIN_WITHDRAWAL_AMOUNT,
  } from '$lib/creator-program';
  import { centsToUsd, formatAmount } from '$lib/earnings';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const BUZZ_DASHBOARD_URL = 'https://civitai.com/user/buzz-dashboard';
  const SUPPORT_URL = 'https://civitai.com/support';
  // Creators cannot start payout setup themselves: the main app's monthly job invites those who banked Buzz the
  // month before. cash balances are USD cents; settled is the withdrawable balance.
  const hasMinimumCash = $derived(!!data.cash && data.cash.settled >= MIN_WITHDRAWAL_AMOUNT);

  const tier = $derived(data.membership.tier);
  const isMember = $derived(data.membership.isMember);
  const isCP = $derived(data.membership.isCreatorProgramMember);
</script>

<header class="page-header">
  <h1>Settings</h1>
  <p>Your membership, payouts, and fee defaults.</p>
</header>

<div class="flex flex-col gap-5">
  <Card>
    <CardHeader class="flex flex-row items-center gap-3">
      <CardTitle class="text-base text-white">Membership</CardTitle>
      {#if isCP && isMember}
        <Badge variant="default" class="ml-auto">Creator Program</Badge>
      {:else if isCP}
        <Badge variant="outline" class="ml-auto">Membership inactive</Badge>
      {:else if isMember}
        <Badge variant="secondary" class="ml-auto">Member</Badge>
      {:else}
        <Badge variant="outline" class="ml-auto">Not a member</Badge>
      {/if}
    </CardHeader>
    <CardContent class="flex flex-col gap-3">
      <p class="text-sm text-dark-0">
        {#if isCP && isMember}
          You're a Creator Program member{tier ? ` on the ${tier} tier` : ''} —
          <strong class="text-green-5">monetization is unlocked</strong>.
        {:else if isCP}
          You're in the Creator Program, but
          <strong class="text-white">your membership isn't active, so you can't bank more Buzz.</strong>
          Buzz you've already banked still pays out at the end of the month.
        {:else if isMember}
          You have an active {tier} membership.
          <strong class="text-white">Join the Creator Program to unlock monetization.</strong>
        {:else}
          You don't have an active Civitai membership.
        {/if}
      </p>
      <div class="flex flex-wrap gap-2">
        {#if isMember}
          <Button
            href={CIVITAI_MANAGE_MEMBERSHIP_URL}
            target="_blank"
            rel="noopener noreferrer"
            variant="secondary"
            size="sm"
          >
            Manage membership
          </Button>
        {:else}
          <Button href={CIVITAI_MEMBERSHIP_URL} variant="secondary" size="sm"
            >{isCP ? 'Renew membership' : 'Get a membership'}</Button
          >
        {/if}
        {#if !isCP}
          <Button href={CREATOR_PROGRAM_URL} variant="secondary" size="sm">Creator Program</Button>
        {/if}
      </div>
    </CardContent>
  </Card>

  <Card>
    <CardHeader class="flex flex-row items-center gap-3">
      <CardTitle class="text-base text-white">Payouts</CardTitle>
      {#if data.payout === 'active'}
        <Badge variant="default" class="ml-auto">Active</Badge>
      {:else if data.payout === 'pending'}
        <Badge variant="secondary" class="ml-auto">Pending setup</Badge>
      {:else if hasMinimumCash}
        <Badge variant="secondary" class="ml-auto">By invitation</Badge>
      {:else}
        <Badge variant="outline" class="ml-auto">Locked</Badge>
      {/if}
    </CardHeader>
    <CardContent class="flex flex-col gap-3">
      <p class="text-sm text-dark-0">
        {#if data.payout === 'active'}
          Your Tipalti payout account is active. Manage it and withdraw earnings on the Buzz
          dashboard.
        {:else if data.payout === 'pending'}
          Your payout onboarding is started but not finished — complete it to withdraw earnings as
          cash.
        {:else if hasMinimumCash}
          You have <strong class="text-green-5"
            >{formatAmount(data.cash?.settled ?? 0, 'cashSettled')}</strong
          >
          in settled cash. Payout setup is by invitation: if you banked Buzz last month and have
          more than ${centsToUsd(MIN_WITHDRAWAL_AMOUNT)} ready to withdraw, you should get an email invitation
          at the end of this month. If your cash comes from license fees, please contact support.
        {:else}
          You need at least <strong class="text-white"
            >${centsToUsd(MIN_WITHDRAWAL_AMOUNT)} in settled cash</strong
          >
          to withdraw, so there's nothing to set up yet.
        {/if}
      </p>
      {#if data.payout !== 'not_set_up' || hasMinimumCash}
        <div>
          <Button
            href={data.payout === 'not_set_up' ? SUPPORT_URL : BUZZ_DASHBOARD_URL}
            target="_blank"
            rel="noopener noreferrer"
            variant="secondary"
            size="sm"
          >
            {data.payout === 'active'
              ? 'Manage payouts'
              : data.payout === 'pending'
                ? 'Continue payout setup'
                : 'Contact support'}
          </Button>
        </div>
      {/if}
    </CardContent>
  </Card>

  <Card>
    <CardHeader>
      <CardTitle class="text-base text-white">Fee defaults</CardTitle>
    </CardHeader>
    <CardContent>
      <p class="text-sm text-dark-2">
        Licensing fees stay off until you set one. We suggest a fee by model type — Checkpoints
        <strong>1</strong> ⚡ / generation, LoRAs <strong>1</strong> ⚡ / 10 generations — which you
        can apply or override per version on <a href="/models" class="underline">Models</a>.
      </p>
    </CardContent>
  </Card>
</div>
