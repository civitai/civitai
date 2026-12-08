/**
 * How many of `itemWidths` fit in `rows` wrapped rows of `containerWidth`, laid out as a wrapping
 * flex row with `gap`, when `tailWidths` (the "+N" and "⋯" chips) must still fit after them.
 * `leadingWidths` items (the rating badge) always show and are never counted as hidden.
 */
export function countFittingItems({
  leadingWidths,
  itemWidths,
  tailWidths,
  containerWidth,
  gap,
  rows,
}: {
  leadingWidths: number[];
  itemWidths: number[];
  tailWidths: number[];
  containerWidth: number;
  gap: number;
  rows: number;
}) {
  const fits = (widths: number[]) => {
    let row = 1;
    let x = 0;
    for (const width of widths) {
      const next = x === 0 ? width : x + gap + width;
      if (next > containerWidth && x > 0) {
        row++;
        x = width;
      } else x = next;
      if (row > rows) return false;
    }
    return true;
  };

  for (let count = itemWidths.length; count >= 0; count--) {
    const tail = count === itemWidths.length ? tailWidths.slice(1) : tailWidths;
    if (fits([...leadingWidths, ...itemWidths.slice(0, count), ...tail])) return count;
  }
  return 0;
}
