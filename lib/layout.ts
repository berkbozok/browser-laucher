/** A rectangle on the screen, measured from the top left corner. */
export type Rect = { x: number; y: number; width: number; height: number };

/** How to lay windows out: fill the screen, or all at one size. */
export type Layout = "tile" | { width: number; height: number };

/**
 * Windows are never tiled smaller than this (or the screen, if that is
 * smaller): a common laptop size, comfortably above the 1024 points under
 * which most sites switch to their tablet or phone layout.
 */
export const SMALLEST = { width: 1280, height: 800 };

/**
 * The size a new window gets when the browser would open it smaller than
 * SMALLEST, cut down to the screen if need be.
 */
export const NEW_WINDOW = { width: 1440, height: 900 };

/**
 * Splits `area` into a grid with one cell per window, as close to square as
 * the count allows and never taller than it is wide. The last row may have
 * cells to spare.
 *
 * When the cells would be smaller than SMALLEST, the windows keep that size
 * and overlap instead, spread evenly over the area so that every window's
 * top left corner shows.
 */
export function tile(area: Rect, count: number): Rect[] {
  if (count <= 0) return [];
  const columns = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / columns);
  const cellWidth = Math.floor(area.width / columns);
  const cellHeight = Math.floor(area.height / rows);
  const width = Math.min(area.width, Math.max(cellWidth, SMALLEST.width));
  const height = Math.min(area.height, Math.max(cellHeight, SMALLEST.height));
  // A whole cell apart when they fit side by side, closer when they overlap.
  const stepX =
    columns > 1
      ? Math.min(cellWidth, Math.floor((area.width - width) / (columns - 1)))
      : 0;
  const stepY =
    rows > 1
      ? Math.min(cellHeight, Math.floor((area.height - height) / (rows - 1)))
      : 0;

  return Array.from({ length: count }, (_, index) => ({
    x: area.x + (index % columns) * stepX,
    y: area.y + Math.floor(index / columns) * stepY,
    width,
    height,
  }));
}

/**
 * For a window a browser opened smaller than SMALLEST (browsers reuse the
 * size of the window used last, however small): the rectangle to give it
 * instead, NEW_WINDOW-sized where it was, moved only as far as it takes to
 * stay inside `area`. Null when it is big enough already.
 */
export function grownToFit(window: Rect, area: Rect): Rect | null {
  const enough = {
    width: Math.min(SMALLEST.width, area.width),
    height: Math.min(SMALLEST.height, area.height),
  };
  if (window.width >= enough.width && window.height >= enough.height) {
    return null;
  }
  const width = Math.min(NEW_WINDOW.width, area.width);
  const height = Math.min(NEW_WINDOW.height, area.height);
  const clamp = (value: number, low: number, high: number) =>
    Math.max(low, Math.min(value, high));
  return {
    x: clamp(window.x, area.x, area.x + area.width - width),
    y: clamp(window.y, area.y, area.y + area.height - height),
    width,
    height,
  };
}

/** How far each window is shifted from the one before it. */
const STEP = 28;

/**
 * Gives every window the same size and stacks them like a hand of cards,
 * each a little down and to the right of the last, starting over at the top
 * left when the next one would leave the screen. A size bigger than the
 * screen is cut down to fit.
 */
export function cascade(
  area: Rect,
  count: number,
  size: { width: number; height: number },
): Rect[] {
  const width = Math.min(Math.round(size.width), area.width);
  const height = Math.min(Math.round(size.height), area.height);
  // How many steps fit before a window would stick out.
  const room = Math.max(
    1,
    1 + Math.floor(Math.min(area.width - width, area.height - height) / STEP),
  );

  return Array.from({ length: Math.max(0, count) }, (_, index) => ({
    x: area.x + (index % room) * STEP,
    y: area.y + (index % room) * STEP,
    width,
    height,
  }));
}

/** The rectangles for `count` windows under the chosen layout. */
export function arrange(area: Rect, count: number, layout: Layout): Rect[] {
  return layout === "tile" ? tile(area, count) : cascade(area, count, layout);
}
