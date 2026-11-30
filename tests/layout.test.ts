import assert from "node:assert/strict";
import { test } from "node:test";
import { arrange, cascade, grownToFit, SMALLEST, tile } from "../lib/layout.ts";

const screen = { x: 0, y: 25, width: 1500, height: 900 };

test("tiling uses a grid that is never taller than it is wide", () => {
  const shape = (count: number) => {
    const cells = tile(screen, count);
    return [
      new Set(cells.map((c) => c.x)).size,
      new Set(cells.map((c) => c.y)).size,
    ];
  };
  assert.deepEqual(shape(1), [1, 1]);
  assert.deepEqual(shape(2), [2, 1]);
  assert.deepEqual(shape(4), [2, 2]);
  assert.deepEqual(shape(6), [3, 2]);
  assert.deepEqual(shape(10), [4, 3]);
  assert.deepEqual(shape(18), [5, 4]);
});

test("tiled windows on a big screen stay on it and don't overlap", () => {
  const big = { x: 0, y: 25, width: 3840, height: 2400 };
  const cells = tile(big, 7);
  assert.equal(cells.length, 7);
  for (const cell of cells) {
    assert.ok(cell.x >= big.x && cell.y >= big.y);
    assert.ok(cell.x + cell.width <= big.x + big.width);
    assert.ok(cell.y + cell.height <= big.y + big.height);
  }
  for (const a of cells) {
    for (const b of cells) {
      if (a === b) continue;
      const apart =
        a.x + a.width <= b.x ||
        b.x + b.width <= a.x ||
        a.y + a.height <= b.y ||
        b.y + b.height <= a.y;
      assert.ok(apart, "two tiles overlap");
    }
  }
});

test("too many windows for the screen keep a usable size and overlap instead", () => {
  const laptop = { x: 53, y: 33, width: 1417, height: 923 };
  const cells = tile(laptop, 26);
  for (const cell of cells) {
    assert.ok(cell.width >= SMALLEST.width && cell.height >= SMALLEST.height);
    assert.ok(cell.x >= laptop.x && cell.y >= laptop.y);
    assert.ok(cell.x + cell.width <= laptop.x + laptop.width);
    assert.ok(cell.y + cell.height <= laptop.y + laptop.height);
  }
  // Each one's corner is somewhere else, so every window can be picked out.
  assert.equal(new Set(cells.map((c) => `${c.x},${c.y}`)).size, 26);
});

test("a window opened too small is made a usable size, inside the screen", () => {
  const laptop = { x: 53, y: 33, width: 1417, height: 923 };
  const grown = grownToFit(
    { x: 1233, y: 769, width: 236, height: 184 },
    laptop,
  );
  assert.ok(grown);
  assert.ok(grown.width >= SMALLEST.width && grown.height >= SMALLEST.height);
  assert.ok(grown.x + grown.width <= laptop.x + laptop.width);
  assert.ok(grown.y + grown.height <= laptop.y + laptop.height);
  assert.equal(
    grownToFit({ x: 60, y: 40, width: 1300, height: 850 }, laptop),
    null,
  );
  // On a screen smaller than SMALLEST, a window as big as the screen is enough.
  const small = { x: 0, y: 25, width: 1200, height: 750 };
  assert.equal(
    grownToFit({ x: 0, y: 25, width: 1200, height: 750 }, small),
    null,
  );
});

test("tiling nothing gives nothing", () => {
  assert.deepEqual(tile(screen, 0), []);
});

test("a fixed size gives every window that size, each a step from the last", () => {
  const cells = cascade(screen, 3, { width: 800, height: 600 });
  assert.deepEqual(
    cells.map((c) => [c.width, c.height]),
    [
      [800, 600],
      [800, 600],
      [800, 600],
    ],
  );
  assert.equal(new Set(cells.map((c) => `${c.x},${c.y}`)).size, 3);
  assert.deepEqual([cells[0].x, cells[0].y], [screen.x, screen.y]);
});

test("a size bigger than the screen is cut down to fit", () => {
  const [cell] = cascade(screen, 1, { width: 5000, height: 5000 });
  assert.deepEqual([cell.width, cell.height], [screen.width, screen.height]);
});

test("a long cascade starts over rather than running off the screen", () => {
  const cells = cascade(screen, 40, { width: 1300, height: 800 });
  for (const cell of cells) {
    assert.ok(cell.x + cell.width <= screen.x + screen.width);
    assert.ok(cell.y + cell.height <= screen.y + screen.height);
  }
});

test("arrange picks the layout asked for", () => {
  assert.deepEqual(arrange(screen, 2, "tile"), tile(screen, 2));
  assert.deepEqual(
    arrange(screen, 2, { width: 500, height: 400 }),
    cascade(screen, 2, { width: 500, height: 400 }),
  );
});
