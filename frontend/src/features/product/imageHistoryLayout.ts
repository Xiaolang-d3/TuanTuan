const BORDER = 2;

export type HistoryTile = { index: number; x: number; y: number; width: number; height: number };

function rowImageHeight(ratios: number[], width: number, gap: number) {
  const imageWidth = width - (ratios.length - 1) * gap - ratios.length * BORDER;
  return imageWidth / ratios.reduce((sum, ratio) => sum + ratio, 0);
}

/** 按容器宽度、图片比例及卡片样式计算紧凑布局。 */
export function layoutImageHistory(imageRatios: number[], width: number, { gap = 8, captionHeight = 36 } = {}) {
  const cardChrome = BORDER + captionHeight;
  const ratios = imageRatios.map(ratio => Number.isFinite(ratio) && ratio > 0
    ? Math.min(3, Math.max(0.4, ratio))
    : 4 / 3);
  const tiles: HistoryTile[] = [];
  const target = Math.min(210, width * 0.38);
  const rowLimit = width < 340 ? 1 : width < 560 ? 2 : width < 850 ? 3 : 5;
  let y = 0;

  function addRow(indices: number[], top: number, rowWidth: number, maxHeight = Infinity) {
    const imageHeight = Math.min(maxHeight, rowImageHeight(indices.map(index => ratios[index]), rowWidth, gap));
    const height = imageHeight + cardChrome;
    let x = 0;
    for (const index of indices) {
      const tileWidth = imageHeight * ratios[index] + BORDER;
      tiles.push({ index, x, y: top, width: tileWidth, height });
      x += tileWidth + gap;
    }
    return height;
  }

  for (let start = 0; start < ratios.length;) {
    const indices = ratios.slice(start, start + 5).map((_, offset) => start + offset);
    const portrait = indices.find(index => ratios[index] <= 0.8);
    const landscape = indices.filter(index => ratios[index] >= 1);
    if (width >= 640 && portrait !== undefined && landscape.length === 4) {
      const first = landscape.slice(0, 2);
      const second = landscape.slice(2);
      // Solve for the left column width so both rows and the portrait share an outer height.
      const heightPerPixel = 1 / (ratios[first[0]] + ratios[first[1]])
        + 1 / (ratios[second[0]] + ratios[second[1]]);
      const portraitRatio = ratios[portrait];
      const leftWidth = (width - gap - BORDER
        - portraitRatio * (cardChrome + gap - heightPerPixel * (gap + 2 * BORDER)))
        / (1 + portraitRatio * heightPerPixel);
      const firstHeight = addRow(first, y, leftWidth);
      const secondTop = y + firstHeight + gap;
      const totalHeight = firstHeight + gap + rowImageHeight(second.map(index => ratios[index]), leftWidth, gap) + cardChrome;
      tiles.push({ index: portrait, x: leftWidth + gap, y, width: width - leftWidth - gap, height: totalHeight });
      addRow(second, secondTop, leftWidth);
      y += totalHeight + gap;
      start += 5;
      continue;
    }

    let row = indices.slice(0, 1);
    let best = Infinity;
    for (let count = 1; count <= Math.min(rowLimit, indices.length); count++) {
      const height = rowImageHeight(ratios.slice(start, start + count), width, gap);
      const leavesOne = ratios.length - start - count === 1 && rowLimit > 1;
      const score = Math.abs(Math.log(height / target)) + (leavesOne ? 0.35 : 0);
      if (score < best) {
        best = score;
        row = indices.slice(0, count);
      }
    }
    y += addRow(row, y, width, rowLimit === 1 ? Infinity : target * 1.75) + gap;
    start += row.length;
  }

  return { tiles, height: Math.max(0, y - gap) };
}
