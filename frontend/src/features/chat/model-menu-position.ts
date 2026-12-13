/** A bounded width estimate; actual long names still wrap instead of clipping. */
export function modelMenuWidth(labels: string[]): number {
  let width = 224;
  for (const label of labels) {
    const units = Array.from(label).reduce((sum, char) => sum + (char.codePointAt(0)! > 0x7f ? 2 : 1), 0);
    width = Math.max(width, 56 + units * 7.5);
    if (width >= 320) return 320;
  }
  return Math.ceil(width);
}

/** Popover geometry in layout-viewport CSS pixels, constrained to the visual viewport. */
export function placeModelMenu(
  anchor: { left: number; right: number; top: number; bottom: number },
  viewport: { left: number; top: number; width: number; height: number; layoutHeight: number },
  preferredWidth = 320,
  nano = false,
) {
  const margin = 8;
  const gap = 6;
  const compact = viewport.width <= 600;
  const minX = viewport.left + margin;
  const maxX = viewport.left + viewport.width - margin;
  const minY = viewport.top + margin;
  const maxY = viewport.top + viewport.height - margin;
  const contentWidth = nano ? Math.max(192, Math.min(216, preferredWidth)) : compact ? Math.max(216, Math.min(248, preferredWidth - 8)) : Math.min(320, preferredWidth);
  const width = Math.max(0, Math.min(contentWidth, maxX - minX));
  const left = Math.max(minX, Math.min(anchor.right - width, maxX - width));
  const belowTop = Math.max(minY, anchor.bottom + gap);
  const aboveBottom = Math.min(maxY, anchor.top - gap);
  const below = Math.max(0, maxY - belowTop);
  const above = Math.max(0, aboveBottom - minY);
  const limit = compact ? 280 : 360;
  // A short visual viewport (e.g. an open mobile keyboard) may have no useful
  // space on either side. Keep the dialog reachable rather than overflow it.
  if (Math.max(below, above) < 112) {
    return { left, width, top: minY, maxHeight: Math.max(0, Math.min(limit, maxY - minY)) };
  }
  if (below >= Math.min(limit, 280) || below >= above) {
    return { left, width, top: belowTop, maxHeight: Math.min(limit, below) };
  }
  return { left, width, bottom: viewport.layoutHeight - aboveBottom, maxHeight: Math.min(limit, above) };
}
