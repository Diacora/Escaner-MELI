import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
import { basicNormalize } from '../../utils/coloniaNormalizer';
import {
  DuplicatePackageError,
  UNASSIGNED_ZONE_FALLBACK,
  UNASSIGNED_ZONE_ID,
  compareZones,
  fetchRecentSessions,
  fetchSessionPackages,
  formatDriverLabel,
  getAssignedDriver,
  getZoneById,
  normalizeManualTrackingCode,
  reconcileNoIdPackage,
  resolveNeedsReviewPackage,
  sortZones,
  transferPackage,
  type LiveFeedPackage,
  type PackageStatus,
  type SessionDoc,
  type TransferPackageInput,
  type ZoneConfig,
  type ZonesMap,
} from '../services/firestoreService';
import { COLORS } from '../theme/colors';
import { isSyntheticNoId } from '../scanner/trackingIdExtractor';
import { splitTrackingIdHighlight } from '../scanner/types';
import { stripZoneLabelPrefix } from '../scanner/zoneCatalogUtils';

interface SessionHistoryViewProps {
  zones: ZonesMap;
  activeSessionId?: string;
  operatorName?: string;
  onReassignPackage?: (input: TransferPackageInput) => Promise<{ queuedOffline: boolean }>;
}

const STATUS_LABELS: Record<PackageStatus, string> = {
  scanned: 'Escaneado',
  picked_up: 'En ruta',
  returned: 'Devuelto',
  needs_review: 'Por revisar',
};

function formatDateTime(ts?: { toDate?: () => Date } | null): string {
  if (!ts || typeof ts.toDate !== 'function') return 'Sin fecha';
  const d = ts.toDate();
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function formatTime(ts?: { toDate?: () => Date } | null): string {
  if (!ts || typeof ts.toDate !== 'function') return '—';
  return ts.toDate().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function SessionHistoryView({
  zones,
  activeSessionId,
  operatorName,
  onReassignPackage,
}: SessionHistoryViewProps) {
  const [sessions, setSessions] = useState<SessionDoc[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);

  const [selectedSession, setSelectedSession] = useState<SessionDoc | null>(null);
  const [sessionPackages, setSessionPackages] = useState<LiveFeedPackage[]>([]);
  const [loadingPackages, setLoadingPackages] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'noid'>('all');
  const [expandedPkgId, setExpandedPkgId] = useState<string | null>(null);

  // Reassignment modal state
  const [reassigningPkg, setReassigningPkg] = useState<LiveFeedPackage | null>(null);
  const [reassignFilter, setReassignFilter] = useState('');
  const [reassignBusy, setReassignBusy] = useState(false);
  const [reassignNotice, setReassignNotice] = useState<string | null>(null);

  // NOID-* manual guide reconciliation modal state
  const [reconcilingPkg, setReconcilingPkg] = useState<LiveFeedPackage | null>(null);
  const [reconcileCodeInput, setReconcileCodeInput] = useState('');
  const [reconcileBusy, setReconcileBusy] = useState(false);

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    setSessionsError(null);
    try {
      const list = await fetchRecentSessions(30);
      setSessions(list);
    } catch (err: any) {
      setSessionsError(err?.message || 'No se pudo cargar el historial.');
    } finally {
      setLoadingSessions(false);
    }
  }, []);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  const openSessionDetail = async (session: SessionDoc) => {
    setSelectedSession(session);
    setSearchQuery('');
    setFilterMode('all');
    setExpandedPkgId(null);
    setReassignNotice(null);
    setReconcilingPkg(null);
    setReconcileCodeInput('');
    setSessionPackages([]);
    setLoadingPackages(true);
    try {
      const pkgs = await fetchSessionPackages(session.id);
      setSessionPackages(pkgs);
    } catch {
      setSessionPackages([]);
    } finally {
      setLoadingPackages(false);
    }
  };

  const effectiveZones = useMemo<ZonesMap>(() => {
    if (!selectedSession) return zones;
    if (activeSessionId && selectedSession.id === activeSessionId) {
      return zones;
    }
    return selectedSession.zones ?? zones;
  }, [selectedSession, activeSessionId, zones]);

  const sortedEffectiveZones = useMemo(() => sortZones(effectiveZones), [effectiveZones]);

  const detailZoneRows = useMemo(() => {
    if (!selectedSession) return [];
    const byZone = selectedSession.counts.byZone || {};
    const rows = sortedEffectiveZones.map((z) => ({
      id: z.id,
      name: z.name,
      driverLabel: formatDriverLabel(getAssignedDriver(z)),
      colorHex: z.colorHex,
      count: byZone[z.id] || 0,
    }));
    const seen = new Set(rows.map((r) => r.id));
    for (const [zId, count] of Object.entries(byZone)) {
      if (!seen.has(zId) && count > 0) {
        rows.push({
          id: zId,
          name: zId === UNASSIGNED_ZONE_ID ? UNASSIGNED_ZONE_FALLBACK.zoneName : zId,
          driverLabel: UNASSIGNED_ZONE_FALLBACK.driverName,
          colorHex: UNASSIGNED_ZONE_FALLBACK.colorHex,
          count,
        });
      }
    }
    return rows.sort(compareZones);
  }, [selectedSession, sortedEffectiveZones]);

  const noIdCount = useMemo(
    () => sessionPackages.filter((pkg) => isSyntheticNoId(pkg.code)).length,
    [sessionPackages]
  );

  const filteredPackages = useMemo(() => {
    const base =
      filterMode === 'noid'
        ? sessionPackages.filter((pkg) => isSyntheticNoId(pkg.code))
        : sessionPackages;
    const q = searchQuery.trim().toUpperCase();
    if (!q) return base;
    return base.filter((pkg) => {
      const zInfo = getZoneById(pkg.zoneId, effectiveZones);
      return (
        pkg.code.toUpperCase().includes(q) ||
        pkg.code.toUpperCase().endsWith(q) ||
        pkg.colonia.toUpperCase().includes(q) ||
        zInfo.zoneName.toUpperCase().includes(q)
      );
    });
  }, [sessionPackages, filterMode, searchQuery, effectiveZones]);

  const filteredReassignZones = useMemo(() => {
    const q = basicNormalize(reassignFilter);
    if (!q) return sortedEffectiveZones;
    return sortedEffectiveZones.filter((z) => {
      const hay = basicNormalize(
        [z.name, ...z.colonias, formatDriverLabel(getAssignedDriver(z))].join(' ')
      );
      return hay.includes(q);
    });
  }, [sortedEffectiveZones, reassignFilter]);

  const handleOpenReassign = (pkg: LiveFeedPackage) => {
    if (pkg.status === 'returned') return;
    setReassignFilter('');
    setReassigningPkg(pkg);
  };

  const handleOpenReconcile = (pkg: LiveFeedPackage) => {
    if (pkg.status === 'returned' || !isSyntheticNoId(pkg.code)) return;
    setReconcileCodeInput('');
    setReconcilingPkg(pkg);
  };

  const handleConfirmReconcile = async () => {
    if (!selectedSession || !reconcilingPkg) return;
    const cleanNewCode = normalizeManualTrackingCode(reconcileCodeInput);
    if (!cleanNewCode) {
      Alert.alert(
        'Guía inválida',
        'Ingresa un código de guía válido (6–32 caracteres, sin espacios ni prefijo NOID-).'
      );
      return;
    }

    setReconcileBusy(true);
    try {
      const result = await reconcileNoIdPackage({
        sessionId: selectedSession.id,
        noIdCode: reconcilingPkg.code,
        newCode: cleanNewCode,
      });

      setSessionPackages((prev) =>
        prev.map((p) =>
          p.id === reconcilingPkg.id
            ? {
                ...p,
                id: result.newCode,
                code: result.newCode,
                reconciledFrom: result.oldCode,
              }
            : p
        )
      );
      if (expandedPkgId === reconcilingPkg.id) {
        setExpandedPkgId(result.newCode);
      }
      setReassignNotice(
        `Guía vinculada: #…${result.newCode.slice(-5)} · ya disponible para devolución`
      );
      setReconcilingPkg(null);
      setReconcileCodeInput('');
    } catch (err: any) {
      if (err instanceof DuplicatePackageError) {
        Alert.alert(
          'Guía duplicada',
          `La guía #${err.code} ya existe en esta sesión (escaneada por ${err.existingScannedBy}).`
        );
      } else if (err?.code === 'permission-denied') {
        Alert.alert(
          'Permiso denegado',
          'Despliega las reglas actualizadas de Firestore (firestore.rules) para habilitar la vinculación de registros Sin ID.'
        );
      } else {
        Alert.alert('Error', err?.message || 'No se pudo vincular la guía.');
      }
    } finally {
      setReconcileBusy(false);
    }
  };

  const handleConfirmReassign = async (targetZone: ZoneConfig) => {
    if (!selectedSession || !reassigningPkg) return;
    if (reassigningPkg.status === 'returned') return;

    const oldZoneId = reassigningPkg.zoneId || UNASSIGNED_ZONE_ID;
    const newZoneId = targetZone.id;
    const targetDriver = formatDriverLabel(getAssignedDriver(targetZone));
    const actor = operatorName?.trim() || 'Operador';

    if (oldZoneId === newZoneId && reassigningPkg.status !== 'needs_review') {
      setReassigningPkg(null);
      return;
    }

    setReassignBusy(true);
    try {
      let queuedOffline = false;
      const wasNeedsReview = reassigningPkg.status === 'needs_review';

      if (wasNeedsReview) {
        await resolveNeedsReviewPackage({
          sessionId: selectedSession.id,
          code: reassigningPkg.code,
          colonia: targetZone.colonias[0] || stripZoneLabelPrefix(targetZone.name),
          cp: reassigningPkg.cp ?? null,
          zoneId: newZoneId,
          assignedTo: targetDriver,
          resolvedBy: actor,
        });
      } else if (onReassignPackage) {
        const res = await onReassignPackage({
          sessionId: selectedSession.id,
          code: reassigningPkg.code,
          targetZoneId: newZoneId,
          targetDriver,
          by: actor,
        });
        queuedOffline = res.queuedOffline;
      } else {
        await transferPackage({
          sessionId: selectedSession.id,
          code: reassigningPkg.code,
          targetZoneId: newZoneId,
          targetDriver,
          by: actor,
        });
      }

      const nowIso = new Date().toISOString();
      const newLogEntry = {
        fromZoneId: oldZoneId,
        toZoneId: newZoneId,
        fromDriver: reassigningPkg.assignedTo || UNASSIGNED_ZONE_FALLBACK.driverName,
        toDriver: targetDriver,
        by: actor,
        at: nowIso,
      };

      // Update local package list immediately
      setSessionPackages((prev) =>
        prev.map((p) => {
          if (p.id !== reassigningPkg.id) return p;
          return {
            ...p,
            zoneId: newZoneId,
            assignedTo: targetDriver,
            status: wasNeedsReview ? 'scanned' : p.status,
            colonia: wasNeedsReview
              ? targetZone.colonias[0] || stripZoneLabelPrefix(targetZone.name)
              : p.colonia,
            transferLog: wasNeedsReview ? p.transferLog : [...(p.transferLog || []), newLogEntry],
          };
        })
      );

      // Atomically mirror counts.byZone update locally (leaving counts.total unchanged)
      setSelectedSession((prev) => {
        if (!prev) return prev;
        const nextByZone = { ...(prev.counts.byZone || {}) };
        if (oldZoneId !== newZoneId) {
          nextByZone[oldZoneId] = Math.max(0, (nextByZone[oldZoneId] || 0) - 1);
          nextByZone[newZoneId] = (nextByZone[newZoneId] || 0) + 1;
        }
        return {
          ...prev,
          counts: {
            ...prev.counts,
            needsReview: wasNeedsReview
              ? Math.max(0, prev.counts.needsReview - 1)
              : prev.counts.needsReview,
            byZone: nextByZone,
          },
        };
      });

      setReassignNotice(
        queuedOffline
          ? `Paquete #${reassigningPkg.code.slice(-5)} reasignado a ${targetZone.name} (pendiente de sincronizar)`
          : `Paquete #${reassigningPkg.code.slice(-5)} reasignado a ${targetZone.name}`
      );
      setReassigningPkg(null);
      setReassignFilter('');
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'No se pudo cambiar la colonia del paquete.');
    } finally {
      setReassignBusy(false);
    }
  };

  // --- SESSION DETAIL VIEW ---
  if (selectedSession) {
    const { counts } = selectedSession;
    const activeCount = Math.max(0, counts.total - counts.returned);

    return (
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
        <View style={styles.detailTopBar}>
          <TouchableOpacity
            style={styles.backButton}
            onPress={() => {
              setSelectedSession(null);
              setReassignNotice(null);
            }}
          >
            <Text style={styles.backButtonText}>← Historial</Text>
          </TouchableOpacity>
          <Text style={styles.detailSessionId}>{selectedSession.id}</Text>
        </View>

        {reassignNotice && (
          <TouchableOpacity
            style={styles.noticeBanner}
            onPress={() => setReassignNotice(null)}
            activeOpacity={0.85}
          >
            <Text style={styles.noticeBannerText}>{reassignNotice}</Text>
            <Text style={styles.noticeBannerClose}>✕</Text>
          </TouchableOpacity>
        )}

        <View style={styles.card}>
          <View style={styles.cardHeaderRow}>
            <View>
              <Text style={styles.cardTitle}>Resumen de Sesión</Text>
              <Text style={styles.cardSubtitle}>
                {formatDateTime(selectedSession.createdAt)} · Líder: {selectedSession.createdBy || '—'}
              </Text>
            </View>
            <View
              style={[
                styles.statusBadge,
                selectedSession.status === 'closed'
                  ? styles.statusBadgeClosed
                  : styles.statusBadgeOpen,
              ]}
            >
              <Text style={styles.statusBadgeText}>
                {selectedSession.status === 'closed'
                  ? 'CERRADA'
                  : selectedSession.status === 'locked'
                    ? 'BLOQUEADA'
                    : 'ABIERTA'}
              </Text>
            </View>
          </View>

          <View style={styles.metricsGrid}>
            <View style={styles.metricBox}>
              <Text style={styles.metricValue}>
                {counts.total}
                {selectedSession.expectedCount !== null ? ` / ${selectedSession.expectedCount}` : ''}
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
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Desglose por Zona</Text>
          {detailZoneRows.map((z) => (
            <View key={z.id} style={styles.zoneRow}>
              <View style={styles.zoneRowLeft}>
                <View style={[styles.zoneDot, { backgroundColor: z.colorHex }]} />
                <View style={{ flexShrink: 1 }}>
                  <Text style={styles.zoneName} numberOfLines={1}>{z.name}</Text>
                  <Text style={styles.zoneDriver} numberOfLines={1}>{z.driverLabel}</Text>
                </View>
              </View>
              <View style={styles.zoneCountPill}>
                <Text style={styles.zoneCountText}>{z.count}</Text>
              </View>
            </View>
          ))}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            Paquetes ({filteredPackages.length} / {sessionPackages.length})
          </Text>
          <View style={styles.filterChipsRow}>
            <TouchableOpacity
              style={[styles.filterChip, filterMode === 'all' && styles.filterChipActive]}
              onPress={() => setFilterMode('all')}
              activeOpacity={0.8}
            >
              <Text
                style={[styles.filterChipText, filterMode === 'all' && styles.filterChipTextActive]}
              >
                Todos ({sessionPackages.length})
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.filterChip, filterMode === 'noid' && styles.filterChipActive]}
              onPress={() => setFilterMode('noid')}
              activeOpacity={0.8}
            >
              <Text
                style={[styles.filterChipText, filterMode === 'noid' && styles.filterChipTextActive]}
              >
                Sin ID ({noIdCount})
              </Text>
            </TouchableOpacity>
          </View>
          <TextInput
            style={styles.searchInput}
            placeholder="Buscar por código, últimos 4 o colonia..."
            value={searchQuery}
            onChangeText={setSearchQuery}
          />

          {loadingPackages ? (
            <ActivityIndicator color={COLORS.accent} style={{ marginVertical: 14 }} />
          ) : filteredPackages.length === 0 ? (
            <Text style={styles.emptyText}>
              {filterMode === 'noid'
                ? 'No hay paquetes Sin ID en esta sesión.'
                : 'No hay paquetes que coincidan.'}
            </Text>
          ) : (
            filteredPackages.map((pkg) => {
              const zInfo = getZoneById(pkg.zoneId, effectiveZones);
              const isExpanded = expandedPkgId === pkg.id;
              const transferCount = pkg.transferLog?.length ?? 0;
              const isReturned = pkg.status === 'returned';
              const isNoId = isSyntheticNoId(pkg.code);
              const { prefix, last5 } = splitTrackingIdHighlight(pkg.code);

              return (
                <TouchableOpacity
                  key={pkg.id}
                  style={styles.pkgRow}
                  onPress={() => setExpandedPkgId(isExpanded ? null : pkg.id)}
                  activeOpacity={0.8}
                >
                  <View style={styles.pkgRowTop}>
                    <View style={styles.pkgRowLeft}>
                      <View style={[styles.zoneDot, { backgroundColor: zInfo.colorHex }]} />
                      {isNoId ? (
                        <View style={styles.noIdBadgeRow}>
                          <View style={styles.noIdBadge}>
                            <Text style={styles.noIdBadgeText}>Sin ID</Text>
                          </View>
                          <Text style={styles.pkgCodePrefix}>{pkg.code}</Text>
                        </View>
                      ) : (
                        <Text style={styles.pkgCode}>
                          #{prefix ? <Text style={styles.pkgCodePrefix}>{prefix}</Text> : null}
                          <Text style={styles.pkgCodeLast5}>{last5}</Text>
                        </Text>
                      )}
                    </View>
                    <Text
                      style={[
                        styles.pkgStatus,
                        isReturned && { color: COLORS.error },
                      ]}
                    >
                      {STATUS_LABELS[pkg.status] || pkg.status}
                    </Text>
                  </View>

                  <View style={styles.pkgRowMiddle}>
                    <View style={{ flex: 1, marginRight: 8 }}>
                      <Text style={styles.pkgMeta}>
                        {zInfo.zoneName} ({zInfo.driverName})
                      </Text>
                      <Text style={styles.pkgMeta}>
                        Por {pkg.scannedBy} ({formatTime(pkg.scannedAt)})
                        {transferCount > 0 ? ` · ${transferCount} cambio(s)` : ''}
                        {pkg.reconciledFrom ? ' · Guía vinculada' : ''}
                      </Text>
                    </View>
                    {!isReturned && (
                      <View style={styles.pkgActionsRow}>
                        {isNoId && (
                          <TouchableOpacity
                            style={styles.linkGuideButton}
                            onPress={() => handleOpenReconcile(pkg)}
                            activeOpacity={0.8}
                          >
                            <Text style={styles.linkGuideButtonText}>Vincular guía</Text>
                          </TouchableOpacity>
                        )}
                        <TouchableOpacity
                          style={styles.reassignButton}
                          onPress={() => handleOpenReassign(pkg)}
                          activeOpacity={0.8}
                        >
                          <Text style={styles.reassignButtonText}>Cambiar colonia</Text>
                        </TouchableOpacity>
                      </View>
                    )}
                  </View>

                  {isExpanded && transferCount > 0 && (
                    <View style={styles.transferLogBox}>
                      {pkg.transferLog.map((t, idx) => {
                        const fromZ = getZoneById(t.fromZoneId, effectiveZones);
                        const toZ = getZoneById(t.toZoneId, effectiveZones);
                        return (
                          <Text key={`${t.at}_${idx}`} style={styles.transferLogLine}>
                            • {fromZ.zoneName} → {toZ.zoneName} ({t.toDriver}) por {t.by}
                          </Text>
                        );
                      })}
                    </View>
                  )}
                </TouchableOpacity>
              );
            })
          )}
        </View>

        {/* MODAL: REASSIGN COLONIA (ACTIVE PACKAGES ONLY) */}
        <Modal
          visible={reassigningPkg !== null}
          transparent
          animationType="slide"
          onRequestClose={() => !reassignBusy && setReassigningPkg(null)}
        >
          <View style={styles.modalOverlay}>
            <View style={styles.modalContent}>
              <Text style={styles.modalTitle}>Cambiar Colonia</Text>
              {reassigningPkg && (() => {
                const { prefix, last5 } = splitTrackingIdHighlight(reassigningPkg.code);
                const curZ = getZoneById(reassigningPkg.zoneId, effectiveZones);
                return (
                  <View style={styles.reassignTrackingBox}>
                    <Text style={styles.reassignTrackingLabel}>Guía</Text>
                    <Text>
                      {prefix ? <Text style={styles.modalPrefix}>{prefix}</Text> : null}
                      <Text style={styles.modalLast5}>{last5}</Text>
                    </Text>
                    <View style={styles.reassignCurrentRow}>
                      <View style={[styles.zoneDot, { backgroundColor: curZ.colorHex }]} />
                      <Text style={styles.reassignCurrentText}>
                        Actual: {curZ.zoneName}
                      </Text>
                    </View>
                  </View>
                );
              })()}

              <TextInput
                style={styles.searchInput}
                placeholder="Filtrar colonia..."
                value={reassignFilter}
                onChangeText={setReassignFilter}
              />

              <ScrollView style={styles.reassignZoneList} contentContainerStyle={{ gap: 6 }}>
                {filteredReassignZones.map((zone) => {
                  const isCurrent =
                    reassigningPkg?.zoneId === zone.id &&
                    reassigningPkg?.status !== 'needs_review';
                  const driverLabel = formatDriverLabel(getAssignedDriver(zone));
                  return (
                    <TouchableOpacity
                      key={zone.id}
                      style={[
                        styles.reassignZoneOption,
                        isCurrent && styles.reassignZoneOptionCurrent,
                      ]}
                      disabled={reassignBusy || isCurrent}
                      onPress={() => void handleConfirmReassign(zone)}
                      activeOpacity={0.8}
                    >
                      <View style={[styles.zoneDot, { backgroundColor: zone.colorHex }]} />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.zoneName} numberOfLines={1}>{zone.name}</Text>
                        <Text style={styles.zoneDriver} numberOfLines={1}>{driverLabel}</Text>
                      </View>
                      {isCurrent && (
                        <Text style={styles.currentBadgeText}>Actual</Text>
                      )}
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>

              <View style={styles.modalFooter}>
                <Button
                  title={reassignBusy ? 'Guardando...' : 'Cancelar'}
                  color="red"
                  disabled={reassignBusy}
                  onPress={() => setReassigningPkg(null)}
                />
              </View>
            </View>
          </View>
        </Modal>

        {/* MODAL: LINK / RECONCILE REAL TRACKING ID ON NOID-* PACKAGE */}
        <Modal
          visible={reconcilingPkg !== null}
          transparent
          animationType="slide"
          onRequestClose={() => !reconcileBusy && setReconcilingPkg(null)}
        >
          <View style={styles.modalOverlay}>
            <View style={styles.modalContent}>
              <Text style={styles.modalTitle}>Vincular Guía Manual</Text>
              {reconcilingPkg && (() => {
                const curZ = getZoneById(reconcilingPkg.zoneId, effectiveZones);
                return (
                  <View style={styles.reassignTrackingBox}>
                    <Text style={styles.reassignTrackingLabel}>Registro temporal</Text>
                    <Text style={styles.pkgCode}>{reconcilingPkg.code}</Text>
                    <View style={styles.reassignCurrentRow}>
                      <View style={[styles.zoneDot, { backgroundColor: curZ.colorHex }]} />
                      <Text style={styles.reassignCurrentText}>
                        {curZ.zoneName} · {reconcilingPkg.scannedBy} ({formatTime(reconcilingPkg.scannedAt)})
                      </Text>
                    </View>
                  </View>
                );
              })()}

              <Text style={styles.reconcileHint}>
                Ingresa la guía real del paquete para reemplazar el ID temporal sin alterar el conteo de la sesión.
              </Text>
              <TextInput
                style={styles.searchInput}
                placeholder="Ej. 48669439815"
                value={reconcileCodeInput}
                onChangeText={setReconcileCodeInput}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!reconcileBusy}
              />

              <View style={styles.reconcileModalButtons}>
                <TouchableOpacity
                  style={styles.reconcileCancelBtn}
                  disabled={reconcileBusy}
                  onPress={() => setReconcilingPkg(null)}
                >
                  <Text style={styles.reconcileCancelText}>Cancelar</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.reconcileSaveBtn, reconcileBusy && { opacity: 0.6 }]}
                  disabled={reconcileBusy}
                  onPress={() => void handleConfirmReconcile()}
                >
                  <Text style={styles.reconcileSaveText}>
                    {reconcileBusy ? 'Vinculando...' : 'Guardar guía'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>
      </ScrollView>
    );
  }

  // --- RECENT SESSIONS LIST (LAST 30) ---
  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
      <View style={styles.listHeaderRow}>
        <Text style={styles.listTitle}>Historial de Sesiones (Últimas 30)</Text>
        <TouchableOpacity style={styles.refreshButton} onPress={() => void loadSessions()}>
          <Text style={styles.refreshButtonText}>Actualizar</Text>
        </TouchableOpacity>
      </View>

      {loadingSessions && <ActivityIndicator color={COLORS.accent} style={{ marginVertical: 20 }} />}

      {!loadingSessions && sessionsError && (
        <View style={styles.card}>
          <Text style={{ color: COLORS.error, fontSize: 13 }}>{sessionsError}</Text>
        </View>
      )}

      {!loadingSessions && !sessionsError && sessions.length === 0 && (
        <View style={styles.card}>
          <Text style={styles.emptyText}>Aún no hay sesiones registradas.</Text>
        </View>
      )}

      {!loadingSessions &&
        sessions.map((session) => {
          const isCurrent = !!activeSessionId && session.id === activeSessionId;
          return (
            <TouchableOpacity
              key={session.id}
              style={styles.sessionCard}
              onPress={() => void openSessionDetail(session)}
              activeOpacity={0.8}
            >
              <View style={styles.cardHeaderRow}>
                <View style={{ flexShrink: 1, marginRight: 8 }}>
                  <Text style={styles.sessionIdText}>
                    {session.id}{isCurrent ? ' (Actual)' : ''}
                  </Text>
                  <Text style={styles.cardSubtitle}>
                    {formatDateTime(session.createdAt)} · {session.createdBy || '—'}
                  </Text>
                </View>
                <View
                  style={[
                    styles.statusBadge,
                    session.status === 'closed'
                      ? styles.statusBadgeClosed
                      : styles.statusBadgeOpen,
                  ]}
                >
                  <Text style={styles.statusBadgeText}>
                    {session.status === 'closed'
                      ? 'CERRADA'
                      : session.status === 'locked'
                        ? 'BLOQUEADA'
                        : 'ABIERTA'}
                  </Text>
                </View>
              </View>

              <View style={styles.sessionStatsRow}>
                <Text style={styles.sessionStatText}>
                  📦 Escaneados: <Text style={styles.bold}>{session.counts.total}</Text>
                  {session.expectedCount !== null ? ` / ${session.expectedCount}` : ''}
                </Text>
                <Text style={styles.sessionStatText}>
                  ↩️ Devueltos: <Text style={styles.bold}>{session.counts.returned}</Text>
                </Text>
              </View>
            </TouchableOpacity>
          );
        })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1, backgroundColor: COLORS.background },
  content: { padding: 12, paddingBottom: 24 },
  listHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 },
  listTitle: { fontSize: 16, fontWeight: 'bold', color: COLORS.accent },
  refreshButton: { borderWidth: 1, borderColor: COLORS.accent, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: COLORS.white },
  refreshButtonText: { color: COLORS.accent, fontSize: 12, fontWeight: 'bold' },

  detailTopBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 },
  backButton: { backgroundColor: COLORS.accent, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6 },
  backButtonText: { color: COLORS.white, fontSize: 12, fontWeight: 'bold' },
  detailSessionId: { fontSize: 14, fontWeight: 'bold', color: COLORS.accent },

  noticeBanner: { backgroundColor: COLORS.primary, borderWidth: 1, borderColor: COLORS.accent, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8, marginBottom: 10, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  noticeBannerText: { color: COLORS.accent, fontSize: 12, fontWeight: 'bold', flex: 1, marginRight: 8 },
  noticeBannerClose: { color: COLORS.accent, fontSize: 13, fontWeight: 'bold' },

  card: { backgroundColor: COLORS.white, borderRadius: 10, padding: 14, marginBottom: 12, elevation: 2 },
  sessionCard: { backgroundColor: COLORS.white, borderRadius: 10, padding: 14, marginBottom: 10, elevation: 2 },
  cardHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  cardTitle: { fontSize: 16, fontWeight: 'bold', color: COLORS.accent },
  sessionIdText: { fontSize: 15, fontWeight: 'bold', color: COLORS.accent },
  cardSubtitle: { fontSize: 12, color: '#666', marginTop: 2 },
  emptyText: { fontSize: 13, color: '#999', fontStyle: 'italic', marginTop: 4 },

  statusBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  statusBadgeOpen: { backgroundColor: COLORS.success },
  statusBadgeClosed: { backgroundColor: '#666' },
  statusBadgeText: { color: COLORS.white, fontSize: 11, fontWeight: 'bold' },

  sessionStatsRow: { flexDirection: 'row', justifyContent: 'space-between', paddingTop: 8, borderTopWidth: 1, borderColor: '#eee' },
  sessionStatText: { fontSize: 13, color: COLORS.text },
  bold: { fontWeight: 'bold', color: COLORS.accent },

  metricsGrid: { flexDirection: 'row', gap: 8, marginTop: 4 },
  metricBox: { flex: 1, backgroundColor: COLORS.background, borderRadius: 8, paddingVertical: 10, paddingHorizontal: 6, alignItems: 'center' },
  metricValue: { fontSize: 17, fontWeight: 'bold', color: COLORS.accent },
  metricLabel: { fontSize: 11, color: '#666', marginTop: 2 },

  zoneRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8, borderBottomWidth: 1, borderColor: '#eee' },
  zoneRowLeft: { flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 8 },
  zoneDot: { width: 10, height: 10, borderRadius: 5, marginRight: 8, flexShrink: 0 },
  zoneName: { fontSize: 14, fontWeight: '600', color: COLORS.text },
  zoneDriver: { fontSize: 12, color: '#666' },
  zoneCountPill: { backgroundColor: COLORS.background, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4, minWidth: 36, alignItems: 'center' },
  zoneCountText: { fontSize: 14, fontWeight: 'bold', color: COLORS.accent },

  filterChipsRow: { flexDirection: 'row', gap: 8, marginTop: 8 },
  filterChip: { paddingHorizontal: 11, paddingVertical: 6, borderRadius: 16, borderWidth: 1, borderColor: COLORS.accent, backgroundColor: COLORS.white },
  filterChipActive: { backgroundColor: COLORS.accent },
  filterChipText: { fontSize: 12, fontWeight: 'bold', color: COLORS.accent },
  filterChipTextActive: { color: COLORS.white },
  searchInput: { borderWidth: 1, borderColor: '#ccc', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, marginTop: 8, marginBottom: 8, fontSize: 14 },
  pkgRow: { paddingVertical: 9, borderBottomWidth: 1, borderColor: '#eee' },
  pkgRowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  pkgRowLeft: { flexDirection: 'row', alignItems: 'center', flexShrink: 1 },
  noIdBadgeRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  noIdBadge: { backgroundColor: COLORS.primary, borderWidth: 1, borderColor: COLORS.accent, borderRadius: 5, paddingHorizontal: 6, paddingVertical: 1 },
  noIdBadgeText: { fontSize: 10, fontWeight: 'bold', color: COLORS.accent },
  pkgRowMiddle: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 3 },
  pkgActionsRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pkgCode: { fontSize: 14, fontWeight: '600', color: COLORS.text },
  pkgCodePrefix: { fontSize: 13, color: '#666', fontWeight: '500' },
  pkgCodeLast5: { fontSize: 16, color: COLORS.accent, fontWeight: 'bold' },
  pkgStatus: { fontSize: 11, fontWeight: 'bold', color: COLORS.accent },
  pkgMeta: { fontSize: 12, color: '#666', marginTop: 2 },
  linkGuideButton: { backgroundColor: COLORS.primary, borderWidth: 1, borderColor: COLORS.accent, borderRadius: 6, paddingHorizontal: 9, paddingVertical: 5 },
  linkGuideButtonText: { color: COLORS.accent, fontSize: 11, fontWeight: 'bold' },
  reassignButton: { borderWidth: 1, borderColor: COLORS.accent, borderRadius: 6, paddingHorizontal: 9, paddingVertical: 5, backgroundColor: COLORS.white },
  reassignButtonText: { color: COLORS.accent, fontSize: 11, fontWeight: 'bold' },
  reconcileHint: { fontSize: 12, color: '#555', marginTop: 6 },
  reconcileModalButtons: { flexDirection: 'row', gap: 10, marginTop: 6 },
  reconcileCancelBtn: { flex: 1, borderWidth: 1, borderColor: '#ccc', borderRadius: 8, paddingVertical: 10, alignItems: 'center', backgroundColor: COLORS.white },
  reconcileCancelText: { fontSize: 13, fontWeight: 'bold', color: COLORS.text },
  reconcileSaveBtn: { flex: 1, borderRadius: 8, paddingVertical: 10, alignItems: 'center', backgroundColor: COLORS.accent },
  reconcileSaveText: { fontSize: 13, fontWeight: 'bold', color: COLORS.white },
  transferLogBox: { marginTop: 6, paddingTop: 6, borderTopWidth: 1, borderColor: '#eee' },
  transferLogLine: { fontSize: 12, color: COLORS.text, marginTop: 2 },

  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'center', alignItems: 'center', padding: 16 },
  modalContent: { backgroundColor: COLORS.white, padding: 18, borderRadius: 12, width: '100%', maxHeight: '85%' },
  modalTitle: { fontSize: 18, fontWeight: 'bold', color: COLORS.accent, marginBottom: 10 },
  reassignTrackingBox: { backgroundColor: COLORS.background, borderRadius: 8, padding: 10, alignItems: 'center', marginBottom: 6, borderWidth: 1, borderColor: '#e5e5e5' },
  reassignTrackingLabel: { fontSize: 11, color: '#666', marginBottom: 2 },
  modalPrefix: { fontSize: 15, color: '#666', fontWeight: '500' },
  modalLast5: { fontSize: 24, color: COLORS.accent, fontWeight: 'bold', letterSpacing: 1 },
  reassignCurrentRow: { flexDirection: 'row', alignItems: 'center', marginTop: 6 },
  reassignCurrentText: { fontSize: 12, color: COLORS.text, fontWeight: '600' },
  reassignZoneList: { maxHeight: 240, marginBottom: 10 },
  reassignZoneOption: { flexDirection: 'row', alignItems: 'center', backgroundColor: COLORS.background, borderWidth: 1, borderColor: '#e0e0e0', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10 },
  reassignZoneOptionCurrent: { opacity: 0.55, borderColor: COLORS.accent },
  currentBadgeText: { fontSize: 11, fontWeight: 'bold', color: COLORS.accent },
  modalFooter: { marginTop: 4 },
});
