import type { ColoniaNormalizer } from './coloniaNormalizer';
import { extractShipmentId, parseLabel, type LabelExtraction } from './labelParser';

/** Coordenadas normalizadas 0..1 (origen arriba-izquierda) sobre el frame ya enderezado. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ScannedBarcode extends Box {
  value: string;
  format: string;
}

export interface ScannedLine extends Box {
  text: string;
}

export interface FrameScan {
  width: number;
  height: number;
  barcodes: ScannedBarcode[];
  lines: ScannedLine[];
  ms?: number;
}

export type FrameEvaluation =
  | { kind: 'empty' }
  | { kind: 'ambiguous'; ids: string[] }
  | { kind: 'barcode-only'; packageId: string }
  | { kind: 'label'; packageId: string; extraction: LabelExtraction };

// Radio de búsqueda de texto alrededor del código, en múltiplos de su lado mayor.
// En la etiqueta MELI 10x15 la línea "Colonia:" queda a ~1.5 anchos de código de barras.
export const PROXIMITY_FACTOR = 2.0;
const MIN_ANCHOR_FRACTION = 0.2;

function toPixels(b: Box, width: number, height: number) {
  return { cx: (b.x + b.w / 2) * width, cy: (b.y + b.h / 2) * height, w: b.w * width, h: b.h * height };
}

function unionBox(boxes: Box[]): Box {
  const x1 = Math.min(...boxes.map(b => b.x));
  const y1 = Math.min(...boxes.map(b => b.y));
  const x2 = Math.max(...boxes.map(b => b.x + b.w));
  const y2 = Math.max(...boxes.map(b => b.y + b.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/**
 * Regla de atomicidad: el ID y la colonia deben salir del MISMO frame y de la MISMA etiqueta.
 * - Más de un ID de envío distinto en cámara => ambiguo, no se registra nada.
 * - Solo se considera texto cercano al código (evita tomar la colonia de un paquete vecino).
 */
export function evaluateFrame(scan: FrameScan, normalizer: ColoniaNormalizer): FrameEvaluation {
  const anchors = new Map<string, ScannedBarcode[]>();
  for (const b of scan.barcodes ?? []) {
    const id = extractShipmentId(b.value);
    if (!id) continue;
    const list = anchors.get(id) ?? [];
    list.push(b);
    anchors.set(id, list);
  }
  if (anchors.size === 0) return { kind: 'empty' };
  if (anchors.size > 1) return { kind: 'ambiguous', ids: Array.from(anchors.keys()) };

  const [packageId, codes] = anchors.entries().next().value as [string, ScannedBarcode[]];
  const width = scan.width || 1;
  const height = scan.height || 1;
  const anchor = toPixels(unionBox(codes), width, height);
  const anchorSize = Math.max(anchor.w, anchor.h, MIN_ANCHOR_FRACTION * Math.min(width, height));
  const radius = PROXIMITY_FACTOR * anchorSize;

  const nearLines = (scan.lines ?? [])
    .filter(l => {
      const p = toPixels(l, width, height);
      return Math.hypot(p.cx - anchor.cx, p.cy - anchor.cy) <= radius;
    })
    .map(l => l.text);

  const extraction = parseLabel(packageId, nearLines, normalizer);
  if (!extraction.rawColonia && !extraction.colonia) return { kind: 'barcode-only', packageId };
  return { kind: 'label', packageId, extraction };
}

export function readingKey(ev: Extract<FrameEvaluation, { kind: 'label' }>): string {
  return `${ev.packageId}|${ev.extraction.colonia?.colonia ?? ev.extraction.rawColonia ?? ''}`;
}

/** Exige el mismo par código+colonia en N frames analizados seguidos antes de registrar. */
export class ConfirmationTracker {
  private key: string | null = null;
  private hits = 0;

  readonly required: number;

  constructor(required = 2) {
    this.required = required;
  }

  push(key: string): number {
    if (key === this.key) this.hits++;
    else {
      this.key = key;
      this.hits = 1;
    }
    return this.hits;
  }

  /** Un frame con solo el código del mismo paquete no suma ni reinicia (el OCR falla frames sueltos). */
  keepIfSamePackage(packageId: string): void {
    if (this.key && !this.key.startsWith(`${packageId}|`)) this.reset();
  }

  reset(): void {
    this.key = null;
    this.hits = 0;
  }
}
