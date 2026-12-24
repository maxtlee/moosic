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

test("uses whole columns close to the target size and fills the width without gaps", () => {
  for (const [width, expectedColumns] of [
    [240, 3], [320, 3], [390, 4], [540, 5], [900, 9], [1440, 14], [1920, 19],
  ]) {
    const { columns, step } = mosaicMetrics(width);
    assert.equal(columns, expectedColumns);
    assert(Math.abs(columns * step - width) < 1e-10);
  }
});

test("fits more, physically smaller tiles at lower browser zoom levels", () => {
  const screenWidth = 1440;
  let previousColumns = 0;
  let previousSide = Infinity;
  for (const zoom of [1.25, 1, 0.9, 0.75, 0.5]) {
    const { columns, step } = mosaicMetrics(screenWidth / zoom);
    const physicalSide = step * zoom;
    assert(columns > previousColumns);
    assert(physicalSide < previousSide);
    previousColumns = columns;
    previousSide = physicalSide;
  }
});

test("uses exactly six columns across the full mobile mosaic width", () => {
  for (const width of [240, 320, 390, 412, 540, 819.5, 820]) {
    const { columns, step } = mosaicMetrics(width, true);
    assert.equal(columns, 6);
    assert(Math.abs(columns * step - width) < 1e-10);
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
