"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const { mosaicTileSize, mosaicMetrics, packMosaic } = vm.runInNewContext(
  fs.readFileSync(path.join(__dirname, "static/mosaic.js"), "utf8") +
  "\n({ mosaicTileSize, mosaicMetrics, packMosaic })",
);

test("uses three percentile bands, including their lower boundaries", () => {
  const cutoffs = [85, 96];
  assert.equal(mosaicTileSize(undefined), 1);
  for (const [i, cutoff] of cutoffs.entries()) {
    assert.equal(mosaicTileSize(cutoff - 0.01), i + 1);
    assert.equal(mosaicTileSize(cutoff), i + 2);
  }
  assert.equal(mosaicTileSize(100), 3);
});

test("matches the old 4×4 size to the closest whole-column fit", () => {
  const gap = 6;
  for (const [width, oldColumns] of [
    [240, 4], [320, 4], [390, 5], [540, 7], [900, 12], [1440, 19], [1920, 25],
  ]) {
    const { columns, step } = mosaicMetrics(width);
    const oldSide = 4 * (width + gap) / oldColumns - gap;
    const newSide = 3 * step - gap;
    assert(columns >= 3);
    assert(Math.abs(columns * step - gap - width) < 1e-10);
    for (const alternative of [columns - 1, columns + 1].filter((count) => count >= 3)) {
      const alternativeSide = 3 * (width + gap) / alternative - gap;
      assert(Math.abs(newSide - oldSide) <= Math.abs(alternativeSide - oldSide));
    }
    if (oldColumns % 4 === 0) assert(Math.abs(newSide - oldSide) < 1e-10);
  }
});

test("fits more, physically smaller tiles at lower browser zoom levels", () => {
  const screenWidth = 1440;
  let previousColumns = 0;
  let previousSide = Infinity;
  for (const zoom of [1.25, 1, 0.9, 0.75, 0.5]) {
    const { columns, step } = mosaicMetrics(screenWidth / zoom);
    const physicalSide = (step - 6) * zoom;
    assert(columns > previousColumns);
    assert(physicalSide < previousSide);
    previousColumns = columns;
    previousSide = physicalSide;
  }
});

function checkPacking(sizes, columns) {
  const tiles = packMosaic(sizes, columns);
  const rows = tiles.reduce((height, tile) => Math.max(height, tile.row + tile.height), 0);
  const cells = new Uint8Array(rows * columns);
  const seen = new Set();
  let lastSongPosition = -1;
  for (const { index, row, column, width, height } of tiles) {
    assert(row >= 0 && column >= 0 && width > 0 && height > 0 && column + width <= columns);
    if (index >= 0) {
      assert(!seen.has(index));
      assert.equal(width, sizes[index]);
      assert.equal(height, sizes[index]);
      assert(row * columns + column > lastSongPosition);
      lastSongPosition = row * columns + column;
      seen.add(index);
    }
    for (let y = row; y < row + height; y++) {
      for (let x = column; x < column + width; x++) {
        assert.equal(cells[y * columns + x]++, 0, `overlap at ${x},${y}`);
      }
    }
  }
  assert.equal(seen.size, sizes.length);
  assert(cells.every((cell) => cell === 1), "unfilled cell");
  return tiles;
}

test("reorders to fit a packable mix without trim", () => {
  const tiles = checkPacking([3, 3, ...Array(6).fill(1)], 4);
  assert.equal(tiles.length, 8);
  assert.equal(tiles[0].index, 0);
  assert.notEqual(tiles[1].index, 1);
});

test("a 3×3-only filter leaves trim on a 19-column grid even with divisible total area", () => {
  const tiles = checkPacking(Array(19).fill(3), 19);
  const trimArea = tiles.filter(({ index }) => index === -1)
    .reduce((area, { width, height }) => area + width * height, 0);
  // 19 × 9 song cells need at least 10 rows at 18 song cells per row.
  assert(trimArea >= 10);
});

test("covers every cell for mixed, narrow, and impossible-to-tile filter results", () => {
  const mixed = Array.from({ length: 5000 }, (_, i) => mosaicTileSize((i * 67) % 101));
  for (const width of [240, 360, 540, 760, 1060, 1350]) {
    const { columns } = mosaicMetrics(width);
    for (const sizes of [[], [3], [1, 2, 3], Array(250).fill(2), Array(500).fill(3), mixed]) {
      checkPacking(sizes, columns);
    }
  }
});
