import type { LabelOcrResult, OcrBlock, OcrFrame } from '../../modules/label-scanner/src/LabelScanner.types';

export type { LabelOcrResult, OcrBlock, OcrFrame };

/**
 * Dynamic 1-zone = 1-colonia configuration entry.
 * Supports colonias added at runtime regardless of casing or accents.
 */
export interface DynamicZoneEntry {
  id: string;
  name: string;
  colonia?: string;
  aliases?: string[];
  postalCodes?: string[];
  color: string;
  driverName?: string;
}

/**
 * Privacy-by-Design (Zero PII):
 * Strictly logistics fields only — never includes recipient names,
 * street addresses (Domicilio), or delivery references (Referencia).
 */
export interface ParsedMeliLabel {
  trackingId: string;
  matchedZoneId: string | null;
  matchedColonia: string | null;
  rawColoniaHint: string | null;
  postalCode: string | null;
  stationCode?: string | null;
  /** Short PII-stripped recognized text (~80 chars max) when colonia/CP could not be matched */
  rawSnippet?: string | null;
}

export function splitTrackingIdHighlight(trackingId: string): { prefix: string; last5: string } {
  const clean = trackingId.trim();
  if (clean.length <= 5) {
    return { prefix: '', last5: clean };
  }
  return {
    prefix: clean.slice(0, -5),
    last5: clean.slice(-5),
  };
}
