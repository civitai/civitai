<script lang="ts">
  import { browser } from '$app/environment';
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { tick } from 'svelte';
  import {
    IconExternalLink,
    IconFileAlert,
    IconLock,
    IconShield,
    IconUser,
  } from '@tabler/icons-svelte';
  import * as AlertDialog from '@civitai/ui/components/ui/alert-dialog/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Checkbox } from '@civitai/ui/components/ui/checkbox/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { RadioGroup, RadioGroupItem } from '@civitai/ui/components/ui/radio-group/index.js';
  import FactRow from '$lib/components/minor-flags/FactRow.svelte';
  import PreviewImagesCard from '$lib/components/minor-flags/PreviewImagesCard.svelte';
  import SongCard from '$lib/components/SongCard.svelte';
  import { RETRACTED_REFUSED } from '$lib/held-media';
  import MetaChip from '$lib/components/minor-flags/MetaChip.svelte';
  import HighlightedText from '$lib/components/restrictions/HighlightedText.svelte';
  import TriageCard from '$lib/components/triage/TriageCard.svelte';
  import TriageDecisionBar from '$lib/components/triage/TriageDecisionBar.svelte';
  import TriageColumns from '$lib/components/triage/TriageColumns.svelte';
  import TriageDetailHeader from '$lib/components/triage/TriageDetailHeader.svelte';
  import TriageKeyButton from '$lib/components/triage/TriageKeyButton.svelte';
  import { imageReveal } from '$lib/csam-holds/image-reveal.svelte';
  import {
    reportChoiceCopy,
    reportChoicesFor,
    CSAM_REPORT_CHOICES,
    CSAM_REPORT_NOT_SURE,
    CSAM_REPORT_QUESTION,
    isReportableChoice,
    type CsamReportChoice,
  } from '$lib/csam-holds/report-choice';
  import { csamReportUrl, entityUrl, userLookupUrl } from '$lib/entity-url';
  import { LINK_BUTTON, LINK_CLASS, dateTime, plural, shortAge } from '$lib/format';
  import { quotedPhrases } from '$lib/quoted-phrases';
    import type { Outcome } from '$lib/triage/queue';
  import { urlWith } from '$lib/url';
  import HoldAuthorCard from './HoldAuthorCard.svelte';
  import HoldConversation from './HoldConversation.svelte';
  import HoldParentCard from './HoldParentCard.svelte';
  import HoldProfileCard from './HoldProfileCard.svelte';
  import HoldVersionTextHits from './HoldVersionTextHits.svelte';
  import {
    alsoDecidable,
    ALSO_MAX,
    fetchHoldAuthor,
    forgetHoldAuthors,
    type AlsoResult,
    type HoldAuthor,
  } from './hold-author';
  import { parentUrlType, type CsamHoldView } from './hold-context';
  import {
    CSAM_HOLD_CONFIRMS,
    CSAM_HOLD_KEY_ORDER,
    CSAM_HOLD_OUTCOMES,
    NOTE_MAX_LENGTH,
    canRemoveHeld,
    decisionLabel,
    entityLabel,
    holdDecisionEnabled,
    holdEntityHref,
    holdTitle,
    type CsamHoldDecision,
  } from './hold-entity';

  let {
    row,
    civitaiUrl,
    canDecide,
    canStrike,
    canBan,
    canReverse,
    viewerId,
    verdict,
    error,
    submit,
    actionHref,
    onothers,
  }: {
    row: CsamHoldView;
    civitaiUrl: string;
    /** Holds `csam.report.file`: the page itself is closed to anyone else. */
    canDecide: boolean;
    /** Holds `user.strike`. */
    canStrike: boolean;
    /** Holds `user.ban`. */
    canBan: boolean;
    /** Holds `csam.hold.reverse`. */
    canReverse: boolean;
    /** The viewing moderator: the server refuses a reversal by the one who confirmed. */
    viewerId: number | null;
    verdict: string | undefined;
    error: string | undefined;
    submit: (outcome: Outcome) => SubmitFunction;
    actionHref: (action: string) => string;
    /** What the decision did to the author's other holds, when it was applied to them as well. */
    onothers: (decision: string, results: AlsoResult[]) => void;
  } = $props();

  const entityHref = $derived(holdEntityHref(civitaiUrl, row));
  const parentHref = $derived(
    row.parent ? entityUrl(civitaiUrl, parentUrlType(row.parent.type), row.parent.id) : null
  );
  const canRemove = $derived(canRemoveHeld(row.entityType));
  const decidedRow = $derived(row.status !== 'Pending');
  const dismissedRow = $derived(row.status === 'Dismissed' || row.status === 'Reversed');
  // What the confirm removed stays removed after a reversal, so it never reads as dismissed.
  const statusWord = $derived(
    row.status === 'Dismissed' ? 'dismissed' : row.status === 'Reversed' ? 'reversed' : 'removed'
  );
  const reversible = $derived(
    canReverse && row.status === 'Confirmed' && row.decidedById !== null && row.decidedById !== viewerId
  );
  let reverseReason = $state('');
  let reverseError = $state<string | null>(null);
  let reversal = $state<{
    restore: { entityType: string; entityId: number; note: string }[];
    warnings: string[];
  } | null>(null);
  const submitReverse: SubmitFunction = () => {
    reverseError = null;
    return async ({ result, update }) => {
      if (result.type === 'success') {
        const data = result.data as { restore?: unknown; warnings?: unknown } | undefined;
        reversal = {
          restore: Array.isArray(data?.restore)
            ? (data.restore as { entityType: string; entityId: number; note: string }[])
            : [],
          warnings: Array.isArray(data?.warnings) ? (data.warnings as string[]) : [],
        };
      } else if (result.type === 'failure')
        reverseError = String(result.data?.error ?? 'Could not reverse this hold.');
      await update({ reset: false });
    };
  };
  const enabled = $derived(holdDecisionEnabled(row, { canDecide, canStrike, canBan }));
  const phrases = $derived(quotedPhrases(row.reason));
  const typeName = $derived(entityLabel(row.entityType));
  // Searching the entity id lists every hold it has had, so the earlier ruling is on the page the link opens.
  const holdHref = (holdId: number) =>
    urlWith(page.url, {
      hold: holdId,
      status: 'all',
      entityType: row.entityType,
      q: row.entityId,
      author: null,
      page: null,
    });
  const priorHref = $derived(row.priorHoldId === null ? null : holdHref(row.priorHoldId));

  let formEl: HTMLFormElement | undefined = $state();
  let decision = $state<CsamHoldDecision>('dismiss');
  let confirming = $state<CsamHoldDecision | null>(null);
  let confirmOpen = $state(false);
  let reportChoice = $state<CsamReportChoice | ''>('');
  let referEl: HTMLFormElement | undefined = $state();
  let markEl: HTMLFormElement | undefined = $state();
  let markOpen = $state(false);
  let setChoice = $state<CsamReportChoice | ''>('');
  let referNote = $state('');
  // The note is typed in the decision form; "Not sure" sends it along.
  async function refer() {
    referNote = (formEl?.elements.namedItem('note') as HTMLInputElement | null)?.value ?? '';
    await tick();
    referEl?.requestSubmit();
  }

  // Which other holds a decision can cover. The shell remounts this component per hold, so the request
  // and the checkbox start fresh; the counts are read from the settled request when a button is pressed.
  let authorAttempt = $state(0);
  // Client only: a relative fetch during server rendering throws, and the shell hydrates per hold anyway.
  const authorRequest = $derived.by(() => {
    void authorAttempt;
    return browser ? fetchHoldAuthor(row.id) : new Promise<never>(() => {});
  });
  let applyToAuthor = $state(false);

  type Coverage = {
    /** What the decision is applied to: the first `ALSO_MAX` of `eligible`. */
    also: { holdId: number; textHash: string }[];
    eligible: number;
    pending: number;
  };
  const NO_COVERAGE: Coverage = { also: [], eligible: 0, pending: 0 };
  const pendingOf = (loaded: HoldAuthor) => loaded.holds.others.filter((h) => h.status === 'Pending');
  const eligibleFor = (loaded: HoldAuthor, next: CsamHoldDecision) =>
    alsoDecidable(pendingOf(loaded), next, canRemoveHeld);
  const coverageFor = async (next: CsamHoldDecision): Promise<Coverage> => {
    if (!applyToAuthor) return NO_COVERAGE;
    const loaded = await authorRequest.catch(() => null);
    if (!loaded) return NO_COVERAGE;
    const eligible = eligibleFor(loaded, next);
    return {
      also: eligible.slice(0, ALSO_MAX),
      eligible: eligible.length,
      pending: pendingOf(loaded).length,
    };
  };
  const coversNone = (coverage: Coverage) =>
    applyToAuthor && coverage.pending > 0 && !coverage.also.length;
  let also = $state<{ holdId: number; textHash: string }[]>([]);
  let coverage = $state<Coverage>(NO_COVERAGE);

  // One form and one note for every action; the hidden field carries which button was pressed.
  async function decide(next: CsamHoldDecision, covered: Coverage) {
    decision = next;
    also = covered.also;
    await tick();
    formEl?.requestSubmit();
  }

  const press = async (next: CsamHoldDecision) => {
    const covered = await coverageFor(next);
    reportChoice = '';
    if (next !== 'dismiss' || covered.also.length || coversNone(covered)) {
      coverage = covered;
      confirming = next;
      confirmOpen = true;
    } else void decide(next, covered);
  };

  const confirmAsk = (next: CsamHoldDecision, covered: Coverage) => {
    const base = CSAM_HOLD_CONFIRMS[next] ?? {
      label: next === 'dismiss' ? 'Dismiss all' : 'Remove all',
      title: next === 'dismiss' ? 'Dismiss these holds?' : 'Remove the content of these holds?',
      description:
        next === 'dismiss'
          ? 'The hold is closed and nothing changes on the content or the account.'
          : 'The content is taken down.',
    };
    const count = covered.also.length;
    if (coversNone(covered))
      return {
        ...(CSAM_HOLD_CONFIRMS[next] ?? { label: 'Continue', title: 'Decide only this hold?' }),
        description: `${base.description} None of the author’s other pending holds can take this decision, so they stay pending.`,
      };
    if (!count) return base;
    const skipped = covered.pending - covered.eligible;
    const capped = covered.eligible - count;
    const alone = next === 'remove_strike' || next === 'remove_ban' || next === 'remove_ban_report';
    return {
      ...base,
      description: `${base.description} The same is applied to ${
        capped ? `the first ${count} of ${covered.eligible} other pending holds` : plural(count, 'other pending hold')
      } by this author, without you opening them${
        alone ? ' (the strike or ban is applied once, with this hold)' : ''
      }. They are recorded as batch decisions, not as reviewed.${capped ? ` The other ${capped} stay pending: decide again for the next batch.` : ''}${
        skipped ? ` ${plural(skipped, 'hold')} cannot be removed from here and stay pending.` : ''
      }`,
    };
  };

  type KeyTone = 'red' | 'dark-red' | 'darker-red' | 'red-outline';
  const KEY_LOOK: Record<CsamHoldDecision, { label: string; tone?: KeyTone }> = {
    dismiss: { label: 'Dismiss' },
    remove: { label: 'Remove', tone: 'red' },
    remove_strike: { label: 'Remove + strike', tone: 'dark-red' },
    remove_ban: { label: 'Remove + ban', tone: 'darker-red' },
    remove_ban_report: { label: 'Ban + file NCMEC report', tone: 'red-outline' },
  };
  const KEYS = CSAM_HOLD_KEY_ORDER.map((decision) => ({ decision, ...KEY_LOOK[decision] }));

  const whyDisabled = (key: CsamHoldDecision) => {
    if (!canRemove && key !== 'dismiss') return `A ${typeName.toLowerCase()} cannot be removed from here yet.`;
    if (key === 'remove_strike' && !canStrike)
      return 'Striking needs the “Strike or notify an account” permission.';
    if ((key === 'remove_ban' || key === 'remove_ban_report') && !canBan)
      return 'Banning needs the “Ban or unban an account” permission.';
    if (row.userId === null && key !== 'dismiss' && key !== 'remove')
      return 'The author of this hold is unknown.';
    return undefined;
  };

  const outcome = (data: FormData) =>
    CSAM_HOLD_OUTCOMES[data.get('decision') as CsamHoldDecision] ?? 'Decided';

  // The existing CSAM report form is where an NCMEC report is filed; open it for the author once the
  // removal and ban have landed. A blocked pop-up leaves the "File CSAM report" button in the header.
  const decided: SubmitFunction = (input) => {
    const reportUserId =
      input.formData.get('decision') === 'remove_ban_report' ||
      isReportableChoice(input.formData.get('reportChoice') as string | null)
        ? row.userId
        : null;
    const inner = submit(outcome)(input);
    return async (opts) => {
      const finish = await inner;
      // Before the shell moves on, so it skips the holds just closed.
      if (opts.result.type === 'success') {
        forgetHoldAuthors();
        const others = (opts.result.data as { others?: AlsoResult[] } | undefined)?.others;
        if (others) onothers(String(input.formData.get('decision')), others);
      }
      await finish?.(opts);
      if (opts.result.type === 'success' && reportUserId !== null)
        window.open(csamReportUrl(civitaiUrl, reportUserId), '_blank', 'noopener');
    };
  };
</script>

{#snippet header()}
  <TriageDetailHeader
    title={holdTitle(row)}
    reference={`${typeName} #${row.entityId}`}
    linksBeside
  >
    {#snippet chips()}
      <MetaChip>{typeName}</MetaChip>
      <MetaChip>held {shortAge(row.createdAt)} ago</MetaChip>
      {#if row.textUpdatedAt && !decidedRow}
        <MetaChip tone="amber">text updated {shortAge(row.textUpdatedAt)} ago</MetaChip>
      {/if}
      {#if row.redetected}<MetaChip tone="amber">re-detected</MetaChip>{/if}
      {#if !decidedRow && row.live}
        <MetaChip tone="amber">still live</MetaChip>
      {:else if decidedRow}
        <MetaChip tone={dismissedRow ? 'neutral' : 'red'}>
          {statusWord}
          {row.decidedAt ? `${shortAge(row.decidedAt)} ago` : ''}
        </MetaChip>
      {/if}
    {/snippet}
    {#snippet links()}
      {#if entityHref}
        <Button
          variant="outline"
          size="sm"
          class={LINK_BUTTON}
          href={entityHref}
          target="_blank"
          rel="noreferrer"
        >
          <IconExternalLink aria-hidden="true" /> Open {typeName.toLowerCase()}
        </Button>
      {/if}
      {#if row.userId}
        <Button variant="outline" size="sm" class={LINK_BUTTON} href={userLookupUrl(row.userId)}>
          <IconUser aria-hidden="true" />
          {row.username ? `Author: ${row.username}` : 'Author'}
        </Button>
        <Button
          variant="outline"
          size="sm"
          class={LINK_BUTTON}
          href={csamReportUrl(civitaiUrl, row.userId)}
          target="_blank"
          rel="noreferrer"
        >
          <IconFileAlert aria-hidden="true" /> File CSAM report
        </Button>
      {/if}
    {/snippet}
  </TriageDetailHeader>
{/snippet}

<!-- What the moderator reads to decide: the held text and the content around it. -->
{#snippet evidence()}
  <div class="space-y-4">
    {#if row.coverImages.length}
      <TriageCard dense title={row.entityType === 'Model' ? 'Model media' : 'Post media'}>
        <PreviewImagesCard
          images={row.coverImages}
          total={row.imageTotal}
          blurred={!imageReveal.on}
          allHref={entityHref ?? undefined}
        />
      </TriageCard>
    {/if}
    {#if row.song}
      <!-- The held lyrics' song: the moderator hears what the text belongs to. -->
      <TriageCard dense title="Song">
        <div class="h-72 overflow-hidden rounded-md border border-dark-4">
          <SongCard item={row.song} />
        </div>
      </TriageCard>
    {:else if row.songWithheld}
      <TriageCard dense title="Song">
        <p class="m-0 text-xs text-dark-2">{RETRACTED_REFUSED}</p>
      </TriageCard>
    {:else if row.songUnavailable}
      <TriageCard dense title="Song">
        <p class="m-0 text-xs text-dark-2">Couldn't load this song. Reload before deciding.</p>
      </TriageCard>
    {/if}
    <TriageCard dense title="Scanned text">
      <!-- The middle column scrolls; the text gets its full length rather than a box of its own. -->
      <div class="text-dark-0">
        <HighlightedText text={row.text} highlight={phrases} />
      </div>
      {#if row.earlierTexts.length}
        <details class="mt-3 text-[13px] text-dark-0">
          <summary class="cursor-pointer text-dark-1">
            Earlier held text ({row.earlierTexts.length})
          </summary>
          {#each row.earlierTexts as earlier, i (i)}
            <div class="mt-2 border-l border-dark-4 pl-3">
              {#if earlier.at}<p class="m-0 text-[11px] text-dark-2">
                  replaced {shortAge(earlier.at)} ago
                </p>{/if}
              <p class="m-0 max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
                {earlier.text}
              </p>
            </div>
          {/each}
        </details>
      {/if}
    </TriageCard>
    {#if row.versionTextHitsStale}
      <TriageCard dense title="Flagged in">
        <p class="m-0 text-dark-2">
          The flagged version positions were for held text that has since been replaced.
        </p>
      </TriageCard>
    {:else if row.versionTextHits}
      <HoldVersionTextHits
        holdId={row.id}
        modelId={row.entityId}
        hits={row.versionTextHits}
        {civitaiUrl}
      />
    {/if}
    {#if row.profile}
      <HoldProfileCard profile={row.profile} blurred={!imageReveal.on} />
    {/if}

    {#if row.parent}
      <HoldParentCard parent={row.parent} href={parentHref} blurred={!imageReveal.on} />
    {/if}

    {#if row.chatId !== null}
      <HoldConversation holdId={row.id} chatId={row.chatId} />
    {/if}
  </div>
{/snippet}

<!-- Why it is here, who wrote it and what was decided, beside the decision. -->
{#snippet info()}
  {#if decidedRow}
    <TriageCard dense title="Decision" accent={dismissedRow ? 'neutral' : 'red'}>
      <dl class="m-0 space-y-1.5">
        <FactRow label="Outcome">{decisionLabel(row)}</FactRow>
        <FactRow label="By">{row.decidedByUsername ?? 'an unknown moderator'}</FactRow>
        <FactRow label="When">{dateTime(row.decidedAt)}</FactRow>
        <FactRow label="Note"
          ><span class="whitespace-pre-wrap break-words">{row.decisionNote ?? '—'}</span></FactRow
        >
      </dl>
    </TriageCard>
  {/if}
  <TriageCard dense title="Why it was held">
    <p class="m-0 text-[15px] leading-normal text-white">{row.reason}</p>
    {#if row.redetected && priorHref}
      <p class="m-0 mt-2 text-[13px] text-dark-0">
        {row.priorStatus === 'Confirmed'
          ? 'Removed'
          : row.priorStatus === 'Reversed'
          ? 'Removed, then reversed,'
          : 'Dismissed'} before{row.priorDecidedByUsername
          ? ` by ${row.priorDecidedByUsername}`
          : ''}{row.priorDecidedAt ? ` ${shortAge(row.priorDecidedAt)} ago` : ''}, then the text
        changed and was held again.
        <a href={priorHref} class={LINK_CLASS}>See that hold</a>
      </p>
    {/if}
    {#if row.cleanRescanAt && !decidedRow}
      <p class="m-0 mt-2 text-[13px] text-dark-0">
        <MetaChip tone="green">edited since</MetaChip>
        The latest scan of this {typeName.toLowerCase()} is clean ({shortAge(row.cleanRescanAt)} ago); the
        text held here may no longer be on it. The hold stays open until you decide.
      </p>
    {/if}
    {#if row.ruledBefore}
      <p class="m-0 mt-2 text-[13px] text-dark-0">
        This text was ruled on before: {row.ruledBefore.status === 'Confirmed'
          ? 'removed'
          : 'dismissed'}.
        <a href={holdHref(row.ruledBefore.holdId)} class={LINK_CLASS}>See that hold</a>
      </p>
    {/if}
    {#if row.promptId !== null}
      <p class="m-0 mt-2 text-[11px] text-dark-2">
        csam prompt v{row.promptId} · {shortAge(row.createdAt)} ago
      </p>
    {/if}
  </TriageCard>
  {#if row.userId !== null}
    <HoldAuthorCard request={authorRequest} holdId={row.id} onretry={() => authorAttempt++} />
  {/if}

  <TriageCard dense title="Details">
    <dl class="m-0 space-y-1.5">
      <FactRow label="Held">{dateTime(row.createdAt)}</FactRow>
      {#if row.textUpdatedAt}
        <FactRow label="Text updated">{dateTime(row.textUpdatedAt)}</FactRow>
      {/if}
      <FactRow label="Content from">{dateTime(row.contentAt)}</FactRow>
      <FactRow label="Workflow"
        ><span class="font-mono break-all">{row.workflowId ?? '—'}</span></FactRow
      >
    </dl>
  </TriageCard>
{/snippet}

{#snippet decisionBar()}
  {#if decidedRow}
    <p class="m-0 flex items-center gap-1.5 text-sm text-dark-2">
      <IconLock class="size-3.5" aria-hidden="true" /> This hold is already decided.
    </p>
    {#if reversible}
      <form
        method="POST"
        action={actionHref('reverse')}
        use:enhance={submitReverse}
        class="flex flex-col gap-2"
      >
        <input type="hidden" name="holdId" value={row.id} />
        <Label for="reverse-reason-{row.id}">Reverse this confirm</Label>
        <p class="m-0 text-sm text-dark-2">
          Ends this hold's hold on the text and its post. It restores nothing the confirm removed
          and lifts no strike or ban. A ban, or a CSAM report naming the author, keeps the author's
          media held.
        </p>
        <textarea
          id="reverse-reason-{row.id}"
          name="reason"
          required
          minlength="10"
          maxlength="500"
          rows="2"
          bind:value={reverseReason}
          placeholder="Why the confirm was wrong (at least 10 characters)"
          class="rounded-md border border-dark-4 bg-dark-7 p-2 text-sm text-white"
        ></textarea>
        <div>
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={reverseReason.trim().length < 10}>Reverse</Button
          >
        </div>
        {#if reverseError}<p class="m-0 text-sm text-red-5">{reverseError}</p>{/if}
      </form>
    {/if}
    {#if reversal}
      <div class="flex flex-col gap-1 text-sm">
        <p class="m-0 text-white">Reversed. Still to restore by hand:</p>
        {#each reversal.restore as item (item.entityType + item.entityId)}
          <p class="m-0 text-dark-2">{item.entityType} #{item.entityId}: {item.note}</p>
        {:else}
          <p class="m-0 text-dark-2">Nothing.</p>
        {/each}
        {#each reversal.warnings as warning (warning)}
          <p class="m-0 text-amber-5">{warning}</p>
        {/each}
      </div>
    {/if}
    {#if row.status === 'Confirmed' && row.reportChoice && isReportableChoice(row.reportChoice)}
      <div class="flex flex-wrap items-center gap-2">
        {#if row.reportIncludedAt}
          <p class="m-0 text-sm text-dark-2">
            Marked as included in a report {shortAge(row.reportIncludedAt)} ago.
          </p>
        {/if}
        {#if canDecide}
          <form
            bind:this={markEl}
            method="POST"
            action={actionHref('markReported')}
            use:enhance={submit(() =>
              row.reportIncludedAt ? 'Back on Report not filed' : 'Marked as included in a report'
            )}
          >
            <input type="hidden" name="holdId" value={row.id} />
            <input type="hidden" name="included" value={row.reportIncludedAt ? 'false' : 'true'} />
            {#if row.reportIncludedAt}
              <Button type="submit" variant="outline" size="sm">Undo</Button>
            {:else}
              <Button type="button" variant="outline" size="sm" onclick={() => (markOpen = true)}
                >Included in a report</Button
              >
            {/if}
          </form>
        {/if}
      </div>
      <AlertDialog.Root bind:open={markOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>Mark {typeName} #{row.entityId} as included in a report?</AlertDialog.Title>
            <AlertDialog.Description>
              Only if this item's facts went into a CSAM report or a supplemental one. This hold leaves
              the Report not filed queue.
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
            <AlertDialog.Action
              onclick={() => {
                markOpen = false;
                markEl?.requestSubmit();
              }}>Mark included</AlertDialog.Action
            >
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    {/if}
    {#if row.needsReportChoice && canDecide}
      <form
        method="POST"
        action={actionHref('setReportChoice')}
        class="flex flex-col gap-2"
        use:enhance={submit(() => 'Report choice recorded')}
      >
        <input type="hidden" name="holdId" value={row.id} />
        <fieldset class="m-0 flex flex-col gap-2 border-0 p-0">
          <legend class="mb-1 text-sm font-medium text-dark-0">
            Confirmed with another hold, so no report choice was made for this item. {CSAM_REPORT_QUESTION}
          </legend>
          <RadioGroup name="reportChoice" class="gap-2" bind:value={setChoice}>
            {#each CSAM_REPORT_CHOICES as choice (choice)}
              {@const copy = reportChoiceCopy(choice)}
              <div class="flex items-start gap-2">
                <RadioGroupItem value={choice} id="set-choice-{choice}" class="mt-0.5" />
                <Label for="set-choice-{choice}" class="flex flex-col gap-0.5 font-normal">
                  <span class="font-medium text-dark-0">{copy.title}</span>
                  <span class="text-[13px] text-dark-2">{copy.body}</span>
                </Label>
              </div>
            {/each}
          </RadioGroup>
        </fieldset>
        <div>
          <Button type="submit" variant="outline" size="sm" disabled={!setChoice}
            >Record choice</Button
          >
        </div>
      </form>
    {/if}
  {:else if canDecide}
    <form
      bind:this={formEl}
      method="POST"
      action={actionHref('decide')}
      use:enhance={decided}
      class="min-w-0 flex-1"
    >
      <input type="hidden" name="holdId" value={row.id} />
      <input type="hidden" name="textHash" value={row.textHash} />
      <input type="hidden" name="decision" value={decision} />
      {#if decision !== 'dismiss' && reportChoice}<input
          type="hidden"
          name="reportChoice"
          value={reportChoice}
        />{/if}
      {#if also.length}<input type="hidden" name="also" value={JSON.stringify(also)} />{/if}
      <TriageDecisionBar
        compact
        unavailable={KEYS.map((k, i) => (enabled[i] ? undefined : whyDisabled(k.decision)))}
        hint="Dismiss closes the hold and changes nothing. 5 bans the author and opens the CSAM report form for them. The next hold opens after each decision; J/K to move."
      >
        {#snippet buttons(reasonId)}
          {#each KEYS as k, i (k.decision)}
            <TriageKeyButton
              type="button"
              key={i + 1}
              tone={k.tone}
              disabled={!enabled[i]}
              aria-describedby={!enabled[i] && whyDisabled(k.decision) ? reasonId : undefined}
              onclick={() => press(k.decision)}
            >
              {#if k.tone === 'red-outline'}<IconShield class="size-3.5" aria-hidden="true" />{/if}
              {k.label}
            </TriageKeyButton>
          {/each}
        {/snippet}
        {#snippet fields()}
          <div class="flex w-full min-w-0 flex-col gap-2">
            {#await authorRequest then loaded}
              {@const pending = pendingOf(loaded)}
              {#if pending.length}
                {@const dismissCount = eligibleFor(loaded, 'dismiss').length}
                {@const removeCount = eligibleFor(loaded, 'remove').length}
                <div class="flex shrink-0 items-center gap-2 text-[13px] text-dark-0">
                  <Checkbox
                    id="apply-to-author"
                    bind:checked={applyToAuthor}
                    disabled={!dismissCount && !removeCount}
                  />
                  <label for="apply-to-author">
                    {#if dismissCount || removeCount}
                      Also apply to this author’s other pending holds (dismiss: {dismissCount}, remove: {removeCount}{dismissCount > ALSO_MAX || removeCount > ALSO_MAX
                        ? `; ${ALSO_MAX} at a time`
                        : ''})
                    {:else}
                      None of this author’s {plural(pending.length, 'other pending hold')} can take a decision from here
                    {/if}
                  </label>
                </div>
              {/if}
            {/await}
            <!-- Enter in the only text field would otherwise submit the form as a dismissal. -->
            <Input
              name="note"
              maxlength={NOTE_MAX_LENGTH}
              placeholder="Note for the record (optional)"
              aria-label="Decision note"
              class="h-8 w-full border-dark-4 bg-dark-7 text-[13px] dark:bg-dark-7"
              onkeydown={(e: KeyboardEvent) => {
                if (e.key === 'Enter') e.preventDefault();
              }}
            />
          </div>
        {/snippet}
      </TriageDecisionBar>
    </form>
    <AlertDialog.Root bind:open={confirmOpen}>
      <AlertDialog.Content>
        {#if confirming}
          {@const ask = confirmAsk(confirming, coverage)}
          {@const needsChoice = confirming !== 'dismiss'}
          <AlertDialog.Header>
            <AlertDialog.Title>{ask.title}</AlertDialog.Title>
            <AlertDialog.Description>{ask.description}</AlertDialog.Description>
          </AlertDialog.Header>
          {#if needsChoice}
            <fieldset class="m-0 flex flex-col gap-2 border-0 p-0">
              <legend class="mb-2 text-sm font-medium text-dark-0">{CSAM_REPORT_QUESTION}</legend>
              <RadioGroup name="report-choice" class="gap-2" bind:value={reportChoice}>
                {#each reportChoicesFor(confirming) as choice (choice)}
                  {@const copy = reportChoiceCopy(choice)}
                  <div class="flex items-start gap-2">
                    <RadioGroupItem value={choice} id="report-choice-{choice}" class="mt-0.5" />
                    <Label for="report-choice-{choice}" class="flex flex-col gap-0.5 font-normal">
                      <span class="font-medium text-dark-0">{copy.title}</span>
                      <span class="text-[13px] text-dark-2">{copy.body}</span>
                    </Label>
                  </div>
                {/each}
              </RadioGroup>
              <p class="m-0 text-[13px] text-dark-1">{CSAM_REPORT_NOT_SURE}</p>
            </fieldset>
          {/if}
          <AlertDialog.Footer>
            <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
            {#if needsChoice}
              <Button
                variant="outline"
                onclick={() => {
                  confirmOpen = false;
                  void refer();
                }}>Not sure: send to the Moderation Lead</Button
              >
            {/if}
            <AlertDialog.Action
              variant="destructive"
              disabled={needsChoice && !reportChoice}
              onclick={() => {
                confirmOpen = false;
                void decide(confirming!, coverage);
              }}>{ask.label}</AlertDialog.Action
            >
          </AlertDialog.Footer>
        {/if}
      </AlertDialog.Content>
    </AlertDialog.Root>
    <form
      bind:this={referEl}
      method="POST"
      action={actionHref('refer')}
      use:enhance={submit(() => 'Sent to the Moderation Lead')}
      hidden
    >
      <input type="hidden" name="holdId" value={row.id} />
      <input type="hidden" name="textHash" value={row.textHash} />
      {#if referNote}<input type="hidden" name="note" value={referNote} />{/if}
    </form>
  {:else}
    <p class="m-0 text-sm text-dark-2">Deciding a hold needs the “File a CSAM report” permission.</p>
  {/if}
{/snippet}

<TriageColumns {verdict} {error} {header} {evidence} {info} decision={decisionBar} />
