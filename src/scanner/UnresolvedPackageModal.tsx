import React, { useMemo, useState } from 'react';
import {
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { basicNormalize } from '../../utils/coloniaNormalizer';
import { COLORS } from '../theme/colors';
import {
  splitTrackingIdHighlight,
  type DynamicZoneEntry,
  type ParsedMeliLabel,
} from './types';

interface UnresolvedPackageModalProps {
  visible: boolean;
  parsedLabel: ParsedMeliLabel | null;
  zones: DynamicZoneEntry[];
  queueCount?: number;
  onRetryScan: () => void;
  onSelectZone: (zone: DynamicZoneEntry) => void;
  onSendToNeedsReview: () => void;
  onCancel: () => void;
}

export default function UnresolvedPackageModal({
  visible,
  parsedLabel,
  zones,
  queueCount = 0,
  onRetryScan,
  onSelectZone,
  onSendToNeedsReview,
  onCancel,
}: UnresolvedPackageModalProps) {
  const [filterText, setFilterText] = useState('');

  const { prefix, last5 } = splitTrackingIdHighlight(parsedLabel?.trackingId ?? '');

  const filteredZones = useMemo(() => {
    const q = basicNormalize(filterText);
    const cp = parsedLabel?.postalCode ?? null;

    const list = zones.filter((zone) => {
      if (!q) return true;
      const haystack = basicNormalize(
        [zone.name, zone.colonia ?? '', zone.driverName ?? '', ...(zone.aliases ?? [])].join(' ')
      );
      return haystack.includes(q);
    });

    // When OCR read a destination CP, float matching-CP zones first while preserving numeric order
    if (!cp) return list;
    const cpMatches: DynamicZoneEntry[] = [];
    const others: DynamicZoneEntry[] = [];
    for (const z of list) {
      if (z.postalCodes?.includes(cp)) cpMatches.push(z);
      else others.push(z);
    }
    return [...cpMatches, ...others];
  }, [zones, filterText, parsedLabel?.postalCode]);

  const handleCloseAction = (cb: () => void) => {
    setFilterText('');
    cb();
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={() => handleCloseAction(onCancel)}>
      <View style={styles.overlay}>
        <View style={styles.card}>
          <View style={styles.titleRow}>
            <Text style={styles.title}>Asignar Zona / Colonia</Text>
            {queueCount > 1 ? (
              <View style={styles.queueBadge}>
                <Text style={styles.queueBadgeText}>{queueCount} pendientes</Text>
              </View>
            ) : null}
          </View>

          {/* Tracking ID with last 5 digits highlighted matching physical MELI labels */}
          <View style={styles.trackingBox}>
            <Text style={styles.trackingLabel}>Guía</Text>
            <Text style={styles.trackingLine}>
              {prefix ? <Text style={styles.trackingPrefix}>{prefix}</Text> : null}
              <Text style={styles.trackingLast5}>{last5}</Text>
            </Text>

            {(parsedLabel?.rawColoniaHint || parsedLabel?.postalCode) && (
              <View style={styles.hintsRow}>
                {parsedLabel?.rawColoniaHint ? (
                  <View style={styles.hintPill}>
                    <Text style={styles.hintPillText}>OCR: {parsedLabel.rawColoniaHint}</Text>
                  </View>
                ) : null}
                {parsedLabel?.postalCode ? (
                  <View style={styles.hintPill}>
                    <Text style={styles.hintPillText}>CP: {parsedLabel.postalCode}</Text>
                  </View>
                ) : null}
              </View>
            )}

            {!parsedLabel?.rawColoniaHint && parsedLabel?.rawSnippet ? (
              <Text style={styles.rawSnippetText} numberOfLines={2}>
                Texto leído: {parsedLabel.rawSnippet}
              </Text>
            ) : null}
          </View>

          {/* Primary Action 1: Retry Scan */}
          <TouchableOpacity
            style={styles.retryButton}
            onPress={() => handleCloseAction(onRetryScan)}
            activeOpacity={0.85}
          >
            <Text style={styles.retryButtonText}>🔄 Reintentar escaneo</Text>
          </TouchableOpacity>

          {/* Search filter for scaling beyond 6 colonias */}
          <TextInput
            style={styles.searchInput}
            placeholder="Filtrar zona o colonia..."
            value={filterText}
            onChangeText={setFilterText}
          />

          {/* Primary Action 2: Scrollable Zone / Colonia Selector */}
          <ScrollView style={styles.zoneList} contentContainerStyle={styles.zoneListContent}>
            {filteredZones.length === 0 ? (
              <Text style={styles.emptyText}>No se encontraron zonas con ese filtro.</Text>
            ) : (
              filteredZones.map((zone) => (
                <TouchableOpacity
                  key={zone.id}
                  style={styles.zoneOption}
                  onPress={() => handleCloseAction(() => onSelectZone(zone))}
                  activeOpacity={0.8}
                >
                  <View style={[styles.zoneDot, { backgroundColor: zone.color }]} />
                  <View style={styles.zoneOptionTextWrap}>
                    <Text style={styles.zoneOptionName} numberOfLines={1}>
                      {zone.name}
                    </Text>
                    {zone.driverName ? (
                      <Text style={styles.zoneOptionMeta} numberOfLines={1}>
                        {zone.driverName}
                        {zone.postalCodes && zone.postalCodes.length > 0
                          ? ` · CP ${zone.postalCodes.join(', ')}`
                          : ''}
                      </Text>
                    ) : null}
                  </View>
                </TouchableOpacity>
              ))
            )}
          </ScrollView>

          {/* Secondary subtle escape: Send to Needs Review */}
          <View style={styles.footerRow}>
            <TouchableOpacity
              style={styles.cancelButton}
              onPress={() => handleCloseAction(onCancel)}
            >
              <Text style={styles.cancelButtonText}>Cancelar</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.needsReviewEscape}
              onPress={() => handleCloseAction(onSendToNeedsReview)}
            >
              <Text style={styles.needsReviewEscapeText}>Enviar a Por Revisar</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 16,
  },
  card: {
    backgroundColor: COLORS.white,
    borderRadius: 12,
    padding: 18,
    width: '100%',
    maxHeight: '88%',
    elevation: 6,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
    gap: 8,
  },
  title: {
    fontSize: 18,
    fontWeight: 'bold',
    color: COLORS.accent,
  },
  queueBadge: {
    backgroundColor: COLORS.primary,
    borderRadius: 12,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderWidth: 1,
    borderColor: COLORS.accent,
  },
  queueBadgeText: {
    fontSize: 11,
    fontWeight: 'bold',
    color: COLORS.accent,
  },
  trackingBox: {
    backgroundColor: COLORS.background,
    borderRadius: 8,
    padding: 10,
    borderWidth: 1,
    borderColor: '#e5e5e5',
    marginBottom: 12,
    alignItems: 'center',
  },
  trackingLabel: {
    fontSize: 11,
    color: '#666',
    marginBottom: 2,
  },
  trackingLine: {
    textAlign: 'center',
  },
  trackingPrefix: {
    fontSize: 16,
    color: '#666',
    fontWeight: '500',
  },
  trackingLast5: {
    fontSize: 26,
    color: COLORS.accent,
    fontWeight: 'bold',
    letterSpacing: 1,
  },
  hintsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 6,
    marginTop: 8,
  },
  hintPill: {
    backgroundColor: COLORS.primary,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  hintPillText: {
    fontSize: 12,
    fontWeight: 'bold',
    color: COLORS.accent,
  },
  rawSnippetText: {
    fontSize: 11,
    color: '#666',
    marginTop: 6,
    textAlign: 'center',
  },
  retryButton: {
    backgroundColor: COLORS.accent,
    paddingVertical: 11,
    borderRadius: 8,
    alignItems: 'center',
    marginBottom: 10,
  },
  retryButtonText: {
    color: COLORS.white,
    fontWeight: 'bold',
    fontSize: 14,
  },
  searchInput: {
    borderWidth: 1,
    borderColor: '#ccc',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    marginBottom: 8,
  },
  zoneList: {
    maxHeight: 240,
    marginBottom: 10,
  },
  zoneListContent: {
    gap: 6,
  },
  zoneOption: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.background,
    borderWidth: 1,
    borderColor: '#e0e0e0',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  zoneDot: {
    width: 11,
    height: 11,
    borderRadius: 6,
    marginRight: 10,
    flexShrink: 0,
  },
  zoneOptionTextWrap: {
    flex: 1,
  },
  zoneOptionName: {
    fontSize: 14,
    fontWeight: 'bold',
    color: COLORS.text,
  },
  zoneOptionMeta: {
    fontSize: 11,
    color: '#666',
    marginTop: 1,
  },
  emptyText: {
    textAlign: 'center',
    color: '#999',
    fontStyle: 'italic',
    paddingVertical: 16,
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingTop: 6,
    borderTopWidth: 1,
    borderColor: '#eee',
  },
  cancelButton: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#ccc',
    backgroundColor: COLORS.white,
  },
  cancelButtonText: {
    color: '#666',
    fontWeight: '600',
    fontSize: 13,
  },
  needsReviewEscape: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: COLORS.accent,
    backgroundColor: COLORS.white,
  },
  needsReviewEscapeText: {
    color: COLORS.accent,
    fontWeight: '600',
    fontSize: 13,
  },
});
