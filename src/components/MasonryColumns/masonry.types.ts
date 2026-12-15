export interface MasonryRenderItemProps<Item> {
  /**
   * The index of the cell in the `items` prop array.
   */
  index: number;
  /**
   * The rendered width of the cell's column.
   */
  width: number;
  height: number;
  /**
   * The data at `items[index]` of your `items` prop array.
   */
  data: Item;

  visible?: boolean;
  /**
   * The cell is in the grid's first row, so it is on screen when the feed first paints.
   * Its media should load at once and ahead of the rest: see `EdgeMedia`'s `priority`.
   * Set by the grid, which knows the layout, and only when the page opts in (`firstRowPriority`);
   * a card only passes it on.
   */
  priority?: boolean;
}

export type MasonryImageDimensionsFn<TData> = (data: TData) => { height: number; width: number };
export type MasonryAdjustHeightFn<TData> = (
  args: {
    imageRatio: number;
    width: number;
    height: number;
  },
  data: TData
) => number;
