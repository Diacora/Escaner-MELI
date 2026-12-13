import { cleanColonia } from '../../utils/coloniaNormalizer';
import { isSyntheticNoId } from './trackingIdExtractor';
import type { ParsedMeliLabel } from './types';

export const HIGH_CONTRAST_ZONE_PALETTE = [
  '#16A34A', // Green
  '#2563EB', // Blue
  '#EA580C', // Orange
  '#9333EA', // Purple
  '#0891B2', // Cyan
  '#DB2777', // Pink
  '#CA8A04', // Amber
  '#DC2626', // Red
  '#0D9488', // Teal
  '#4F46E5', // Indigo
  '#65A30D', // Lime
  '#C026D3', // Fuchsia
] as const;

export const UNASSIGNED_DRIVER_LABEL = 'Sin asignar';

const ZONE_LABEL_PREFIX_RE = /^zona\s*\d+\s*[·\-:|]\s*/i;
const PLACEHOLDER_DRIVER_RE = /^repartidor\s+\d+$/i;

export interface ZoneEntryLike {
  id: string;
  name: string;
  colorHex: string;
  driverName?: string;
  assignedDriver?: string | null;
  colonias: string[];
  postalCodes?: string[];
}

export class DuplicateColoniaError extends Error {
  readonly existingZoneId: string;

  constructor(existingZoneId: string) {
    super('Esta colonia ya existe en la sesión');
    this.name = 'DuplicateColoniaError';
    this.existingZoneId = existingZoneId;
  }
}

export function normalizeDynamicColoniaKey(value: string): string {
  return cleanColonia(value);
}

export function stripZoneLabelPrefix(name: string): string {
  const stripped = name.replace(ZONE_LABEL_PREFIX_RE, '').trim();
  return stripped || name.trim();
}

export function formatDisplayColoniaName(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, ' ');
}

export function findDuplicateColoniaZone(
  candidateName: string,
  existingZones: Record<string, Pick<ZoneEntryLike, 'id' | 'name' | 'colonias'>>
): string | null {
  const targetKey = normalizeDynamicColoniaKey(candidateName);
  if (!targetKey) return null;

  for (const zone of Object.values(existingZones)) {
    const nameKey = normalizeDynamicColoniaKey(stripZoneLabelPrefix(zone.name));
    if (nameKey && nameKey === targetKey) {
      return zone.id;
    }
    for (const col of zone.colonias ?? []) {
      if (normalizeDynamicColoniaKey(col) === targetKey) {
        return zone.id;
      }
    }
  }

  return null;
}

export function pickNextZoneColor(
  existingZones: Record<string, Pick<ZoneEntryLike, 'colorHex'>>
): string {
  const used = new Set(
    Object.values(existingZones)
      .map((z) => (z.colorHex || '').toUpperCase())
      .filter(Boolean)
  );

  for (const color of HIGH_CONTRAST_ZONE_PALETTE) {
    if (!used.has(color.toUpperCase())) {
      return color;
    }
  }

  const count = Object.keys(existingZones).length;
  return HIGH_CONTRAST_ZONE_PALETTE[count % HIGH_CONTRAST_ZONE_PALETTE.length];
}

export function buildZoneIdFromColonia(
  normalizedKey: string,
  existingZones: Record<string, unknown>
): string {
  const slug = normalizedKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);

  const base = `zona_${slug || 'colonia'}`;
  if (!(base in existingZones)) return base;

  let suffix = 2;
  while (`${base}_${suffix}` in existingZones) {
    suffix += 1;
  }
  return `${base}_${suffix}`;
}

export function getNextZoneNumber(
  existingZones: Record<string, Pick<ZoneEntryLike, 'name' | 'id'>>
): number {
  let maxNum = 0;
  for (const zone of Object.values(existingZones)) {
    const m = zone.name.match(/\d+/) ?? zone.id.match(/\d+/);
    if (m) {
      const n = Number.parseInt(m[0], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return maxNum + 1;
}

export interface CreateDynamicZoneInput {
  name: string;
  postalCode?: string | null;
  colorHex?: string;
  existingZones: Record<string, ZoneEntryLike>;
}

export function buildNewDynamicZone({
  name,
  postalCode = null,
  colorHex,
  existingZones,
}: CreateDynamicZoneInput): ZoneEntryLike {
  const displayName = formatDisplayColoniaName(name);
  const normalizedKey = normalizeDynamicColoniaKey(displayName);
  if (!normalizedKey || normalizedKey.length < 2) {
    throw new Error('Ingresa un nombre de colonia válido.');
  }

  const cleanCp = postalCode?.trim() || null;
  if (cleanCp && !/^(?:0[1-9]\d{3}|[1-9]\d{4})$/.test(cleanCp)) {
    throw new Error('El Código Postal debe ser un CP válido de 5 dígitos (01000–99999).');
  }

  const duplicateZoneId = findDuplicateColoniaZone(displayName, existingZones);
  if (duplicateZoneId) {
    throw new DuplicateColoniaError(duplicateZoneId);
  }

  const zoneNumber = getNextZoneNumber(existingZones);
  const id = buildZoneIdFromColonia(normalizedKey, existingZones);
  const chosenColor = colorHex?.trim() || pickNextZoneColor(existingZones);

  const colonias = Array.from(new Set([normalizedKey, displayName]));

  return {
    id,
    name: `Zona ${zoneNumber} · ${displayName}`,
    colorHex: chosenColor,
    driverName: '',
    assignedDriver: null,
    colonias,
    postalCodes: cleanCp ? [cleanCp] : [],
  };
}

export function getAssignedDriver(
  zone?: { assignedDriver?: string | null; driverName?: string | null } | null
): string | null {
  if (!zone) return null;
  if (zone.assignedDriver !== undefined) {
    const clean = zone.assignedDriver?.trim() || '';
    return clean && clean.toLowerCase() !== UNASSIGNED_DRIVER_LABEL.toLowerCase() ? clean : null;
  }
  const legacy = zone.driverName?.trim() || '';
  if (!legacy || legacy.toLowerCase() === UNASSIGNED_DRIVER_LABEL.toLowerCase()) return null;
  return legacy;
}

export function formatDriverLabel(driver?: string | null): string {
  const clean = driver?.trim();
  return clean ? clean : UNASSIGNED_DRIVER_LABEL;
}

export function stripPlaceholderDrivers<T extends ZoneEntryLike>(
  zones: Record<string, T>
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [key, zone] of Object.entries(zones)) {
    const rawDriver = getAssignedDriver(zone);
    const isPlaceholder = rawDriver ? PLACEHOLDER_DRIVER_RE.test(rawDriver) : false;
    const cleanDriver = isPlaceholder ? null : rawDriver;
    next[key] = {
      ...zone,
      assignedDriver: cleanDriver ?? null,
      driverName: cleanDriver ?? '',
      postalCodes: Array.isArray(zone.postalCodes) ? zone.postalCodes : [],
    };
  }
  return next;
}

export function collectSessionDrivers(
  zones: Record<string, { assignedDriver?: string | null; driverName?: string | null }>
): string[] {
  const seen = new Map<string, string>();
  for (const zone of Object.values(zones)) {
    const driver = getAssignedDriver(zone);
    if (!driver) continue;
    const key = driver.toLowerCase();
    if (!seen.has(key)) seen.set(key, driver);
  }
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively strips `undefined` properties from plain objects and arrays
 * while preserving class instances (Firestore FieldValue sentinels, Timestamp, Date).
 */
export function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }

  if (isPlainObject(value)) {
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        cleaned[k] = stripUndefinedDeep(v);
      }
    }
    return cleaned as T;
  }

  return value;
}

export function buildParticipantKey(rawName: string): string {
  const slug = rawName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return slug || 'operador';
}

const UNRESOLVED_QUEUE_STORAGE_PREFIX = '@escanermeli/unresolved_queue_v1::';

export function getUnresolvedQueueStorageKey(sessionId: string): string {
  return `${UNRESOLVED_QUEUE_STORAGE_PREFIX}${sessionId.trim()}`;
}

/**
 * Validates and deduplicates persisted local "Sin zona" queue entries,
 * preserving strictly zero-PII logistics fields only.
 */
export function sanitizeUnresolvedQueue(raw: unknown): ParsedMeliLabel[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ParsedMeliLabel[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<ParsedMeliLabel>;
    const trackingId = typeof candidate.trackingId === 'string' ? candidate.trackingId.trim() : '';
    if (!trackingId || isSyntheticNoId(trackingId) || seen.has(trackingId)) continue;
    seen.add(trackingId);

    out.push({
      trackingId,
      matchedZoneId: null,
      matchedColonia: null,
      rawColoniaHint:
        typeof candidate.rawColoniaHint === 'string' && candidate.rawColoniaHint.trim()
          ? candidate.rawColoniaHint.trim()
          : null,
      postalCode:
        typeof candidate.postalCode === 'string' && candidate.postalCode.trim()
          ? candidate.postalCode.trim()
          : null,
      stationCode:
        typeof candidate.stationCode === 'string' && candidate.stationCode.trim()
          ? candidate.stationCode.trim()
          : null,
      rawSnippet:
        typeof candidate.rawSnippet === 'string' && candidate.rawSnippet.trim()
          ? candidate.rawSnippet.trim()
          : null,
    });
  }

  return out;
}
