import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { StyleSheet, Text, View, TextInput, TouchableOpacity, FlatList, SafeAreaView, Modal, Button, Alert, AppState, Animated, type GestureResponderEvent } from 'react-native';
import { Camera, useCameraDevice, useCameraFormat, useCameraPermission, type CameraRuntimeError } from 'react-native-vision-camera';
import AsyncStorage from '@react-native-async-storage/async-storage';
import QRCode from 'react-native-qrcode-svg';
import uuid from 'react-native-uuid';
import { ColoniaNormalizer } from './utils/coloniaNormalizer';
import catalogo from './data/catalogo_colonias.json';
import {
  AlreadyReturnedError,
  DEFAULT_ZONES,
  PackageNotFoundError,
  UNASSIGNED_ZONE_FALLBACK,
  buildParticipantKey,
  buildZoneLookupIndex,
  cacheSessionZones,
  createSession,
  formatDriverLabel,
  getAssignedDriver,
  getCachedSessionZones,
  getCachedZones,
  getZoneById,
  joinSession,
  loadAgencyZones,
  lookupZoneFast,
  markPackageReturned,
  subscribeSessionLiveFeed,
  subscribeSessionSummary,
  updateSessionStatus,
  zonesToDynamicEntries,
  type LiveFeedPackage,
  type PackageStatus,
  type ResolvedZone,
  type SessionDoc,
  type ZoneLookupIndex,
  type ZonesMap,
} from './src/services/firestoreService';
import { useScanOutbox, type OutboxConflict } from './src/hooks/useScanOutbox';
import { useNetworkStatus } from './src/hooks/useNetworkStatus';
import {
  ERROR_FLASH_COLOR_HEX,
  ERROR_FLASH_DURATION_MS,
  VALID_FLASH_DURATION_MS,
  clearPendingFeedbackHaptics,
  triggerHarshDuplicateHaptic,
  triggerValidScanHaptic,
  triggerWarningUnresolvedHaptic,
} from './src/utils/scanFeedback';
import { COLORS } from './src/theme/colors';
import ManagerDashboard from './src/components/ManagerDashboard';
import SessionHistoryView from './src/components/SessionHistoryView';
import TeamRosterDrawer, { type TeamRosterMember } from './src/components/TeamRosterDrawer';
import { useMeliScanner } from './src/scanner/useMeliScanner';
import { isSyntheticNoId } from './src/scanner/trackingIdExtractor';
import {
  getUnresolvedQueueStorageKey,
  sanitizeUnresolvedQueue,
} from './src/scanner/zoneCatalogUtils';
import UnresolvedPackageModal from './src/scanner/UnresolvedPackageModal';
import type { DynamicZoneEntry, ParsedMeliLabel } from './src/scanner/types';

const normalizer = new ColoniaNormalizer(catalogo as any);
const INITIAL_ZONE_INDEX = buildZoneLookupIndex(DEFAULT_ZONES, catalogo as any);

const SESSION_STORAGE_KEY = '@escanermeli/active_session';
const HUD_IDLE_CLEAR_MS = 1200;
const SUCCESS_TOAST_MS = 550;
const MODE_ACTION_TOAST_MS = 950;
const ERROR_TOAST_MS = 1400;
const CONFLICT_BANNER_MS = 6000;

const SCAN_MODES: Array<{ key: ScanMode; label: string }> = [
  { key: 'sort', label: 'Sort' },
  { key: 'return', label: 'Return' },
];

interface ScanStatusState {
  type: 'success' | 'error' | null;
  message: string;
  zone?: ResolvedZone | null;
}

type UserRole = 'leader' | 'operator';
type ScanMode = 'sort' | 'return';
type ActiveTab = 'scanner' | 'manager' | 'history';

interface SavedSession {
  sessionId: string;
  operatorName: string;
  role: UserRole;
}

export default function App() {
  const [operatorName, setOperatorName] = useState('');
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [scannedCount, setScannedCount] = useState(0);

  // Roles y Equipo
  const [role, setRole] = useState<UserRole | null>(null);
  const [sessionId, setSessionId] = useState('');
  const [scanMode, setScanMode] = useState<ScanMode>('sort');
  const [activeTab, setActiveTab] = useState<ActiveTab>('scanner');
  const [expectedCountInput, setExpectedCountInput] = useState('');
  const [loginHistoryVisible, setLoginHistoryVisible] = useState(false);
  const [lookupScanActive, setLookupScanActive] = useState(false);
  const [lookupPrefillCode, setLookupPrefillCode] = useState<string | null>(null);
  const [joinCameraVisible, setJoinCameraVisible] = useState(false);
  const [leaderQRVisible, setLeaderQRVisible] = useState(false);
  const [rosterDrawerVisible, setRosterDrawerVisible] = useState(false);
  const [sessionSummary, setSessionSummary] = useState<SessionDoc | null>(null);
  const [savedSession, setSavedSession] = useState<SavedSession | null>(null);

  // Synced refs to prevent stale closures in async scanner callbacks
  const sessionRef = useRef({
    sessionId: '',
    operatorName: '',
    role: null as UserRole | null,
    scanMode: 'sort' as ScanMode,
    lookupScanActive: false,
  });
  sessionRef.current = {
    sessionId,
    operatorName,
    role,
    scanMode,
    lookupScanActive,
  };

  // Cámara (con soporte multi-cámara ultra gran angular 0.6x cuando el equipo lo soporta)
  const { hasPermission, requestPermission } = useCameraPermission();
  const multiBackDevice = useCameraDevice('back', {
    physicalDevices: ['ultra-wide-angle-camera', 'wide-angle-camera'],
  });
  const fallbackBackDevice = useCameraDevice('back');
  const [manualDevice, setManualDevice] = useState<any>(null);
  const device = manualDevice || multiBackDevice || fallbackBackDevice;
  const format = useCameraFormat(device, [
    { videoResolution: { width: 1920, height: 1080 } },
    { fps: 20 },
  ]);
  const cameraFps = format ? Math.max(format.minFps, Math.min(20, format.maxFps)) : undefined;
  const supportsUltraWide = !!device && device.minZoom < device.neutralZoom - 0.05;
  const [zoomPreset, setZoomPreset] = useState<'wide' | 'normal'>('normal');
  const wideZoomTarget = device
    ? Math.max(device.minZoom, Number((device.neutralZoom * 0.6).toFixed(2)))
    : 1;
  const cameraZoom = device
    ? zoomPreset === 'wide' && supportsUltraWide
      ? wideZoomTarget
      : device.neutralZoom
    : undefined;
  const wideZoomLabel =
    device && supportsUltraWide
      ? `${Math.max(0.5, Number((wideZoomTarget / device.neutralZoom).toFixed(1)))}x`
      : '0.6x';
  const [cameraKey, setCameraKey] = useState(0);
  const [cameraTimeout, setCameraTimeout] = useState(false);
  const [cameraErrorBanner, setCameraErrorBanner] = useState<string | null>(null);
  const [flashlight, setFlashlight] = useState(false);
  const [focusPoint, setFocusPoint] = useState<{ x: number; y: number } | null>(null);
  const focusRingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapStartRef = useRef<{
    pageX: number;
    pageY: number;
    locationX: number;
    locationY: number;
    at: number;
    invalid: boolean;
  } | null>(null);
  const [scanned, setScanned] = useState(false);
  const [modalVisible, setModalVisible] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [scanStatus, setScanStatus] = useState<ScanStatusState>({ type: null, message: '', zone: null });
  const [hudHint, setHudHint] = useState<string | null>(null);
  const [liveFeed, setLiveFeed] = useState<LiveFeedPackage[]>([]);
  const [zones, setZones] = useState<ZonesMap>(DEFAULT_ZONES);
  const [zoneIndex, setZoneIndex] = useState<ZoneLookupIndex>(INITIAL_ZONE_INDEX);
  const [edgeFlashColor, setEdgeFlashColor] = useState<string | null>(null);
  const edgeFlashOpacity = useRef(new Animated.Value(0)).current;
  const edgeFlashAnimRef = useRef<Animated.CompositeAnimation | null>(null);

  useEffect(() => {
    let timeout: any;
    if (isLoggedIn && hasPermission && !device) {
      timeout = setTimeout(() => setCameraTimeout(true), 3000);
    } else {
      setCameraTimeout(false);
    }
    return () => clearTimeout(timeout);
  }, [isLoggedIn, hasPermission, device]);

  const handleRetryCamera = async () => {
    try {
      const devices = await Camera.getAvailableCameraDevices();
      const backDevice = devices.find(d => d.position === 'back') || devices[0];
      if (backDevice) setManualDevice(backDevice);
      setCameraKey(prev => prev + 1);
    } catch (e) {
      console.warn('Retry camera warning:', e);
    }
  };

  const cameraRef = useRef<Camera | null>(null);
  const [unresolvedLabel, setUnresolvedLabel] = useState<ParsedMeliLabel | null>(null);
  const [unresolvedQueue, setUnresolvedQueue] = useState<ParsedMeliLabel[]>([]);
  const unresolvedQueueRef = useRef<ParsedMeliLabel[]>([]);
  const unresolvedPersistChainRef = useRef<Promise<void>>(Promise.resolve());
  const [unresolvedBanner, setUnresolvedBanner] = useState<ParsedMeliLabel | null>(null);
  const unresolvedBannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const joiningRef = useRef(false);
  const zonesRef = useRef<ZonesMap>(DEFAULT_ZONES);
  const zoneIndexRef = useRef<ZoneLookupIndex>(INITIAL_ZONE_INDEX);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hudClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const conflictTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerEdgeFlash = useCallback(
    (colorHex: string, durationMs: number) => {
      if (edgeFlashAnimRef.current) {
        edgeFlashAnimRef.current.stop();
        edgeFlashAnimRef.current = null;
      }
      setEdgeFlashColor(colorHex);
      edgeFlashOpacity.setValue(1);

      const holdMs = Math.round(durationMs * 0.55);
      const fadeMs = Math.max(80, durationMs - holdMs);
      const anim = Animated.sequence([
        Animated.delay(holdMs),
        Animated.timing(edgeFlashOpacity, {
          toValue: 0,
          duration: fadeMs,
          useNativeDriver: true,
        }),
      ]);
      edgeFlashAnimRef.current = anim;
      anim.start(({ finished }) => {
        if (finished) {
          edgeFlashAnimRef.current = null;
          setEdgeFlashColor(null);
        }
      });
    },
    [edgeFlashOpacity]
  );

  const handleSyncConflict = useCallback(
    (_conflict: OutboxConflict) => {
      triggerHarshDuplicateHaptic();
      triggerEdgeFlash(ERROR_FLASH_COLOR_HEX, ERROR_FLASH_DURATION_MS);
      setScannedCount((prev) => Math.max(0, prev - 1));
    },
    [triggerEdgeFlash]
  );

  const {
    pendingCount,
    pendingItems,
    operatorScanCounts,
    isOnline: outboxIsOnline,
    lastConflict,
    dismissConflict,
    isCodeScanned,
    isCodePending,
    getScannedBy,
    enqueueScan,
    enqueueReassign,
    retrySync,
  } = useScanOutbox({
    sessionId,
    isActive: isLoggedIn,
    onConflict: handleSyncConflict,
  });

  const handleNetworkReconnect = useCallback(() => {
    retrySync();
    const active = sessionRef.current;
    if (active.sessionId && active.operatorName && active.role) {
      joinSession(active.sessionId, active.operatorName, active.role).catch(() => {});
    }
  }, [retrySync]);

  const {
    isOnline: networkIsOnline,
    checkNow: checkNetworkNow,
    markOffline: markNetworkOffline,
  } = useNetworkStatus({
    enabled: true,
    onReconnect: handleNetworkReconnect,
  });

  useEffect(() => {
    if (!outboxIsOnline) {
      markNetworkOffline();
      void checkNetworkNow();
    }
  }, [outboxIsOnline, markNetworkOffline, checkNetworkNow]);

  const isOnline = networkIsOnline;

  useEffect(() => {
    if (conflictTimerRef.current) {
      clearTimeout(conflictTimerRef.current);
      conflictTimerRef.current = null;
    }
    if (lastConflict) {
      conflictTimerRef.current = setTimeout(() => {
        dismissConflict();
        conflictTimerRef.current = null;
      }, CONFLICT_BANNER_MS);
    }
  }, [lastConflict, dismissConflict]);

  const activeDynamicZones = useMemo(
    () => zonesToDynamicEntries(zones, catalogo as any),
    [zones]
  );

  const applyZones = useCallback((nextZones: ZonesMap) => {
    const nextIndex = buildZoneLookupIndex(nextZones, catalogo as any);
    zonesRef.current = nextZones;
    zoneIndexRef.current = nextIndex;
    setZones(nextZones);
    setZoneIndex(nextIndex);
  }, []);

  const handleCameraError = useCallback((error: CameraRuntimeError) => {
    console.warn('Camera runtime warning:', error.code, error.message);
    if (error.code === 'system/camera-is-restricted') {
      setCameraErrorBanner(
        'Cámara restringida por Android (finaliza llamadas activas o activa el acceso a cámara)'
      );
      return;
    }
    setCameraErrorBanner(`Aviso de cámara (${error.code}): ${error.message}`);
  }, []);

  const displayLiveFeed = useMemo<LiveFeedPackage[]>(() => {
    const seen = new Set<string>();
    const combined: LiveFeedPackage[] = [];

    for (let i = pendingItems.length - 1; i >= 0; i--) {
      const item = pendingItems[i];
      if (seen.has(item.code)) continue;
      seen.add(item.code);
      combined.push({
        id: item.code,
        code: item.code,
        colonia: item.colonia,
        cp: item.cp,
        zoneId: item.zoneId,
        assignedTo: item.assignedTo,
        status: item.status,
        scannedBy: item.scannedBy,
        scannedAt: null,
        updatedAt: null,
        transferLog: [],
      });
    }

    for (const remote of liveFeed) {
      if (seen.has(remote.code)) continue;
      seen.add(remote.code);
      combined.push(remote);
    }

    return combined.slice(0, 5);
  }, [pendingItems, liveFeed]);

  const teamRosterMembers = useMemo<TeamRosterMember[]>(() => {
    const map = new Map<
      string,
      { id: string; name: string; role: 'leader' | 'operator'; joinedAt: string }
    >();

    // 1. Registered participants from session doc
    if (sessionSummary?.participants) {
      for (const p of Object.values(sessionSummary.participants)) {
        map.set(p.id, {
          id: p.id,
          name: p.name,
          role: p.role,
          joinedAt: p.joinedAt,
        });
      }
    }

    // 2. Ensure session creator is represented (backward compatibility for legacy sessions)
    if (sessionSummary?.createdBy) {
      const creatorKey = buildParticipantKey(sessionSummary.createdBy);
      if (!map.has(creatorKey)) {
        map.set(creatorKey, {
          id: creatorKey,
          name: sessionSummary.createdBy,
          role: 'leader',
          joinedAt: '',
        });
      }
    }

    // 3. Ensure current logged-in user appears immediately (even if offline at join time)
    const currentUserTrimmed = operatorName.trim();
    const currentUserKey = currentUserTrimmed ? buildParticipantKey(currentUserTrimmed) : '';
    if (currentUserTrimmed && currentUserKey) {
      const existing = map.get(currentUserKey);
      map.set(currentUserKey, {
        id: currentUserKey,
        name: currentUserTrimmed,
        role: existing?.role === 'leader' || role === 'leader' ? 'leader' : 'operator',
        joinedAt: existing?.joinedAt ?? '',
      });
    }

    // 4. Local pending outbox counts per operator (for optimistic offline scans)
    const pendingByOperator: Record<string, number> = {};
    const pendingNames: Record<string, string> = {};
    for (const item of pendingItems) {
      const k = buildParticipantKey(item.scannedBy);
      pendingByOperator[k] = (pendingByOperator[k] || 0) + 1;
      if (!pendingNames[k]) pendingNames[k] = item.scannedBy;
    }

    // 5. Also include any operator seen in package scans not yet in participants map
    for (const [opKey] of Object.entries(operatorScanCounts)) {
      if (!map.has(opKey)) {
        map.set(opKey, {
          id: opKey,
          name: pendingNames[opKey] || opKey.replace(/_/g, ' '),
          role: 'operator',
          joinedAt: '',
        });
      }
    }

    const summaryByOperator = sessionSummary?.counts.byOperator ?? {};

    return Array.from(map.values())
      .map((member) => {
        const remoteCount = Math.max(
          operatorScanCounts[member.id] ?? 0,
          summaryByOperator[member.id] ?? 0
        );
        const totalForMember = remoteCount + (pendingByOperator[member.id] ?? 0);
        return {
          id: member.id,
          name: member.name,
          role: member.role,
          scannedCount: totalForMember,
          isCurrentUser: member.id === currentUserKey,
        };
      })
      .sort((a, b) => {
        if (a.role !== b.role) return a.role === 'leader' ? -1 : 1;
        if (b.scannedCount !== a.scannedCount) return b.scannedCount - a.scannedCount;
        return a.name.localeCompare(b.name, 'es', { sensitivity: 'base' });
      });
  }, [sessionSummary, operatorName, role, pendingItems, operatorScanCounts]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      if (hudClearTimerRef.current) clearTimeout(hudClearTimerRef.current);
      if (conflictTimerRef.current) clearTimeout(conflictTimerRef.current);
      if (unresolvedBannerTimerRef.current) clearTimeout(unresolvedBannerTimerRef.current);
      if (focusRingTimerRef.current) clearTimeout(focusRingTimerRef.current);
      if (edgeFlashAnimRef.current) edgeFlashAnimRef.current.stop();
      clearPendingFeedbackHaptics();
    };
  }, []);

  // Restaurar sesión guardada al iniciar
  useEffect(() => {
    AsyncStorage.getItem(SESSION_STORAGE_KEY)
      .then((raw) => {
        if (!raw) return;
        const parsed = JSON.parse(raw) as Partial<SavedSession>;
        if (
          parsed.sessionId &&
          parsed.operatorName &&
          (parsed.role === 'leader' || parsed.role === 'operator')
        ) {
          const valid: SavedSession = {
            sessionId: parsed.sessionId,
            operatorName: parsed.operatorName,
            role: parsed.role,
          };
          setSavedSession(valid);
          setOperatorName((prev) => prev || valid.operatorName);
        }
      })
      .catch(() => {});
  }, []);

  const persistSession = (session: SavedSession) => {
    setSavedSession(session);
    AsyncStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session)).catch(() => {});
  };

  const persistUnresolvedQueue = useCallback((targetSessionId: string, items: ParsedMeliLabel[]) => {
    const cleanSessionId = targetSessionId.trim();
    if (!cleanSessionId) return;
    const key = getUnresolvedQueueStorageKey(cleanSessionId);
    const snapshot = sanitizeUnresolvedQueue(items);
    unresolvedPersistChainRef.current = unresolvedPersistChainRef.current
      .then(() =>
        snapshot.length > 0
          ? AsyncStorage.setItem(key, JSON.stringify(snapshot))
          : AsyncStorage.removeItem(key)
      )
      .catch(() => {});
  }, []);

  const clearPersistedUnresolvedQueue = useCallback((targetSessionId?: string | null) => {
    const cleanSessionId = targetSessionId?.trim();
    if (!cleanSessionId) return;
    const key = getUnresolvedQueueStorageKey(cleanSessionId);
    unresolvedPersistChainRef.current = unresolvedPersistChainRef.current
      .then(() => AsyncStorage.removeItem(key))
      .catch(() => {});
  }, []);

  const clearPersistedSession = () => {
    if (savedSession?.sessionId) {
      clearPersistedUnresolvedQueue(savedSession.sessionId);
    }
    setSavedSession(null);
    AsyncStorage.removeItem(SESSION_STORAGE_KEY).catch(() => {});
  };

  const updateHudHint = (next: string | null) => {
    if (hudClearTimerRef.current) {
      clearTimeout(hudClearTimerRef.current);
      hudClearTimerRef.current = null;
    }
    setHudHint((prev) => (prev === next ? prev : next));
    if (next !== null) {
      hudClearTimerRef.current = setTimeout(() => {
        setHudHint(null);
        hudClearTimerRef.current = null;
      }, HUD_IDLE_CLEAR_MS);
    }
  };

  const showScanStatus = (
    type: 'success' | 'error',
    message: string,
    durationMs: number,
    zone: ResolvedZone | null = null
  ) => {
    if (feedbackTimerRef.current) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setScanStatus({ type, message, zone });
    feedbackTimerRef.current = setTimeout(() => {
      setScanStatus({ type: null, message: '', zone: null });
      feedbackTimerRef.current = null;
    }, durationMs);
  };

  // App foreground tracking para isActive
  const appState = useRef(AppState.currentState);
  const [isAppActive, setIsAppActive] = useState(true);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextAppState) => {
      const active = nextAppState === 'active';
      if (!active) {
        flushPendingScansRef.current();
      }
      setIsAppActive(active);
      if (active) setCameraErrorBanner(null);
      appState.current = nextAppState;
    });
    return () => sub.remove();
  }, []);

  // Pedir permisos al montar y cargar catálogo base de zonas en caché + Firestore
  useEffect(() => {
    if (!hasPermission) {
      requestPermission();
    }
    let mounted = true;
    const applyIfMounted = (nextZones: ZonesMap) => {
      if (!mounted || sessionRef.current.sessionId) return;
      applyZones(nextZones);
    };
    getCachedZones().then(applyIfMounted);
    loadAgencyZones().then(applyIfMounted);
    return () => {
      mounted = false;
    };
  }, [applyZones]);

  // Live feed + resumen/participantes/zonas de la sesión activa (caché AsyncStorage + onSnapshot)
  useEffect(() => {
    if (!isLoggedIn || !sessionId) {
      setSessionSummary(null);
      unresolvedQueueRef.current = [];
      setUnresolvedQueue([]);
      setUnresolvedBanner(null);
      return;
    }
    let mounted = true;

    getCachedSessionZones(sessionId).then((cached) => {
      if (mounted && cached) applyZones(cached);
    });

    // Rehydrate persisted local "Sin zona (N)" queue for the active session
    const queueKey = getUnresolvedQueueStorageKey(sessionId);
    AsyncStorage.getItem(queueKey)
      .then((raw) => {
        if (!mounted || sessionRef.current.sessionId !== sessionId) return;
        const restored = raw ? sanitizeUnresolvedQueue(JSON.parse(raw)) : [];
        const mergedMap = new Map<string, ParsedMeliLabel>();
        for (const item of restored) {
          if (!isCodeScanned(item.trackingId)) {
            mergedMap.set(item.trackingId, item);
          }
        }
        for (const item of unresolvedQueueRef.current) {
          if (!isCodeScanned(item.trackingId)) {
            mergedMap.set(item.trackingId, item);
          }
        }
        const merged = Array.from(mergedMap.values());
        unresolvedQueueRef.current = merged;
        setUnresolvedQueue(merged);
        if (restored.length !== merged.length) {
          persistUnresolvedQueue(sessionId, merged);
        }
      })
      .catch(() => {});

    const unsubFeed = subscribeSessionLiveFeed(
      sessionId,
      (feedData) => setLiveFeed(feedData),
      (error) => console.warn('LiveFeed snapshot error:', error)
    );

    const unsubSummary = subscribeSessionSummary(
      sessionId,
      (docData) => {
        if (!mounted) return;
        setSessionSummary(docData);
        if (docData?.zones) {
          void cacheSessionZones(sessionId, docData.zones);
          applyZones(docData.zones);
        }
      },
      (error) => console.warn('Session summary snapshot error:', error)
    );

    return () => {
      mounted = false;
      unsubFeed();
      unsubSummary();
    };
  }, [isLoggedIn, sessionId, applyZones]);

  // --- EQUIPO ---
  const createTeam = async () => {
    const trimmedName = operatorName.trim();
    if (!trimmedName) {
      Alert.alert("Error", "Ingresa tu nombre primero.");
      return;
    }
    if (!hasPermission) {
      const granted = await requestPermission();
      if (!granted) {
        Alert.alert("Error", "Se necesita permiso de cámara para escanear.");
        return;
      }
    }
    const newSessionId = `SESSION-${uuid.v4().toString().slice(0, 6).toUpperCase()}`;
    setOperatorName(trimmedName);
    setSessionId(newSessionId);
    setRole('leader');
    setExpectedCountInput('');
    sessionRef.current = { ...sessionRef.current, sessionId: newSessionId, operatorName: trimmedName, role: 'leader' };
    persistSession({ sessionId: newSessionId, operatorName: trimmedName, role: 'leader' });
    createSession(newSessionId, trimmedName, null, zonesRef.current).catch(() => {});
    setLeaderQRVisible(true);
  };

  const joinTeam = async () => {
    const trimmedName = operatorName.trim();
    if (!trimmedName) {
      Alert.alert("Error", "Ingresa tu nombre primero.");
      return;
    }
    if (!hasPermission) {
      const granted = await requestPermission();
      if (!granted) {
        Alert.alert("Error", "Se necesita permiso de cámara.");
        return;
      }
    }
    joiningRef.current = false;
    setOperatorName(trimmedName);
    setRole('operator');
    sessionRef.current = { ...sessionRef.current, operatorName: trimmedName, role: 'operator' };
    setJoinCameraVisible(true);
  };

  const handleJoinScan = ({ data }: { data: string }) => {
    if (joiningRef.current) return;
    if (data.startsWith('SESSION-')) {
      joiningRef.current = true;
      const trimmedName = sessionRef.current.operatorName.trim();
      setSessionId(data);
      sessionRef.current = { ...sessionRef.current, sessionId: data, role: 'operator' };
      persistSession({ sessionId: data, operatorName: trimmedName, role: 'operator' });
      joinSession(data, trimmedName, 'operator').catch(() => {});
      setJoinCameraVisible(false);
      setTimeout(() => {
        setIsLoggedIn(true);
        joiningRef.current = false;
      }, 600);
    } else {
      Alert.alert("Error", "Código QR no válido para unirse.");
    }
  };

  const startLeaderSession = () => {
    const active = sessionRef.current;
    if (active.sessionId && active.operatorName) {
      persistSession({ sessionId: active.sessionId, operatorName: active.operatorName, role: 'leader' });
      const trimmedMeta = expectedCountInput.trim();
      if (trimmedMeta !== '') {
        const parsed = Number(trimmedMeta);
        if (Number.isFinite(parsed) && parsed >= 0) {
          createSession(active.sessionId, active.operatorName, Math.floor(parsed)).catch(() => {});
        }
      }
    }
    setLeaderQRVisible(false);
    setActiveTab('scanner');
    setIsLoggedIn(true);
  };

  const restoreSavedSession = async () => {
    if (!savedSession) return;
    if (!hasPermission) {
      const granted = await requestPermission();
      if (!granted) {
        Alert.alert("Error", "Se necesita permiso de cámara para escanear.");
        return;
      }
    }
    setOperatorName(savedSession.operatorName);
    setSessionId(savedSession.sessionId);
    setRole(savedSession.role);
    sessionRef.current = {
      ...sessionRef.current,
      sessionId: savedSession.sessionId,
      operatorName: savedSession.operatorName,
      role: savedSession.role,
    };
    joinSession(savedSession.sessionId, savedSession.operatorName, savedSession.role).catch(() => {});
    setIsLoggedIn(true);
  };

  const handleLeaveOrEndSession = () => {
    const active = sessionRef.current;
    const isLeader = active.role === 'leader';
    Alert.alert(
      isLeader ? 'Finalizar sesión' : 'Salir de la sesión',
      isLeader
        ? `¿Deseas cerrar la sesión ${active.sessionId}? Los operadores ya no deberían escanear en esta sesión.`
        : `¿Deseas salir de la sesión ${active.sessionId}?`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: isLeader ? 'Finalizar' : 'Salir',
          style: 'destructive',
          onPress: () => {
            // Flush any buffered colonia-only package BEFORE closing session so it is not lost
            flushPendingScansRef.current();
            if (isLeader && active.sessionId) {
              updateSessionStatus(active.sessionId, 'closed', active.operatorName).catch(() => {});
            }
            clearPersistedUnresolvedQueue(active.sessionId);
            clearPersistedSession();
            resetScannerStateRef.current();
            updateHudHint(null);
            dismissConflict();
            if (feedbackTimerRef.current) {
              clearTimeout(feedbackTimerRef.current);
              feedbackTimerRef.current = null;
            }
            if (unresolvedBannerTimerRef.current) {
              clearTimeout(unresolvedBannerTimerRef.current);
              unresolvedBannerTimerRef.current = null;
            }
            if (focusRingTimerRef.current) {
              clearTimeout(focusRingTimerRef.current);
              focusRingTimerRef.current = null;
            }
            if (edgeFlashAnimRef.current) {
              edgeFlashAnimRef.current.stop();
              edgeFlashAnimRef.current = null;
            }
            setEdgeFlashColor(null);
            setScanStatus({ type: null, message: '', zone: null });
            setUnresolvedLabel(null);
            unresolvedQueueRef.current = [];
            setUnresolvedQueue([]);
            setUnresolvedBanner(null);
            setFocusPoint(null);
            setZoomPreset('normal');
            setModalVisible(false);
            setLeaderQRVisible(false);
            setRosterDrawerVisible(false);
            setSessionSummary(null);
            setManualCode('');
            setLiveFeed([]);
            setScannedCount(0);
            setSessionId('');
            setRole(null);
            setScanMode('sort');
            setActiveTab('scanner');
            setExpectedCountInput('');
            setLookupScanActive(false);
            setLookupPrefillCode(null);
            setCameraErrorBanner(null);
            sessionRef.current = {
              sessionId: '',
              operatorName: active.operatorName,
              role: null,
              scanMode: 'sort',
              lookupScanActive: false,
            };
            setScanned(false);
            setIsLoggedIn(false);
          },
        },
      ]
    );
  };

  const resetScannerStateRef = useRef<() => void>(() => {});
  const flushPendingScansRef = useRef<() => void>(() => {});

  const removeFromUnresolvedQueue = useCallback(
    (trackingId: string) => {
      const clean = trackingId.trim();
      if (!clean) return;
      const prev = unresolvedQueueRef.current;
      if (!prev.some((item) => item.trackingId === clean)) return;
      const next = prev.filter((item) => item.trackingId !== clean);
      unresolvedQueueRef.current = next;
      setUnresolvedQueue(next);
      setUnresolvedBanner((curr) => (curr?.trackingId === clean ? null : curr));
      persistUnresolvedQueue(sessionRef.current.sessionId, next);
    },
    [persistUnresolvedQueue]
  );

  // Prune any persisted "Sin zona" entries once synced/scanned by another device
  useEffect(() => {
    if (!isLoggedIn || !sessionId || unresolvedQueueRef.current.length === 0) return;
    const filtered = unresolvedQueueRef.current.filter((item) => !isCodeScanned(item.trackingId));
    if (filtered.length !== unresolvedQueueRef.current.length) {
      unresolvedQueueRef.current = filtered;
      setUnresolvedQueue(filtered);
      setUnresolvedBanner((curr) => (curr && isCodeScanned(curr.trackingId) ? null : curr));
      persistUnresolvedQueue(sessionId, filtered);
    }
  }, [isLoggedIn, sessionId, operatorScanCounts, liveFeed, isCodeScanned, persistUnresolvedQueue]);

  const showUnresolvedBanner = useCallback((item: ParsedMeliLabel) => {
    if (unresolvedBannerTimerRef.current) {
      clearTimeout(unresolvedBannerTimerRef.current);
      unresolvedBannerTimerRef.current = null;
    }
    setUnresolvedBanner(item);
    unresolvedBannerTimerRef.current = setTimeout(() => {
      unresolvedBannerTimerRef.current = null;
      setUnresolvedBanner(null);
    }, 5500);
  }, []);

  const enqueueLocalUnresolved = useCallback(
    (parsed: ParsedMeliLabel) => {
      const cleanId = parsed.trackingId.trim();
      if (!cleanId) return;
      const existingIdx = unresolvedQueueRef.current.findIndex((item) => item.trackingId === cleanId);
      if (existingIdx >= 0) {
        const prev = unresolvedQueueRef.current[existingIdx];
        const merged: ParsedMeliLabel = {
          ...prev,
          rawColoniaHint: parsed.rawColoniaHint ?? prev.rawColoniaHint,
          postalCode: parsed.postalCode ?? prev.postalCode,
          rawSnippet: parsed.rawSnippet ?? prev.rawSnippet,
        };
        const next = unresolvedQueueRef.current.map((item, idx) => (idx === existingIdx ? merged : item));
        unresolvedQueueRef.current = next;
        setUnresolvedQueue(next);
        persistUnresolvedQueue(sessionRef.current.sessionId, next);
        return;
      }

      const next = [...unresolvedQueueRef.current, parsed];
      unresolvedQueueRef.current = next;
      setUnresolvedQueue(next);
      persistUnresolvedQueue(sessionRef.current.sessionId, next);
      triggerWarningUnresolvedHaptic();
      showUnresolvedBanner(parsed);
    },
    [persistUnresolvedQueue, showUnresolvedBanner]
  );

  const openUnresolvedItem = useCallback((item: ParsedMeliLabel) => {
    if (unresolvedBannerTimerRef.current) {
      clearTimeout(unresolvedBannerTimerRef.current);
      unresolvedBannerTimerRef.current = null;
    }
    setUnresolvedBanner(null);
    setUnresolvedLabel(item);
  }, []);

  const handleCameraTouchStart = useCallback((e: GestureResponderEvent) => {
    const touches = e.nativeEvent.touches;
    if (touches.length !== 1) {
      if (tapStartRef.current) tapStartRef.current.invalid = true;
      return;
    }
    const t = touches[0];
    tapStartRef.current = {
      pageX: t.pageX,
      pageY: t.pageY,
      locationX: t.locationX,
      locationY: t.locationY,
      at: Date.now(),
      invalid: false,
    };
  }, []);

  const handleCameraTouchMove = useCallback((e: GestureResponderEvent) => {
    const start = tapStartRef.current;
    if (!start || start.invalid) return;
    if (e.nativeEvent.touches.length > 1) {
      start.invalid = true;
      return;
    }
    const t = e.nativeEvent.touches[0];
    if (!t) return;
    const dx = Math.abs(t.pageX - start.pageX);
    const dy = Math.abs(t.pageY - start.pageY);
    if (dx > 12 || dy > 12) {
      start.invalid = true;
    }
  }, []);

  const handleCameraTouchEnd = useCallback(
    (e: GestureResponderEvent) => {
      const start = tapStartRef.current;
      tapStartRef.current = null;
      if (!start || start.invalid) return;
      if (e.nativeEvent.touches.length > 0) return;
      if (Date.now() - start.at > 300) return;
      if (!device?.supportsFocus || !cameraRef.current) return;

      const x = start.locationX;
      const y = start.locationY;
      setFocusPoint({ x, y });
      if (focusRingTimerRef.current) clearTimeout(focusRingTimerRef.current);
      focusRingTimerRef.current = setTimeout(() => {
        focusRingTimerRef.current = null;
        setFocusPoint(null);
      }, 650);

      try {
        void cameraRef.current.focus({ x, y }).catch(() => {});
      } catch {
        // Ultra-wide or fixed-focus sensors may reject focus requests
      }
    },
    [device]
  );

  const handleSelectScanMode = (nextMode: ScanMode) => {
    setScanMode(nextMode);
    sessionRef.current.scanMode = nextMode;
    resetScannerStateRef.current();
    updateHudHint(null);
  };

  const handleStartQuickLookupScan = () => {
    setLookupScanActive(true);
    sessionRef.current.lookupScanActive = true;
    resetScannerStateRef.current();
    updateHudHint(null);
    setActiveTab('scanner');
  };

  const handleCancelQuickLookupScan = () => {
    setLookupScanActive(false);
    sessionRef.current.lookupScanActive = false;
    resetScannerStateRef.current();
    updateHudHint(null);
    setActiveTab('manager');
  };

  // --- PROCESAMIENTO (Optimista < 1 ms) ---
  const triggerDuplicateFeedback = (code: string, existingBy?: string) => {
    triggerHarshDuplicateHaptic();
    triggerEdgeFlash(ERROR_FLASH_COLOR_HEX, ERROR_FLASH_DURATION_MS);
    showScanStatus(
      'error',
      existingBy
        ? `¡Error!\nPaquete ya registrado por ${existingBy}`
        : '¡Error!\nPaquete ya escaneado en esta sesión',
      ERROR_TOAST_MS
    );
  };

  const resolvePackageZone = (
    colonia: string,
    cp: string | null,
    status: PackageStatus
  ): { resolvedZone: ResolvedZone; canonicalColonia: string } => {
    if (status === 'needs_review') {
      return { resolvedZone: UNASSIGNED_ZONE_FALLBACK, canonicalColonia: colonia };
    }

    const direct = lookupZoneFast(colonia, zoneIndexRef.current);
    if (direct.zoneId !== UNASSIGNED_ZONE_FALLBACK.zoneId) {
      return { resolvedZone: direct, canonicalColonia: colonia };
    }

    const norm = normalizer.normalize(colonia, cp);
    if (norm && norm.matched) {
      return {
        resolvedZone: lookupZoneFast(norm.colonia, zoneIndexRef.current),
        canonicalColonia: norm.colonia,
      };
    }

    return { resolvedZone: UNASSIGNED_ZONE_FALLBACK, canonicalColonia: colonia };
  };

  const processPackage = (
    code: string,
    colonia: string,
    options?: {
      cp?: string | null;
      rawColoniaHint?: string | null;
      status?: PackageStatus;
      zoneOverride?: ResolvedZone;
      skipVisualFeedback?: boolean;
    }
  ) => {
    const { sessionId: activeSessionId, operatorName: activeOperatorName } = sessionRef.current;
    const status = options?.status ?? 'scanned';
    const cp = options?.cp ?? null;
    const rawColoniaHint = options?.rawColoniaHint ?? null;
    const { resolvedZone, canonicalColonia } = options?.zoneOverride
      ? { resolvedZone: options.zoneOverride, canonicalColonia: colonia }
      : resolvePackageZone(colonia, cp, status);

    const result = enqueueScan({
      sessionId: activeSessionId,
      code,
      colonia: canonicalColonia,
      scannedBy: activeOperatorName,
      cp,
      rawColoniaHint,
      zoneId: resolvedZone.zoneId,
      assignedTo: resolvedZone.driverName,
      status,
    });

    if (result.accepted) {
      if (!isSyntheticNoId(code)) {
        removeFromUnresolvedQueue(code);
      }
      if (!options?.skipVisualFeedback) {
        triggerValidScanHaptic();
        triggerEdgeFlash(resolvedZone.colorHex, VALID_FLASH_DURATION_MS);
        const idLabel = isSyntheticNoId(code) ? 'Sin ID' : `#${code}`;
        showScanStatus(
          'success',
          status === 'needs_review'
            ? `✅ Paquete ${idLabel}\nGuardado para revisión (${canonicalColonia})`
            : `✅ Paquete ${idLabel}\nColonia: ${canonicalColonia}`,
          SUCCESS_TOAST_MS,
          resolvedZone
        );
      }
      setScannedCount((prev) => prev + 1);
    } else if (result.reason === 'duplicate') {
      triggerDuplicateFeedback(code, result.existingScannedBy);
    } else {
      triggerHarshDuplicateHaptic();
      triggerEdgeFlash(ERROR_FLASH_COLOR_HEX, ERROR_FLASH_DURATION_MS);
      showScanStatus('error', result.message, ERROR_TOAST_MS);
    }
  };

  const processReturn = async (code: string) => {
    const cleanCode = code.trim();
    const { sessionId: activeSessionId } = sessionRef.current;
    if (!cleanCode) return;

    if (isCodePending(cleanCode)) {
      retrySync();
      triggerHarshDuplicateHaptic();
      triggerEdgeFlash(ERROR_FLASH_COLOR_HEX, ERROR_FLASH_DURATION_MS);
      showScanStatus(
        'error',
        `Paquete #${cleanCode} sincronizando...\nIntenta de nuevo en un momento`,
        ERROR_TOAST_MS
      );
      return;
    }

    setScanned(true);

    try {
      const result = await markPackageReturned({
        sessionId: activeSessionId,
        code: cleanCode,
      });

      triggerValidScanHaptic();
      triggerEdgeFlash(COLORS.success, VALID_FLASH_DURATION_MS);
      showScanStatus(
        'success',
        result.colonia
          ? `Devolución registrada\n#${cleanCode} (${result.colonia})`
          : `Devolución registrada\n#${cleanCode}`,
        MODE_ACTION_TOAST_MS
      );
    } catch (err: any) {
      triggerHarshDuplicateHaptic();
      triggerEdgeFlash(ERROR_FLASH_COLOR_HEX, ERROR_FLASH_DURATION_MS);
      if (err instanceof PackageNotFoundError) {
        showScanStatus('error', `No está en el manifiesto de hoy\n#${cleanCode}`, ERROR_TOAST_MS);
      } else if (err instanceof AlreadyReturnedError) {
        showScanStatus('error', `Ya fue devuelto\n#${cleanCode}`, ERROR_TOAST_MS);
      } else {
        showScanStatus('error', err?.message || 'Error al registrar devolución', ERROR_TOAST_MS);
      }
    } finally {
      setScanned(false);
    }
  };

  // --- SCANNER HOOK (Continuous OCR + QR/1D asymmetric pairing, zero preview freeze) ---
  const {
    codeScanner,
    isCapturing,
    hudMessage: scannerHudMessage,
    flushPendingScans,
    resetScannerState,
  } = useMeliScanner({
    cameraRef,
    scanMode,
    lookupScanActive,
    paused:
      !isLoggedIn ||
      !isAppActive ||
      activeTab !== 'scanner' ||
      modalVisible ||
      unresolvedLabel !== null ||
      leaderQRVisible ||
      rosterDrawerVisible,
    activeZones: activeDynamicZones,
    isCodeAlreadyScanned: isCodeScanned,
    onSortVisualFeedback: (parsed) => {
      const matchedZone = parsed.matchedZoneId ? zonesRef.current[parsed.matchedZoneId] : undefined;
      const resolvedZone: ResolvedZone = matchedZone
        ? {
            zoneId: matchedZone.id,
            zoneName: matchedZone.name,
            colorHex: matchedZone.colorHex,
            driverName: formatDriverLabel(getAssignedDriver(matchedZone)),
          }
        : UNASSIGNED_ZONE_FALLBACK;
      const displayColonia =
        parsed.matchedColonia || matchedZone?.colonias[0] || matchedZone?.name || 'SIN COLONIA';
      triggerValidScanHaptic();
      triggerEdgeFlash(resolvedZone.colorHex, VALID_FLASH_DURATION_MS);
      showScanStatus('success', `✅ Colonia: ${displayColonia}`, SUCCESS_TOAST_MS, resolvedZone);
    },
    onSortCommit: (parsed, meta) => {
      const matchedZone = parsed.matchedZoneId ? zonesRef.current[parsed.matchedZoneId] : undefined;
      const zoneOverride: ResolvedZone | undefined = matchedZone
        ? {
            zoneId: matchedZone.id,
            zoneName: matchedZone.name,
            colorHex: matchedZone.colorHex,
            driverName: formatDriverLabel(getAssignedDriver(matchedZone)),
          }
        : undefined;
      processPackage(
        parsed.trackingId,
        parsed.matchedColonia || matchedZone?.colonias[0] || matchedZone?.name || 'SIN COLONIA',
        {
          cp: parsed.postalCode,
          rawColoniaHint: parsed.rawColoniaHint,
          status: 'scanned',
          zoneOverride,
          skipVisualFeedback: meta.alreadyNotifiedVisual,
        }
      );
    },
    onSortUnresolved: (parsed) => {
      enqueueLocalUnresolved(parsed);
    },
    onSortDuplicate: (trackingId) => {
      triggerDuplicateFeedback(trackingId, getScannedBy(trackingId));
    },
    onReturnBarcode: processReturn,
    onLookupBarcode: (trackingId) => {
      setLookupScanActive(false);
      sessionRef.current.lookupScanActive = false;
      triggerValidScanHaptic();
      setLookupPrefillCode(trackingId);
      setActiveTab('manager');
    },
  });
  resetScannerStateRef.current = resetScannerState;
  flushPendingScansRef.current = flushPendingScans;

  const handleBarCodeScanned = (data: string) => {
    if (scanned || isCapturing) return;
    const cleanCode = data.trim();
    if (!cleanCode) return;

    const activeMode = sessionRef.current.scanMode;
    if (activeMode === 'return') {
      void processReturn(cleanCode);
      return;
    }

    if (isCodeScanned(cleanCode)) {
      triggerDuplicateFeedback(cleanCode, getScannedBy(cleanCode));
      return;
    }
    setUnresolvedLabel({
      trackingId: cleanCode,
      matchedZoneId: null,
      matchedColonia: null,
      rawColoniaHint: null,
      postalCode: null,
      stationCode: null,
    });
  };

  const handleUnresolvedSelectZone = (zone: DynamicZoneEntry) => {
    if (!unresolvedLabel) return;
    const target = unresolvedLabel;
    setUnresolvedLabel(null);
    removeFromUnresolvedQueue(target.trackingId);
    processPackage(target.trackingId, zone.colonia || zone.name, {
      cp: target.postalCode,
      rawColoniaHint: target.rawColoniaHint,
      status: 'scanned',
      zoneOverride: {
        zoneId: zone.id,
        zoneName: zone.name,
        colorHex: zone.color,
        driverName: zone.driverName || UNASSIGNED_ZONE_FALLBACK.driverName,
      },
    });
  };

  const handleUnresolvedNeedsReview = () => {
    if (!unresolvedLabel) return;
    const target = unresolvedLabel;
    setUnresolvedLabel(null);
    removeFromUnresolvedQueue(target.trackingId);
    processPackage(target.trackingId, target.rawColoniaHint || 'SIN COLONIA', {
      cp: target.postalCode,
      rawColoniaHint: target.rawColoniaHint,
      status: 'needs_review',
    });
  };

  const handleUnresolvedRetryScan = () => {
    setUnresolvedLabel(null);
  };

  const handleManualSubmit = () => {
    if (manualCode.trim()) {
      setModalVisible(false);
      handleBarCodeScanned(manualCode);
      setManualCode('');
    }
  };

  // ========== RENDER ==========

  if (!isLoggedIn) {
    // Join Camera para operador
    if (joinCameraVisible) {
      if (!hasPermission || !device) {
        return (
          <SafeAreaView style={styles.container}>
            <View style={styles.header}>
              <Text style={styles.headerText}>Escanea el QR del Líder</Text>
            </View>
            <View style={styles.permissionContainer}>
              <Text style={{ textAlign: 'center', marginBottom: 10 }}>
                {!hasPermission ? 'Se necesita permiso de cámara' : 'Iniciando cámara...'}
              </Text>
              {!hasPermission && <Button onPress={requestPermission} title="Otorgar Permiso" />}
            </View>
            <View style={{ padding: 20 }}>
              <Button title="Cancelar" color="red" onPress={() => setJoinCameraVisible(false)} />
            </View>
          </SafeAreaView>
        );
      }
      return (
        <SafeAreaView style={styles.container}>
          <View style={styles.header}>
            <Text style={styles.headerText}>Escanea el QR del Líder</Text>
          </View>
          <View style={{ flex: 1 }}>
            <Camera
              style={StyleSheet.absoluteFill}
              device={device}
              isActive={isAppActive}
              onError={handleCameraError}
              codeScanner={{
                codeTypes: ['qr'],
                onCodeScanned: (codes) => {
                  if (codes.length > 0 && codes[0].value) handleJoinScan({ data: codes[0].value });
                }
              }}
            />
            {cameraErrorBanner && (
              <TouchableOpacity
                style={styles.cameraWarningBanner}
                onPress={() => setCameraErrorBanner(null)}
                activeOpacity={0.9}
              >
                <Text style={styles.cameraWarningText}>{cameraErrorBanner}</Text>
                <Text style={styles.cameraWarningClose}>✕</Text>
              </TouchableOpacity>
            )}
          </View>
          <View style={{ padding: 20 }}>
            <Button title="Cancelar" color="red" onPress={() => setJoinCameraVisible(false)} />
          </View>
        </SafeAreaView>
      );
    }

    // Historial de sesiones accesible desde Login
    if (loginHistoryVisible) {
      return (
        <SafeAreaView style={styles.container}>
          <View style={styles.headerWrapper}>
            <View style={styles.headerRow}>
              <Text style={styles.headerText}>Historial de Sesiones</Text>
              <TouchableOpacity
                style={styles.headerExitButton}
                onPress={() => setLoginHistoryVisible(false)}
              >
                <Text style={styles.headerExitText}>Volver</Text>
              </TouchableOpacity>
            </View>
          </View>
          <SessionHistoryView zones={zones} />
        </SafeAreaView>
      );
    }

    // QR del Líder
    if (leaderQRVisible) {
      return (
        <SafeAreaView style={styles.loginContainer}>
          <View style={styles.loginCard}>
            <Text style={styles.loginTitle}>Equipo Creado</Text>
            <Text style={styles.loginSubtitle}>Tus operadores deben escanear este código.{'\n'}O presiona "Comenzar" para trabajar solo.</Text>
            <View style={{ marginVertical: 16, alignItems: 'center' }}>
              <QRCode value={sessionId} size={185} />
            </View>
            <Text style={{ fontWeight: 'bold', marginBottom: 14, textAlign: 'center' }}>{sessionId}</Text>
            <TextInput
              style={[styles.input, { marginBottom: 14 }]}
              placeholder="Meta de paquetes (opcional, ej. 150)"
              keyboardType="number-pad"
              value={expectedCountInput}
              onChangeText={setExpectedCountInput}
            />
            <TouchableOpacity style={styles.buttonPrimary} onPress={startLeaderSession}>
              <Text style={styles.buttonText}>Comenzar a Escanear</Text>
            </TouchableOpacity>
          </View>
        </SafeAreaView>
      );
    }

    // Login
    return (
      <View style={styles.loginContainer}>
        <View style={styles.loginCard}>
          <Text style={styles.loginTitle}>📦 Escáner de Paquetes</Text>
          <Text style={styles.loginSubtitle}>Ingresa tu nombre y selecciona tu rol</Text>
          <TextInput
            style={styles.input}
            placeholder="Ej. Juan Pérez"
            value={operatorName}
            onChangeText={setOperatorName}
          />
          <TouchableOpacity style={[styles.buttonPrimary, { marginBottom: 10 }]} onPress={createTeam}>
            <Text style={styles.buttonText}>Crear Equipo (Líder)</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.buttonPrimary, { backgroundColor: '#666' }]} onPress={joinTeam}>
            <Text style={styles.buttonText}>Unirse a Equipo (Operador)</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.historyLinkButton}
            onPress={() => setLoginHistoryVisible(true)}
          >
            <Text style={styles.historyLinkText}>Ver Historial de Sesiones</Text>
          </TouchableOpacity>
          {savedSession && (
            <View style={styles.resumeBox}>
              <Text style={styles.resumeText}>
                Sesión guardada: {savedSession.sessionId} ({savedSession.role === 'leader' ? 'Líder' : 'Operador'})
              </Text>
              <View style={styles.resumeActions}>
                <TouchableOpacity style={styles.resumeButton} onPress={restoreSavedSession}>
                  <Text style={styles.resumeButtonText}>Reanudar</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.discardButton} onPress={clearPersistedSession}>
                  <Text style={styles.discardButtonText}>Descartar</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        </View>
      </View>
    );
  }

  // ========== VISTA PRINCIPAL DE ESCANEO ==========

  return (
    <SafeAreaView style={styles.container}>
      {/* HEADER */}
      <View style={styles.headerWrapper}>
        <View style={styles.headerRow}>
          <View style={styles.headerLeft}>
            <TouchableOpacity
              style={styles.userRosterButton}
              onPress={() => setRosterDrawerVisible(true)}
              activeOpacity={0.7}
            >
              <Text style={styles.headerText} numberOfLines={1}>
                ☰ 👤 {operatorName} | 📦 {scannedCount} ▾
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.syncPill,
                !isOnline
                  ? styles.syncPillOffline
                  : pendingCount > 0
                    ? styles.syncPillSyncing
                    : styles.syncPillOnline,
              ]}
              onPress={() => {
                void checkNetworkNow();
                retrySync();
              }}
              activeOpacity={0.7}
            >
              <View
                style={[
                  styles.syncDot,
                  { backgroundColor: !isOnline ? COLORS.white : pendingCount > 0 ? COLORS.primary : COLORS.success },
                ]}
              />
              <Text
                style={[
                  styles.syncPillText,
                  (!isOnline || pendingCount > 0) && styles.syncPillTextLight,
                ]}
              >
                {!isOnline
                  ? pendingCount > 0
                    ? `Offline · ${pendingCount} queued`
                    : 'Offline'
                  : pendingCount > 0
                    ? `Syncing ${pendingCount}...`
                    : 'Online'}
              </Text>
            </TouchableOpacity>
          </View>
          <View style={styles.headerActions}>
            {role === 'leader' && (
              <TouchableOpacity style={styles.headerActionButton} onPress={() => setLeaderQRVisible(true)}>
                <Text style={styles.headerActionText}>QR</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity style={styles.headerExitButton} onPress={handleLeaveOrEndSession}>
              <Text style={styles.headerExitText}>{role === 'leader' ? 'Finalizar' : 'Salir'}</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* 2-Way Mode Selector: Sort | Return (Scanner Tab Only) */}
        {activeTab === 'scanner' && !lookupScanActive && (
          <View style={styles.modeSelectorRow}>
            {SCAN_MODES.map((mode) => {
              const active = scanMode === mode.key;
              return (
                <TouchableOpacity
                  key={mode.key}
                  style={[styles.modeSegment, active && styles.modeSegmentActive]}
                  onPress={() => handleSelectScanMode(mode.key)}
                  activeOpacity={0.8}
                >
                  <Text style={[styles.modeSegmentText, active && styles.modeSegmentTextActive]}>
                    {mode.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        )}

        {/* Quick Lookup Banner */}
        {activeTab === 'scanner' && lookupScanActive && (
          <View style={styles.lookupScanBanner}>
            <Text style={styles.lookupScanBannerText}>Escanea código para buscar paquete</Text>
            <TouchableOpacity style={styles.lookupCancelButton} onPress={handleCancelQuickLookupScan}>
              <Text style={styles.lookupCancelText}>Cancelar</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>

      {/* MAIN CONTENT BY ACTIVE TAB */}
      <View style={styles.mainContent}>
        {activeTab === 'manager' && role === 'leader' ? (
          <ManagerDashboard
            sessionId={sessionId}
            operatorName={operatorName}
            isLeader={role === 'leader'}
            zones={zones}
            zoneIndex={zoneIndex}
            normalizer={normalizer}
            participants={teamRosterMembers}
            onZonesUpdated={applyZones}
            onRequestQuickLookupScan={handleStartQuickLookupScan}
            lookupPrefillCode={lookupPrefillCode}
            onClearLookupPrefill={() => setLookupPrefillCode(null)}
          />
        ) : activeTab === 'history' ? (
          <SessionHistoryView
            zones={zones}
            activeSessionId={sessionId}
            operatorName={operatorName}
            onReassignPackage={enqueueReassign}
          />
        ) : (
          <View style={styles.scannerTabBody}>
            {/* CÁMARA */}
            <View style={styles.cameraContainer}>
              {!hasPermission ? (
                <View style={styles.permissionContainer}>
                  <Text style={{ textAlign: 'center', marginBottom: 10 }}>Se necesita permiso de cámara</Text>
                  <Button onPress={requestPermission} title="Otorgar Permiso" />
                </View>
              ) : !device ? (
                <View style={styles.permissionContainer}>
                  <Text>Iniciando cámara...</Text>
                  {cameraTimeout && (
                    <Button title="Reintentar Cámara" onPress={handleRetryCamera} />
                  )}
                </View>
              ) : (
                <>
                  <View
                    style={StyleSheet.absoluteFill}
                    onTouchStart={handleCameraTouchStart}
                    onTouchMove={handleCameraTouchMove}
                    onTouchEnd={handleCameraTouchEnd}
                  >
                    <Camera
                      ref={cameraRef}
                      key={`camera-scanner-${cameraKey}`}
                      style={StyleSheet.absoluteFill}
                      device={device}
                      format={format}
                      fps={cameraFps}
                      zoom={cameraZoom}
                      enableZoomGesture={true}
                      isActive={isAppActive && activeTab === 'scanner'}
                      preview={true}
                      torch={flashlight ? 'on' : 'off'}
                      codeScanner={codeScanner}
                      androidPreviewViewType="texture-view"
                      onError={handleCameraError}
                    />
                  </View>

                  {/* Visual tap-to-focus indicator */}
                  {focusPoint && (
                    <View
                      pointerEvents="none"
                      style={[
                        styles.focusRing,
                        { left: focusPoint.x - 28, top: focusPoint.y - 28 },
                      ]}
                    />
                  )}

                  {/* Non-blocking Camera Restriction / Runtime Warning Banner */}
                  {cameraErrorBanner && (
                    <TouchableOpacity
                      style={styles.cameraWarningBanner}
                      onPress={() => setCameraErrorBanner(null)}
                      activeOpacity={0.9}
                    >
                      <Text style={styles.cameraWarningText}>{cameraErrorBanner}</Text>
                      <Text style={styles.cameraWarningClose}>✕</Text>
                    </TouchableOpacity>
                  )}

                  {/* Non-blocking Unresolved Package Banner (tapping opens UnresolvedPackageModal) */}
                  {unresolvedBanner && !cameraErrorBanner && !lastConflict && (
                    <TouchableOpacity
                      style={styles.unresolvedBanner}
                      onPress={() => openUnresolvedItem(unresolvedBanner)}
                      activeOpacity={0.9}
                    >
                      <Text style={styles.unresolvedBannerText} numberOfLines={2}>
                        ⚠️ …{unresolvedBanner.trackingId.slice(-5)} ·{' '}
                        {unresolvedBanner.rawColoniaHint
                          ? `${unresolvedBanner.rawColoniaHint} sin zona`
                          : 'Sin zona detectada'}{' '}
                        — Tocar para asignar
                      </Text>
                      <Text style={styles.unresolvedBannerClose}>›</Text>
                    </TouchableOpacity>
                  )}

                  {/* High-visibility Color-Coded Edge Flash Overlay */}
                  {edgeFlashColor && (
                    <Animated.View
                      pointerEvents="none"
                      style={[
                        styles.edgeFlashOverlay,
                        { borderColor: edgeFlashColor, opacity: edgeFlashOpacity },
                      ]}
                    />
                  )}

                  {/* Non-blocking Sync Conflict Banner */}
                  {lastConflict && (
                    <TouchableOpacity
                      style={styles.conflictBanner}
                      onPress={dismissConflict}
                      activeOpacity={0.9}
                    >
                      <Text style={styles.conflictBannerText} numberOfLines={2}>
                        {lastConflict.message}
                      </Text>
                      <Text style={styles.conflictBannerClose}>✕</Text>
                    </TouchableOpacity>
                  )}

                  {/* Status Overlay */}
                  {scanStatus.type && (
                    <View
                      pointerEvents="none"
                      style={[styles.statusOverlay, scanStatus.type === 'error' ? styles.statusError : styles.statusSuccess]}
                    >
                      {scanStatus.zone && (
                        <View style={[styles.statusZoneBadge, { backgroundColor: scanStatus.zone.colorHex }]}>
                          <Text style={styles.statusZoneBadgeText}>
                            {scanStatus.zone.zoneName} · {scanStatus.zone.driverName}
                          </Text>
                        </View>
                      )}
                      <Text style={styles.statusText}>{scanStatus.message}</Text>
                    </View>
                  )}

                  {/* Scan guidance (purely visual reference; OCR scans 100% of frame) */}
                  {!scanned && !scanStatus.type && (
                    <View style={styles.scanGuide} pointerEvents="none">
                      <View style={[styles.scanFrame, { borderColor: 'rgba(255,230,0,0.65)' }]} />
                      <Text style={styles.scanGuideText}>
                        {scannerHudMessage ??
                          hudHint ??
                          (lookupScanActive
                            ? 'Apunta al QR o código de barras del paquete a buscar'
                            : scanMode === 'return'
                              ? 'Escanea QR o código de barras para devolución'
                              : 'Apunta a la etiqueta · lectura continua de colonia y QR')}
                      </Text>
                    </View>
                  )}

                  {/* Non-blocking local "Sin zona (N)" queue chip */}
                  {unresolvedQueue.length > 0 && !lookupScanActive && (
                    <TouchableOpacity
                      style={styles.unresolvedQueueChip}
                      onPress={() => openUnresolvedItem(unresolvedQueue[0])}
                      activeOpacity={0.85}
                    >
                      <Text style={styles.unresolvedQueueChipText}>
                        ⚠️ Sin zona ({unresolvedQueue.length})
                      </Text>
                    </TouchableOpacity>
                  )}

                  {/* Floating Buttons */}
                  <View style={styles.floatingButtonsContainer}>
                    {supportsUltraWide && (
                      <TouchableOpacity
                        style={[
                          styles.floatingButton,
                          zoomPreset === 'wide' && styles.floatingButtonActive,
                        ]}
                        onPress={() =>
                          setZoomPreset((prev) => (prev === 'wide' ? 'normal' : 'wide'))
                        }
                      >
                        <Text
                          style={[
                            styles.floatingZoomText,
                            zoomPreset === 'wide' && styles.floatingZoomTextActive,
                          ]}
                        >
                          {zoomPreset === 'wide' ? wideZoomLabel : '1x'}
                        </Text>
                      </TouchableOpacity>
                    )}
                    <TouchableOpacity style={styles.floatingButton} onPress={() => setFlashlight(!flashlight)}>
                      <Text style={styles.floatingButtonText}>🔦</Text>
                    </TouchableOpacity>
                    {!lookupScanActive && (
                      <TouchableOpacity style={styles.floatingButton} onPress={() => setModalVisible(true)}>
                        <Text style={styles.floatingButtonText}>⌨️</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                </>
              )}
            </View>

            {/* LIVE FEED */}
            <View style={styles.feedContainer}>
              <Text style={styles.feedTitle}>Historial en Tiempo Real</Text>
              <FlatList
                data={displayLiveFeed}
                keyExtractor={(item) => item.id}
                renderItem={({ item }) => {
                  const timeStr = item.scannedAt?.toDate ? item.scannedAt.toDate().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Ahora';
                  const operatorStr = item.scannedBy === operatorName ? 'ti' : item.scannedBy;
                  const zoneInfo = getZoneById(item.zoneId, zones);
                  return (
                    <View style={styles.feedItem}>
                      <View style={[styles.feedZoneDot, { backgroundColor: zoneInfo.colorHex }]} />
                      <Text style={styles.feedItemText} numberOfLines={1}>
                        📦 {isSyntheticNoId(item.code) ? 'Sin ID' : `#${item.code}`} | {item.colonia} — por {operatorStr} ({timeStr})
                      </Text>
                    </View>
                  );
                }}
                ListEmptyComponent={<Text style={{ color: '#999', fontStyle: 'italic' }}>Aún no hay escaneos en esta sesión.</Text>}
              />
            </View>
          </View>
        )}
      </View>

      {/* Modal Ingreso Manual de Código */}
      <Modal visible={modalVisible} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>
              {scanMode === 'return'
                ? 'Devolución Manual de Paquete'
                : 'Ingreso Manual de Paquete'}
            </Text>
            <TextInput
              style={styles.input}
              placeholder="Código del paquete"
              value={manualCode}
              onChangeText={setManualCode}
            />
            <View style={styles.modalButtons}>
              <Button title="Cancelar" color="red" onPress={() => setModalVisible(false)} />
              <Button title="Ingresar" onPress={handleManualSubmit} />
            </View>
          </View>
        </View>
      </Modal>

      {/* Modal Paquete No Resuelto / Selección de Zona */}
      <UnresolvedPackageModal
        visible={unresolvedLabel !== null}
        parsedLabel={unresolvedLabel}
        zones={activeDynamicZones}
        queueCount={unresolvedQueue.length}
        onRetryScan={handleUnresolvedRetryScan}
        onSelectZone={handleUnresolvedSelectZone}
        onSendToNeedsReview={handleUnresolvedNeedsReview}
        onCancel={() => setUnresolvedLabel(null)}
      />

      {/* Left-Side Slide-Over Team Roster Drawer */}
      <TeamRosterDrawer
        visible={rosterDrawerVisible}
        sessionId={sessionId}
        members={teamRosterMembers}
        onClose={() => setRosterDrawerVisible(false)}
      />

      {/* Modal QR del Líder durante sesión */}
      <Modal visible={leaderQRVisible} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={[styles.modalContent, { alignItems: 'center' }]}>
            <Text style={styles.modalTitle}>QR de Sesión</Text>
            <Text style={styles.loginSubtitle}>Escanea este código para unir operadores a la sesión activa.</Text>
            <View style={{ marginVertical: 15, alignItems: 'center' }}>
              <QRCode value={sessionId || 'SESSION'} size={200} />
            </View>
            <Text style={{ fontWeight: 'bold', marginBottom: 20, textAlign: 'center' }}>{sessionId}</Text>
            <TouchableOpacity style={styles.buttonPrimary} onPress={() => setLeaderQRVisible(false)}>
              <Text style={styles.buttonText}>Cerrar</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* BOTTOM CONTROLS & TAB NAVIGATION */}
      <View style={styles.bottomControls}>
        {activeTab === 'scanner' && (
          <Text style={styles.counterText}>Paquetes (Sesión Local): {scannedCount}</Text>
        )}
        <View style={styles.tabBar}>
          <TouchableOpacity
            style={[styles.tabButton, activeTab === 'scanner' && styles.tabButtonActive]}
            onPress={() => {
              if (lookupScanActive) {
                setLookupScanActive(false);
                sessionRef.current.lookupScanActive = false;
              }
              setActiveTab('scanner');
            }}
          >
            <Text style={[styles.tabButtonText, activeTab === 'scanner' && styles.tabButtonTextActive]}>
              Escáner
            </Text>
          </TouchableOpacity>

          {role === 'leader' && (
            <TouchableOpacity
              style={[styles.tabButton, activeTab === 'manager' && styles.tabButtonActive]}
              onPress={() => {
                if (lookupScanActive) {
                  setLookupScanActive(false);
                  sessionRef.current.lookupScanActive = false;
                }
                setActiveTab('manager');
              }}
            >
              <Text style={[styles.tabButtonText, activeTab === 'manager' && styles.tabButtonTextActive]}>
                Panel
              </Text>
            </TouchableOpacity>
          )}

          <TouchableOpacity
            style={[styles.tabButton, activeTab === 'history' && styles.tabButtonActive]}
            onPress={() => {
              if (lookupScanActive) {
                setLookupScanActive(false);
                sessionRef.current.lookupScanActive = false;
              }
              setActiveTab('history');
            }}
          >
            <Text style={[styles.tabButtonText, activeTab === 'history' && styles.tabButtonTextActive]}>
              Historial
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },
  loginContainer: { flex: 1, backgroundColor: COLORS.primary, justifyContent: 'center', alignItems: 'center' },
  loginCard: { backgroundColor: COLORS.white, padding: 30, borderRadius: 15, width: '85%', alignItems: 'center', elevation: 5 },
  loginTitle: { fontSize: 22, fontWeight: 'bold', color: COLORS.accent, marginBottom: 10 },
  loginSubtitle: { fontSize: 14, color: '#666', textAlign: 'center', marginBottom: 20 },
  input: { width: '100%', borderWidth: 1, borderColor: '#ccc', borderRadius: 8, padding: 12, marginBottom: 20, fontSize: 16 },
  buttonPrimary: { backgroundColor: COLORS.accent, width: '100%', padding: 15, borderRadius: 8, alignItems: 'center' },
  buttonText: { color: COLORS.white, fontWeight: 'bold', fontSize: 16 },
  historyLinkButton: { width: '100%', paddingVertical: 11, borderRadius: 8, borderWidth: 1, borderColor: COLORS.accent, alignItems: 'center', marginTop: 10, backgroundColor: COLORS.white },
  historyLinkText: { color: COLORS.accent, fontWeight: 'bold', fontSize: 14 },

  lookupScanBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: COLORS.accent, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8, marginTop: 10 },
  lookupScanBannerText: { color: COLORS.white, fontSize: 12, fontWeight: 'bold', flex: 1, marginRight: 8 },
  lookupCancelButton: { backgroundColor: COLORS.white, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 4 },
  lookupCancelText: { color: COLORS.accent, fontSize: 12, fontWeight: 'bold' },

  header: { backgroundColor: COLORS.primary, padding: 15, paddingTop: 40, alignItems: 'center' },
  headerWrapper: { backgroundColor: COLORS.primary, paddingHorizontal: 15, paddingBottom: 10, paddingTop: 40, flexShrink: 0, zIndex: 20, elevation: 6 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headerLeft: { flexShrink: 1, alignItems: 'flex-start' },
  userRosterButton: { flexDirection: 'row', alignItems: 'center', paddingVertical: 2 },
  headerText: { fontSize: 16, fontWeight: 'bold', color: COLORS.accent, flexShrink: 1 },
  modeSelectorRow: { flexDirection: 'row', backgroundColor: COLORS.white, borderRadius: 8, padding: 3, marginTop: 10, borderWidth: 1, borderColor: COLORS.accent },
  modeSegment: { flex: 1, paddingVertical: 6, borderRadius: 6, alignItems: 'center' },
  modeSegmentActive: { backgroundColor: COLORS.accent },
  modeSegmentText: { fontSize: 12, fontWeight: 'bold', color: COLORS.accent },
  modeSegmentTextActive: { color: COLORS.white },
  mainContent: { flex: 1, overflow: 'hidden', zIndex: 1 },
  scannerTabBody: { flex: 1, overflow: 'hidden' },
  cameraWarningBanner: { position: 'absolute', top: 10, left: 12, right: 12, zIndex: 28, backgroundColor: COLORS.primary, borderWidth: 1, borderColor: COLORS.accent, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 9, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', elevation: 7 },
  cameraWarningText: { color: COLORS.accent, fontSize: 12, fontWeight: 'bold', flex: 1, marginRight: 8 },
  cameraWarningClose: { color: COLORS.accent, fontSize: 14, fontWeight: 'bold' },
  syncPill: { flexDirection: 'row', alignItems: 'center', marginTop: 4, paddingHorizontal: 8, paddingVertical: 2, borderRadius: 10 },
  syncPillOnline: { backgroundColor: COLORS.white, borderWidth: 1, borderColor: COLORS.accent },
  syncPillSyncing: { backgroundColor: COLORS.accent },
  syncPillOffline: { backgroundColor: COLORS.error },
  syncDot: { width: 6, height: 6, borderRadius: 3, marginRight: 5 },
  syncPillText: { fontSize: 11, fontWeight: 'bold', color: COLORS.accent },
  syncPillTextLight: { color: COLORS.white },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8, marginLeft: 8 },
  headerActionButton: { backgroundColor: COLORS.accent, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6 },
  headerActionText: { color: COLORS.white, fontSize: 12, fontWeight: 'bold' },
  headerExitButton: { borderWidth: 1, borderColor: COLORS.accent, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6 },
  headerExitText: { color: COLORS.accent, fontSize: 12, fontWeight: 'bold' },

  conflictBanner: { position: 'absolute', top: 10, left: 12, right: 12, zIndex: 25, backgroundColor: COLORS.error, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 9, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', elevation: 6 },
  conflictBannerText: { color: COLORS.white, fontSize: 12, fontWeight: 'bold', flex: 1, marginRight: 8 },
  conflictBannerClose: { color: COLORS.white, fontSize: 14, fontWeight: 'bold' },

  resumeBox: { width: '100%', backgroundColor: COLORS.background, borderRadius: 8, padding: 12, marginTop: 15, borderWidth: 1, borderColor: '#eee' },
  resumeText: { fontSize: 13, color: COLORS.text, textAlign: 'center', marginBottom: 10, fontWeight: '600' },
  resumeActions: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  resumeButton: { flex: 1, backgroundColor: COLORS.accent, paddingVertical: 10, borderRadius: 6, alignItems: 'center' },
  resumeButtonText: { color: COLORS.white, fontWeight: 'bold', fontSize: 13 },
  discardButton: { flex: 1, backgroundColor: COLORS.white, borderWidth: 1, borderColor: '#ccc', paddingVertical: 10, borderRadius: 6, alignItems: 'center' },
  discardButtonText: { color: COLORS.text, fontWeight: '600', fontSize: 13 },

  suggestionList: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 },
  suggestionChip: { backgroundColor: COLORS.background, borderWidth: 1, borderColor: COLORS.accent, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6 },
  suggestionChipText: { color: COLORS.accent, fontSize: 13, fontWeight: '600' },
  needsReviewButton: { backgroundColor: COLORS.primary, paddingVertical: 10, borderRadius: 8, alignItems: 'center', marginBottom: 8 },
  needsReviewButtonText: { color: COLORS.accent, fontWeight: 'bold', fontSize: 14 },

  cameraContainer: { flex: 1, backgroundColor: '#000', overflow: 'hidden', position: 'relative' },
  edgeFlashOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderWidth: 16, zIndex: 22 },
  statusOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, justifyContent: 'center', alignItems: 'center', zIndex: 10, padding: 20 },
  statusError: { backgroundColor: 'rgba(255, 0, 0, 0.85)' },
  statusSuccess: { backgroundColor: 'rgba(0, 200, 83, 0.85)' },
  statusZoneBadge: { borderWidth: 2, borderColor: COLORS.white, borderRadius: 20, paddingHorizontal: 14, paddingVertical: 6, marginBottom: 12 },
  statusZoneBadgeText: { color: COLORS.white, fontSize: 15, fontWeight: 'bold', textAlign: 'center' },
  statusText: { color: COLORS.white, fontSize: 24, fontWeight: 'bold', textAlign: 'center' },
  permissionContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: COLORS.white },

  scanGuide: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, justifyContent: 'center', alignItems: 'center', zIndex: 2 },
  scanFrame: { width: '88%', height: '70%', borderWidth: 2, borderColor: 'rgba(255,230,0,0.65)', borderRadius: 14 },
  scanGuideText: { color: 'white', marginTop: 10, fontSize: 13, textAlign: 'center', paddingHorizontal: 16, textShadowColor: '#000', textShadowOffset: { width: 1, height: 1 }, textShadowRadius: 3 },
  focusRing: { position: 'absolute', width: 56, height: 56, borderRadius: 28, borderWidth: 2, borderColor: COLORS.primary, zIndex: 14 },
  unresolvedBanner: { position: 'absolute', top: 10, left: 12, right: 12, zIndex: 26, backgroundColor: '#FFFBEB', borderWidth: 1.5, borderColor: '#D97706', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', elevation: 6 },
  unresolvedBannerText: { color: '#92400E', fontSize: 12, fontWeight: 'bold', flex: 1, marginRight: 8 },
  unresolvedBannerClose: { color: '#92400E', fontSize: 18, fontWeight: 'bold' },
  unresolvedQueueChip: { position: 'absolute', bottom: 16, left: 14, zIndex: 16, backgroundColor: COLORS.primary, borderWidth: 1.5, borderColor: COLORS.accent, borderRadius: 20, paddingHorizontal: 12, paddingVertical: 8, elevation: 4 },
  unresolvedQueueChipText: { color: COLORS.accent, fontSize: 12, fontWeight: 'bold' },

  floatingButtonsContainer: { position: 'absolute', bottom: 16, right: 16, zIndex: 15 },
  floatingButton: { width: 48, height: 48, backgroundColor: 'rgba(255,255,255,0.85)', borderRadius: 24, justifyContent: 'center', alignItems: 'center', marginBottom: 10, elevation: 3 },
  floatingButtonActive: { backgroundColor: COLORS.primary, borderWidth: 1.5, borderColor: COLORS.accent },
  floatingButtonText: { fontSize: 20 },
  floatingZoomText: { fontSize: 13, fontWeight: 'bold', color: COLORS.accent },
  floatingZoomTextActive: { color: COLORS.accent },

  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', alignItems: 'center' },
  modalContent: { backgroundColor: COLORS.white, padding: 25, borderRadius: 10, width: '85%' },
  modalTitle: { fontSize: 18, fontWeight: 'bold', marginBottom: 15 },
  modalButtons: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 10 },

  feedContainer: { height: 92, backgroundColor: COLORS.white, paddingHorizontal: 12, paddingVertical: 8 },
  feedTitle: { fontWeight: 'bold', fontSize: 12, marginBottom: 4, color: COLORS.text },
  feedItem: { flexDirection: 'row', alignItems: 'center', paddingVertical: 4, borderBottomWidth: 1, borderColor: '#eee' },
  feedZoneDot: { width: 8, height: 8, borderRadius: 4, marginRight: 8, flexShrink: 0 },
  feedItemText: { fontSize: 13, color: '#555', flexShrink: 1 },

  bottomControls: { paddingHorizontal: 12, paddingTop: 8, paddingBottom: 10, backgroundColor: COLORS.white, borderTopWidth: 1, borderColor: '#eee' },
  counterText: { textAlign: 'center', fontSize: 14, fontWeight: 'bold', color: COLORS.text, marginBottom: 8 },
  tabBar: { flexDirection: 'row', gap: 8 },
  tabButton: { flex: 1, paddingVertical: 9, borderRadius: 8, borderWidth: 1, borderColor: COLORS.accent, alignItems: 'center', backgroundColor: COLORS.white },
  tabButtonActive: { backgroundColor: COLORS.accent },
  tabButtonText: { fontSize: 13, fontWeight: 'bold', color: COLORS.accent },
  tabButtonTextActive: { color: COLORS.white },
});
