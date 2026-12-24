"use strict";

const MOSAIC_CUTOFFS = [85, 96];
const MOSAIC_MAX_SIZE = MOSAIC_CUTOFFS.length + 1;
// Three steps at this density match four steps in the previous grid, up to
// the rounding needed to keep whole columns and fill the available width.
const MOSAIC_TARGET_STEP = 100;
const MOSAIC_MOBILE_COLUMNS = 6;

function mosaicTileSize(score) {
  for (let i = MOSAIC_CUTOFFS.length - 1; i >= 0; i--) {
    if (score >= MOSAIC_CUTOFFS[i]) return i + 2;
  }
  return 1;
}

function mosaicMetrics(width, compact = false) {
  const columns = compact ? MOSAIC_MOBILE_COLUMNS
    : Math.max(MOSAIC_MAX_SIZE, Math.round(width / MOSAIC_TARGET_STEP));
  return { columns, step: width / columns };
}

function packMosaic(sizes, columns) {
  const queues = Array.from({ length: MOSAIC_MAX_SIZE + 1 }, () => []);
  sizes.forEach((size, index) => queues[size].push(index));
  const heads = Array(queues.length).fill(0);
  const skyline = Array(columns).fill(0);
  const layout = [];

  // Work from the first empty cell in reading order. Only place squares on a
  // flat run of the skyline, so nothing can ever be placed above a hole.
  for (let remaining = sizes.length; remaining > 0;) {
    const row = Math.min(...skyline);
    const column = skyline.indexOf(row);
    let run = 1;
    while (skyline[column + run] === row) run++;

    // Choose the earliest fitting song, but save a supply of 1×1s for places
    // that can't fit a larger square and for leveling the bottom edge.
    const reserveSingles = queues[1].length - heads[1] <= columns * 2;
    let size = 0;
    let index = Infinity;
    for (let candidate = Math.min(run, MOSAIC_MAX_SIZE); candidate >= 1; candidate--) {
      if (candidate === 1 && reserveSingles && size) break;
      const next = queues[candidate][heads[candidate]];
      if (next !== undefined && next < index) {
        index = next;
        size = candidate;
      }
    }
    if (size) {
      heads[size]++;
      remaining--;
      layout.push({ index, row, column, width: size, height: size });
      skyline.fill(row + size, column, column + size);
    } else {
      // A filtered set may have no squares small enough for this run. Use
      // non-song trim rather than changing any song's size or repeating it.
      layout.push({ index: -1, row, column, width: run, height: 1 });
      skyline.fill(row + 1, column, column + run);
    }
  }

  // Level the final edge as well: the total song area needn't be a multiple
  // of the grid width. Batch boundaries don't enter into the packing at all.
  const bottom = Math.max(...skyline);
  for (let column = 0; column < columns;) {
    const row = skyline[column];
    let width = 1;
    while (skyline[column + width] === row) width++;
    if (row < bottom) layout.push({ index: -1, row, column, width, height: bottom - row });
    column += width;
  }
  return layout;
}
