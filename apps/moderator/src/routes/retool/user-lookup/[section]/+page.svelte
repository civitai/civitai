<script lang="ts">
  import { browser } from '$app/environment';
  import type { PageData } from './$types';
  import { fetchAccount } from '../user-account';
  import { fetchSignals } from '../signals';
  import AccountActionsPanel from '../AccountActionsPanel.svelte';
  import ParticipationBanPanel from '../ParticipationBanPanel.svelte';
  import MemorialPanel from '../MemorialPanel.svelte';
  import { fetchAccountLinks } from '../account-links';
  import AccountHistoryPanel from '../AccountHistoryPanel.svelte';
  import AddressesPanel from '../AddressesPanel.svelte';
  import LinkedAccountsPanel from '../LinkedAccountsPanel.svelte';
  import BountiesPanel from '../BountiesPanel.svelte';
  import BuzzBalances from '../BuzzBalances.svelte';
  import BuzzHistoryPanel from '../BuzzHistoryPanel.svelte';
  import BuzzTransactionPanel from '../BuzzTransactionPanel.svelte';
  import ChatContactPanel from '../ChatContactPanel.svelte';
  import UserChatMessages from '../UserChatMessages.svelte';
  import CommentBurstAlert from '../CommentBurstAlert.svelte';
  import CommentsPanel from '../CommentsPanel.svelte';
  import ContentCounts from '../ContentCounts.svelte';
  import CosmeticsPanel from '../CosmeticsPanel.svelte';
  import GenerationPanel from '../GenerationPanel.svelte';
  import IdentityPanel from '../IdentityPanel.svelte';
  import ModActivityPanel from '../ModActivityPanel.svelte';
  import AbuseFindingsPanel from '../AbuseFindingsPanel.svelte';
  import ModerationMemoryPanel from '../ModerationMemoryPanel.svelte';
  import NotificationsPanel from '../NotificationsPanel.svelte';
  import MessageAsCivitai from '$lib/components/MessageAsCivitai.svelte';
  import PromptAuditPanel from '../PromptAuditPanel.svelte';
  import PromptScansPanel from '../PromptScansPanel.svelte';
  import ReactionsPanel from '../ReactionsPanel.svelte';
  import ReportsPanel from '../ReportsPanel.svelte';
  import ReputationPanel from '../ReputationPanel.svelte';
  import ReviewsPanel from '../ReviewsPanel.svelte';
  import ShopPanel from '../ShopPanel.svelte';
  import SocialsPanel from '../SocialsPanel.svelte';
  import SubscriptionPanel from '../SubscriptionPanel.svelte';
  import MembershipCodePanel from '../MembershipCodePanel.svelte';
  import MembershipExtendPanel from '../MembershipExtendPanel.svelte';
  import MembershipCancelPanel from '../MembershipCancelPanel.svelte';
  import MembershipResyncPanel from '../MembershipResyncPanel.svelte';
  import MembershipGiftCompPanel from '../MembershipGiftCompPanel.svelte';
  import { page } from '$app/state';
  import ReactionErasurePanel from '../ReactionErasurePanel.svelte';
  import CreatorScoreGrantPanel from '../CreatorScoreGrantPanel.svelte';
  import {
    CREATOR_SCORE_GRANT_LARGE_MAX_AMOUNT,
    CREATOR_SCORE_GRANT_MAX_AMOUNT,
  } from '$lib/creator-score-grant';
  import PayoutsPanel from '../PayoutsPanel.svelte';
  import TimedMutesPanel from '../TimedMutesPanel.svelte';
  import TrainingsPanel from '../TrainingsPanel.svelte';
  import UserWorkflowsPanel from '$lib/components/UserWorkflowsPanel.svelte';
  import GenerationBanAction from '../GenerationBanAction.svelte';
  import { workflowIdsParam } from '$lib/user-workflows-request';

  let { data }: { data: PageData } = $props();

  const result = $derived(data.result);
  const section = $derived(data.section);

  // Bumped after a write so the derived fetches rebuild. The panels' data comes from `/api/*`, not
  // from `load`, so invalidating the page would not bring it back.
  let version = $state(0);

  // One fetch per endpoint per section, shared by whichever panels the section renders. Fetching per
  // panel ran the account endpoint — including the 744M-row reaction scan — once per panel.
  const account = $derived(browser && result ? fetchAccount(result.identity.id, version) : null);
  const signals = $derived(browser && result ? fetchSignals(result.identity.id, version) : null);
  const links = $derived(
    browser && result && section === 'basic' ? fetchAccountLinks(result.identity.id, version) : null
  );

  const showAllHref = $derived.by(() => {
    const url = new URL(page.url);
    url.searchParams.delete('workflows');
    return url.pathname + url.search;
  });

  // Panels own their own submit state and reset it themselves; the page owns only the refresh,
  // because it owns the promises. See form-state.svelte.ts.
</script>

{#if result}
  <!-- A `?q=` navigation does not remount by default, so without the key an open ban confirmation
       would survive and end up pointed at a different account. -->
  {#key result.identity.id}
    {#if section === 'basic'}
      <CommentBurstAlert
        {signals}
        civitaiUrl={data.civitaiUrl}
        username={result.identity.username}
      />
      <IdentityPanel
        identity={result.identity}
        profile={result.profile}
        curator={result.curator}
        subscription={result.subscription}
        canAct={data.canAct}
        canEditIdentity={!!data.grants['user.identity.edit']}
        civitaiUrl={data.civitaiUrl}
      />
      <!-- On the first screen because the enforcement history and the paying relationship are what it
           is read FOR; both were two clicks and a scroll away. -->
      <SubscriptionPanel subscription={result.subscription} />
      {#if data.grants['user.membership.extend']}
        <!-- `extendDays` / `extendReason` arrive on the assistant's proposal link; a person still
             previews and confirms. -->
        <MembershipExtendPanel
          userId={result.identity.id}
          initialDays={page.url.searchParams.get('extendDays') ?? ''}
          initialReason={page.url.searchParams.get('extendReason') ?? ''}
        />
        <MembershipResyncPanel
          userId={result.identity.id}
          initialReason={page.url.searchParams.get('resyncReason') ?? ''}
        />
      {/if}
      {#if data.grants['user.membership.cancel']}
        <MembershipCancelPanel
          userId={result.identity.id}
          initialCancel={page.url.searchParams.get('cancelAtPeriodEnd') ?? ''}
          initialReason={page.url.searchParams.get('cancelReason') ?? ''}
        />
      {/if}
      {#if data.grants['user.membership.code']}
        <MembershipCodePanel userId={result.identity.id} civitaiUrl={data.civitaiUrl} />
      {/if}
      {#if data.grants['user.membership.gift.comp']}
        <MembershipGiftCompPanel userId={result.identity.id} />
      {/if}
      <ModerationMemoryPanel
        userId={result.identity.id}
        canAct={data.canAct}
        canStrike={data.canStrike}
      />
      <LinkedAccountsPanel {links} accountId={result.identity.id} />
      <AddressesPanel {signals} />
      <AccountHistoryPanel {signals} />
      <!-- Folded in from its own tab: once avatar, bio and location moved onto this section, Socials
           held nothing but a link list, and a tab per list is a click that buys nothing. -->
      <SocialsPanel
        {signals}
        userId={result.identity.id}
        canAct={data.canAct}
        onSuccess={() => (version += 1)}
      />
    {:else if section === 'content'}
      <ContentCounts
        counts={result.counts}
        civitaiUrl={data.civitaiUrl}
        username={result.identity.username}
        userId={result.identity.id}
      />
      <CosmeticsPanel
        {account}
        userId={result.identity.id}
        canAct={data.canAct}
        onSuccess={() => (version += 1)}
      />
    {:else if section === 'buzz'}
      <!-- Retool split these across two tabs. Granting or deducting Buzz is a judgement made AGAINST
           the balances and the history, so hiding one behind the other made the moderator carry the
           numbers in their head. Side by side instead, with the form sticky so it survives scrolling
           a long history. The form needs its own grant; the balances and history do not. -->
      <BuzzBalances userId={result.identity.id} />
      <div class="flex flex-col gap-4 xl:flex-row xl:items-start">
        {#if data.grants['user.buzz.send']}
          <div class="xl:sticky xl:top-0 xl:w-96 xl:shrink-0">
            <BuzzTransactionPanel
              userId={result.identity.id}
              onSuccess={() => (version += 1)}
            />
          </div>
        {/if}
        <div class="min-w-0 flex-1">
          <PayoutsPanel userId={result.identity.id} />
          <BuzzHistoryPanel userId={result.identity.id} />
        </div>
      </div>
    {:else if section === 'prompts'}
      <PromptScansPanel
        userId={result.identity.id}
        canView={!!data.grants['user.generations.view']}
      />
      <PromptAuditPanel {signals} />
    {:else if section === 'shop'}
      <ShopPanel
        {account}
        userId={result.identity.id}
        canAct={data.canAct}
        canGrantCosmetics={!!data.grants['user.cosmetics.grant']}
        canGrantBoxes={!!data.grants['items.boxes.grant']}
        onSuccess={() => (version += 1)}
      />
    {:else if section === 'generation'}
      <!-- The media is what the section is looked at FOR; the job count and the resource table are the
           context you read it against. The summaries stick so they stay readable while the page scrolls
           the media — which is why the media card does not scroll itself. -->
      <div class="flex flex-col gap-4 xl:flex-row xl:items-start">
        <div class="min-w-0 flex-1">
          {#snippet banAccount()}
            <GenerationBanAction
              userId={result.identity.id}
              username={result.identity.username}
              onSuccess={() => (version += 1)}
            />
          {/snippet}
          <UserWorkflowsPanel
            userId={result.identity.id}
            title="Generated media"
            open
            canView={!!data.grants['user.generations.view']}
            workflowIds={workflowIdsParam(page.url.searchParams)}
            {showAllHref}
            headerAction={data.grants['user.ban'] && !result.identity.bannedAt
              ? banAccount
              : undefined}
          />
        </div>
        <div class="xl:sticky xl:top-0 xl:w-96 xl:shrink-0">
          <GenerationPanel {signals} userId={result.identity.id} civitaiUrl={data.civitaiUrl} />
        </div>
      </div>
    {:else if section === 'training'}
      <TrainingsPanel {account} userId={result.identity.id} civitaiUrl={data.civitaiUrl} />
    {:else if section === 'bounties'}
      <BountiesPanel {account} civitaiUrl={data.civitaiUrl} />
    {:else if section === 'comments'}
      <!-- No `onSuccess`: the panel fetches its own pages and refetches the current one after a delete. -->
      <CommentsPanel
        userId={result.identity.id}
        canBulkAct={!!data.grants['user.comments.bulk']}
        civitaiUrl={data.civitaiUrl}
      />
    {:else if section === 'leaderboard' || section === 'score'}
      <ReputationPanel stats={result.stats} scores={result.scores} ranks={result.ranks} />
      {#if data.grants['user.creatorScore.grant']}
        <CreatorScoreGrantPanel
          userId={result.identity.id}
          maxAmount={data.grants['user.creatorScore.grantLarge']
            ? CREATOR_SCORE_GRANT_LARGE_MAX_AMOUNT
            : CREATOR_SCORE_GRANT_MAX_AMOUNT}
        />
      {/if}
    {:else if section === 'reports'}
      <ReportsPanel
        userId={result.identity.id}
        reportsFiled={result.reportsFiled}
        reportedContent={result.reportedContent}
        civitaiUrl={data.civitaiUrl}
      />
    {:else if section === 'reviews'}
      <ReviewsPanel
        {account}
        userId={result.identity.id}
        canAct={data.canAct}
        civitaiUrl={data.civitaiUrl}
        onSuccess={() => (version += 1)}
      />
    {:else if section === 'reactions'}
      <ReactionsPanel userId={result.identity.id} />
    {:else if section === 'mod-activity'}
      <ModActivityPanel userId={result.identity.id} civitaiUrl={data.civitaiUrl} />
      <!-- Beside the human record, not in a section of its own: "what did WE do about this account"
           and "what did the DETECTORS say about it" are the same question a moderator is asking, and
           /abuse deep-links here so the two arrive together. -->
      {#if data.canSeeAbuse}
        <AbuseFindingsPanel userId={result.identity.id} />
      {/if}
    {:else if section === 'chat'}
      <ChatContactPanel modContact={result.modContact} username={result.identity.username} />
          {#if data.canSeeChats}
        <UserChatMessages userId={result.identity.id} />
      {/if}
    {:else if section === 'notes'}
      <ModerationMemoryPanel
        userId={result.identity.id}
        canAct={data.canAct}
        canStrike={data.canStrike}
      />
    {:else if section === 'notifications'}
      <MessageAsCivitai
        userId={result.identity.id}
        canAct={!!data.grants['user.message.asCivitai']}
        action="?/messageAsCivitai"
      />
      <NotificationsPanel
        userId={result.identity.id}
        canAct={data.canStrike}
        onSuccess={() => (version += 1)}
      />
    {:else if section === 'mutes'}
      <TimedMutesPanel identity={result.identity} canAct={data.canAct} />
    {:else}
      <AccountActionsPanel
        identity={result.identity}
        canAct={data.canAct}
        canToggleModerator={!!data.grants['user.moderator.toggle']}
        canBan={!!data.grants['user.ban']}
        canPurge={!!data.grants['user.purge']}
        canDelete={!!data.grants['user.deleteAccount']}
      />
      {#if data.memorial}
        <MemorialPanel identity={result.identity} panel={data.memorial} />
      {/if}
      {#if data.grants['user.participation.ban']}
        <ParticipationBanPanel userId={result.identity.id} bannedAt={result.identity.contestBannedAt} />
      {/if}
      {#if data.grants['user.removeReactions']}
        <ReactionErasurePanel userId={result.identity.id} username={result.identity.username} />
      {/if}
    {/if}
  {/key}
{/if}
