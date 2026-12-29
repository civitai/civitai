<script lang="ts">
  import { caseDecisionLabel } from '@civitai/moderation/schema';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '@civitai/ui/components/ui/table/index.js';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { RESOLUTION_REASONS } from '@civitai/shared/resolution-reasons';
  import DueBadge from '$lib/components/DueBadge.svelte';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import RulingForm from '$lib/components/RulingForm.svelte';
  import CdnOrRetractedMedia from '$lib/components/image-queue/CdnOrRetractedMedia.svelte';
  import { dateTime as when, LINK_CLASS } from '$lib/format';
  import { TAKEDOWN_RULING_CHOICES } from '$lib/ruling-choices';
  import type { ActionData, PageData } from './$types';
  import CaseSteps from './CaseSteps.svelte';
  import RelatedCases from './RelatedCases.svelte';
  import TargetRemoval from './TargetRemoval.svelte';
  import ValidityRuling from './ValidityRuling.svelte';

  let { data, form }: { data: PageData; form: ActionData } = $props();
  const view = $derived(data.takedownView);
  const showCopy = $derived(!!view?.copyVerdicts);
  const columns = $derived(4 + (view ? 1 : 0) + (showCopy ? 1 : 0));
  let busy = $state<number | 'case' | 'link' | null>(null);
  const submitFor =
    (key: number | 'case' | 'link'): SubmitFunction =>
    () => {
      busy = key;
      return async ({ update }) => {
        await update();
        busy = null;
      };
    };
  const VERDICT_TEXT = {
    near_copy: 'Near-copy. Removal is a separate approved run.',
    style_only: 'Style only. Intake reads the notice and decides.',
    unsure: 'Unsure. For Legal.',
  } as const;
  // A failure naming a target shows in its row; one that can't (an unreadable form) shows above the table.
  const VERDICT_SCOPES = ['verdict', 'retryLabel'];
  const REMOVAL_SCOPES = ['recordRemoval', 'clearRemoval'];
  const LINK_SCOPES = ['linkCase', 'unlinkCase'];
  const VALIDITY_SCOPES = ['recordValidity', 'clearValidity'];
  const rowError = (targetId: number, scopes: string[]) =>
    form &&
    'error' in form &&
    'targetId' in form &&
    form.targetId === targetId &&
    scopes.includes(String(form.scope))
      ? String(form.error)
      : null;
  const scopeError = (scopes: string[]) =>
    form && 'error' in form && scopes.includes(String(form.scope)) ? String(form.error) : null;
  const reasonLabel = (verdict: keyof typeof VERDICT_TEXT, reason: string) =>
    RESOLUTION_REASONS.takedown[verdict].find((r) => r.value === reason)?.label ?? reason;
  const c = $derived(data.detail);
  const PANEL = 'rounded-xl border border-dark-4 bg-dark-6 p-5';
  // An imported target's url is unchecked text: only http(s) becomes a link.
  const linkable = (url: string) => /^https?:\/\//i.test(url);
  const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
  const isoUtc = (t: string | null) => (t ? new Date(t).toISOString() : null);
</script>

<svelte:head><title>Case {data.ref}</title></svelte:head>

<div class="space-y-6 p-4">
  <h1 class="text-xl font-semibold text-white">Case {data.ref}</h1>

  {#if data.storeError}
    <ErrorAlert message={data.storeError} />
  {:else if c}
    <!-- Remounted per case: a related-case link stays on this route, and typed text must not follow. -->
    {#key c.ref}
      <section class="{PANEL} space-y-2 text-sm">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-white">{c.title ?? c.process}</span>
          <Badge variant="outline">{c.state.label}</Badge>
          {#if c.minor}<Badge variant="destructive">minor</Badge>{/if}
          {#if c.isTest}<Badge variant="secondary">test</Badge>{/if}
          {#if c.imported}<Badge variant="secondary">imported</Badge>{/if}
          {#if c.noAddress}<Badge variant="destructive">No email, contact by hand</Badge>{/if}
        </div>
        <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-dark-0">
          <dt class="text-dark-2">Received</dt><dd>{when(c.receivedAt)}</dd>
          <dt class="text-dark-2">Valid</dt>
          <dd>
            {when(c.validAt)}
            {#if c.validAt}<code class="ml-1 text-xs text-dark-2">{isoUtc(c.validAt)}</code>{/if}
          </dd>
          {#if view}
            <dd class="col-start-2">
              {#if scopeError(VALIDITY_SCOPES)}
                <ErrorAlert message={scopeError(VALIDITY_SCOPES) ?? ''} />
              {/if}
              <ValidityRuling
                validAt={c.validAt}
                enhancer={submitFor('case')}
                busy={busy === 'case'}
                disabled={busy !== null}
              />
            </dd>
          {/if}
          <dt class="text-dark-2">Due</dt><dd>
            {when(c.dueAt)}
            <DueBadge due={c.dueAt} warn={c.warnAt} closed={c.closed} />
            {#if data.steps?.suitRecorded}Lawsuit recorded, no deadline{/if}
          </dd>
          {#if c.restoreWindow}
            <dt class="text-dark-2">Restore window</dt>
            <dd>{when(c.restoreWindow.earliest)} to {when(c.restoreWindow.latest)}</dd>
          {/if}
          <dt class="text-dark-2">Decision</dt>
          <dd>{c.decision ? `${caseDecisionLabel(c.decision)}, ${when(c.decisionAt)}` : 'none yet'}</dd>
          {#if c.lateInfoEventId}
            <dt class="text-amber-400">New information</dt>
            <dd class="space-y-1.5">
              <p>
                A party sent something {c.decision
                  ? 'after the Decision'
                  : 'that nobody has marked reviewed'}.
                {c.pii ? 'It is in the timeline below.' : 'Reading it needs the cases.pii grant.'}
                {#if c.decision}
                  To act on it, undo the step that made the Decision, or, if no step did, reopen the
                  case from <a class={LINK_CLASS} href="/cases">the case list</a>.
                {:else}
                  Marking it reviewed leaves the Due time above as it is.
                {/if}
              </p>
              {#if data.grants['cases.act'] && c.pii}
                <form method="POST" action="?/reviewLateInfo" use:enhance={submitFor('case')}>
                  <input type="hidden" name="seen" value={c.lateInfoEventId} />
                  <Button type="submit" size="xs" variant="outline" disabled={busy !== null}
                    >{busy === 'case'
                      ? 'Saving…'
                      : c.decision
                        ? 'Reviewed, the Decision stands'
                        : 'Mark reviewed'}</Button
                  >
                </form>
              {/if}
            </dd>
          {/if}
          {#if scopeError(['reviewLateInfo'])}
            <dd class="col-start-2"><ErrorAlert message={scopeError(['reviewLateInfo']) ?? ''} /></dd>
          {/if}
          {#if c.relatedCaseRef}
            <dt class="text-dark-2">Possible duplicate</dt>
            <dd>
              <a class={LINK_CLASS} href="/cases/{c.relatedCaseRef}" data-sveltekit-preload-data="off"
                >{c.relatedCaseRef}</a
              >
              {#if c.pii}<span class="text-dark-2">(same email and item, email unverified)</span>{/if}
            </dd>
          {/if}
          {#if c.linkedCases.length || data.grants['cases.act']}
            <dt class="text-dark-2">Related cases</dt>
            <dd class="space-y-2">
              {#if scopeError(LINK_SCOPES)}
                <ErrorAlert message={scopeError(LINK_SCOPES) ?? ''} />
              {/if}
              <RelatedCases
                linked={c.linkedCases}
                canAct={!!data.grants['cases.act']}
                enhancer={submitFor('link')}
                disabled={busy !== null}
              />
            </dd>
          {/if}
        </dl>
      </section>

      {#if data.steps}
        <CaseSteps view={data.steps} targets={c.targets} {form} />
      {/if}
    {/key}

    <section class="{PANEL} space-y-2 text-sm">
      <h2 class="font-semibold text-white">Submitted</h2>
      {#if !c.pii}
        {@const shown = Object.entries(c.details as Record<string, { label: string; value: string }>)}
        {#if shown.length}
          <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-dark-0">
            {#each shown as [k, f] (k)}
              <dt class="text-dark-2">{f.label}</dt><dd>{f.value}</dd>
            {/each}
          </dl>
        {/if}
        <p class="text-dark-2">Contact and other form details need the cases.pii grant.</p>
      {:else}
        <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-dark-0">
          {#each Object.entries((c.submitter ?? {}) as Record<string, unknown>) as [k, v] (k)}
            <dt class="text-dark-2">{k}</dt><dd class="break-all">{show(v)}</dd>
          {/each}
          {#each Object.entries(c.details) as [k, v] (k)}
            <dt class="text-dark-2">{k}</dt><dd class="whitespace-pre-wrap break-all">{show(v)}</dd>
          {/each}
        </dl>
      {/if}
      {#if c.statements.length}
        <ul class="space-y-1 text-dark-0">
          {#each c.statements as s (s.id)}
            <li>
              {'value' in s ? show(s.value) : s.given ? 'given' : 'not given'}:
              <span class="text-dark-2">{s.label}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    {#if view?.claimedWork}
      <section class="{PANEL} space-y-1 text-sm">
        <h2 class="font-semibold text-white">Claimed work</h2>
        {#if view.claimedWork.links === null}
          <p class="text-dark-2">
            This case has no claimed-work answer. For an imported case, see the original notice.
          </p>
        {:else}
          {#each view.claimedWork.links as url (url)}
            <a class="{LINK_CLASS} block break-all" href={url} rel="noopener noreferrer" target="_blank"
              >{url}</a
            >
          {:else}
            <p class="text-dark-2">No web links in the claimed work.</p>
          {/each}
        {/if}
      </section>
    {/if}

    {#if form && 'error' in form && !('targetId' in form) && [...VERDICT_SCOPES, ...REMOVAL_SCOPES].includes(String(form.scope))}
      <ErrorAlert message={String(form.error)} />
    {/if}

    <section class="space-y-2">
      <h2 class="font-semibold text-white">Targets</h2>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Item</TableHead>
            <TableHead>State</TableHead>
            <TableHead>Acted</TableHead>
            <TableHead>Kept until</TableHead>
            {#if showCopy}<TableHead>Copy verdict</TableHead>{/if}
            {#if view}<TableHead>Removal</TableHead>{/if}
          </TableRow>
        </TableHeader>
        <TableBody>
          {#each c.targets as t (t.id)}
            <TableRow>
              {@const tv = view?.targets[t.id]}
              <TableCell class="break-all">
                {#if tv?.media}
                  <CdnOrRetractedMedia
                    item={tv.media}
                    width={240}
                    alt="Target image {tv.media.id}"
                    class="mb-1 max-h-60 rounded"
                  />
                {/if}
                {#if tv?.withheld}
                  Withheld
                {:else if t.url == null}
                  {t.entityType ? `${t.entityType} ${t.entityId}` : 'Link hidden (needs cases.pii)'}
                {:else if linkable(t.url)}
                  <a class={LINK_CLASS} href={t.url} rel="noreferrer" target="_blank">{t.url}</a>
                {:else}
                  {t.url}
                {/if}
              </TableCell>
              <TableCell>{t.state}</TableCell>
              <TableCell>
                {when(t.actedAt)}
                {#if t.actedAt}<code class="block text-xs text-dark-2">{isoUtc(t.actedAt)}</code>{/if}
              </TableCell>
              <TableCell>{when(t.keptUntil)}</TableCell>
              {#if showCopy}
                <TableCell class="min-w-72 space-y-2 text-xs">
                  {#if tv?.verdict}
                    {@const v = tv.verdict}
                    <p class="text-dark-0">
                      {VERDICT_TEXT[v.verdict] ?? v.verdict}
                      <span class="text-dark-2">
                        {reasonLabel(v.verdict, v.reason)} · {when(v.at)}{v.actorId != null
                          ? ` · by ${v.actorId}`
                          : ''}
                      </span>
                    </p>
                    {#if v.note}<p class="whitespace-pre-wrap text-dark-2">{v.note}</p>{/if}
                    {#if v.legalMailFailed}
                      <p class="text-red-400">The email to Legal failed. Tell Legal about this case.</p>
                    {/if}
                    {#if v.label === 'pending'}
                      <form
                        method="POST"
                        action="?/retryLabel"
                        use:enhance={submitFor(t.id)}
                        class="flex items-center gap-2"
                      >
                        <input type="hidden" name="targetId" value={t.id} />
                        <span class="text-amber-400">Label not saved.</span>
                        <Button type="submit" size="xs" variant="outline" disabled={busy !== null}
                          >{busy === t.id ? 'Retrying…' : 'Retry'}</Button
                        >
                      </form>
                    {/if}
                  {/if}
                  {#if rowError(t.id, VERDICT_SCOPES)}
                    <ErrorAlert message={rowError(t.id, VERDICT_SCOPES) ?? ''} />
                  {/if}
                  {#if tv?.open}
                    <!-- Remounted when a verdict lands, so the form starts empty for the next one. -->
                    {#key tv.verdict?.eventId}
                      <RulingForm
                        subject="takedown"
                        choices={TAKEDOWN_RULING_CHOICES}
                        action="?/verdict"
                        enhancer={submitFor(t.id)}
                        idPrefix="verdict-{t.id}"
                        size="xs"
                        busy={busy === t.id}
                        disabled={busy !== null && busy !== t.id}
                      >
                        {#snippet hidden()}
                          <input type="hidden" name="targetId" value={t.id} />
                          <input type="hidden" name="seen" value={tv.verdict?.eventId ?? ''} />
                        {/snippet}
                      </RulingForm>
                    {/key}
                  {/if}
                </TableCell>
              {/if}
              {#if view}
                <TableCell class="min-w-64 space-y-2 text-xs">
                  {#if rowError(t.id, REMOVAL_SCOPES)}
                    <ErrorAlert message={rowError(t.id, REMOVAL_SCOPES) ?? ''} />
                  {/if}
                  <TargetRemoval
                    target={t}
                    live={data.removalLive ? data.removalLive[t.id] : null}
                    validAt={c.validAt}
                    copyVerdicts={showCopy}
                    enhancer={submitFor(t.id)}
                    busy={busy === t.id}
                    disabled={busy !== null}
                  />
                </TableCell>
              {/if}
            </TableRow>
          {:else}
            <TableRow
              ><TableCell colspan={columns} class="text-dark-2">No targets.</TableCell></TableRow
            >
          {/each}
        </TableBody>
      </Table>
    </section>

    <section class="space-y-2">
      <h2 class="font-semibold text-white">Notices</h2>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Notice</TableHead>
            <TableHead>To</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Sent</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {#each c.notices as n (n.id)}
            <TableRow>
              <TableCell>{n.noticeId ?? "—"}{'subject' in n ? `: ${n.subject}` : ''}</TableCell>
              <TableCell>{n.role}{'to' in n && n.to ? ` (${n.to})` : ''}</TableCell>
              <TableCell>{n.status}</TableCell>
              <TableCell>{when(n.sentAt)}</TableCell>
            </TableRow>
          {:else}
            <TableRow><TableCell colspan={4} class="text-dark-2">No notices.</TableCell></TableRow>
          {/each}
        </TableBody>
      </Table>
      {#each c.notices as n (n.id)}
        {#if 'body' in n && n.body}
          <details class="{PANEL} text-sm">
            <summary class="cursor-pointer text-dark-0">{n.noticeId} text</summary>
            <pre class="mt-2 whitespace-pre-wrap break-all text-dark-0">{n.body}</pre>
          </details>
        {/if}
      {/each}
      {#if c.noticesTruncated}<p class="text-sm text-dark-2">Newest 500 shown.</p>{/if}
    </section>

    <section class="space-y-2">
      <h2 class="font-semibold text-white">Timeline</h2>
      <ul class="space-y-1 text-sm text-dark-0">
        {#each c.timeline as e (e.id)}
          <li>
            <span class="text-dark-2">{when(e.at)}</span>
            {e.type}{'subject' in e && e.subject ? ` (${e.subject})` : ''}{e.actorId
              ? ` by ${e.actorId}`
              : ''}
            {#if 'enteredAt' in e && e.enteredAt}
              <span class="text-dark-2">
                for <code>{e.enteredAt}</code>{e.backdated ? ' (backdated)' : ''}
              </span>
            {/if}
            {#if 'clearedAt' in e && e.clearedAt}
              <span class="text-dark-2"
                >cleared <code>{e.clearedAt}</code>{'clearedEntryBy' in e && e.clearedEntryBy
                  ? `, entered by ${e.clearedEntryBy}`
                  : ''}</span
              >
            {/if}
            {#if 'data' in e && show(e.data) !== '{}'}
              <span class="break-all text-dark-2">{show(e.data)}</span>
            {/if}
          </li>
        {/each}
      </ul>
      {#if c.timelineTruncated}<p class="text-sm text-dark-2">Newest 500 shown.</p>{/if}
    </section>
  {/if}
</div>
