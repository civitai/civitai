/**
 * How many of `itemWidths` fit on one row of `containerWidth`, laid out with `gap`, when
 * `tailWidths` (the "+N" control, then any others) must still fit after them. When every item fits,
 * the first tail item ("+N") is not needed. `leadingWidths` items (the rating badge) always show and
 * are never counted as hidden.
 */
export function countFittingItems({
  leadingWidths,
  itemWidths,
  tailWidths,
  containerWidth,
  gap,
}: {
  leadingWidths: number[];
  itemWidths: number[];
  tailWidths: number[];
  containerWidth: number;
  gap: number;
}) {
  const rowWidth = (widths: number[]) =>
    widths.reduce((sum, width, index) => sum + width + (index > 0 ? gap : 0), 0);

  for (let count = itemWidths.length; count >= 0; count--) {
    const tail = count === itemWidths.length ? tailWidths.slice(1) : tailWidths;
    if (rowWidth([...leadingWidths, ...itemWidths.slice(0, count), ...tail]) <= containerWidth)
      return count;
  }
  return 0;
}
