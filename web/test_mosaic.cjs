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
  const percentiles = [undefined, 0, 74.99, 75, 94.99, 95, 100];
  assert.deepEqual(percentiles.map(mosaicTileSize), [1, 1, 1, 2, 2, 3, 3]);
});

test("increases the maximum side by 25% and fits whole columns at every breakpoint", () => {
  const gap = 6;
  for (const [breakpoint, oldColumns] of [[240, 6], [360, 8], [540, 12], [760, 16], [1060, 20], [1350, 24]]) {
    for (const width of [breakpoint, breakpoint + 99]) {
      const { columns, step } = mosaicMetrics(width);
      const oldSide = 4 * (width + gap) / oldColumns - gap;
      assert(Math.abs((3 * step - gap) / oldSide - 1.25) < 1e-10);
      assert(columns >= 3);
      assert(columns * step - gap <= width);
      assert((columns + 1) * step - gap > width);
    }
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

test("covers every cell for mixed, narrow, and impossible-to-tile filter results", () => {
  const mixed = Array.from({ length: 5000 }, (_, i) => mosaicTileSize((i * 67) % 101));
  for (const width of [240, 360, 540, 760, 1060, 1350]) {
    const { columns } = mosaicMetrics(width);
    for (const sizes of [[], [3], [1, 2, 3], Array(250).fill(2), Array(500).fill(3), mixed]) {
      checkPacking(sizes, columns);
    }
  }
});
