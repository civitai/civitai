import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

const PROBE_HEIGHT_PX = 20000;

/**
 * Sizes the element to the space left in its scrolling ancestor, between its own top edge and
 * whatever follows it, so the page does not scroll however tall the title band is.
 * Writes `--assistant-fill-height` on the element; the stylesheet supplies the fallback.
 *
 * What the rest of the scroller needs is measured with a probe far past the viewport: `scrollHeight`
 * clamps to the scroller's own height once content is shorter than it, and that slack would count as
 * content below the element and stop it from growing back.
 *
 * The probe is a bottom MARGIN, never the element's own height. Measuring runs after every render,
 * and stretching the element stretched every scroller inside it (the chat's thread) for one forced
 * layout: their content then fit, the browser clamped their `scrollTop` to 0, and putting the height
 * back did not undo it. So any re-render of the page (opening the app switcher) threw the chat back to
 * its first message. A margin moves the scroller's content end the same 20000px while the element,
 * and everything inside it, keeps its size.
 */
export function useFillScrollParent<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const observed = useRef<HTMLElement | null>(null);

  const measure = useCallback(() => {
    const node = ref.current;
    const parent = node?.closest<HTMLElement>('.scroll-area');
    if (!node || !parent) return;
    // On top of any margin it already has, so the probe adds exactly PROBE_HEIGHT_PX.
    const margin = node.style.marginBottom;
    const own = parseFloat(getComputedStyle(node).marginBottom) || 0;
    node.style.marginBottom = `${own + PROBE_HEIGHT_PX}px`;
    const used = parent.scrollHeight - PROBE_HEIGHT_PX - node.getBoundingClientRect().height;
    node.style.marginBottom = margin;
    const height = Math.floor(parent.clientHeight - used);
    node.style.setProperty('--assistant-fill-height', `${height}px`);

    if (observed.current !== parent) {
      observer.current?.disconnect();
      observer.current = new ResizeObserver(measure);
      observer.current.observe(parent);
      if (parent.firstElementChild) observer.current.observe(parent.firstElementChild);
      // A subnav that collapses (`SubNav`'s `collapseWhenHidden`) frees space above the element
      // without resizing anything observed above: the scroller keeps its size, `<main>` is a
      // `flex-1` item that already fills it, and on a phone the first child is the pull-to-refresh
      // icon, not `<main>`. Only the subnav's own box changes.
      const subnav = parent.querySelector('[data-subnav]');
      if (subnav) observer.current.observe(subnav);
      observed.current = parent;
    }
  }, []);

  // The element mounts after the access check, so measure after every render.
  useLayoutEffect(measure);

  useEffect(() => {
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      observer.current?.disconnect();
      observed.current = null;
    };
  }, [measure]);

  return ref;
}
