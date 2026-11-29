import { useCallback, useEffect, useState } from "react";

export type Fit = { cols: number; rows: number; width: number; height: number };

// Pick the column count that makes `count` equal tiles of the given aspect ratio
// as large as possible inside a width × height box, with `gap` pixels between tiles.
export function bestFit(count: number, width: number, height: number, aspect = 16 / 9, gap = 8): Fit {
  if (count < 1 || width <= 0 || height <= 0) return { cols: 1, rows: Math.max(count, 1), width: 0, height: 0 };
  let best: Fit = { cols: 1, rows: count, width: 0, height: 0 };
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const w = Math.min((width - gap * (cols - 1)) / cols, ((height - gap * (rows - 1)) / rows) * aspect);
    if (w > best.width + 0.5) best = { cols, rows, width: w, height: w / aspect };
  }
  // Round down so rounding never pushes a tile onto an extra row.
  return { ...best, width: Math.max(0, Math.floor(best.width)), height: Math.max(0, Math.floor(best.height)) };
}

// Measure an element and keep the best fit for `count` tiles current as it resizes.
export function useBestFit(count: number, aspect = 16 / 9, gap = 8) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const ref = useCallback((el: HTMLElement | null) => setNode(el), []);
  useEffect(() => {
    if (!node) return;
    const measure = () => setSize(s => (s.width === node.clientWidth && s.height === node.clientHeight ? s : { width: node.clientWidth, height: node.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [ref, bestFit(count, size.width, size.height, aspect, gap)] as const;
}
