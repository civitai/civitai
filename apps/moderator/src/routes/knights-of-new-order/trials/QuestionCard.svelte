<script lang="ts">
  import { enhance } from '$app/forms';
  import * as AlertDialog from '@civitai/ui/components/ui/alert-dialog/index.js';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import { KNIGHTS_REPORT_REASONS } from '@civitai/shared/new-order';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { imageLookupUrl, userLookupUrl } from '$lib/entity-url';
  import { FormState } from '$lib/form-state.svelte';
  import { LINK_CLASS } from '$lib/format';
  import { reportBreakdown } from '$lib/knights/report-copy';
  import { NOTE_MAX, YESNO_PROMPT_MAX } from '$lib/knights/trials-limits';
  import type { YesNoQuestionItem } from '$lib/server/knights/yesno-question.service';
  import PullFiling from './PullFiling.svelte';
  import TrialMedia from './TrialMedia.svelte';

  let { item }: { item: YesNoQuestionItem & { restricted: boolean } } = $props();

  const isOpen = $derived(item.status === 'Open');
  const reported = $derived(item.reported);
  /** The summary already names a reason every reporter shares; repeat it per reporter only when they differ. */
  const mixedReasons = $derived(
    !!reported && new Set(reported.reporters.map((r) => r.reason)).size > 1
  );
  const reasonLabel = (reason: string) =>
    KNIGHTS_REPORT_REASONS.find((r) => r.value === reason)?.label ?? reason;
  const pending = $derived(
    item.voteCount === 0
      ? 'Nobody has answered it yet.'
      : `Of its ${item.voteCount} ${item.voteCount === 1 ? 'answer' : 'answers'}, any still pending become inconclusive and earn no gold; answers already given stay recorded as data.`
  );

  type Mode = 'retire' | 'reword' | 'keep' | 'remove' | null;
  let mode = $state<Mode>(null);
  let confirming = $state<Mode>(null);
  let note = $state('');
  let ask = $state<string | null>(null);
  let retireForm: HTMLFormElement | undefined = $state();
  let rewordForm: HTMLFormElement | undefined = $state();

  const retire = new FormState({
    reload: true,
    reset: false,
    onSuccess: () => finish('Question retired'),
  });
  const reword = new FormState({
    reload: true,
    reset: false,
    onSuccess: () => finish('Question reworded'),
  });
  const restore = new FormState({ reload: true, onSuccess: () => toast.success('Question restored') });
  const keep = new FormState({ reload: true, onSuccess: () => toast.success('Question kept') });
  const remove = new FormState({ reload: true, onSuccess: () => toast.success('Question removed') });
  let keepForm: HTMLFormElement | undefined = $state();
  let removeForm: HTMLFormElement | undefined = $state();

  function close() {
    mode = null;
    note = '';
    ask = null;
    retire.error = null;
    reword.error = null;
  }
  function finish(message: string) {
    close();
    toast.success(message);
  }
  const forms = $derived({ retire: retireForm, reword: rewordForm, keep: keepForm, remove: removeForm });
  const TITLES = {
    retire: 'Retire this question?',
    reword: 'Reword this question?',
    keep: 'Keep this question?',
    remove: 'Remove this question?',
  } as const;
  function confirmed() {
    const form = confirming ? forms[confirming] : undefined;
    confirming = null;
    form?.requestSubmit();
  }
</script>

<article
  class="flex flex-col gap-4 rounded-xl border border-dark-4 bg-dark-6 p-5 md:flex-row {isOpen
    ? ''
    : 'opacity-70'}"
  data-testid="question-card"
>
  <a href={imageLookupUrl(item.imageId)} class="shrink-0 self-start">
    <TrialMedia
      {item}
      width={240}
      alt="Image {item.imageId}"
      class="max-h-64 rounded-md"
    />
  </a>

  <div class="flex min-w-0 flex-1 flex-col gap-2">
    <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <a href={imageLookupUrl(item.imageId)} class="font-medium {LINK_CLASS}">Image #{item.imageId}</a>
      <Badge variant={isOpen ? 'default' : 'secondary'}>{item.status}</Badge>
      {#if item.reason}<Badge variant="outline">{item.reason}</Badge>{/if}
      <span class="text-sm text-dark-2">{item.voteCount} answered</span>
    </div>
    <p class="text-sm text-dark-0">{item.prompt}</p>
    <p class="text-xs text-dark-2">
      {item.questionKey}{item.externalId ? ` · ${item.externalId}` : ''}
      {#if item.rewordOf}· reworded from {item.rewordOf}{/if}
    </p>
    {#if item.moderation}
      <p class="text-xs text-dark-2">
        Moderator #{item.moderation.by} {item.moderation.action}: {item.moderation.note || 'no note'}
      </p>
    {/if}

    {#if restore.error}<ErrorAlert message={restore.error} />{/if}
    {#if keep.error}<ErrorAlert message={keep.error} />{/if}
    {#if remove.error}<ErrorAlert message={remove.error} />{/if}

    {#if reported}
      <div class="flex flex-col gap-1 rounded-md border border-dark-4 p-3 text-xs text-dark-2" data-testid="question-reports">
        <p class="text-sm text-dark-0">{reportBreakdown(reported)}</p>
        <ul class="flex flex-col gap-1" aria-label="Reporters">
          {#each reported.reporters as reporter (reporter.id)}
            <li>
              <a href={userLookupUrl(reporter.id)} class={LINK_CLASS}>{reporter.username ?? `User ${reporter.id}`}</a
              >{#if mixedReasons}: {reasonLabel(reporter.reason)}{/if}
              {#if reporter.note}
                <p class="whitespace-pre-line break-words text-dark-0">{reporter.note}</p>
              {/if}
            </li>
          {/each}
        </ul>
        {#if reported.pull && !reported.pull.causedHere}
          <p>Another question's reports pulled this image; keeping this question does not return it.</p>
        {:else if reported.pull}
          <p class="flex flex-wrap items-center gap-2">
            These reports pulled the image from Knights questions and Acolyte pairs; keeping this question returns it.
            <PullFiling pull={reported.pull} />
          </p>
        {/if}
      </div>
      <form bind:this={keepForm} method="POST" action="?/keepReported" use:enhance={keep.enhance} hidden>
        <input type="hidden" name="id" value={item.id} />
      </form>
      <form bind:this={removeForm} method="POST" action="?/removeReported" use:enhance={remove.enhance} hidden>
        <input type="hidden" name="id" value={item.id} />
      </form>
    {/if}

    {#if mode === 'retire'}
      {#if retire.error}<ErrorAlert message={retire.error} />{/if}
      <form
        bind:this={retireForm}
        method="POST"
        action="?/retireQuestion"
        use:enhance={retire.enhance}
        class="flex flex-col gap-2"
      >
        <input type="hidden" name="id" value={item.id} />
        <label class="flex flex-col gap-1 text-xs text-dark-2">
          Why retire it?
          <Textarea
            name="note"
            rows={2}
            required
            maxlength={NOTE_MAX}
            placeholder="e.g. the watermark is illegible"
            bind:value={note}
          />
        </label>
        <p class="text-xs text-dark-2">
          Players stop seeing it. Answers already given are kept as data; pending ones become
          inconclusive and earn no gold.
        </p>
        <div class="flex gap-2">
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={retire.submitting || !note.trim()}
            onclick={() => (confirming = 'retire')}>Retire</Button
          >
          <Button type="button" size="sm" variant="ghost" onclick={close}>Cancel</Button>
        </div>
      </form>
    {:else if mode === 'reword'}
      {#if reword.error}<ErrorAlert message={reword.error} />{/if}
      <form
        bind:this={rewordForm}
        method="POST"
        action="?/rewordQuestion"
        use:enhance={reword.enhance}
        class="flex flex-col gap-2"
      >
        <input type="hidden" name="id" value={item.id} />
        <label class="flex flex-col gap-1 text-xs text-dark-2">
          New question
          <Textarea
            name="prompt"
            rows={2}
            required
            maxlength={YESNO_PROMPT_MAX}
            value={ask ?? item.prompt}
            oninput={(e) => (ask = e.currentTarget.value)}
          />
        </label>
        <label class="flex flex-col gap-1 text-xs text-dark-2">
          Why reword it?
          <Textarea name="note" rows={2} required maxlength={NOTE_MAX} bind:value={note} />
        </label>
        <p class="text-xs text-dark-2">
          This question is retired and a new one with the new words opens for the same image. Answers
          already given stay with this one.
        </p>
        <div class="flex gap-2">
          <Button
            type="button"
            size="sm"
            disabled={reword.submitting || !note.trim()}
            onclick={() => (confirming = 'reword')}>Reword</Button
          >
          <Button type="button" size="sm" variant="ghost" onclick={close}>Cancel</Button>
        </div>
      </form>
    {:else}
      <div class="flex flex-wrap gap-2">
        {#if reported}
          {#if !item.restricted}
            <Button size="sm" variant="outline" disabled={keep.submitting} onclick={() => (confirming = 'keep')}
              >Keep</Button
            >
          {/if}
          <Button size="sm" variant="outline" disabled={remove.submitting} onclick={() => (confirming = 'remove')}
            >Remove</Button
          >
        {:else if isOpen}
          {#if !item.restricted}
            <Button size="sm" variant="outline" onclick={() => (mode = 'reword')}>Reword</Button>
          {/if}
          <Button size="sm" variant="outline" onclick={() => (mode = 'retire')}>Retire</Button>
        {:else if item.replacedBy}
          <span class="text-xs text-dark-2">Replaced by {item.replacedBy}</span>
        {:else if item.retired && item.restricted}
          <span class="text-xs text-dark-2">Withheld from you, so it can't be restored here.</span>
        {:else if item.retired}
          <form method="POST" action="?/unretireQuestion" use:enhance={restore.enhance}>
            <input type="hidden" name="id" value={item.id} />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={restore.submitting || item.voteCount > 0}
              title={item.voteCount > 0 ? 'Players answered it, so it stays retired' : undefined}
              >Restore</Button
            >
          </form>
        {/if}
      </div>
    {/if}
  </div>
</article>

<AlertDialog.Root bind:open={() => confirming !== null, (open) => !open && (confirming = null)}>
  <AlertDialog.Content>
    <AlertDialog.Header>
      <AlertDialog.Title>{confirming ? TITLES[confirming] : ''}</AlertDialog.Title>
      <AlertDialog.Description>
        {#if confirming === 'keep'}
          Players are served this question for image #{item.imageId} again and its reports are resolved.
          {#if reported?.pull?.causedHere}The image's open questions and Acolyte pairs are served again; questions on it
            that closed meanwhile stay closed.{/if}
        {:else if confirming === 'remove'}
          Closed for good. Its answers don't change the image's rating.
          {#if reported?.pull?.causedHere}The image stays out of Knights until you return it under Pulled images.{/if}
        {:else if confirming === 'reword'}
          This question is retired and a new one with the new words replaces it for image #{item.imageId}.
        {:else}
          Players stop seeing this question for image #{item.imageId}.
        {/if}
        {#if confirming === 'retire' || confirming === 'reword' || confirming === 'remove'}{pending}{/if}
      </AlertDialog.Description>
    </AlertDialog.Header>
    <AlertDialog.Footer>
      <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
      <AlertDialog.Action variant={confirming === 'keep' ? 'default' : 'destructive'} onclick={confirmed}
        >{confirming === 'reword'
          ? 'Reword'
          : confirming === 'keep'
            ? 'Keep'
            : confirming === 'remove'
              ? 'Remove'
              : 'Retire'}</AlertDialog.Action
      >
    </AlertDialog.Footer>
  </AlertDialog.Content>
</AlertDialog.Root>
