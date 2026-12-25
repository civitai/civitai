import { z } from 'zod';
import type { ProcessDefinition } from '@civitai/moderation/process-definition';
import { caseDecision, caseDecisionLabel } from '@civitai/moderation';
import { isTerminalState } from '@civitai/moderation/process-definition';
import { logToAxiom } from '../axiom';
import { intimateDeadline, pacificDate, SUIT_FILED, windowOpensAt } from './case-clocks';
import {
  addEvent,
  CaseStepRefusedError,
  closeOwed,
  dropOwed,
  lastMaterialEvent,
  lockCase,
  moveCase,
  noticeOwed,
  owe,
  readCase,
  refuseStale,
  removalStep,
  unkeep,
  uploaderOwed,
  type CaseState,
  type OwedItem,
} from './case-state';
import { casesDb, type CasesDb } from './cases.db';
import {
  checkDecision,
  decisionBlocked,
  keepTargets,
  NOTHING_REMOVED,
  readTargetsLive,
  requireAllDown,
  requireTime,
  targetsOf,
  type LiveReads,
  type ReadLive,
  type TargetRow,
} from './decision-rules';
import { CONTENT_REMOVAL, DMCA_COUNTER_NOTICE, LIKENESS_CLAIM } from './process-keys';

type Transition = ProcessDefinition['transitions'][number];
type Deps = { actorId: number; db?: CasesDb };

const text = z.string().trim().min(1).max(1000);
const sentSchema = z.object({ sentAt: z.string().max(64), id: text });
/** Answers by item id. */
const byItem = <T extends z.ZodType>(answer: T) =>
  z
    .record(z.string().max(20), answer)
    .refine((r) => Object.keys(r).length <= 500, 'Too many items.')
    .default({});

export const stepInput = z.object({
  stepId: z.string().max(40),
  seen: z.number().int().nonnegative(),
  ticks: z.array(z.string().max(40)).max(50).default([]),
  /** By owed-item key, or `owed:<id>` for one already owed: when it went out, or why it hasn't. */
  notices: z
    .record(
      z.string().max(100),
      z.union([sentSchema, z.object({ reason: text })], {
        error: 'For each notice, enter its sent time and id, or why it is not sent.',
      })
    )
    .refine((r) => Object.keys(r).length <= 100, 'Too many notices.')
    .default({}),
  copies: z
    .union([z.object({ none: z.literal(true) }), z.object({ downAt: z.string().max(64) })])
    .optional(),
  decision: caseDecision.optional(),
  reason: z.string().max(1000).optional(),
  notAccepted: z.array(z.number().int()).max(500).optional(),
  /** The email that reported a lawsuit. */
  suit: sentSchema.optional(),
  /** Legal's look for a lawsuit notice in the DMCA mailbox. */
  lawsuitCheck: z
    .object({ answer: z.enum(['no', 'yes', 'not-checked']), at: z.string().max(64) })
    .optional(),
  /** By item id, on Restored. */
  restored: byItem(
    z.union(
      [
        z.object({ restoredAt: z.string().max(64), reason: z.string().max(1000).optional() }),
        z.object({
          fileGone: z.literal(true),
          messageAt: z.string().max(64),
          messageId: text,
          reason: text,
          uploadAllowed: z.literal(true),
        }),
      ],
      { error: 'Fill in every field for each item.' }
    )
  ),
  /** By item id: why an item the site can't be read for is known to be down, on Kept down. */
  unreadable: byItem(text),
});
export type StepInput = z.input<typeof stepInput>;

/** Staff record a lawsuit that arrives by email; the definition only has the claimant's own action. */
const RECORD_SUIT: Transition = {
  id: 'record-suit',
  from: 'forwarded',
  to: SUIT_FILED,
  label: 'Claimant reports a lawsuit',
  requires: [],
  effects: [],
};
const RESTORED = 'restored';
const KEPT_DOWN = 'kept-down';
const SAFE_EFFECTS = new Set([
  'removeTargets',
  'restoreTargets',
  'removeDerivedImages',
  'sendNotice',
  'stopClock',
  'escalateToLegal',
]);

const isCounter = (c: CaseState) => c.process_key === DMCA_COUNTER_NOTICE;
const removes = (t: Transition) => t.effects.some((e) => e.kind === 'removeTargets');
const has = (def: ProcessDefinition, state: string) => def.states.some((s) => s.id === state);
const stateLabel = (def: ProcessDefinition, id: string) =>
  def.states.find((s) => s.id === id)?.label ?? id;

/** The steps open from the case's state. One with an effect this code can't stand behind is left out. */
export function openSteps(c: CaseState): Transition[] {
  if (!c.def) return [];
  const steps = c.def.transitions.filter(
    (t) => t.from === c.state && t.effects.every((e) => SAFE_EFFECTS.has(e.kind))
  );
  if (isCounter(c) && c.state === RECORD_SUIT.from && has(c.def, SUIT_FILED))
    steps.push(RECORD_SUIT);
  return steps;
}

/** A step that only says a notice went out, so it is recorded after the send. */
const marksSend = (def: ProcessDefinition, t: Transition) =>
  !isTerminalState(def, t.to) && !removes(t) && t.effects.some((e) => e.kind === 'sendNotice');

/** What ending the case by this step records as its Decision: fixed, none, or picked by the person. */
function decisionOf(c: CaseState, t: Transition): 'removed' | 'none' | 'pick' {
  if (!isTerminalState(c.def!, t.to) || c.decision) return 'none';
  if (isCounter(c) && (t.to === RESTORED || t.to === KEPT_DOWN)) return 'none';
  if (removes(t) || removalStep(c)) return 'removed';
  return 'pick';
}

function owedBy(c: CaseState, t: Transition, contentDownAt: string | null): OwedItem[] {
  const since = new Date().toISOString();
  const items: OwedItem[] = [];
  for (const e of t.effects) {
    if (e.kind === 'sendNotice') items.push(noticeOwed(c, e.notice, since, contentDownAt));
    if (e.kind === 'escalateToLegal')
      items.push({ key: 'escalate', label: 'Send this case to Legal', to: 'Legal', since });
    if (e.kind === 'removeDerivedImages')
      items.push({
        key: 'derived',
        label: 'Check for images made from the removed items',
        to: 'Moderation',
        since,
      });
  }
  if (t === RECORD_SUIT)
    items.push({
      key: 'suit-to-legal',
      label: 'Send the lawsuit email to Legal',
      to: 'Legal',
      since,
    });
  return items;
}

const opensAt = (c: CaseState, t: Transition) => {
  const clock = c.def?.clocks.find((k) => k.id === t.notBefore);
  return clock ? windowOpensAt(clock, c.receivedAt) : null;
};

/**
 * Restored: each item is back up, or its file is gone and the uploader was told they may upload it. An
 * item that can't be read, or isn't visible, needs a reason.
 */
function checkRestored(
  c: CaseState,
  t: Transition,
  input: z.output<typeof stepInput>,
  targets: TargetRow[],
  live: LiveReads
) {
  const check = input.lawsuitCheck;
  if (!check || check.answer === 'not-checked')
    throw new CaseStepRefusedError(
      'Legal must check the DMCA mailbox for a lawsuit notice first.',
      409
    );
  if (check.answer === 'yes')
    throw new CaseStepRefusedError('A lawsuit was reported: record that step instead.', 409);
  const checkedAt = requireTime(check.at, 'time Legal checked', c.receivedAt);
  if (!targets.length) throw new CaseStepRefusedError('This case has no items to restore.', 409);
  const opens = opensAt(c, t);
  for (const { id } of targets) {
    const entry = input.restored[id];
    if (!entry) throw new CaseStepRefusedError(`Say how item #${id} was restored.`, 400);
    const read = live.get(id);
    const now = read?.kind;
    if ('fileGone' in entry) {
      if (now === 'up')
        throw new CaseStepRefusedError(`Item #${id} is live, so its file is not gone.`, 409);
    } else {
      if (now === 'down')
        throw new CaseStepRefusedError(`Item #${id} is still down on the live site.`, 409);
      if (now !== 'up' && !entry.reason?.trim())
        throw new CaseStepRefusedError(
          `Item #${id} can't be read on the site. Say how you know it is back up.`,
          400
        );
      if (read?.kind === 'up' && read.ownerStatus && !entry.reason?.trim())
        throw new CaseStepRefusedError(
          `Item #${id} is not visible on the site (${read.ownerStatus}). Put it back, or say why it stays that way.`,
          409
        );
    }
    const at = requireTime(
      'fileGone' in entry ? entry.messageAt : entry.restoredAt,
      `time for item #${id}`,
      c.receivedAt
    );
    if (opens && at < opens && !entry.reason?.trim())
      throw new CaseStepRefusedError(
        `Item #${id} was restored before the waiting period ended. Say why.`,
        400
      );
    // A notice can still arrive between the check and the restore; this keeps that gap within one day.
    if (pacificDate(checkedAt) !== pacificDate(at) || checkedAt > at)
      throw new CaseStepRefusedError(
        `Legal's check must be from the same Pacific day as item #${id}, and before it. Ask again.`,
        409
      );
  }
}

function checkKeptDown(input: z.output<typeof stepInput>, targets: TargetRow[], live: LiveReads) {
  for (const { id } of targets) {
    const now = live.get(id)?.kind;
    if (now === 'up')
      throw new CaseStepRefusedError(`Item #${id} is live on the site. Take it down first.`, 409);
    if (now !== 'down' && !input.unreadable[id])
      throw new CaseStepRefusedError(
        `Item #${id} can't be read on the site. Say how you know it is down.`,
        400
      );
  }
}

/** Whether this press relies on what the live site says; other steps must work when it can't be read. */
const readsLive = (c: CaseState, t: Transition, decision: string | undefined) => {
  if (removes(t) || (isCounter(c) && (t.to === RESTORED || t.to === KEPT_DOWN))) return true;
  const picks = decisionOf(c, t);
  return picks === 'removed' || (picks === 'pick' && !!decision && !NOTHING_REMOVED.has(decision));
};

/** The answers kept on the step's event, without any that name another case's item. */
function answered(
  c: CaseState,
  t: Transition,
  input: z.output<typeof stepInput>,
  targets: TargetRow[]
) {
  const ours = <V>(r: Record<string, V>) =>
    Object.fromEntries(targets.flatMap(({ id }) => (id in r ? [[id, r[id]]] : [])));
  return {
    ticks: t.requires.filter((id) => input.ticks.includes(id)),
    ...(c.intimate && input.copies && { copies: input.copies }),
    ...(t === RECORD_SUIT && { suit: input.suit }),
    ...(t.to === RESTORED && {
      lawsuitCheck: input.lawsuitCheck,
      restored: ours(input.restored),
    }),
    ...(t.to === KEPT_DOWN && { unreadable: ours(input.unreadable) }),
  };
}

/** A by-hand item already open under the same key covers this one too. */
const notYetOwed = (c: CaseState) => (item: OwedItem) => !c.owed.some((o) => o.key === item.key);

/**
 * Records one of the definition's steps. It removes nothing and sends nothing: it checks the
 * claim against the record and the live site, moves the state, and lists what is left to do by hand.
 */
export async function pressStep(
  publicRef: string,
  raw: StepInput,
  { actorId, db = casesDb(), readLive }: Deps & { readLive: ReadLive }
) {
  const input = stepInput.parse(raw);
  // Read unlocked: if the case moves before the lock, `seen` refuses the press below.
  const before = await readCase(db, publicRef);
  const pressed = before && openSteps(before).find((s) => s.id === input.stepId);
  const live: LiveReads =
    before && pressed && readsLive(before, pressed, input.decision)
      ? await readTargetsLive(db, publicRef, readLive)
      : new Map();
  const eventId = await db.transaction().execute(async (tx) => {
    const c = await lockCase(tx, publicRef);
    refuseStale(input.seen, await lastMaterialEvent(tx, c.id));
    const t = openSteps(c).find((s) => s.id === input.stepId);
    if (!t || !c.def) throw new CaseStepRefusedError('This step is not open on this case.', 409);
    const def = c.def;
    const missing = def.checklist.filter(
      (i) => t.requires.includes(i.id) && !input.ticks.includes(i.id)
    );
    if (missing.length)
      throw new CaseStepRefusedError(`Not ticked: ${missing.map((i) => i.label).join(' ')}`, 400);
    const opens = opensAt(c, t);
    if (opens && new Date() < opens)
      throw new CaseStepRefusedError(`This step opens at ${opens.toISOString()}.`, 409);

    const targets = await targetsOf(tx, c.id);
    let contentDownAt = removes(t) ? requireAllDown(c, targets, live, input.copies) : null;
    if (isCounter(c) && t.to === RESTORED) checkRestored(c, t, input, targets, live);
    if (isCounter(c) && t.to === KEPT_DOWN) checkKeptDown(input, targets, live);
    if (t === RECORD_SUIT) {
      if (!input.suit)
        throw new CaseStepRefusedError("Enter the lawsuit email's time and mail id.", 400);
      requireTime(input.suit.sentAt, "lawsuit email's time", c.receivedAt);
    }

    const ends = isTerminalState(def, t.to);
    const picks = decisionOf(c, t);
    let decision: string | null = null;
    let kept: number[] = [];
    if (picks === 'removed') {
      // Closing after a removal step: the items must still be down.
      if (!removes(t)) requireAllDown(c, targets, live, input.copies ?? { none: true });
      decision = 'removed';
    } else if (picks === 'pick') {
      if (!input.decision) throw new CaseStepRefusedError('Pick the Decision.', 400);
      const checked = checkDecision(c, { ...input, decision: input.decision }, targets, live);
      decision = input.decision;
      kept = checked.kept;
      contentDownAt ??= checked.contentDownAt;
    }

    const answer = (key: string) => {
      const a = input.notices[key];
      if (a && 'sentAt' in a) requireTime(a.sentAt, 'sent time', c.receivedAt);
      return a;
    };
    const owes = owedBy(c, t, contentDownAt);
    if (picks === 'pick' && (decision === 'removed' || decision === 'partial'))
      owes.push(...uploaderOwed(c, new Date().toISOString(), contentDownAt));
    const items = owes.filter(notYetOwed(c)).map((item) => ({
      ...item,
      settled: item.key.startsWith('notice:') ? answer(item.key) : undefined,
    }));
    for (const item of items) {
      if (!item.key.startsWith('notice:')) continue;
      if (marksSend(def, t) && !(item.settled && 'sentAt' in item.settled))
        throw new CaseStepRefusedError(
          `Record this after the notice went out: enter its sent time and id. (${item.label})`,
          400
        );
      if (ends && !item.settled)
        throw new CaseStepRefusedError(
          `Enter when this was sent, or why it isn't sent yet: ${item.label}.`,
          400
        );
    }
    // Ending a case also answers for every notice still owed.
    const earlier = ends ? c.owed.filter((o) => o.key.startsWith('notice:')) : [];
    const unsent: { owed: number; reason: string }[] = [];
    const sent: { owed: number; sentAt: string; id: string }[] = [];
    for (const o of earlier) {
      const a = answer(`owed:${o.id}`);
      if (!a)
        throw new CaseStepRefusedError(
          `Enter when this was sent, or why it isn't sent yet: ${o.label}.`,
          400
        );
      if ('sentAt' in a) sent.push({ owed: o.id, ...a });
      else unsent.push({ owed: o.id, reason: a.reason });
    }

    const step = { stepId: t.id, label: stepLabel(def, t), from: t.from, to: t.to, contentDownAt };
    const id = await addEvent(tx, c.id, actorId, 'step', {
      ...answered(c, t, input, targets),
      ...step,
      version: c.definition_version_id,
      unsent,
    });
    await owe(tx, c, id, items, actorId);
    for (const { owed, ...s } of sent) await closeOwed(tx, c, actorId, owed, { how: 'done', ...s });
    await keepTargets(tx, c.id, kept, actorId);
    if (decision)
      await addEvent(tx, c.id, actorId, 'decided', {
        decision,
        step: id,
        kept,
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      });
    await moveCase(
      tx,
      c,
      {
        state: t.to,
        steps: [...c.steps, { ...step, eventId: id }],
        ...(decision ? { decision } : {}),
      },
      { actorId }
    );
    return id;
  });
  logToAxiom({ name: 'cases.step', payload: { publicRef, actorId, step: input.stepId } });
  return { eventId };
}

const needReason = (reason: string) => {
  const r = reason.trim();
  if (!r) throw new CaseStepRefusedError('Give a reason.', 400);
  return r;
};

/** Takes back the latest step. */
export async function undoStep(
  publicRef: string,
  input: { eventId: number; reason: string },
  { actorId, db = casesDb() }: Deps
) {
  const reason = needReason(input.reason);
  await db.transaction().execute(async (tx) => {
    const c = await lockCase(tx, publicRef);
    const step = c.steps.at(-1);
    if (!step || step.eventId !== input.eventId)
      throw new CaseStepRefusedError('Only the latest step can be undone. Reload to see it.', 409);
    if (c.state !== step.to)
      throw new CaseStepRefusedError('The case has moved on since this step.', 409);
    const wrote = c.decided?.step === step.eventId;
    if (c.decision && !wrote)
      throw new CaseStepRefusedError('A Decision stands on this case. Reopen it first.', 409);
    const undone = await addEvent(tx, c.id, actorId, 'step_undone', {
      step: step.eventId,
      label: step.label,
      reason,
    });
    const items = await dropOwed(tx, c, step.eventId, actorId);
    if (isCounter(c) && step.to === RESTORED)
      items.push({
        key: 'take-down-again',
        label: 'Take the content down again, or say why not',
        to: 'Moderation',
        since: new Date().toISOString(),
      });
    await owe(tx, c, undone, items, actorId);
    if (wrote) {
      await unkeep(tx, c);
      await addEvent(tx, c.id, actorId, 'undecided', { reason, step: step.eventId });
    }
    await moveCase(
      tx,
      c,
      {
        state: step.from,
        steps: c.steps.slice(0, -1),
        ...(wrote ? { decision: null } : {}),
      },
      { actorId }
    );
  });
  logToAxiom({ name: 'cases.step-undone', payload: { publicRef, actorId } });
}

/** Settles one by-hand item: done, with its time and id, or not going to be done, with a reason. */
export async function settleOwed(
  publicRef: string,
  input: { owed: number } & ({ doneAt: string; id: string } | { reason: string }),
  { actorId, db = casesDb() }: Deps
) {
  await db.transaction().execute(async (tx) => {
    const c = await lockCase(tx, publicRef);
    if (!c.owed.some((o) => o.id === input.owed))
      throw new CaseStepRefusedError('This item is already settled. Reload to see it.', 409);
    if ('reason' in input)
      await closeOwed(tx, c, actorId, input.owed, {
        how: 'skipped',
        reason: needReason(input.reason),
      });
    else {
      requireTime(input.doneAt, 'time it was done', c.receivedAt);
      if (!input.id.trim()) throw new CaseStepRefusedError('Enter the mail or batch id.', 400);
      await closeOwed(tx, c, actorId, input.owed, {
        how: 'done',
        sentAt: input.doneAt,
        id: input.id.trim(),
      });
    }
    await moveCase(tx, c, {}, { actorId });
  });
}

const canMark = (c: CaseState) =>
  !!c.def &&
  (c.process_key === LIKENESS_CLAIM || c.process_key === CONTENT_REMOVAL) &&
  !c.decision &&
  !isTerminalState(c.def, c.state);

/** Holds a likeness or content case to the 48 hours of an intimate-image request, or stops doing so. */
export async function treatAsIntimate(
  publicRef: string,
  input: { on: true } | { on: false; reason: string },
  { actorId, db = casesDb() }: Deps
) {
  const data = input.on ? {} : { reason: needReason(input.reason) };
  await db.transaction().execute(async (tx) => {
    const c = await lockCase(tx, publicRef);
    if (!canMark(c))
      throw new CaseStepRefusedError('Only an open likeness or content case can be marked.', 409);
    if (c.marked === input.on)
      throw new CaseStepRefusedError('Someone already changed this. Reload to see it.', 409);
    await addEvent(tx, c.id, actorId, input.on ? 'intimate_marked' : 'intimate_unmarked', data);
    await moveCase(tx, c, { marked: input.on }, { actorId });
  });
  logToAxiom({ name: 'cases.intimate-mark', payload: { publicRef, actorId, on: input.on } });
}

const stepLabel = (def: ProcessDefinition, t: Transition) =>
  t.from === t.to || t === RECORD_SUIT ? `Record: ${t.label}` : `Mark as ${stateLabel(def, t.to)}`;

/** What the case page offers. Mail ids and reasons stay in event data, which needs `cases.pii`. */
export async function caseStepsView(publicRef: string, { db = casesDb() }: { db?: CasesDb } = {}) {
  const c = await readCase(db, publicRef);
  if (!c || c.import_batch_id !== null || c.source === 'import') return null;
  const { def } = c;
  const last = c.steps.at(-1);
  const owedView = c.owed.map(({ id, key, label, to, since, overdueAt }) => ({
    id,
    label,
    to,
    since,
    overdueAt: overdueAt ?? null,
    notice: key.startsWith('notice:'),
  }));
  return {
    seen: c.seen,
    standingDecision: c.decision ? caseDecisionLabel(c.decision) : null,
    steps: (def ? openSteps(c) : []).map((t) => {
      const picks = decisionOf(c, t);
      const owes = owedBy(c, t, null).filter(notYetOwed(c));
      const notices = (items: OwedItem[]) =>
        items
          .filter((o) => o.key.startsWith('notice:'))
          .map((o) => ({ key: o.key, label: o.label }));
      return {
        id: t.id,
        label: stepLabel(def!, t),
        toLabel: stateLabel(def!, t.to),
        checklist: def!.checklist.filter((i) => t.requires.includes(i.id)),
        opensAt: opensAt(c, t)?.toISOString() ?? null,
        marksSend: marksSend(def!, t),
        ends: isTerminalState(def!, t.to),
        picks,
        copies: c.intimate && removes(t),
        asks:
          t === RECORD_SUIT
            ? ('suit' as const)
            : isCounter(c) && t.to === RESTORED
            ? ('restored' as const)
            : isCounter(c) && t.to === KEPT_DOWN
            ? ('kept-down' as const)
            : null,
        notices: [
          ...notices(owes),
          ...(isTerminalState(def!, t.to)
            ? owedView
                .filter((o) => o.notice)
                .map((o) => ({ key: `owed:${o.id}`, label: `${o.label} (still owed from before)` }))
            : []),
        ],
        /** Also owed when the Decision picked here says items came down. */
        removalNotices:
          picks === 'pick' ? notices(uploaderOwed(c, '', null).filter(notYetOwed(c))) : [],
        byHand: owes.filter((o) => !o.key.startsWith('notice:')).map((o) => o.label),
      };
    }),
    undo:
      last && last.to === c.state && (!c.decision || c.decided?.step === last.eventId)
        ? { eventId: last.eventId, label: last.label }
        : null,
    owed: owedView,
    decisions: c.decision
      ? []
      : caseDecision.options
          .filter((d) => !def || !decisionBlocked(c, d))
          .map((value) => ({ value, label: caseDecisionLabel(value) })),
    intimate: c.intimate,
    mark: canMark(c)
      ? { on: c.marked, deadline: intimateDeadline(c.receivedAt).toISOString() }
      : null,
    suitRecorded: c.state === SUIT_FILED,
  };
}
export type CaseStepsView = NonNullable<Awaited<ReturnType<typeof caseStepsView>>>;
