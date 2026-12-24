/** Decode and colour the compact grid datasets of solution-case/3. */

import type { StoryDataset, StoryMetric } from '../../lib/casePackage.ts';

export interface GridInfo {
  width: number;
  height: number;
  values: Float32Array;
  xStart: number;
  xStep: number;
  yStart: number;
  yStep: number;
  xName: string;
  yName: string;
  yAscending: boolean;
  xAscending: boolean;
  nodata: number | null;
  rawNoData: number | null;
}

function dtypeReader(dtype: string | undefined, littleEndian: boolean) {
  const view = (buffer: ArrayBuffer, offset: number) => {
    const dv = new DataView(buffer);
    switch ((dtype ?? 'int16').toLowerCase()) {
      case 'uint8': return dv.getUint8(offset);
      case 'int8': return dv.getInt8(offset);
      case 'uint16': return dv.getUint16(offset, littleEndian);
      case 'int16': return dv.getInt16(offset, littleEndian);
      case 'uint32': return dv.getUint32(offset, littleEndian);
      case 'int32': return dv.getInt32(offset, littleEndian);
      case 'float32': return dv.getFloat32(offset, littleEndian);
      case 'float64': return dv.getFloat64(offset, littleEndian);
      default: return dv.getInt16(offset, littleEndian);
    }
  };
  const bytes: Record<string, number> = { uint8: 1, int8: 1, uint16: 2, int16: 2, uint32: 4, int32: 4, float32: 4, float64: 8 };
  const key = (dtype ?? 'int16').toLowerCase();
  return { read: view, size: bytes[key] ?? 2 };
}

export function decodeGrid(buffer: ArrayBuffer, dataset: StoryDataset): GridInfo | null {
  const width = dataset.x?.n;
  const height = dataset.y?.n;
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) return null;
  const encoding = dataset.encoding ?? {};
  const little = encoding.byte_order !== 'big';
  const { read, size } = dtypeReader(encoding.dtype, little);
  const count = width * height;
  if (buffer.byteLength < count * size) return null;
  const rawNoData = encoding.nodata === undefined || encoding.nodata === null ? null : Number(encoding.nodata);
  const scale = typeof encoding.scale === 'number' ? encoding.scale : 1;
  const offset = typeof encoding.offset === 'number' ? encoding.offset : 0;
  const values = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const raw = read(buffer, i * size);
    values[i] = rawNoData !== null && raw === rawNoData ? Number.NaN : raw * scale + offset;
  }
  const xStep = dataset.x?.step ?? 1;
  const yStep = dataset.y?.step ?? 1;
  return {
    width,
    height,
    values,
    xStart: dataset.x?.start ?? 0,
    xStep,
    yStart: dataset.y?.start ?? 0,
    yStep,
    xName: dataset.x?.name ?? 'lon',
    yName: dataset.y?.name ?? 'lat',
    xAscending: xStep >= 0,
    yAscending: yStep >= 0,
    nodata: rawNoData === null ? null : rawNoData * scale + offset,
    rawNoData,
  };
}

/** A CSS colour as [r,g,b,a], parsed by the browser so named colours and `transparent` work. */
function parseColour(value: string): [number, number, number, number] {
  const fallback: [number, number, number, number] = [0, 0, 0, 0];
  const text = (value ?? '').trim().toLowerCase();
  if (!text || text === 'transparent' || text === 'none') return fallback;
  if (/^#[0-9a-f]{3}$/.test(text)) {
    return [parseInt(text[1] + text[1], 16), parseInt(text[2] + text[2], 16), parseInt(text[3] + text[3], 16), 255];
  }
  if (/^#[0-9a-f]{6}$/.test(text)) {
    return [parseInt(text.slice(1, 3), 16), parseInt(text.slice(3, 5), 16), parseInt(text.slice(5, 7), 16), 255];
  }
  if (/^#[0-9a-f]{8}$/.test(text)) {
    return [parseInt(text.slice(1, 3), 16), parseInt(text.slice(3, 5), 16), parseInt(text.slice(5, 7), 16), parseInt(text.slice(7, 9), 16)];
  }
  if (typeof document === 'undefined') return fallback;
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d');
  if (!ctx) return fallback;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = '#000';
  ctx.fillStyle = value;
  ctx.fillRect(0, 0, 1, 1);
  const px = ctx.getImageData(0, 0, 1, 1).data;
  return [px[0], px[1], px[2], px[3]];
}

function lerpColour(stops: [number, number, number, number][], t: number): [number, number, number, number] {
  if (stops.length === 0) return [0, 0, 0, 0];
  if (stops.length === 1) return stops[0];
  const pos = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.floor(pos);
  const j = Math.min(stops.length - 1, i + 1);
  const f = pos - i;
  const a = stops[i], b = stops[j];
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
    Math.round(a[3] + (b[3] - a[3]) * f),
  ];
}

/** Resolve a metric's grid style; numeric breaks may name a selector with `$`. */
export function gridStyle(metric: StoryMetric | undefined, selectors: Record<string, string | number>) {
  const grid = metric?.grid;
  if (!grid) return null;
  const stops = grid.ramp?.stops ?? grid.ramp?.colors ?? ['#000000'];
  const classes = grid.classes;
  const breaks = (classes?.breaks ?? []).map((breakValue) => {
    if (typeof breakValue === 'number') return breakValue;
    if (typeof breakValue === 'string' && breakValue.startsWith('$')) {
      const value = selectors[breakValue.slice(1)];
      return typeof value === 'number' ? value : Number(value);
    }
    return Number(breakValue);
  }).filter((value) => Number.isFinite(value));
  const palette = classes ? (classes.colours ?? classes.colors ?? stops) : stops;
  return {
    min: typeof grid.min === 'number' ? grid.min : -1,
    max: typeof grid.max === 'number' ? grid.max : 1,
    palette,
    breaks,
    classes: classes
      ? {
        breaks,
        colours: (classes.colours ?? classes.colors ?? stops).map((colour: string) => parseColour(colour)),
      }
      : null,
  };
}

/** Turn a decoded grid into a PNG data URL, with north at the top of the image. */
export function gridDataUrl(grid: GridInfo, metric: StoryMetric | undefined, selectors: Record<string, string | number>): { url: string; coords: number[][] } | null {
  const style = gridStyle(metric, selectors);
  if (!style) return null;
  const palette = style.palette.map((colour: string) => parseColour(colour));
  const canvas = document.createElement('canvas');
  canvas.width = grid.width;
  canvas.height = grid.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const image = ctx.createImageData(grid.width, grid.height);
  const data = image.data;
  const { min, max, breaks, classes } = style;
  const range = max - min || 1;
  for (let row = 0; row < grid.height; row += 1) {
    // Data rows follow the grid's own y direction; images always run north to
    // south. Convert that here rather than guessing from layer metadata.
    const sourceRow = grid.yAscending ? grid.height - 1 - row : row;
    for (let col = 0; col < grid.width; col += 1) {
      const sourceCol = grid.xAscending ? col : grid.width - 1 - col;
      const value = grid.values[sourceRow * grid.width + sourceCol];
      if (!Number.isFinite(value)) {
        data[(row * grid.width + col) * 4 + 3] = 0;
        continue;
      }
      let colour: [number, number, number, number];
      if (classes) {
        let index = 0;
        for (const threshold of breaks) if (value >= threshold) index += 1;
        colour = classes.colours[Math.min(index, classes.colours.length - 1)] ?? [0, 0, 0, 0];
      } else {
        colour = lerpColour(palette, (value - min) / range);
      }
      const at = (row * grid.width + col) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = colour[3];
    }
  }
  ctx.putImageData(image, 0, 0);
  const x0 = Math.min(grid.xStart, grid.xStart + grid.xStep * (grid.width - 1));
  const x1 = Math.max(grid.xStart, grid.xStart + grid.xStep * (grid.width - 1));
  const y0 = Math.min(grid.yStart, grid.yStart + grid.yStep * (grid.height - 1));
  const y1 = Math.max(grid.yStart, grid.yStart + grid.yStep * (grid.height - 1));
  // Half a cell of padding makes the image cover pixel edges rather than centres.
  const xPad = Math.abs(grid.xStep) / 2;
  const yPad = Math.abs(grid.yStep) / 2;
  const west = x0 - xPad, east = x1 + xPad, south = y0 - yPad, north = y1 + yPad;
  return {
    url: canvas.toDataURL('image/png'),
    // MapLibre image source corners: top-left, top-right, bottom-right, bottom-left.
    coords: [[west, north], [east, north], [east, south], [west, south]],
  };
}
