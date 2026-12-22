import type { ContextType, ReactNode } from 'react';
import { Component } from 'react';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';

type Props = {
  /** The rendered items' DOM ids, in order. */
  itemIds: string[];
  children: ReactNode;
};

type Snapshot = { anchorId: string; top: number; wasAtTop: boolean } | null;

const AT_TOP_PX = 8;

function findItem(scroller: HTMLElement, id: string) {
  return scroller.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
}

/**
 * Keeps the items of the enclosing `ScrollArea` where they are when new items are added above
 * them, then, if the list was scrolled to the top, scrolls up to show the new items.
 *
 * Content pushed down by an insertion is a layout shift (CLS); content moved by a scroll is not.
 * Chrome's own scroll anchoring skips a scroller at the top, which is where a newest-first list
 * usually sits, and Safari has none.
 */
export class PrependScrollAnchor extends Component<Props> {
  static contextType = ScrollAreaContext;
  declare context: ContextType<typeof ScrollAreaContext>;
  private frame?: number;

  getSnapshotBeforeUpdate(prev: Props): Snapshot {
    const anchorId = prev.itemIds[0];
    const index = anchorId ? this.props.itemIds.indexOf(anchorId) : -1;
    if (index <= 0) return null;
    // Only items that were not in the list may sit above the old first one: a re-sorted or
    // re-filtered list is a different list, not a prepend.
    const before = new Set(prev.itemIds);
    if (this.props.itemIds.slice(0, index).some((id) => before.has(id))) return null;

    const scroller = this.context?.ref.current;
    const anchor = scroller ? findItem(scroller, anchorId) : null;
    if (!scroller || !anchor) return null;
    return {
      anchorId,
      top: anchor.getBoundingClientRect().top,
      wasAtTop: scroller.scrollTop <= AT_TOP_PX,
    };
  }

  componentDidUpdate(_prev: Props, _state: unknown, snapshot: Snapshot) {
    const scroller = this.context?.ref.current;
    if (!snapshot || !scroller) return;
    const anchor = findItem(scroller, snapshot.anchorId);
    if (!anchor) return;

    // Measured on screen, not as the inserted height: when the list is scrolled down, Chrome has
    // usually anchored it already, and Safari never does.
    const pushed = anchor.getBoundingClientRect().top - snapshot.top;
    if (pushed < 1) return;
    scroller.scrollTop += pushed;
    if (snapshot.wasAtTop) this.revealTop(scroller);
  }

  componentWillUnmount() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
  }

  private revealTop(scroller: HTMLElement) {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    // Not in this task: scrolling back before the compensated frame paints nets the scroll out,
    // and the push counts after all.
    this.frame = requestAnimationFrame(() => {
      this.frame = requestAnimationFrame(() => {
        this.frame = undefined;
        scroller.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
      });
    });
  }

  render() {
    return this.props.children;
  }
}
