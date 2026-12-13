import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { db } from '../../firebaseConfig';
import {
  isSyntheticNoId,
  normalizeManualTrackingCode,
} from '../scanner/trackingIdExtractor';
export { normalizeManualTrackingCode };
import type { DynamicZoneEntry } from '../scanner/types';
import {
  DuplicateColoniaError,
  UNASSIGNED_DRIVER_LABEL,
  buildNewDynamicZone,
  buildParticipantKey,
  formatDriverLabel,
  getAssignedDriver,
  stripPlaceholderDrivers,
  stripUndefinedDeep,
} from '../scanner/zoneCatalogUtils';

export {
  DuplicateColoniaError,
  UNASSIGNED_DRIVER_LABEL,
  buildParticipantKey,
  formatDriverLabel,
  getAssignedDriver,
  stripUndefinedDeep,
};

export type PackageStatus = 'scanned' | 'picked_up' | 'returned' | 'needs_review';
export type SessionStatus = 'open' | 'locked' | 'closed';
export type ParticipantRole = 'leader' | 'operator';

export interface SessionParticipant {
  id: string;
  name: string;
  role: ParticipantRole;
  joinedAt: string;
}

export type ParticipantsMap = Record<string, SessionParticipant>;

export interface ZoneConfig {
  id: string;
  name: string;
  colorHex: string;
  driverName: string;
  assignedDriver?: string | null;
  colonias: string[];
  postalCodes?: string[];
}

export type ZonesMap = Record<string, ZoneConfig>;

export interface ResolvedZone {
  zoneId: string;
  zoneName: string;
  colorHex: string;
  driverName: string;
}

export interface TransferLogEntry {
  fromZoneId: string;
  toZoneId: string;
  fromDriver: string;
  toDriver: string;
  by: string;
  at: string;
}

export interface SessionCounts {
  total: number;
  returned: number;
  needsReview: number;
  byZone: Record<string, number>;
  byOperator?: Record<string, number>;
}

export interface SessionDoc {
  id: string;
  status: SessionStatus;
  expectedCount: number | null;
  createdAt?: Timestamp | null;
  createdBy: string;
  updatedAt?: Timestamp | null;
  closedAt?: Timestamp | null;
  counts: SessionCounts;
  zones?: ZonesMap;
  participants?: ParticipantsMap;
}

export interface PackageDoc {
  code: string;
  colonia: string;
  cp: string | null;
  rawColoniaHint?: string | null;
  zoneId: string;
  assignedTo: string;
  status: PackageStatus;
  scannedBy: string;
  scannedAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
  returnedAt?: Timestamp | null;
  transferLog: TransferLogEntry[];
  reconciledFrom?: string;
}

export interface LiveFeedPackage extends PackageDoc {
  id: string;
}

export interface RegisterPackageInput {
  sessionId: string;
  code: string;
  colonia: string;
  scannedBy: string;
  cp?: string | null;
  rawColoniaHint?: string | null;
  zoneId?: string;
  assignedTo?: string;
  status?: PackageStatus;
}

export class DuplicatePackageError extends Error {
  readonly code: string;
  readonly existingScannedBy: string;

  constructor(code: string, existingScannedBy: string) {
    super(`¡Error!\nPaquete ya registrado por ${existingScannedBy}`);
    this.name = 'DuplicatePackageError';
    this.code = code;
    this.existingScannedBy = existingScannedBy;
  }
}

export class SessionClosedError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`La sesión ${sessionId} no está abierta.`);
    this.name = 'SessionClosedError';
    this.sessionId = sessionId;
  }
}

export class PackageNotFoundError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message || `Paquete #${code} no encontrado en esta sesión.`);
    this.name = 'PackageNotFoundError';
    this.code = code;
  }
}

export class AlreadyReturnedError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Paquete #${code} ya fue devuelto.`);
    this.name = 'AlreadyReturnedError';
    this.code = code;
  }
}

export interface TransferPackageInput {
  sessionId: string;
  code: string;
  targetZoneId: string;
  targetDriver: string;
  by: string;
}

export interface TransferPackageResult {
  alreadyInZone: boolean;
  fromZoneId: string;
  toZoneId: string;
  fromDriver: string;
  toDriver: string;
}

export interface MarkPackageReturnedInput {
  sessionId: string;
  code: string;
}

export interface MarkPackageReturnedResult {
  code: string;
  colonia: string;
  zoneId: string;
}

export interface ResolveNeedsReviewInput {
  sessionId: string;
  code: string;
  colonia: string;
  cp?: string | null;
  zoneId: string;
  assignedTo: string;
  resolvedBy?: string;
}

export interface ResolveNeedsReviewResult {
  alreadyResolved: boolean;
}

export interface ReconcileNoIdPackageInput {
  sessionId: string;
  noIdCode: string;
  newCode: string;
}

export interface ReconcileNoIdPackageResult {
  oldCode: string;
  newCode: string;
}

function getTimestampMs(
  ts?: Timestamp | { toDate?: () => Date; toMillis?: () => number } | null
): number {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.toDate === 'function') return ts.toDate().getTime();
  return 0;
}

function normalizeParticipantsMap(raw: unknown): ParticipantsMap | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: ParticipantsMap = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue;
    const p = val as Partial<SessionParticipant>;
    const cleanName = typeof p.name === 'string' ? p.name.trim() : '';
    if (!cleanName) continue;
    const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : key;
    out[key] = {
      id,
      name: cleanName,
      role: p.role === 'leader' ? 'leader' : 'operator',
      joinedAt: typeof p.joinedAt === 'string' ? p.joinedAt : '',
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeSessionDoc(id: string, raw: Partial<SessionDoc> | undefined): SessionDoc {
  const counts = raw?.counts;
  const participants = normalizeParticipantsMap(raw?.participants);
  return {
    id: raw?.id || id,
    status: raw?.status || 'open',
    expectedCount: typeof raw?.expectedCount === 'number' ? raw.expectedCount : null,
    createdAt: raw?.createdAt ?? null,
    createdBy: raw?.createdBy || '',
    updatedAt: raw?.updatedAt ?? null,
    closedAt: raw?.closedAt ?? null,
    counts: {
      total: typeof counts?.total === 'number' ? counts.total : 0,
      returned: typeof counts?.returned === 'number' ? counts.returned : 0,
      needsReview: typeof counts?.needsReview === 'number' ? counts.needsReview : 0,
      byZone: counts?.byZone && typeof counts.byZone === 'object' ? counts.byZone : {},
      byOperator:
        counts?.byOperator && typeof counts.byOperator === 'object' ? counts.byOperator : {},
    },
    ...(isValidZonesMap(raw?.zones) ? { zones: normalizeZonesMap(raw.zones) } : {}),
    ...(participants ? { participants } : {}),
  };
}

export interface SessionPackagesSnapshot {
  codesByCode: Map<string, string>;
  countsByOperator: Record<string, number>;
  fromCache: boolean;
}

export const ZONES_STORAGE_KEY = '@escanermeli/agency_zones';
export const SESSION_ZONES_STORAGE_PREFIX = '@escanermeli/session_zones:';
export const UNASSIGNED_ZONE_ID = 'unassigned';
export const UNASSIGNED_ZONE_FALLBACK: ResolvedZone = {
  zoneId: UNASSIGNED_ZONE_ID,
  zoneName: 'Sin Zona',
  colorHex: '#64748B',
  driverName: UNASSIGNED_DRIVER_LABEL,
};

export const DEFAULT_ZONES: ZonesMap = {
  zona_ventura: {
    id: 'zona_ventura',
    name: 'Zona 1 · Ventura',
    colorHex: '#16A34A',
    driverName: '',
    assignedDriver: null,
    colonias: ['VENTURA'],
    postalCodes: ['88715'],
  },
  zona_loma_real: {
    id: 'zona_loma_real',
    name: 'Zona 2 · Loma Real',
    colorHex: '#2563EB',
    driverName: '',
    assignedDriver: null,
    colonias: ['LOMA REAL'],
    postalCodes: ['88715'],
  },
  zona_loma_bonita: {
    id: 'zona_loma_bonita',
    name: 'Zona 3 · Loma Bonita',
    colorHex: '#EA580C',
    driverName: '',
    assignedDriver: null,
    colonias: ['LOMA BONITA'],
    postalCodes: ['88715'],
  },
  zona_san_valentin: {
    id: 'zona_san_valentin',
    name: 'Zona 4 · San Valentín',
    colorHex: '#9333EA',
    driverName: '',
    assignedDriver: null,
    colonias: ['SAN VALENTIN'],
    postalCodes: ['88733'],
  },
  zona_los_fresnos: {
    id: 'zona_los_fresnos',
    name: 'Zona 5 · Los Fresnos',
    colorHex: '#0891B2',
    driverName: '',
    assignedDriver: null,
    colonias: ['LOS FRESNOS RESIDENCIAL', 'LOS FRESNOS'],
    postalCodes: ['88715'],
  },
  zona_las_haciendas: {
    id: 'zona_las_haciendas',
    name: 'Zona 6 · Las Haciendas',
    colorHex: '#DB2777',
    driverName: '',
    assignedDriver: null,
    colonias: ['LAS HACIENDAS'],
    postalCodes: ['88614'],
  },
};

function normalizeColoniaKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

function isValidZonesMap(value: unknown): value is ZonesMap {
  if (!value || typeof value !== 'object') return false;
  const entries = Object.values(value as Record<string, unknown>);
  if (entries.length === 0) return false;
  return entries.every(
    (z) =>
      !!z &&
      typeof z === 'object' &&
      typeof (z as ZoneConfig).id === 'string' &&
      typeof (z as ZoneConfig).name === 'string' &&
      typeof (z as ZoneConfig).colorHex === 'string' &&
      ((z as ZoneConfig).driverName === undefined || typeof (z as ZoneConfig).driverName === 'string') &&
      Array.isArray((z as ZoneConfig).colonias)
  );
}

function normalizeZonesMap(raw: ZonesMap): ZonesMap {
  const out: ZonesMap = {};
  for (const [key, zone] of Object.entries(raw)) {
    const driver = getAssignedDriver(zone);
    const postalCodes = Array.isArray(zone.postalCodes)
      ? zone.postalCodes.filter((cp): cp is string => typeof cp === 'string' && cp.trim().length > 0)
      : [];
    const colonias = Array.isArray(zone.colonias)
      ? zone.colonias.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : [];
    out[key] = {
      id: zone.id,
      name: zone.name,
      colorHex: zone.colorHex,
      assignedDriver: driver ?? null,
      driverName: driver ?? '',
      colonias,
      postalCodes,
    };
  }
  return out;
}

export interface ColoniaCatalogEntry {
  cp: string;
  nombre_oficial: string;
  aliases?: string[];
}

export type ZoneLookupIndex = Map<string, ResolvedZone>;

export function buildZoneLookupIndex(
  zones: ZonesMap,
  catalog: readonly ColoniaCatalogEntry[] = []
): ZoneLookupIndex {
  const index: ZoneLookupIndex = new Map();

  for (const zone of Object.values(zones)) {
    const resolved: ResolvedZone = {
      zoneId: zone.id,
      zoneName: zone.name,
      colorHex: zone.colorHex,
      driverName: formatDriverLabel(getAssignedDriver(zone)),
    };
    for (const colonia of zone.colonias) {
      const key = normalizeColoniaKey(colonia);
      if (key) index.set(key, resolved);
    }
  }

  // Index catalog aliases to their official colonia's zone for 0 ms O(1) lookup
  for (const entry of catalog) {
    const officialKey = normalizeColoniaKey(entry.nombre_oficial);
    const resolved = index.get(officialKey);
    if (!resolved || !entry.aliases) continue;
    for (const alias of entry.aliases) {
      const aliasKey = normalizeColoniaKey(alias);
      if (aliasKey && !index.has(aliasKey)) {
        index.set(aliasKey, resolved);
      }
    }
  }

  return index;
}

export function lookupZoneFast(colonia: string, index: ZoneLookupIndex): ResolvedZone {
  const key = normalizeColoniaKey(colonia);
  if (!key) return UNASSIGNED_ZONE_FALLBACK;
  return index.get(key) ?? UNASSIGNED_ZONE_FALLBACK;
}

export function getZoneById(zoneId: string, zones: ZonesMap): ResolvedZone {
  const zone = zones[zoneId];
  if (!zone) return UNASSIGNED_ZONE_FALLBACK;
  return {
    zoneId: zone.id,
    zoneName: zone.name,
    colorHex: zone.colorHex,
    driverName: formatDriverLabel(getAssignedDriver(zone)),
  };
}

function extractZoneOrderNumber(name: string, id: string): number | null {
  const nameMatch = name.match(/\d+/);
  if (nameMatch) return Number.parseInt(nameMatch[0], 10);
  const idMatch = id.match(/\d+/);
  if (idMatch) return Number.parseInt(idMatch[0], 10);
  return null;
}

export function compareZones<T extends { id: string; name: string }>(a: T, b: T): number {
  const aUnassigned = a.id === UNASSIGNED_ZONE_ID;
  const bUnassigned = b.id === UNASSIGNED_ZONE_ID;
  if (aUnassigned !== bUnassigned) return aUnassigned ? 1 : -1;

  const numA = extractZoneOrderNumber(a.name, a.id);
  const numB = extractZoneOrderNumber(b.name, b.id);
  if (numA !== null && numB !== null && numA !== numB) return numA - numB;
  if (numA !== null && numB === null) return -1;
  if (numA === null && numB !== null) return 1;

  const nameCmp = a.name.localeCompare(b.name, 'es', { numeric: true, sensitivity: 'base' });
  if (nameCmp !== 0) return nameCmp;
  return a.id.localeCompare(b.id, 'es', { numeric: true });
}

export function sortZones(zones: ZonesMap): ZoneConfig[] {
  return Object.values(zones).sort(compareZones);
}

/**
 * Converts agency_config/zones + optional catalog metadata into numerically sorted
 * DynamicZoneEntry[] (1 zone = 1 colonia) for parseMeliLabel and UnresolvedPackageModal.
 */
export function zonesToDynamicEntries(
  zones: ZonesMap,
  catalog: readonly ColoniaCatalogEntry[] = []
): DynamicZoneEntry[] {
  const catalogByOfficial = new Map<string, ColoniaCatalogEntry>();
  for (const entry of catalog) {
    catalogByOfficial.set(normalizeColoniaKey(entry.nombre_oficial), entry);
  }

  return sortZones(zones).map((zone) => {
    const primaryColonia = zone.colonias[0] || zone.name;
    const aliasSet = new Set<string>(zone.colonias);
    const cpSet = new Set<string>(zone.postalCodes ?? []);

    for (const colName of zone.colonias) {
      const cat = catalogByOfficial.get(normalizeColoniaKey(colName));
      if (!cat) continue;
      if (cat.cp) cpSet.add(cat.cp);
      for (const alias of cat.aliases ?? []) {
        aliasSet.add(alias);
      }
    }

    return {
      id: zone.id,
      name: zone.name,
      colonia: primaryColonia,
      aliases: Array.from(aliasSet),
      postalCodes: Array.from(cpSet),
      color: zone.colorHex,
      driverName: formatDriverLabel(getAssignedDriver(zone)),
    };
  });
}

export function resolveZoneForColonia(colonia: string, zones: ZonesMap): ResolvedZone {
  const target = normalizeColoniaKey(colonia);
  if (!target) return UNASSIGNED_ZONE_FALLBACK;

  for (const zone of Object.values(zones)) {
    if (zone.colonias.some((c) => normalizeColoniaKey(c) === target)) {
      return {
        zoneId: zone.id,
        zoneName: zone.name,
        colorHex: zone.colorHex,
        driverName: formatDriverLabel(getAssignedDriver(zone)),
      };
    }
  }
  return UNASSIGNED_ZONE_FALLBACK;
}

export async function getCachedZones(): Promise<ZonesMap> {
  try {
    const raw = await AsyncStorage.getItem(ZONES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (isValidZonesMap(parsed)) return stripPlaceholderDrivers(normalizeZonesMap(parsed));
    }
  } catch {
    // Ignore storage read errors and fall back to defaults
  }
  return DEFAULT_ZONES;
}

async function cacheZones(zones: ZonesMap): Promise<void> {
  try {
    await AsyncStorage.setItem(ZONES_STORAGE_KEY, JSON.stringify(zones));
  } catch {
    // Non-blocking local cache write
  }
}

export async function getCachedSessionZones(sessionId: string): Promise<ZonesMap | null> {
  const cleanId = sessionId.trim();
  if (!cleanId) return null;
  try {
    const raw = await AsyncStorage.getItem(`${SESSION_ZONES_STORAGE_PREFIX}${cleanId}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (isValidZonesMap(parsed)) return normalizeZonesMap(parsed);
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

export async function cacheSessionZones(sessionId: string, zones: ZonesMap): Promise<void> {
  const cleanId = sessionId.trim();
  if (!cleanId) return;
  try {
    await AsyncStorage.setItem(
      `${SESSION_ZONES_STORAGE_PREFIX}${cleanId}`,
      JSON.stringify(zones)
    );
  } catch {
    // Non-blocking local cache write
  }
}

export async function loadAgencyZones(): Promise<ZonesMap> {
  const zonesRef = doc(db, 'agency_config', 'zones');
  try {
    const snap = await getDoc(zonesRef);
    if (snap.exists()) {
      const remoteZones = snap.data()?.zones;
      if (isValidZonesMap(remoteZones)) {
        const cleanZones = stripPlaceholderDrivers(normalizeZonesMap(remoteZones));
        await cacheZones(cleanZones);
        return cleanZones;
      }
    } else {
      // Seed default Reynosa zones if the config doc does not exist yet
      setDoc(zonesRef, stripUndefinedDeep({ zones: DEFAULT_ZONES }), { merge: true }).catch(() => {});
      await cacheZones(DEFAULT_ZONES);
      return DEFAULT_ZONES;
    }
  } catch {
    // Offline or transient Firestore error: serve cached/default zones
  }
  return getCachedZones();
}

export function subscribeSessionZones(
  sessionId: string,
  onUpdate: (zones: ZonesMap) => void,
  onError?: (error: unknown) => void
): Unsubscribe {
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) return () => {};

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  return onSnapshot(
    sessionRef,
    (docSnap) => {
      if (!docSnap.exists()) return;
      const remoteZones = (docSnap.data() as Partial<SessionDoc> | undefined)?.zones;
      if (isValidZonesMap(remoteZones)) {
        const normalized = normalizeZonesMap(remoteZones);
        void cacheSessionZones(cleanSessionId, normalized);
        onUpdate(normalized);
      }
    },
    (error) => {
      if (onError) onError(error);
    }
  );
}

export interface AddSessionColoniaInput {
  sessionId: string;
  isLeader: boolean;
  name: string;
  postalCode?: string | null;
  colorHex?: string;
  fallbackZones?: ZonesMap;
}

export async function addSessionColonia({
  sessionId,
  isLeader,
  name,
  postalCode = null,
  colorHex,
  fallbackZones = DEFAULT_ZONES,
}: AddSessionColoniaInput): Promise<{ zone: ZoneConfig; zones: ZonesMap }> {
  if (!isLeader) {
    throw new Error('Solo el líder puede agregar colonias.');
  }
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) {
    throw new Error('Sesión inválida.');
  }

  const sessionRef = doc(db, 'sessions', cleanSessionId);

  const result = await runTransaction(db, async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    const existingRaw = sessionSnap.exists()
      ? (sessionSnap.data() as Partial<SessionDoc>)?.zones
      : undefined;

    const currentZones: ZonesMap = isValidZonesMap(existingRaw)
      ? normalizeZonesMap(existingRaw)
      : stripPlaceholderDrivers(normalizeZonesMap(fallbackZones));

    const created = buildNewDynamicZone({
      name,
      postalCode,
      colorHex,
      existingZones: currentZones,
    });

    const newZone: ZoneConfig = {
      id: created.id,
      name: created.name,
      colorHex: created.colorHex,
      driverName: '',
      assignedDriver: null,
      colonias: created.colonias,
      postalCodes: created.postalCodes ?? [],
    };

    const nextZones: ZonesMap = {
      ...currentZones,
      [newZone.id]: newZone,
    };

    transaction.set(
      sessionRef,
      stripUndefinedDeep({
        zones: nextZones,
        updatedAt: serverTimestamp(),
      }),
      { merge: true }
    );

    return { zone: newZone, zones: nextZones };
  });

  await cacheSessionZones(cleanSessionId, result.zones);
  return result;
}

export interface AssignZoneDriverInput {
  sessionId: string;
  isLeader: boolean;
  zoneId: string;
  driverName: string | null;
  fallbackZones?: ZonesMap;
}

export async function assignZoneDriver({
  sessionId,
  isLeader,
  zoneId,
  driverName,
  fallbackZones = DEFAULT_ZONES,
}: AssignZoneDriverInput): Promise<ZonesMap> {
  if (!isLeader) {
    throw new Error('Solo el líder puede asignar repartidores.');
  }
  const cleanSessionId = sessionId.trim();
  const cleanZoneId = zoneId.trim();
  if (!cleanSessionId || !cleanZoneId) {
    throw new Error('Sesión o zona inválida.');
  }

  const cleanDriver = driverName?.trim() || null;
  const sessionRef = doc(db, 'sessions', cleanSessionId);

  const nextZones = await runTransaction(db, async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    const existingRaw = sessionSnap.exists()
      ? (sessionSnap.data() as Partial<SessionDoc>)?.zones
      : undefined;

    const currentZones: ZonesMap = isValidZonesMap(existingRaw)
      ? normalizeZonesMap(existingRaw)
      : stripPlaceholderDrivers(normalizeZonesMap(fallbackZones));

    const target = currentZones[cleanZoneId];
    if (!target) {
      throw new Error('La colonia seleccionada no existe en esta sesión.');
    }

    const updatedTarget: ZoneConfig = {
      id: target.id,
      name: target.name,
      colorHex: target.colorHex,
      colonias: target.colonias ?? [],
      postalCodes: target.postalCodes ?? [],
      assignedDriver: cleanDriver,
      driverName: cleanDriver ?? '',
    };

    const updatedZones: ZonesMap = {
      ...currentZones,
      [cleanZoneId]: updatedTarget,
    };

    transaction.set(
      sessionRef,
      stripUndefinedDeep({
        zones: {
          [cleanZoneId]: updatedTarget,
        },
        updatedAt: serverTimestamp(),
      }),
      { merge: true }
    );

    return updatedZones;
  });

  await cacheSessionZones(cleanSessionId, nextZones);
  return nextZones;
}

export async function createSession(
  sessionId: string,
  createdBy: string,
  expectedCount: number | null = null,
  initialZones: ZonesMap = DEFAULT_ZONES
): Promise<void> {
  const cleanSessionId = sessionId.trim();
  const cleanCreator = createdBy.trim();
  if (!cleanSessionId || !cleanCreator) return;

  const cleanInitialZones = stripPlaceholderDrivers(normalizeZonesMap(initialZones));
  const leaderKey = buildParticipantKey(cleanCreator);
  const leaderParticipant: SessionParticipant = {
    id: leaderKey,
    name: cleanCreator,
    role: 'leader',
    joinedAt: new Date().toISOString(),
  };

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  await runTransaction(db, async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    if (sessionSnap.exists()) {
      const existingParticipants = normalizeParticipantsMap(
        (sessionSnap.data() as Partial<SessionDoc>)?.participants
      );
      const existingLeader = existingParticipants?.[leaderKey];
      transaction.set(
        sessionRef,
        stripUndefinedDeep({
          status: 'open',
          updatedAt: serverTimestamp(),
          ...(expectedCount !== null ? { expectedCount } : {}),
          participants: {
            [leaderKey]: existingLeader
              ? { ...existingLeader, name: cleanCreator, role: 'leader' as const }
              : leaderParticipant,
          },
        }),
        { merge: true }
      );
      return;
    }

    transaction.set(
      sessionRef,
      stripUndefinedDeep({
        id: cleanSessionId,
        status: 'open',
        expectedCount,
        createdAt: serverTimestamp(),
        createdBy: cleanCreator,
        updatedAt: serverTimestamp(),
        zones: cleanInitialZones,
        participants: {
          [leaderKey]: leaderParticipant,
        },
        counts: {
          total: 0,
          returned: 0,
          needsReview: 0,
          byZone: {},
          byOperator: {},
        },
      })
    );
  });

  await cacheSessionZones(cleanSessionId, cleanInitialZones);
}

export async function joinSession(
  sessionId: string,
  participantName: string,
  role: ParticipantRole = 'operator'
): Promise<void> {
  const cleanSessionId = sessionId.trim();
  const cleanName = participantName.trim();
  if (!cleanSessionId || !cleanName) return;

  const memberKey = buildParticipantKey(cleanName);
  const sessionRef = doc(db, 'sessions', cleanSessionId);

  await runTransaction(db, async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    if (!sessionSnap.exists()) {
      return;
    }
    const data = sessionSnap.data() as Partial<SessionDoc>;
    const existingMap = normalizeParticipantsMap(data.participants);
    const existing = existingMap?.[memberKey];
    const effectiveRole: ParticipantRole =
      existing?.role === 'leader' || role === 'leader' ? 'leader' : 'operator';

    const entry: SessionParticipant = {
      id: memberKey,
      name: cleanName,
      role: effectiveRole,
      joinedAt: existing?.joinedAt || new Date().toISOString(),
    };

    transaction.set(
      sessionRef,
      stripUndefinedDeep({
        participants: {
          [memberKey]: entry,
        },
        updatedAt: serverTimestamp(),
      }),
      { merge: true }
    );
  });
}

export async function updateSessionStatus(
  sessionId: string,
  status: SessionStatus,
  operatorName?: string
): Promise<void> {
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) return;

  if (status === 'open' && operatorName) {
    await createSession(cleanSessionId, operatorName);
    return;
  }

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  await setDoc(
    sessionRef,
    stripUndefinedDeep({
      id: cleanSessionId,
      status,
      updatedAt: serverTimestamp(),
      ...(status === 'closed' ? { closedAt: serverTimestamp() } : {}),
    }),
    { merge: true }
  );
}

export async function registerPackage({
  sessionId,
  code,
  colonia,
  scannedBy,
  cp = null,
  rawColoniaHint = null,
  zoneId = UNASSIGNED_ZONE_ID,
  assignedTo = UNASSIGNED_ZONE_FALLBACK.driverName,
  status = 'scanned',
}: RegisterPackageInput): Promise<void> {
  const cleanSessionId = sessionId.trim();
  const cleanOperator = scannedBy.trim();
  const cleanCode = code.trim();
  const resolvedZoneId = zoneId.trim() || UNASSIGNED_ZONE_ID;
  const resolvedAssignedTo = assignedTo.trim() || UNASSIGNED_ZONE_FALLBACK.driverName;

  if (!cleanSessionId || !cleanOperator || !cleanCode) {
    throw new Error('Sesión u operador inválido. Vuelve a iniciar sesión.');
  }

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  const packageRef = doc(db, 'sessions', cleanSessionId, 'packages', cleanCode);

  await runTransaction(db, async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    const pkgSnap = await transaction.get(packageRef);

    if (pkgSnap.exists()) {
      const existingData = pkgSnap.data() as Partial<PackageDoc>;
      const existingBy = existingData.scannedBy || 'otro operador';
      throw new DuplicatePackageError(cleanCode, existingBy);
    }

    if (sessionSnap.exists()) {
      const sessionData = sessionSnap.data() as Partial<SessionDoc>;
      if (sessionData.status && sessionData.status !== 'open') {
        throw new SessionClosedError(cleanSessionId);
      }
    }

    const operatorKey = buildParticipantKey(cleanOperator);

    transaction.set(
      packageRef,
      stripUndefinedDeep({
        code: cleanCode,
        colonia,
        cp: cp ?? null,
        ...(rawColoniaHint ? { rawColoniaHint } : {}),
        zoneId: resolvedZoneId,
        assignedTo: resolvedAssignedTo,
        status,
        scannedBy: cleanOperator,
        scannedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        transferLog: [],
      })
    );

    if (sessionSnap.exists()) {
      const existingData = sessionSnap.data() as Partial<SessionDoc>;
      const existingParticipants = normalizeParticipantsMap(existingData.participants);
      const existingMember = existingParticipants?.[operatorKey];

      transaction.set(
        sessionRef,
        stripUndefinedDeep({
          updatedAt: serverTimestamp(),
          ...(!existingMember
            ? {
                participants: {
                  [operatorKey]: {
                    id: operatorKey,
                    name: cleanOperator,
                    role: existingData.createdBy === cleanOperator ? 'leader' : 'operator',
                    joinedAt: new Date().toISOString(),
                  },
                },
              }
            : {}),
          counts: {
            total: increment(1),
            ...(status === 'needs_review' ? { needsReview: increment(1) } : {}),
            byZone: {
              [resolvedZoneId]: increment(1),
            },
            byOperator: {
              [operatorKey]: increment(1),
            },
          },
        }),
        { merge: true }
      );
    } else {
      // Fallback if session doc wasn't created before the first package write
      transaction.set(
        sessionRef,
        stripUndefinedDeep({
          id: cleanSessionId,
          status: 'open',
          expectedCount: null,
          createdAt: serverTimestamp(),
          createdBy: cleanOperator,
          updatedAt: serverTimestamp(),
          participants: {
            [operatorKey]: {
              id: operatorKey,
              name: cleanOperator,
              role: 'leader',
              joinedAt: new Date().toISOString(),
            },
          },
          counts: {
            total: 1,
            returned: 0,
            needsReview: status === 'needs_review' ? 1 : 0,
            byZone: {
              [resolvedZoneId]: 1,
            },
            byOperator: {
              [operatorKey]: 1,
            },
          },
        })
      );
    }
  });
}

export async function transferPackage({
  sessionId,
  code,
  targetZoneId,
  targetDriver,
  by,
}: TransferPackageInput): Promise<TransferPackageResult> {
  const cleanSessionId = sessionId.trim();
  const cleanCode = code.trim();
  const cleanTargetZoneId = targetZoneId.trim();
  const cleanTargetDriver = targetDriver.trim() || UNASSIGNED_ZONE_FALLBACK.driverName;
  const cleanBy = by.trim();

  if (!cleanSessionId || !cleanCode || !cleanTargetZoneId || !cleanBy) {
    throw new Error('Datos inválidos para transferir el paquete.');
  }

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  const packageRef = doc(db, 'sessions', cleanSessionId, 'packages', cleanCode);

  return runTransaction(db, async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    const pkgSnap = await transaction.get(packageRef);

    if (!pkgSnap.exists()) {
      throw new PackageNotFoundError(cleanCode, 'Paquete no está en esta sesión');
    }

    const pkgData = pkgSnap.data() as Partial<PackageDoc>;
    const fromZoneId = pkgData.zoneId || UNASSIGNED_ZONE_ID;
    const fromDriver = pkgData.assignedTo || UNASSIGNED_ZONE_FALLBACK.driverName;

    if (fromZoneId === cleanTargetZoneId) {
      return {
        alreadyInZone: true,
        fromZoneId,
        toZoneId: cleanTargetZoneId,
        fromDriver,
        toDriver: cleanTargetDriver,
      };
    }

    const logEntry: TransferLogEntry = {
      fromZoneId,
      toZoneId: cleanTargetZoneId,
      fromDriver,
      toDriver: cleanTargetDriver,
      by: cleanBy,
      at: new Date().toISOString(),
    };

    transaction.update(
      packageRef,
      stripUndefinedDeep({
        zoneId: cleanTargetZoneId,
        assignedTo: cleanTargetDriver,
        transferLog: arrayUnion(logEntry),
        updatedAt: serverTimestamp(),
      })
    );

    if (sessionSnap.exists()) {
      transaction.set(
        sessionRef,
        stripUndefinedDeep({
          updatedAt: serverTimestamp(),
          counts: {
            byZone: {
              [fromZoneId]: increment(-1),
              [cleanTargetZoneId]: increment(1),
            },
          },
        }),
        { merge: true }
      );
    }

    return {
      alreadyInZone: false,
      fromZoneId,
      toZoneId: cleanTargetZoneId,
      fromDriver,
      toDriver: cleanTargetDriver,
    };
  });
}

export async function markPackageReturned({
  sessionId,
  code,
}: MarkPackageReturnedInput): Promise<MarkPackageReturnedResult> {
  const cleanSessionId = sessionId.trim();
  const cleanCode = code.trim();

  if (!cleanSessionId || !cleanCode) {
    throw new Error('Sesión o código de paquete inválido.');
  }

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  const packageRef = doc(db, 'sessions', cleanSessionId, 'packages', cleanCode);

  return runTransaction(db, async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    const pkgSnap = await transaction.get(packageRef);

    if (!pkgSnap.exists()) {
      throw new PackageNotFoundError(cleanCode, 'No está en el manifiesto de hoy');
    }

    const pkgData = pkgSnap.data() as Partial<PackageDoc>;
    if (pkgData.status === 'returned') {
      throw new AlreadyReturnedError(cleanCode);
    }

    transaction.update(
      packageRef,
      stripUndefinedDeep({
        status: 'returned',
        returnedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
    );

    if (sessionSnap.exists()) {
      transaction.set(
        sessionRef,
        stripUndefinedDeep({
          updatedAt: serverTimestamp(),
          counts: {
            returned: increment(1),
          },
        }),
        { merge: true }
      );
    }

    return {
      code: cleanCode,
      colonia: pkgData.colonia || '',
      zoneId: pkgData.zoneId || UNASSIGNED_ZONE_ID,
    };
  });
}

export function subscribeSessionPackages(
  sessionId: string,
  onUpdate: (snapshot: SessionPackagesSnapshot) => void,
  onError?: (error: unknown) => void
): Unsubscribe {
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) return () => {};

  const packagesCol = collection(db, 'sessions', cleanSessionId, 'packages');
  return onSnapshot(
    packagesCol,
    (snapshot) => {
      const codesByCode = new Map<string, string>();
      const countsByOperator: Record<string, number> = {};
      for (const docSnap of snapshot.docs) {
        const data = docSnap.data() as Partial<PackageDoc>;
        const who = (data.scannedBy || '').trim() || 'otro operador';
        codesByCode.set(docSnap.id, who);
        const opKey = buildParticipantKey(who);
        countsByOperator[opKey] = (countsByOperator[opKey] || 0) + 1;
      }
      onUpdate({
        codesByCode,
        countsByOperator,
        fromCache: snapshot.metadata.fromCache,
      });
    },
    (error) => {
      if (onError) onError(error);
    }
  );
}

export function subscribeSessionLiveFeed(
  sessionId: string,
  onUpdate: (items: LiveFeedPackage[]) => void,
  onError?: (error: unknown) => void
): Unsubscribe {
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) return () => {};

  const q = query(
    collection(db, 'sessions', cleanSessionId, 'packages'),
    orderBy('scannedAt', 'desc'),
    limit(5)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const feedData = snapshot.docs.map((docSnap) => ({
        id: docSnap.id,
        ...(docSnap.data() as PackageDoc),
      }));
      onUpdate(feedData);
    },
    (error) => {
      if (onError) onError(error);
    }
  );
}

export function subscribeSessionSummary(
  sessionId: string,
  onUpdate: (session: SessionDoc | null) => void,
  onError?: (error: unknown) => void
): Unsubscribe {
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) return () => {};

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  return onSnapshot(
    sessionRef,
    (docSnap) => {
      if (!docSnap.exists()) {
        onUpdate(null);
        return;
      }
      onUpdate(normalizeSessionDoc(docSnap.id, docSnap.data() as Partial<SessionDoc>));
    },
    (error) => {
      if (onError) onError(error);
    }
  );
}

export async function updateSessionExpectedCount(
  sessionId: string,
  expectedCount: number | null
): Promise<void> {
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) return;

  const sanitized =
    expectedCount === null || !Number.isFinite(expectedCount)
      ? null
      : Math.max(0, Math.floor(expectedCount));

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  await updateDoc(
    sessionRef,
    stripUndefinedDeep({
      expectedCount: sanitized,
      updatedAt: serverTimestamp(),
    })
  );
}

// Single where() filter only (no Firestore orderBy) to avoid composite index requirement
export function subscribeNeedsReviewPackages(
  sessionId: string,
  onUpdate: (items: LiveFeedPackage[]) => void,
  onError?: (error: unknown) => void
): Unsubscribe {
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) return () => {};

  const q = query(
    collection(db, 'sessions', cleanSessionId, 'packages'),
    where('status', '==', 'needs_review')
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs
        .map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as PackageDoc),
        }))
        .sort((a, b) => getTimestampMs(b.scannedAt) - getTimestampMs(a.scannedAt));
      onUpdate(items);
    },
    (error) => {
      if (onError) onError(error);
    }
  );
}

export async function resolveNeedsReviewPackage({
  sessionId,
  code,
  colonia,
  cp = null,
  zoneId,
  assignedTo,
}: ResolveNeedsReviewInput): Promise<ResolveNeedsReviewResult> {
  const cleanSessionId = sessionId.trim();
  const cleanCode = code.trim();
  const cleanColonia = colonia.trim();
  const nextZoneId = zoneId.trim() || UNASSIGNED_ZONE_ID;
  const nextAssignedTo = assignedTo.trim() || UNASSIGNED_ZONE_FALLBACK.driverName;

  if (!cleanSessionId || !cleanCode || !cleanColonia) {
    throw new Error('Datos inválidos para resolver el paquete.');
  }

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  const packageRef = doc(db, 'sessions', cleanSessionId, 'packages', cleanCode);

  return runTransaction(db, async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    const pkgSnap = await transaction.get(packageRef);

    if (!pkgSnap.exists()) {
      throw new PackageNotFoundError(cleanCode, 'Paquete no encontrado en esta sesión.');
    }

    const pkgData = pkgSnap.data() as Partial<PackageDoc>;
    if (pkgData.status !== 'needs_review') {
      return { alreadyResolved: true };
    }

    const oldZoneId = pkgData.zoneId || UNASSIGNED_ZONE_ID;

    // Only write fields allowed by isNeedsReviewResolution() in firestore.rules
    transaction.update(
      packageRef,
      stripUndefinedDeep({
        colonia: cleanColonia,
        cp: cp !== undefined ? cp : (pkgData.cp ?? null),
        zoneId: nextZoneId,
        assignedTo: nextAssignedTo,
        status: 'scanned',
        updatedAt: serverTimestamp(),
      })
    );

    if (sessionSnap.exists()) {
      const countsUpdate: Record<string, unknown> = {
        needsReview: increment(-1),
      };
      if (oldZoneId !== nextZoneId) {
        countsUpdate.byZone = {
          [oldZoneId]: increment(-1),
          [nextZoneId]: increment(1),
        };
      }
      transaction.set(
        sessionRef,
        stripUndefinedDeep({
          updatedAt: serverTimestamp(),
          counts: countsUpdate,
        }),
        { merge: true }
      );
    }

    return { alreadyResolved: false };
  });
}

export async function reconcileNoIdPackage({
  sessionId,
  noIdCode,
  newCode,
}: ReconcileNoIdPackageInput): Promise<ReconcileNoIdPackageResult> {
  const cleanSessionId = sessionId.trim();
  const cleanOldCode = noIdCode.trim();
  const cleanNewCode = normalizeManualTrackingCode(newCode);

  if (!cleanSessionId || !isSyntheticNoId(cleanOldCode)) {
    throw new Error('Solo se pueden vincular registros Sin ID (NOID-*).');
  }
  if (!cleanNewCode) {
    throw new Error('Ingresa una guía válida (6–32 caracteres alfanuméricos, sin espacios).');
  }

  const sessionRef = doc(db, 'sessions', cleanSessionId);
  const oldRef = doc(db, 'sessions', cleanSessionId, 'packages', cleanOldCode);
  const newRef = doc(db, 'sessions', cleanSessionId, 'packages', cleanNewCode);

  return runTransaction(db, async (transaction) => {
    const [sessionSnap, oldSnap, newSnap] = await Promise.all([
      transaction.get(sessionRef),
      transaction.get(oldRef),
      transaction.get(newRef),
    ]);

    if (!oldSnap.exists()) {
      throw new PackageNotFoundError(cleanOldCode, 'El registro Sin ID ya no existe en esta sesión.');
    }

    const oldData = oldSnap.data() as Partial<PackageDoc>;
    if (oldData.status === 'returned') {
      throw new AlreadyReturnedError(cleanOldCode);
    }

    if (newSnap.exists()) {
      const existingData = newSnap.data() as Partial<PackageDoc>;
      const existingBy = existingData.scannedBy || 'otro operador';
      throw new DuplicatePackageError(cleanNewCode, existingBy);
    }

    // Atomically create the real tracking-ID doc and remove the synthetic NOID-* doc
    // without modifying session aggregate counts (zero double-counting).
    transaction.set(
      newRef,
      stripUndefinedDeep({
        code: cleanNewCode,
        colonia: oldData.colonia || 'SIN COLONIA',
        cp: oldData.cp ?? null,
        ...(oldData.rawColoniaHint ? { rawColoniaHint: oldData.rawColoniaHint } : {}),
        zoneId: oldData.zoneId || UNASSIGNED_ZONE_ID,
        assignedTo: oldData.assignedTo || UNASSIGNED_ZONE_FALLBACK.driverName,
        status: oldData.status || 'scanned',
        scannedBy: oldData.scannedBy || 'Operador',
        scannedAt: oldData.scannedAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
        transferLog: Array.isArray(oldData.transferLog) ? oldData.transferLog : [],
        reconciledFrom: cleanOldCode,
      })
    );

    transaction.delete(oldRef);

    if (sessionSnap.exists()) {
      transaction.set(
        sessionRef,
        stripUndefinedDeep({
          updatedAt: serverTimestamp(),
        }),
        { merge: true }
      );
    }

    return {
      oldCode: cleanOldCode,
      newCode: cleanNewCode,
    };
  });
}

export async function fetchRecentSessions(limitCount = 30): Promise<SessionDoc[]> {
  const q = query(
    collection(db, 'sessions'),
    orderBy('createdAt', 'desc'),
    limit(limitCount)
  );
  const snapshot = await getDocs(q);
  return snapshot.docs.map((docSnap) =>
    normalizeSessionDoc(docSnap.id, docSnap.data() as Partial<SessionDoc>)
  );
}

export async function fetchSessionPackages(sessionId: string): Promise<LiveFeedPackage[]> {
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) return [];

  const snapshot = await getDocs(collection(db, 'sessions', cleanSessionId, 'packages'));
  return snapshot.docs
    .map((docSnap) => ({
      id: docSnap.id,
      ...(docSnap.data() as PackageDoc),
    }))
    .sort((a, b) => getTimestampMs(b.scannedAt) - getTimestampMs(a.scannedAt));
}
