import {
  ColoniaNormalizer,
  basicNormalize,
  cleanColonia,
  type CatalogEntry,
} from '../../utils/coloniaNormalizer';
import { extractTrackingIdFromOcrLines } from './trackingIdExtractor';
import type { DynamicZoneEntry, LabelOcrResult, ParsedMeliLabel } from './types';

interface PositionedLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  centerY: number;
  bottomY: number;
}

const MAX_ANCHOR_Y_RATIO = 0.78;
const ENVIO_ANCHOR_RE = /\bENV[IÍ1]O\b/i;

// Sender / origin regions and common fulfillment hubs (always ignored)
const SENDER_START_RE = /\b(?:REMITENTE|ORIGEN|DE\s*:)\b/i;
const SENDER_END_RE = /\b(?:DESTINATARIO|DOMICILIO|DIRECCI[OÓ]N|COLONIA|C\s*\.?\s*P\b|VENTA|ENV[IÍ1]O)\b/i;
const SENDER_NOISE_RE =
  /\b(REMITENTE|ORIGEN|CUAUTITL[AÁ]N|IZCALLI|MX[\s-]*MEX|54769|TULTITL[AÁ]N|TEPOTZOTL[AÁ]N|PARQUE\s+INDUSTRIAL|SAN\s+MART[IÍ]N\s+OBISPO)\b/i;

// PII sections that must never be returned or used as colonia hints
const REFERENCE_LINE_RE = /^\s*(?:REFERENCIA|REF\.?)\b/i;
const PII_LINE_RE =
  /^\s*(?:DESTINATARIO|NOMBRE|RECIBE|TEL[EÉ]?FONO?|CEL\.?|CELULAR|DOMICILIO|DIRECCI[OÓ]N|CALLE|ENTRE\s+CALLES)\b/i;
const DOMICILIO_LINE_RE = /^\s*(?:DOMICILIO|DIRECCI[OÓ]N)\b/i;
const STREET_PATTERN_RE =
  /\b(?:CALLE|AV\.?|AVENIDA|BLVD\.?|BOULEVARD|PRIV\.?|PRIVADA|ANDADOR|CIRCUITO|PROL\.?|PROLONGACI[OÓ]N|NUM\.?|NO\.?)\s+[A-Z0-9ÁÉÍÓÚÜÑ]/i;
const MAX_RAW_SNIPPET_LEN = 80;

// Colonia extraction patterns (tolerant to OCR noise like C0lonia, Colon1a, Colonla)
const COLONIA_EXPLICIT_RE = /(?:^|[\s,;])C[O0]L[O0]N[I1L]A(?![A-Z])\s*[:.;]?\s*(.*)$/i;
const COLONIA_ABBR_RE =
  /(?:^|[\s,;])(?:COL|FRACCIONAMIENTO|FRACC|FRAC|BARRIO)(?=[\s.:]|$)\s*[.:]?\s*:?\s*(.*)$/i;

// Trailing stop markers after colonia name (city-agnostic)
const COLONIA_TRAILING_STOP_RE =
  /\s*(?:[,;]|\bC\s*\.?\s*P\b|\bCP\b|\b[O0]P\s*:|\bC[OÓ]DIGO\s+POSTAL\b|\bMUNICIPIO\b|\bMPIO\b|\bALCALD[IÍ]A\b|\bCIUDAD\b|\bESTADO\b|\bREFERENCIA\b|\bDOMICILIO\b|\b\d{5}\b).*$/i;

// City-agnostic Mexican 5-digit postal code patterns (01000–99999)
const CP_LABELED_RE =
  /(?:^|[^A-Z0-9])(?:C\s*\.?\s*P\s*\.?\s*:?|[O0]\s*\.?\s*P\s*\.?\s*:)\s*([0-9OBSIL]{5})(?![0-9])/i;
const MEXICO_CP_RE = /^(?:0[1-9]\d{3}|[1-9]\d{4})$/;
const MEXICO_CP_STANDALONE_RE = /(?:^|[^0-9])(0[1-9]\d{3}|[1-9]\d{4})(?![0-9])/;
const CP_DIGIT_FIX: Record<string, string> = { O: '0', B: '8', S: '5', I: '1', L: '1' };

// Generic MELI station routing codes (e.g. SRX1, SMX3_NO)
const STATION_CODE_RE = /\b(S[A-Z]{2}\d(?:_[A-Z0-9]{1,4})?)\b/i;

const ZONE_PREFIX_RE = /^zona\s*\d+\s*[·\-:|]\s*/i;

function stripZoneLabelPrefix(name: string): string {
  const stripped = name.replace(ZONE_PREFIX_RE, '').trim();
  return stripped || name.trim();
}

function getZonePrimaryColonia(zone: DynamicZoneEntry): string {
  return zone.colonia?.trim() || stripZoneLabelPrefix(zone.name);
}

function flattenOcrLines(ocr: LabelOcrResult): PositionedLine[] {
  const result: PositionedLine[] = [];
  for (const block of ocr.blocks ?? []) {
    if (!block || typeof block.text !== 'string') continue;
    const rawLines = block.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (rawLines.length === 0) continue;

    const frame = block.frame ?? { x: 0, y: 0, width: 0, height: 0 };
    const lineHeight = rawLines.length > 0 ? frame.height / rawLines.length : frame.height;

    for (let i = 0; i < rawLines.length; i++) {
      const y = frame.y + i * lineHeight;
      const bottomY = y + lineHeight;
      result.push({
        text: rawLines[i],
        x: frame.x,
        y,
        width: frame.width,
        height: lineHeight,
        centerY: y + lineHeight / 2,
        bottomY,
      });
    }
  }

  return result.sort((a, b) => a.y - b.y || a.x - b.x);
}

function extractStationCode(lines: PositionedLine[]): string | null {
  let best: string | null = null;
  for (const line of lines) {
    const match = line.text.match(STATION_CODE_RE);
    if (!match) continue;
    const candidate = match[1].toUpperCase();
    // Prefer suffixed station code (e.g. SRX1_SO) over bare code (SRX1)
    if (!best || (candidate.includes('_') && !best.includes('_'))) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Finds the Y coordinate of an explicit Envío/tracking-ID anchor when visible.
 * Returns null if no anchor is visible — never applies a blind top-crop so full
 * wide-angle frames can read destination Colonia/CP at any vertical position.
 */
function findExplicitAnchorCutoffY(
  lines: PositionedLine[],
  imageHeight: number,
  trackingId: string
): number | null {
  const cleanTracking = trackingId.replace(/\D/g, '');
  let anchorCutoff: number | null = null;

  for (const line of lines) {
    if (imageHeight > 0 && line.y > imageHeight * MAX_ANCHOR_Y_RATIO) continue;

    const isEnvioLine = ENVIO_ANCHOR_RE.test(line.text);
    const hasTracking =
      cleanTracking.length >= 10 && line.text.replace(/\s+/g, '').includes(cleanTracking);

    if (isEnvioLine || hasTracking) {
      const candidateY = line.height > 0 ? line.centerY : line.y + 1;
      if (anchorCutoff === null || candidateY > anchorCutoff) {
        anchorCutoff = candidateY;
      }
    }
  }

  return anchorCutoff;
}

/**
 * Smart sender filter:
 * - If an explicit Envío/tracking anchor exists, drops sender lines positioned above it.
 * - Otherwise inspects the FULL frame (zero hidden crop) while stripping only lines
 *   belonging to a Remitente/Origen block, known sender noise, or Referencia: notes.
 */
function filterDestinationLines(
  allLines: PositionedLine[],
  imageHeight: number,
  trackingId: string
): PositionedLine[] {
  const anchorCutoffY = findExplicitAnchorCutoffY(allLines, imageHeight, trackingId);
  const filtered: PositionedLine[] = [];
  let inReferenceSection = false;
  let inSenderSection = false;

  for (const line of allLines) {
    if (anchorCutoffY !== null && line.y < anchorCutoffY) continue;

    // Reset sender section as soon as an explicit destination marker appears
    if (SENDER_END_RE.test(line.text) && !SENDER_START_RE.test(line.text)) {
      inSenderSection = false;
    }

    if (SENDER_START_RE.test(line.text)) {
      inSenderSection = true;
      continue;
    }

    if (SENDER_NOISE_RE.test(line.text)) {
      continue;
    }

    if (inSenderSection) continue;

    if (REFERENCE_LINE_RE.test(line.text)) {
      inReferenceSection = true;
      continue;
    }

    // Once inside Referencia:, ignore subsequent lines unless a clear CP or Colonia appears
    if (inReferenceSection) {
      if (COLONIA_EXPLICIT_RE.test(line.text) || CP_LABELED_RE.test(line.text)) {
        inReferenceSection = false;
      } else {
        continue;
      }
    }

    filtered.push(line);
  }

  return filtered;
}

function fixCpToken(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[OBSIL]/g, (c) => CP_DIGIT_FIX[c] ?? c);
}

function extractDestinationPostalCode(lines: PositionedLine[]): string | null {
  // 1. Prefer explicit CP: lines; if multiple exist in a wide shot, pick the bottom-most (destination)
  let labeledBest: { cp: string; y: number } | null = null;
  for (const line of lines) {
    const labeled = line.text.match(CP_LABELED_RE);
    if (!labeled) continue;
    const candidate = fixCpToken(labeled[1]);
    if (!MEXICO_CP_RE.test(candidate)) continue;
    if (!labeledBest || line.y >= labeledBest.y) {
      labeledBest = { cp: candidate, y: line.y };
    }
  }
  if (labeledBest) return labeledBest.cp;

  // 2. Standalone 5-digit Mexican CP on safe non-PII, non-street lines (prefer bottom-most)
  let standaloneBest: { cp: string; y: number } | null = null;
  for (const line of lines) {
    if (PII_LINE_RE.test(line.text) || STREET_PATTERN_RE.test(line.text)) continue;
    const standalone = line.text.match(MEXICO_CP_STANDALONE_RE);
    if (!standalone) continue;
    const candidate = standalone[1];
    if (!MEXICO_CP_RE.test(candidate)) continue;
    if (!standaloneBest || line.y >= standaloneBest.y) {
      standaloneBest = { cp: candidate, y: line.y };
    }
  }

  return standaloneBest?.cp ?? null;
}

function sanitizeColoniaHint(raw: string): string | null {
  const trimmed = raw
    .replace(COLONIA_TRAILING_STOP_RE, '')
    .replace(/^[\s:.,\-–]+|[\s:.,\-–]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!trimmed) return null;
  // Require at least 3 alphabetic characters so garbled punctuation/numbers are discarded
  const lettersCount = trimmed.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '').length;
  if (lettersCount < 3 || trimmed.length > 50) return null;
  if (SENDER_NOISE_RE.test(trimmed)) return null;
  if (/^(MEXICO|M[EÉ]XICO|SIN\s+COLONIA)$/i.test(trimmed)) return null;
  return trimmed;
}

function extractRawColoniaHint(lines: PositionedLine[]): string | null {
  let best: { hint: string; priority: number; y: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].text;
    const explicitMatch = text.match(COLONIA_EXPLICIT_RE);
    const abbrMatch = explicitMatch ? null : text.match(COLONIA_ABBR_RE);
    const match = explicitMatch ?? abbrMatch;
    if (!match) continue;

    const priority = explicitMatch ? 2 : 1;
    let candidate = (match[1] ?? '').trim();

    // Handle "Colonia:" alone on a line with the colonia name on the next line
    if (!candidate && i + 1 < lines.length) {
      const nextText = lines[i + 1].text;
      if (
        !PII_LINE_RE.test(nextText) &&
        !REFERENCE_LINE_RE.test(nextText) &&
        !CP_LABELED_RE.test(nextText) &&
        !SENDER_NOISE_RE.test(nextText)
      ) {
        candidate = nextText;
      }
    }

    const sanitized = sanitizeColoniaHint(candidate);
    if (!sanitized) continue;

    // Prefer explicit "Colonia:" over abbreviated "Fracc./Col."; break ties toward bottom-most line (destination)
    if (
      !best ||
      priority > best.priority ||
      (priority === best.priority && lines[i].y >= best.y)
    ) {
      best = { hint: sanitized, priority, y: lines[i].y };
    }
  }

  return best?.hint ?? null;
}

function buildDynamicNormalizer(activeZones: DynamicZoneEntry[]): {
  normalizer: ColoniaNormalizer;
  zoneByOfficialKey: Map<string, { zone: DynamicZoneEntry; displayColonia: string }>;
} {
  const catalog: CatalogEntry[] = [];
  const zoneByOfficialKey = new Map<string, { zone: DynamicZoneEntry; displayColonia: string }>();

  for (const zone of activeZones) {
    const displayColonia = getZonePrimaryColonia(zone);
    const key = cleanColonia(displayColonia);
    if (!key) continue;

    zoneByOfficialKey.set(key, { zone, displayColonia });

    const aliases = Array.from(
      new Set([displayColonia, stripZoneLabelPrefix(zone.name), ...(zone.aliases ?? [])].filter(Boolean))
    );
    const postalCodes = zone.postalCodes?.filter(Boolean) ?? [];

    if (postalCodes.length > 0) {
      for (const cp of postalCodes) {
        catalog.push({
          cp,
          nombre_oficial: key,
          aliases,
        });
      }
    } else {
      catalog.push({
        nombre_oficial: key,
        aliases,
      });
    }
  }

  return {
    normalizer: new ColoniaNormalizer(catalog),
    zoneByOfficialKey,
  };
}

function buildSafeRawSnippet(destinationLines: PositionedLine[]): string | null {
  // If a Domicilio: line exists, skip lines above it (where unprefixed recipient names appear)
  const domicilioIdx = destinationLines.findIndex((l) => DOMICILIO_LINE_RE.test(l.text));
  const startIdx = domicilioIdx >= 0 ? domicilioIdx + 1 : 0;

  const fragments: string[] = [];
  for (let i = startIdx; i < destinationLines.length; i++) {
    const text = destinationLines[i].text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (PII_LINE_RE.test(text) || REFERENCE_LINE_RE.test(text) || SENDER_NOISE_RE.test(text)) {
      continue;
    }
    if (STREET_PATTERN_RE.test(text)) continue;
    if (/\d{7,}/.test(text)) continue;
    if (text.replace(/[^A-Za-z0-9ÁÉÍÓÚÜÑáéíóúüñ]/g, '').length < 2) continue;
    fragments.push(text);
  }

  if (fragments.length === 0) return null;
  const joined = fragments.join(' · ').trim();
  if (!joined) return null;
  if (joined.length <= MAX_RAW_SNIPPET_LEN) return joined;
  return `${joined.slice(0, MAX_RAW_SNIPPET_LEN - 1).trimEnd()}…`;
}

/**
 * Pure, deterministic, city-agnostic parser for Mercado Libre shipping labels.
 * Strips origin/sender noise and PII; matches strictly against leader-configured activeZones.
 */
export function parseMeliLabel(
  ocr: LabelOcrResult,
  activeZones: DynamicZoneEntry[],
  trackingId = ''
): ParsedMeliLabel {
  const inputTrackingId = trackingId.trim();
  const allLines = flattenOcrLines(ocr);

  if (allLines.length === 0) {
    return {
      trackingId: inputTrackingId,
      matchedZoneId: null,
      matchedColonia: null,
      rawColoniaHint: null,
      postalCode: null,
      stationCode: null,
      rawSnippet: null,
    };
  }

  const ocrTrackingId = inputTrackingId
    ? null
    : extractTrackingIdFromOcrLines(allLines.map((l) => l.text));
  const resolvedTrackingId = inputTrackingId || ocrTrackingId || '';

  const stationCode = extractStationCode(allLines);
  const destinationLines = filterDestinationLines(allLines, ocr.imageHeight || 0, resolvedTrackingId);
  const postalCode = extractDestinationPostalCode(destinationLines);
  const rawColoniaHint = extractRawColoniaHint(destinationLines);

  if (activeZones.length === 0) {
    return {
      trackingId: resolvedTrackingId,
      matchedZoneId: null,
      matchedColonia: null,
      rawColoniaHint,
      postalCode,
      stationCode,
      rawSnippet: rawColoniaHint ? null : buildSafeRawSnippet(destinationLines),
    };
  }

  const { normalizer, zoneByOfficialKey } = buildDynamicNormalizer(activeZones);

  // 1. Primary signal: explicit Colonia: extraction matched against dynamic activeZones
  if (rawColoniaHint) {
    const normalized = normalizer.normalize(rawColoniaHint, postalCode);
    if (normalized?.matched) {
      const hit = zoneByOfficialKey.get(cleanColonia(normalized.colonia));
      if (hit) {
        return {
          trackingId: resolvedTrackingId,
          matchedZoneId: hit.zone.id,
          matchedColonia: hit.displayColonia,
          rawColoniaHint,
          postalCode,
          stationCode,
          rawSnippet: null,
        };
      }
    }

    // Explicit colonia was read but does not match any active zone — do NOT force-assign by CP
    return {
      trackingId: resolvedTrackingId,
      matchedZoneId: null,
      matchedColonia: null,
      rawColoniaHint,
      postalCode,
      stationCode,
      rawSnippet: null,
    };
  }

  // 2. Secondary signal (when Colonia: prefix is missing/wrinkled): line match on non-PII lines
  const safeCandidateLines = destinationLines
    .filter(
      (line) =>
        !PII_LINE_RE.test(line.text) &&
        !STREET_PATTERN_RE.test(line.text) &&
        !CP_LABELED_RE.test(line.text)
    )
    .map((line) => line.text)
    .filter((text) => {
      const key = basicNormalize(text);
      return key.length >= 3 && !/^(MEXICO|ENVIO)$/.test(key);
    });

  const lineMatch = normalizer.bestLineMatch(safeCandidateLines, postalCode);
  if (lineMatch?.matched) {
    const hit = zoneByOfficialKey.get(cleanColonia(lineMatch.colonia));
    if (hit) {
      return {
        trackingId: resolvedTrackingId,
        matchedZoneId: hit.zone.id,
        matchedColonia: hit.displayColonia,
        rawColoniaHint: null,
        postalCode,
        stationCode,
        rawSnippet: null,
      };
    }
  }

  // 3. Fallback signal: unique leader-configured postalCode match when Colonia: is unreadable
  if (postalCode) {
    const matchingZones = activeZones.filter((z) => z.postalCodes?.includes(postalCode));
    if (matchingZones.length === 1) {
      const onlyZone = matchingZones[0];
      return {
        trackingId: resolvedTrackingId,
        matchedZoneId: onlyZone.id,
        matchedColonia: getZonePrimaryColonia(onlyZone),
        rawColoniaHint: null,
        postalCode,
        stationCode,
        rawSnippet: null,
      };
    }
  }

  return {
    trackingId: resolvedTrackingId,
    matchedZoneId: null,
    matchedColonia: null,
    rawColoniaHint: null,
    postalCode,
    stationCode,
    rawSnippet: buildSafeRawSnippet(destinationLines),
  };
}
