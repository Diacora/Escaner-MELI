import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Button,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { cleanColonia, type ColoniaNormalizer } from '../../utils/coloniaNormalizer';
import {
  DuplicateColoniaError,
  UNASSIGNED_ZONE_FALLBACK,
  UNASSIGNED_ZONE_ID,
  addSessionColonia,
  assignZoneDriver,
  compareZones,
  fetchSessionPackages,
  formatDriverLabel,
  getAssignedDriver,
  getZoneById,
  lookupZoneFast,
  resolveNeedsReviewPackage,
  sortZones,
  subscribeNeedsReviewPackages,
  subscribeSessionSummary,
  updateSessionExpectedCount,
  type LiveFeedPackage,
  type PackageStatus,
  type ResolvedZone,
  type SessionDoc,
  type ZoneConfig,
  type ZoneLookupIndex,
  type ZonesMap,
} from '../services/firestoreService';
import { COLORS } from '../theme/colors';
import { splitTrackingIdHighlight } from '../scanner/types';
import type { TeamRosterMember } from './TeamRosterDrawer';
import {
  HIGH_CONTRAST_ZONE_PALETTE,
  collectSessionDrivers,
  findDuplicateColoniaZone,
  pickNextZoneColor,
  stripZoneLabelPrefix,
} from '../scanner/zoneCatalogUtils';

interface ManagerDashboardProps {
  sessionId: string;
  operatorName: string;
  isLeader: boolean;
  zones: ZonesMap;
  zoneIndex: ZoneLookupIndex;
  normalizer: ColoniaNormalizer;
  participants?: TeamRosterMember[];
  onZonesUpdated?: (nextZones: ZonesMap) => void;
  onRequestQuickLookupScan?: () => void;
  lookupPrefillCode?: string | null;
  onClearLookupPrefill?: () => void;
}

const STATUS_LABELS: Record<PackageStatus, string> = {
  scanned: 'Escaneado',
  picked_up: 'En ruta',
  returned: 'Devuelto',
  needs_review: 'Por revisar',
};

function formatTimestamp(ts?: { toDate?: () => Date } | null): string {
  if (!ts || typeof ts.toDate !== 'function') return '—';
  const d = ts.toDate();
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatIsoTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function ManagerDashboard({
  sessionId,
  operatorName,
  isLeader,
  zones,
  zoneIndex,
  normalizer,
  participants = [],
  onZonesUpdated,
  onRequestQuickLookupScan,
  lookupPrefillCode,
  onClearLookupPrefill,
}: ManagerDashboardProps) {
  const [summary, setSummary] = useState<SessionDoc | null>(null);
  const [needsReview, setNeedsReview] = useState<LiveFeedPackage[]>([]);

  // Expected count editor
  const [editingExpected, setEditingExpected] = useState(false);
  const [expectedInput, setExpectedInput] = useState('');
  const [savingExpected, setSavingExpected] = useState(false);

  // Leader-only: Add dynamic colonia modal
  const [addColoniaVisible, setAddColoniaVisible] = useState(false);
  const [newColoniaName, setNewColoniaName] = useState('');
  const [newColoniaCp, setNewColoniaCp] = useState('');
  const [newColoniaColor, setNewColoniaColor] = useState<string>(HIGH_CONTRAST_ZONE_PALETTE[0]);
  const [addColoniaError, setAddColoniaError] = useState<string | null>(null);
  const [addingColonia, setAddingColonia] = useState(false);

  // Leader-only: Driver assignment modal
  const [assigningZone, setAssigningZone] = useState<ZoneConfig | null>(null);
  const [driverInput, setDriverInput] = useState('');
  const [savingDriver, setSavingDriver] = useState(false);

  // Needs review resolution modal
  const [resolvingPkg, setResolvingPkg] = useState<LiveFeedPackage | null>(null);
  const [resolveInput, setResolveInput] = useState('');
  const [resolvingBusy, setResolvingBusy] = useState(false);

  // Stray box lookup
  const [lookupQuery, setLookupQuery] = useState('');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupExecuted, setLookupExecuted] = useState(false);
  const [lookupResults, setLookupResults] = useState<LiveFeedPackage[]>([]);

  useEffect(() => {
    if (!sessionId) return;
    const unsubSummary = subscribeSessionSummary(
      sessionId,
      (docData) => setSummary(docData),
      (err) => console.warn('Session summary snapshot error:', err)
    );
    const unsubReview = subscribeNeedsReviewPackages(
      sessionId,
      (items) => setNeedsReview(items),
      (err) => console.warn('Needs review snapshot error:', err)
    );
    return () => {
      unsubSummary();
      unsubReview();
    };
  }, [sessionId]);

  const runLookup = async (rawQuery: string) => {
    const q = rawQuery.trim().toUpperCase();
    if (!q || !sessionId) {
      setLookupResults([]);
      setLookupExecuted(false);
      return;
    }

    setLookupLoading(true);
    setLookupExecuted(true);
    try {
      const allPackages = await fetchSessionPackages(sessionId);
      const matched = allPackages.filter(
        (pkg) =>
          pkg.code.toUpperCase() === q ||
          pkg.code.toUpperCase().endsWith(q) ||
          pkg.code.toUpperCase().includes(q)
      );
      setLookupResults(matched.slice(0, 15));
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'No se pudo consultar el paquete.');
    } finally {
      setLookupLoading(false);
    }
  };

  useEffect(() => {
    if (lookupPrefillCode) {
      setLookupQuery(lookupPrefillCode);
      void runLookup(lookupPrefillCode);
      onClearLookupPrefill?.();
    }
  }, [lookupPrefillCode]);

  const counts = summary?.counts ?? { total: 0, returned: 0, needsReview: 0, byZone: {} };
  const activeCount = Math.max(0, counts.total - counts.returned);
  const expectedCount = summary?.expectedCount ?? null;
  const progressRatio =
    expectedCount && expectedCount > 0 ? Math.min(1, counts.total / expectedCount) : null;

  const sessionDrivers = useMemo(() => collectSessionDrivers(zones), [zones]);

  // Drivers assigned manually in this session who are not already in active session participants
  const extraAssignedDrivers = useMemo(() => {
    const participantNamesLower = new Set(
      participants.map((p) => p.name.trim().toLowerCase())
    );
    return sessionDrivers.filter((d) => !participantNamesLower.has(d.trim().toLowerCase()));
  }, [sessionDrivers, participants]);

  const zoneRows = useMemo(() => {
    const knownZones = sortZones(zones).map((z) => {
      const assigned = getAssignedDriver(z);
      return {
        id: z.id,
        name: z.name,
        assignedDriver: assigned,
        driverLabel: formatDriverLabel(assigned),
        colorHex: z.colorHex,
        count: counts.byZone[z.id] || 0,
        config: z as ZoneConfig | null,
      };
    });

    const knownIds = new Set(knownZones.map((z) => z.id));
    for (const [zId, count] of Object.entries(counts.byZone)) {
      if (!knownIds.has(zId) && count > 0) {
        knownZones.push({
          id: zId,
          name: zId === UNASSIGNED_ZONE_ID ? UNASSIGNED_ZONE_FALLBACK.zoneName : zId,
          assignedDriver: null,
          driverLabel: UNASSIGNED_ZONE_FALLBACK.driverName,
          colorHex: UNASSIGNED_ZONE_FALLBACK.colorHex,
          count,
          config: null,
        });
      }
    }

    return knownZones.sort(compareZones);
  }, [zones, counts.byZone]);

  // Combine dynamic session colonias + static normalizer suggestions for Por Revisar
  const resolveSuggestions = useMemo(() => {
    if (!resolvingPkg) return [];
    const queryKey = cleanColonia(resolveInput);
    const seen = new Set<string>();
    const results: string[] = [];

    for (const z of sortZones(zones)) {
      const display = stripZoneLabelPrefix(z.name);
      const key = cleanColonia(display);
      if (!key || seen.has(key)) continue;
      if (!queryKey || key.includes(queryKey) || z.colonias.some((c) => cleanColonia(c).includes(queryKey))) {
        seen.add(key);
        results.push(display);
      }
    }

    for (const suggestion of normalizer.suggestions(resolveInput, resolvingPkg.cp ?? null, 8)) {
      const key = cleanColonia(suggestion);
      if (key && !seen.has(key)) {
        seen.add(key);
        results.push(suggestion);
      }
    }

    return results.slice(0, 10);
  }, [resolvingPkg, resolveInput, normalizer, zones]);

  const resolvePreviewZone = useMemo<ResolvedZone | null>(() => {
    const trimmed = resolveInput.trim();
    if (!trimmed) return null;
    const direct = lookupZoneFast(trimmed, zoneIndex);
    if (direct.zoneId !== UNASSIGNED_ZONE_FALLBACK.zoneId) return direct;
    const norm = normalizer.normalize(trimmed, resolvingPkg?.cp ?? null);
    if (norm && norm.matched) return lookupZoneFast(norm.colonia, zoneIndex);
    return UNASSIGNED_ZONE_FALLBACK;
  }, [resolveInput, zoneIndex, normalizer, resolvingPkg]);

  const canOneTapCreateFromReview = useMemo(() => {
    if (!isLeader || !resolvingPkg?.rawColoniaHint) return false;
    return findDuplicateColoniaZone(resolvingPkg.rawColoniaHint, zones) === null;
  }, [isLeader, resolvingPkg, zones]);

  const openExpectedEditor = () => {
    setExpectedInput(expectedCount !== null ? String(expectedCount) : '');
    setEditingExpected(true);
  };

  const saveExpectedCount = async () => {
    const trimmed = expectedInput.trim();
    let parsed: number | null = null;
    if (trimmed !== '') {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n < 0) {
        Alert.alert('Error', 'Ingresa un número válido o deja vacío.');
        return;
      }
      parsed = Math.floor(n);
    }

    setSavingExpected(true);
    try {
      await updateSessionExpectedCount(sessionId, parsed);
      setEditingExpected(false);
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'No se pudo actualizar la meta.');
    } finally {
      setSavingExpected(false);
    }
  };

  // --- Leader-only: Add dynamic colonia ---
  const openAddColoniaModal = () => {
    if (!isLeader) return;
    setNewColoniaName('');
    setNewColoniaCp('');
    setNewColoniaColor(pickNextZoneColor(zones));
    setAddColoniaError(null);
    setAddColoniaVisible(true);
  };

  const handleSaveNewColonia = async () => {
    if (!isLeader) return;
    const cleanName = newColoniaName.trim();
    if (!cleanName) {
      setAddColoniaError('Ingresa el nombre de la colonia.');
      return;
    }

    const cleanCp = newColoniaCp.trim() || null;
    if (cleanCp && !/^\d{5}$/.test(cleanCp)) {
      setAddColoniaError('El Código Postal debe tener 5 dígitos.');
      return;
    }

    if (findDuplicateColoniaZone(cleanName, zones)) {
      setAddColoniaError('Esta colonia ya existe en la sesión');
      return;
    }

    setAddingColonia(true);
    setAddColoniaError(null);
    try {
      const res = await addSessionColonia({
        sessionId,
        isLeader,
        name: cleanName,
        postalCode: cleanCp,
        colorHex: newColoniaColor,
        fallbackZones: zones,
      });
      onZonesUpdated?.(res.zones);
      setAddColoniaVisible(false);
    } catch (err: any) {
      if (err instanceof DuplicateColoniaError) {
        setAddColoniaError(err.message);
      } else {
        setAddColoniaError(err?.message || 'No se pudo agregar la colonia.');
      }
    } finally {
      setAddingColonia(false);
    }
  };

  // --- Leader-only: Flexible driver assignment ---
  const openDriverModal = (zoneConfig: ZoneConfig) => {
    if (!isLeader) return;
    setAssigningZone(zoneConfig);
    setDriverInput(getAssignedDriver(zoneConfig) ?? '');
  };

  const handleAssignDriver = async (driverName: string | null) => {
    if (!isLeader || !assigningZone) return;
    setSavingDriver(true);
    try {
      const nextZones = await assignZoneDriver({
        sessionId,
        isLeader,
        zoneId: assigningZone.id,
        driverName,
        fallbackZones: zones,
      });
      onZonesUpdated?.(nextZones);
      setAssigningZone(null);
      setDriverInput('');
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'No se pudo asignar el repartidor.');
    } finally {
      setSavingDriver(false);
    }
  };

  // --- Needs review resolution ---
  const openResolveModal = (pkg: LiveFeedPackage) => {
    setResolvingPkg(pkg);
    const initialHint = pkg.rawColoniaHint?.trim() || (pkg.colonia === 'SIN COLONIA' ? '' : pkg.colonia);
    setResolveInput(initialHint);
  };

  const confirmResolution = async (coloniaValue: string) => {
    if (!resolvingPkg) return;
    const trimmed = coloniaValue.trim();
    if (!trimmed) {
      Alert.alert('Error', 'Selecciona o escribe una colonia.');
      return;
    }

    let canonicalColonia = trimmed;
    let resolvedZone = lookupZoneFast(trimmed, zoneIndex);
    if (resolvedZone.zoneId === UNASSIGNED_ZONE_FALLBACK.zoneId) {
      const dupId = findDuplicateColoniaZone(trimmed, zones);
      if (dupId && zones[dupId]) {
        const z = zones[dupId];
        resolvedZone = {
          zoneId: z.id,
          zoneName: z.name,
          colorHex: z.colorHex,
          driverName: formatDriverLabel(getAssignedDriver(z)),
        };
        canonicalColonia = z.colonias[0] || stripZoneLabelPrefix(z.name);
      } else {
        const norm = normalizer.normalize(trimmed, resolvingPkg.cp ?? null);
        if (norm && norm.matched) {
          canonicalColonia = norm.colonia;
          resolvedZone = lookupZoneFast(norm.colonia, zoneIndex);
        }
      }
    }

    setResolvingBusy(true);
    try {
      await resolveNeedsReviewPackage({
        sessionId,
        code: resolvingPkg.code,
        colonia: canonicalColonia,
        cp: resolvingPkg.cp ?? null,
        zoneId: resolvedZone.zoneId,
        assignedTo: resolvedZone.driverName,
        resolvedBy: operatorName,
      });
      setResolvingPkg(null);
      setResolveInput('');
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'No se pudo resolver el paquete.');
    } finally {
      setResolvingBusy(false);
    }
  };

  const handleOneTapCreateAndAssign = async () => {
    if (!isLeader || !resolvingPkg?.rawColoniaHint) return;
    const hintName = resolvingPkg.rawColoniaHint.trim();
    if (!hintName) return;

    setResolvingBusy(true);
    try {
      const created = await addSessionColonia({
        sessionId,
        isLeader,
        name: hintName,
        postalCode: resolvingPkg.cp ?? null,
        fallbackZones: zones,
      });
      onZonesUpdated?.(created.zones);

      await resolveNeedsReviewPackage({
        sessionId,
        code: resolvingPkg.code,
        colonia: created.zone.colonias[0] || hintName,
        cp: resolvingPkg.cp ?? null,
        zoneId: created.zone.id,
        assignedTo: formatDriverLabel(getAssignedDriver(created.zone)),
        resolvedBy: operatorName,
      });

      setResolvingPkg(null);
      setResolveInput('');
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'No se pudo crear y asignar la colonia.');
    } finally {
      setResolvingBusy(false);
    }
  };

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
      {/* SUMMARY & PROGRESS CARD */}
      <View style={styles.card}>
        <View style={styles.cardHeaderRow}>
          <View>
            <Text style={styles.cardTitle}>Panel en Vivo</Text>
            <Text style={styles.cardSubtitle}>{sessionId}</Text>
          </View>
          <View
            style={[
              styles.statusBadge,
              summary?.status === 'closed'
                ? styles.statusBadgeClosed
                : styles.statusBadgeOpen,
            ]}
          >
            <Text style={styles.statusBadgeText}>
              {summary?.status === 'closed'
                ? 'CERRADA'
                : summary?.status === 'locked'
                  ? 'BLOQUEADA'
                  : 'ABIERTA'}
            </Text>
          </View>
        </View>

        <View style={styles.metricsGrid}>
          <View style={styles.metricBox}>
            <Text style={styles.metricValue}>
              {counts.total}
              {expectedCount !== null ? ` / ${expectedCount}` : ''}
            </Text>
            <Text style={styles.metricLabel}>Escaneados</Text>
          </View>
          <View style={styles.metricBox}>
            <Text style={styles.metricValue}>{activeCount}</Text>
            <Text style={styles.metricLabel}>Activos</Text>
          </View>
          <View style={styles.metricBox}>
            <Text style={[styles.metricValue, counts.returned > 0 && { color: COLORS.error }]}>
              {counts.returned}
            </Text>
            <Text style={styles.metricLabel}>Devueltos</Text>
          </View>
          <View style={styles.metricBox}>
            <Text style={styles.metricValue}>{counts.needsReview}</Text>
            <Text style={styles.metricLabel}>Revisión</Text>
          </View>
        </View>

        {progressRatio !== null && (
          <View style={styles.progressTrack}>
            <View style={[styles.progressFill, { width: `${Math.round(progressRatio * 100)}%` }]} />
          </View>
        )}

        {/* Expected Count Editor */}
        {!editingExpected ? (
          <View style={styles.expectedRow}>
            <Text style={styles.expectedText}>
              {expectedCount !== null
                ? `Meta esperada: ${expectedCount} paquetes`
                : 'Meta esperada: Sin definir'}
            </Text>
            {isLeader && (
              <TouchableOpacity style={styles.outlineSmallButton} onPress={openExpectedEditor}>
                <Text style={styles.outlineSmallButtonText}>Editar meta</Text>
              </TouchableOpacity>
            )}
          </View>
        ) : (
          <View style={styles.expectedEditRow}>
            <TextInput
              style={styles.expectedInput}
              placeholder="Ej. 150 (vacío = sin meta)"
              keyboardType="number-pad"
              value={expectedInput}
              onChangeText={setExpectedInput}
            />
            <TouchableOpacity
              style={styles.accentSmallButton}
              onPress={saveExpectedCount}
              disabled={savingExpected}
            >
              <Text style={styles.accentSmallButtonText}>
                {savingExpected ? '...' : 'Guardar'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.outlineSmallButton}
              onPress={() => setEditingExpected(false)}
              disabled={savingExpected}
            >
              <Text style={styles.outlineSmallButtonText}>Cancelar</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>

      {/* PER-ZONE BREAKDOWN + LEADER DYNAMIC COLONIAS & DRIVER ASSIGNMENT */}
      <View style={styles.card}>
        <View style={styles.cardHeaderRow}>
          <Text style={styles.cardTitle}>Paquetes por Zona</Text>
          {isLeader && (
            <TouchableOpacity style={styles.accentSmallButton} onPress={openAddColoniaModal}>
              <Text style={styles.accentSmallButtonText}>+ Agregar colonia</Text>
            </TouchableOpacity>
          )}
        </View>

        {zoneRows.map((z) => {
          const canAssignDriver = isLeader && z.config !== null && z.id !== UNASSIGNED_ZONE_ID;
          return (
            <TouchableOpacity
              key={z.id}
              style={styles.zoneRow}
              disabled={!canAssignDriver}
              onPress={() => z.config && openDriverModal(z.config)}
              activeOpacity={canAssignDriver ? 0.75 : 1}
            >
              <View style={styles.zoneRowLeft}>
                <View style={[styles.zoneDot, { backgroundColor: z.colorHex }]} />
                <View style={{ flexShrink: 1 }}>
                  <Text style={styles.zoneName} numberOfLines={1}>{z.name}</Text>
                  <Text
                    style={[
                      styles.zoneDriver,
                      !z.assignedDriver && styles.zoneDriverUnassigned,
                    ]}
                    numberOfLines={1}
                  >
                    {z.driverLabel}{canAssignDriver ? ' ✎' : ''}
                  </Text>
                </View>
              </View>
              <View style={styles.zoneCountPill}>
                <Text style={styles.zoneCountText}>{z.count}</Text>
              </View>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* NEEDS REVIEW QUEUE */}
      <View style={styles.card}>
        <View style={styles.cardHeaderRow}>
          <Text style={styles.cardTitle}>Por Revisar</Text>
          <View style={styles.reviewCountBadge}>
            <Text style={styles.reviewCountText}>{needsReview.length}</Text>
          </View>
        </View>
        {needsReview.length === 0 ? (
          <Text style={styles.emptyText}>Sin paquetes pendientes de revisión.</Text>
        ) : (
          needsReview.map((pkg) => {
            const { prefix, last5 } = splitTrackingIdHighlight(pkg.code);
            return (
              <TouchableOpacity
                key={pkg.id}
                style={styles.reviewRow}
                onPress={() => openResolveModal(pkg)}
                activeOpacity={0.8}
              >
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={styles.reviewCode}>
                    📦 #{prefix ? <Text style={styles.reviewCodePrefix}>{prefix}</Text> : null}
                    <Text style={styles.reviewCodeLast5}>{last5}</Text>
                  </Text>
                  {(pkg.rawColoniaHint || pkg.cp) && (
                    <View style={styles.reviewHintsRow}>
                      {pkg.rawColoniaHint ? (
                        <View style={styles.reviewHintPill}>
                          <Text style={styles.reviewHintPillText}>OCR: {pkg.rawColoniaHint}</Text>
                        </View>
                      ) : null}
                      {pkg.cp ? (
                        <View style={styles.reviewHintPill}>
                          <Text style={styles.reviewHintPillText}>CP {pkg.cp}</Text>
                        </View>
                      ) : null}
                    </View>
                  )}
                  <Text style={styles.reviewMeta}>
                    {pkg.colonia} · por {pkg.scannedBy} ({formatTimestamp(pkg.scannedAt)})
                  </Text>
                </View>
                <View style={styles.resolvePill}>
                  <Text style={styles.resolvePillText}>Resolver</Text>
                </View>
              </TouchableOpacity>
            );
          })
        )}
      </View>

      {/* STRAY BOX LOOKUP */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Buscador de Paquete (Stray Box)</Text>
        <Text style={styles.cardSubtitle}>Busca por código completo o últimos 4 dígitos</Text>

        <View style={styles.lookupRow}>
          <TextInput
            style={styles.lookupInput}
            placeholder="Ej. 4821 o código completo"
            value={lookupQuery}
            onChangeText={setLookupQuery}
            onSubmitEditing={() => void runLookup(lookupQuery)}
            returnKeyType="search"
          />
          {onRequestQuickLookupScan && (
            <TouchableOpacity style={styles.scanLookupButton} onPress={onRequestQuickLookupScan}>
              <Text style={styles.scanLookupButtonText}>📷</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            style={styles.accentSmallButton}
            onPress={() => void runLookup(lookupQuery)}
          >
            <Text style={styles.accentSmallButtonText}>Buscar</Text>
          </TouchableOpacity>
        </View>

        {lookupLoading && <ActivityIndicator color={COLORS.accent} style={{ marginVertical: 12 }} />}

        {!lookupLoading && lookupExecuted && lookupResults.length === 0 && (
          <Text style={styles.emptyText}>No se encontró ningún paquete en esta sesión.</Text>
        )}

        {!lookupLoading &&
          lookupResults.map((pkg) => {
            const zInfo = getZoneById(pkg.zoneId, zones);
            return (
              <View key={pkg.id} style={styles.lookupCard}>
                <View style={styles.lookupCardHeader}>
                  <Text style={styles.lookupCode}>📦 #{pkg.code}</Text>
                  <View style={styles.pkgStatusPill}>
                    <Text style={styles.pkgStatusText}>{STATUS_LABELS[pkg.status] || pkg.status}</Text>
                  </View>
                </View>

                <Text style={styles.lookupDetail}>
                  Colonia: {pkg.colonia}{pkg.cp ? ` (CP ${pkg.cp})` : ''}
                </Text>

                <View style={styles.lookupZoneRow}>
                  <View style={[styles.zoneDot, { backgroundColor: zInfo.colorHex }]} />
                  <Text style={styles.lookupDetail}>
                    {zInfo.zoneName} · {zInfo.driverName}
                  </Text>
                </View>

                <Text style={styles.lookupMeta}>
                  Escaneado por: {pkg.scannedBy} ({formatTimestamp(pkg.scannedAt)})
                </Text>

                {pkg.returnedAt && (
                  <Text style={[styles.lookupMeta, { color: COLORS.error }]}>
                    Devuelto: {formatTimestamp(pkg.returnedAt)}
                  </Text>
                )}

                <View style={styles.transferHistoryBox}>
                  <Text style={styles.transferHistoryTitle}>
                    Historial de cambios ({pkg.transferLog?.length ?? 0})
                  </Text>
                  {!pkg.transferLog || pkg.transferLog.length === 0 ? (
                    <Text style={styles.lookupMeta}>Sin reasignaciones</Text>
                  ) : (
                    pkg.transferLog.map((entry, idx) => {
                      const fromZ = getZoneById(entry.fromZoneId, zones);
                      const toZ = getZoneById(entry.toZoneId, zones);
                      return (
                        <Text key={`${entry.at}_${idx}`} style={styles.transferHistoryLine}>
                          • {fromZ.zoneName} ({entry.fromDriver}) → {toZ.zoneName} ({entry.toDriver}) · por {entry.by} ({formatIsoTime(entry.at)})
                        </Text>
                      );
                    })
                  )}
                </View>
              </View>
            );
          })}
      </View>

      {/* MODAL: ADD DYNAMIC COLONIA (LEADER ONLY) */}
      <Modal
        visible={addColoniaVisible}
        transparent
        animationType="slide"
        onRequestClose={() => !addingColonia && setAddColoniaVisible(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Agregar Colonia</Text>
            <Text style={styles.modalSubtitle}>
              1 zona = 1 colonia. Se sincroniza al instante con todo el equipo.
            </Text>

            <TextInput
              style={styles.modalInput}
              placeholder="Nombre de colonia (ej. Vista Alta)"
              value={newColoniaName}
              onChangeText={(val) => {
                setNewColoniaName(val);
                if (addColoniaError) setAddColoniaError(null);
              }}
              autoFocus
            />

            <TextInput
              style={styles.modalInput}
              placeholder="Código Postal opcional (ej. 88715)"
              keyboardType="number-pad"
              maxLength={5}
              value={newColoniaCp}
              onChangeText={(val) => {
                setNewColoniaCp(val.replace(/\D/g, ''));
                if (addColoniaError) setAddColoniaError(null);
              }}
            />

            <Text style={styles.swatchLabel}>Color de destello y etiqueta</Text>
            <View style={styles.swatchRow}>
              {HIGH_CONTRAST_ZONE_PALETTE.map((hex) => {
                const selected = newColoniaColor.toUpperCase() === hex.toUpperCase();
                return (
                  <TouchableOpacity
                    key={hex}
                    style={[
                      styles.swatchDot,
                      { backgroundColor: hex },
                      selected && styles.swatchDotSelected,
                    ]}
                    onPress={() => setNewColoniaColor(hex)}
                    activeOpacity={0.8}
                  />
                );
              })}
            </View>

            {addColoniaError && <Text style={styles.inlineError}>{addColoniaError}</Text>}

            <View style={styles.modalButtons}>
              <Button
                title="Cancelar"
                color="red"
                disabled={addingColonia}
                onPress={() => setAddColoniaVisible(false)}
              />
              <Button
                title={addingColonia ? 'Guardando...' : 'Agregar'}
                disabled={addingColonia}
                onPress={() => void handleSaveNewColonia()}
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* MODAL: ASSIGN DRIVER TO COLONIA (LEADER ONLY) */}
      <Modal
        visible={assigningZone !== null}
        transparent
        animationType="slide"
        onRequestClose={() => !savingDriver && setAssigningZone(null)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Asignar Repartidor</Text>
            {assigningZone && (
              <View style={styles.previewZoneRow}>
                <View style={[styles.zoneDot, { backgroundColor: assigningZone.colorHex }]} />
                <Text style={styles.previewZoneText}>{assigningZone.name}</Text>
              </View>
            )}

            {/* Active Joined Session Participants (1-Tap Assignment) */}
            {participants.length > 0 && (
              <View style={{ marginBottom: 10 }}>
                <Text style={styles.swatchLabel}>En la sesión (1 toque):</Text>
                <View style={styles.suggestionList}>
                  {participants.map((member) => {
                    const currentDriver = getAssignedDriver(assigningZone);
                    const isSelected =
                      !!currentDriver &&
                      currentDriver.trim().toLowerCase() === member.name.trim().toLowerCase();
                    return (
                      <TouchableOpacity
                        key={member.id}
                        style={[
                          styles.suggestionChip,
                          isSelected && styles.suggestionChipSelected,
                        ]}
                        disabled={savingDriver}
                        onPress={() => void handleAssignDriver(member.name)}
                      >
                        <Text
                          style={[
                            styles.suggestionChipText,
                            isSelected && styles.suggestionChipTextSelected,
                          ]}
                        >
                          👤 {member.name} · {member.role === 'leader' ? 'Líder' : 'Operador'}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            )}

            {extraAssignedDrivers.length > 0 && (
              <View style={{ marginBottom: 10 }}>
                <Text style={styles.swatchLabel}>Otros repartidores asignados:</Text>
                <View style={styles.suggestionList}>
                  {extraAssignedDrivers.map((driver) => {
                    const currentDriver = getAssignedDriver(assigningZone);
                    const isSelected =
                      !!currentDriver &&
                      currentDriver.trim().toLowerCase() === driver.trim().toLowerCase();
                    return (
                      <TouchableOpacity
                        key={driver}
                        style={[
                          styles.suggestionChip,
                          isSelected && styles.suggestionChipSelected,
                        ]}
                        disabled={savingDriver}
                        onPress={() => void handleAssignDriver(driver)}
                      >
                        <Text
                          style={[
                            styles.suggestionChipText,
                            isSelected && styles.suggestionChipTextSelected,
                          ]}
                        >
                          {driver}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            )}

            <TextInput
              style={styles.modalInput}
              placeholder="Otro nombre (si aún no escanea el QR)..."
              value={driverInput}
              onChangeText={setDriverInput}
              autoFocus={participants.length === 0 && extraAssignedDrivers.length === 0}
            />

            <TouchableOpacity
              style={styles.clearDriverButton}
              disabled={savingDriver}
              onPress={() => void handleAssignDriver(null)}
            >
              <Text style={styles.clearDriverButtonText}>Quitar asignación (Sin asignar)</Text>
            </TouchableOpacity>

            <View style={styles.modalButtons}>
              <Button
                title="Cancelar"
                color="red"
                disabled={savingDriver}
                onPress={() => {
                  setAssigningZone(null);
                  setDriverInput('');
                }}
              />
              <Button
                title={savingDriver ? 'Guardando...' : 'Guardar'}
                disabled={savingDriver}
                onPress={() => void handleAssignDriver(driverInput.trim() || null)}
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* NEEDS REVIEW RESOLUTION MODAL */}
      <Modal visible={resolvingPkg !== null} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Resolver Colonia</Text>
            {resolvingPkg && (() => {
              const { prefix, last5 } = splitTrackingIdHighlight(resolvingPkg.code);
              return (
                <View style={styles.modalPkgBox}>
                  <Text style={styles.modalSubtitle}>
                    Guía: #{prefix ? <Text style={styles.reviewCodePrefix}>{prefix}</Text> : null}
                    <Text style={styles.modalCodeLast5}>{last5}</Text>
                  </Text>
                  {(resolvingPkg.rawColoniaHint || resolvingPkg.cp) && (
                    <View style={styles.reviewHintsRow}>
                      {resolvingPkg.rawColoniaHint ? (
                        <View style={styles.reviewHintPill}>
                          <Text style={styles.reviewHintPillText}>OCR: {resolvingPkg.rawColoniaHint}</Text>
                        </View>
                      ) : null}
                      {resolvingPkg.cp ? (
                        <View style={styles.reviewHintPill}>
                          <Text style={styles.reviewHintPillText}>CP {resolvingPkg.cp}</Text>
                        </View>
                      ) : null}
                    </View>
                  )}
                </View>
              );
            })()}

            {/* 1-Tap Create Colonia & Assign from OCR Hint (Leader only) */}
            {canOneTapCreateFromReview && resolvingPkg?.rawColoniaHint && (
              <TouchableOpacity
                style={styles.oneTapCreateButton}
                disabled={resolvingBusy}
                onPress={() => void handleOneTapCreateAndAssign()}
                activeOpacity={0.85}
              >
                <Text style={styles.oneTapCreateText}>
                  + Crear colonia "{resolvingPkg.rawColoniaHint}" y asignar
                </Text>
                {resolvingPkg.cp ? (
                  <Text style={styles.oneTapCreateSub}>Con CP {resolvingPkg.cp}</Text>
                ) : null}
              </TouchableOpacity>
            )}

            <TextInput
              style={styles.modalInput}
              placeholder="Buscar o escribir colonia..."
              value={resolveInput}
              onChangeText={setResolveInput}
              autoFocus={!canOneTapCreateFromReview}
            />

            {resolvePreviewZone && (
              <View style={styles.previewZoneRow}>
                <View style={[styles.zoneDot, { backgroundColor: resolvePreviewZone.colorHex }]} />
                <Text style={styles.previewZoneText}>
                  {resolvePreviewZone.zoneName} · {resolvePreviewZone.driverName}
                </Text>
              </View>
            )}

            {resolveSuggestions.length > 0 && (
              <View style={styles.suggestionList}>
                {resolveSuggestions.map((suggestion) => (
                  <TouchableOpacity
                    key={suggestion}
                    style={styles.suggestionChip}
                    disabled={resolvingBusy}
                    onPress={() => void confirmResolution(suggestion)}
                  >
                    <Text style={styles.suggestionChipText}>{suggestion}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}

            <View style={styles.modalButtons}>
              <Button
                title="Cancelar"
                color="red"
                disabled={resolvingBusy}
                onPress={() => {
                  setResolvingPkg(null);
                  setResolveInput('');
                }}
              />
              <Button
                title={resolvingBusy ? 'Guardando...' : 'Guardar'}
                disabled={resolvingBusy}
                onPress={() => void confirmResolution(resolveInput)}
              />
            </View>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1, backgroundColor: COLORS.background },
  content: { padding: 12, paddingBottom: 24 },
  card: { backgroundColor: COLORS.white, borderRadius: 10, padding: 14, marginBottom: 12, elevation: 2 },
  cardHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 },
  cardTitle: { fontSize: 16, fontWeight: 'bold', color: COLORS.accent },
  cardSubtitle: { fontSize: 12, color: '#666', marginTop: 2 },
  emptyText: { fontSize: 13, color: '#999', fontStyle: 'italic', marginTop: 4 },

  statusBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  statusBadgeOpen: { backgroundColor: COLORS.success },
  statusBadgeClosed: { backgroundColor: '#666' },
  statusBadgeText: { color: COLORS.white, fontSize: 11, fontWeight: 'bold' },

  metricsGrid: { flexDirection: 'row', gap: 8, marginBottom: 10 },
  metricBox: { flex: 1, backgroundColor: COLORS.background, borderRadius: 8, paddingVertical: 10, paddingHorizontal: 6, alignItems: 'center' },
  metricValue: { fontSize: 17, fontWeight: 'bold', color: COLORS.accent },
  metricLabel: { fontSize: 11, color: '#666', marginTop: 2 },

  progressTrack: { height: 8, backgroundColor: '#eee', borderRadius: 4, overflow: 'hidden', marginBottom: 10 },
  progressFill: { height: '100%', backgroundColor: COLORS.accent },

  expectedRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 6, borderTopWidth: 1, borderColor: '#eee' },
  expectedText: { fontSize: 13, color: COLORS.text, fontWeight: '600' },
  expectedEditRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 6, borderTopWidth: 1, borderColor: '#eee' },
  expectedInput: { flex: 1, borderWidth: 1, borderColor: '#ccc', borderRadius: 6, paddingHorizontal: 10, paddingVertical: 6, fontSize: 14 },

  accentSmallButton: { backgroundColor: COLORS.accent, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 6, justifyContent: 'center', alignItems: 'center' },
  accentSmallButtonText: { color: COLORS.white, fontSize: 12, fontWeight: 'bold' },
  outlineSmallButton: { borderWidth: 1, borderColor: COLORS.accent, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, justifyContent: 'center', alignItems: 'center' },
  outlineSmallButtonText: { color: COLORS.accent, fontSize: 12, fontWeight: 'bold' },

  zoneRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 9, borderBottomWidth: 1, borderColor: '#eee' },
  zoneRowLeft: { flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 8 },
  zoneDot: { width: 10, height: 10, borderRadius: 5, marginRight: 8, flexShrink: 0 },
  zoneName: { fontSize: 14, fontWeight: '600', color: COLORS.text },
  zoneDriver: { fontSize: 12, color: COLORS.accent, fontWeight: '600', marginTop: 1 },
  zoneDriverUnassigned: { color: '#777', fontWeight: '500', fontStyle: 'italic' },
  zoneCountPill: { backgroundColor: COLORS.background, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4, minWidth: 36, alignItems: 'center' },
  zoneCountText: { fontSize: 14, fontWeight: 'bold', color: COLORS.accent },

  reviewCountBadge: { backgroundColor: COLORS.primary, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 3 },
  reviewCountText: { color: COLORS.accent, fontWeight: 'bold', fontSize: 12 },
  reviewRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 9, borderBottomWidth: 1, borderColor: '#eee' },
  reviewCode: { fontSize: 14, fontWeight: '600', color: COLORS.text },
  reviewCodePrefix: { fontSize: 13, color: '#666', fontWeight: '500' },
  reviewCodeLast5: { fontSize: 18, color: COLORS.accent, fontWeight: 'bold', letterSpacing: 0.5 },
  reviewHintsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4, marginBottom: 2 },
  reviewHintPill: { backgroundColor: COLORS.primary, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2 },
  reviewHintPillText: { fontSize: 11, fontWeight: 'bold', color: COLORS.accent },
  reviewMeta: { fontSize: 12, color: '#666', marginTop: 2 },
  resolvePill: { backgroundColor: COLORS.primary, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6 },
  resolvePillText: { color: COLORS.accent, fontWeight: 'bold', fontSize: 12 },

  lookupRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10, marginBottom: 8 },
  lookupInput: { flex: 1, borderWidth: 1, borderColor: '#ccc', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, fontSize: 14 },
  scanLookupButton: { backgroundColor: COLORS.background, borderWidth: 1, borderColor: COLORS.accent, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 7 },
  scanLookupButtonText: { fontSize: 16 },

  lookupCard: { backgroundColor: COLORS.background, borderRadius: 8, padding: 10, marginTop: 8, borderWidth: 1, borderColor: '#eee' },
  lookupCardHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 },
  lookupCode: { fontSize: 14, fontWeight: 'bold', color: COLORS.accent },
  pkgStatusPill: { backgroundColor: COLORS.white, borderWidth: 1, borderColor: COLORS.accent, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2 },
  pkgStatusText: { fontSize: 11, fontWeight: 'bold', color: COLORS.accent },
  lookupDetail: { fontSize: 13, color: COLORS.text, marginTop: 2 },
  lookupZoneRow: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  lookupMeta: { fontSize: 12, color: '#666', marginTop: 3 },
  transferHistoryBox: { marginTop: 8, paddingTop: 6, borderTopWidth: 1, borderColor: '#ddd' },
  transferHistoryTitle: { fontSize: 12, fontWeight: 'bold', color: COLORS.accent, marginBottom: 2 },
  transferHistoryLine: { fontSize: 12, color: COLORS.text, marginTop: 2 },

  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', alignItems: 'center' },
  modalContent: { backgroundColor: COLORS.white, padding: 22, borderRadius: 10, width: '88%' },
  modalTitle: { fontSize: 18, fontWeight: 'bold', color: COLORS.accent, marginBottom: 6 },
  modalPkgBox: { marginBottom: 10 },
  modalSubtitle: { fontSize: 13, color: '#666', marginBottom: 6 },
  modalCodeLast5: { fontSize: 19, color: COLORS.accent, fontWeight: 'bold', letterSpacing: 0.5 },
  modalInput: { width: '100%', borderWidth: 1, borderColor: '#ccc', borderRadius: 8, padding: 11, marginBottom: 10, fontSize: 15 },
  previewZoneRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  previewZoneText: { fontSize: 13, fontWeight: '600', color: COLORS.text },
  suggestionList: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 },
  suggestionChip: { backgroundColor: COLORS.background, borderWidth: 1, borderColor: COLORS.accent, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6 },
  suggestionChipSelected: { backgroundColor: COLORS.accent },
  suggestionChipText: { color: COLORS.accent, fontSize: 13, fontWeight: '600' },
  suggestionChipTextSelected: { color: COLORS.white },
  modalButtons: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 },

  swatchLabel: { fontSize: 12, fontWeight: '600', color: '#555', marginBottom: 8 },
  swatchRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 12 },
  swatchDot: { width: 26, height: 26, borderRadius: 13, borderWidth: 2, borderColor: 'transparent' },
  swatchDotSelected: { borderColor: COLORS.accent, transform: [{ scale: 1.12 }] },
  inlineError: { color: COLORS.error, fontSize: 12, fontWeight: '600', marginBottom: 8 },

  clearDriverButton: { backgroundColor: COLORS.background, borderWidth: 1, borderColor: '#ccc', borderRadius: 8, paddingVertical: 9, alignItems: 'center', marginBottom: 8 },
  clearDriverButtonText: { color: '#555', fontSize: 13, fontWeight: '600' },

  oneTapCreateButton: { backgroundColor: COLORS.primary, borderWidth: 1, borderColor: COLORS.accent, borderRadius: 8, paddingVertical: 10, paddingHorizontal: 12, alignItems: 'center', marginBottom: 10 },
  oneTapCreateText: { color: COLORS.accent, fontWeight: 'bold', fontSize: 13, textAlign: 'center' },
  oneTapCreateSub: { color: COLORS.accent, fontSize: 11, marginTop: 2 },
});
