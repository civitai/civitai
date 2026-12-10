import type { TextProps } from '@mantine/core';
import { Text } from '@mantine/core';
import type { Key } from 'react';
import { forwardRef, useRef, useState } from 'react';
import clsx from 'clsx';
import { findNearestAncestorWithProps } from '~/utils/html-helpers';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import { useMergedRef } from '@mantine/hooks';

type LineClampProps = TextProps & {
  children: React.ReactNode;
  id?: Key;
  lineClamp?: number;
};

export const LineClamp = forwardRef<
  HTMLDivElement,
  LineClampProps & { variant?: 'inline' | 'block' }
>(({ variant = 'inline', ...props }, ref) => {
  return variant === 'inline' ? (
    <LineClampInline {...props} ref={ref} />
  ) : (
    <LineClampBlock {...props} />
  );
});

LineClamp.displayName = 'LineClamp';

/**
 * Whether the content runs past `lineClamp` lines. Measured under the clamp style every time, applied for the read only,
 * so the answer is the same whether the box is clamped right now or not. Overflow under half a line is not a line: an
 * inline sticker taller than its line box stands a few pixels past it.
 */
function overflowsClamp(element: HTMLElement, lineClamp: number) {
  const saved = element.style.cssText;
  Object.assign(element.style, {
    display: '-webkit-box',
    overflow: 'hidden',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: String(lineClamp),
  });
  const overflow = element.scrollHeight - element.clientHeight;
  const computed = getComputedStyle(element);
  element.style.cssText = saved;
  const lineHeight = parseFloat(computed.lineHeight) || parseFloat(computed.fontSize) * 1.2;
  return overflow > lineHeight / 2;
}

function useClamped<T extends HTMLElement>(
  children: React.ReactNode,
  showMore: boolean,
  lineClamp: number
) {
  // Unknown until the first measure. The server render keeps the clamp style, so long text never shows in full before hydration.
  const [clamped, setClamped] = useState<boolean>();
  // Expanded text is never taller than its box, so measuring then would hide "Show less".
  const measure = (element: HTMLElement | null) => {
    if (!element || showMore) return;
    setClamped(overflowsClamp(element, lineClamp));
  };

  const ref = useResizeObserver<T>((entry) => measure(entry.target as HTMLElement));

  useIsomorphicLayoutEffect(() => {
    measure(ref.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [children, lineClamp]);

  return { ref, clamped: clamped === true, clampStyle: clamped !== false };
}

const LineClampInline = forwardRef<HTMLDivElement, LineClampProps>(
  ({ children, lineClamp = 3, className, id, variant, ...props }, ref) => {
    const [showMore, setShowMore] = useState(false);
    const backgroundColorRef = useRef<string | null>(null);
    const {
      ref: resizeObserverRef,
      clamped,
      clampStyle,
    } = useClamped<HTMLDivElement>(children, showMore, lineClamp);

    const mergedRef = useMergedRef(resizeObserverRef, ref);

    function toggleShowMore() {
      setShowMore((s) => !s);
    }

    if (clamped && !backgroundColorRef.current)
      backgroundColorRef.current =
        findNearestAncestorWithProps(resizeObserverRef.current, (elem) => {
          const bg = getComputedStyle(elem).backgroundColor;
          if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg;
        }) ?? null;

    const style: Record<string, unknown> = {};
    if (backgroundColorRef.current) style['--bg-ancestor'] = backgroundColorRef.current;

    return (
      <Text
        id={id}
        ref={mergedRef}
        component="div"
        lineClamp={clampStyle && !showMore ? lineClamp : undefined}
        {...props}
        className={clsx('relative break-words', className)}
      >
        {children}
        {clamped && !showMore && (
          <span
            className="absolute bottom-0 right-0 flex select-none items-end bg-[--bg-ancestor] before:absolute before:inset-y-0 before:-left-8 before:w-8 before:bg-gradient-to-r before:from-transparent before:to-[--bg-ancestor]"
            style={style}
          >
            <span className="mr-1 tracking-wide">...</span>
            <Text
              c="blue.4"
              className="cursor-pointer text-[length:inherit]"
              onClick={toggleShowMore}
              span
            >
              Show more
            </Text>
          </span>
        )}
        {clamped && showMore && (
          <Text
            c="blue.4"
            className="ml-1 cursor-pointer select-none text-[length:inherit]"
            onClick={toggleShowMore}
            span
          >
            Show less
          </Text>
        )}
      </Text>
    );
  }
);

LineClampInline.displayName = 'LineClampInline';

export function LineClampBlock({
  children,
  lineClamp = 3,
  ...props
}: Omit<LineClampProps, 'variant'>) {
  const [showMore, setShowMore] = useState(false);
  const { ref, clamped, clampStyle } = useClamped<HTMLDivElement>(children, showMore, lineClamp);

  return (
    <>
      <Text
        component="div"
        ref={ref}
        lineClamp={clampStyle && !showMore ? lineClamp : undefined}
        {...props}
      >
        {children}
      </Text>
      {clamped && (
        <div className="flex justify-start">
          <Text
            c="blue.4"
            className="cursor-pointer text-sm"
            onClick={() => setShowMore(!showMore)}
            span
          >
            {showMore ? 'Show less' : 'Show more'}
          </Text>
        </div>
      )}
    </>
  );
}
