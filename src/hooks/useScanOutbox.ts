import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DuplicatePackageError,
  PackageNotFoundError,
  SessionClosedError,
  UNASSIGNED_ZONE_FALLBACK,
  UNASSIGNED_ZONE_ID,
  registerPackage,
  subscribeSessionPackages,
  transferPackage,
  type PackageStatus,
  type RegisterPackageInput,
  type TransferPackageInput,
} from '../services/firestoreService';

const OUTBOX_STORAGE_KEY = '@escanermeli/scan_outbox_v1';
const REASSIGN_OUTBOX_STORAGE_KEY = '@escanermeli/reassign_outbox_v1';
const BASE_RETRY_MS = 1500;
const MAX_RETRY_MS = 30000;
const MAX_PERMISSION_DENIED_ATTEMPTS = 3;

export interface OutboxReassignItem {
  id: string;
  sessionId: string;
  code: string;
  targetZoneId: string;
  targetDriver: string;
  by: string;
  createdAt: number;
  attempts: number;
}

export interface OutboxScanItem {
  id: string;
  sessionId: string;
  code: string;
  colonia: string;
  scannedBy: string;
  cp: string | null;
  rawColoniaHint?: string | null;
  zoneId: string;
  assignedTo: string;
  status: PackageStatus;
  createdAt: number;
  attempts: number;
}

export interface OutboxConflict {
  id: string;
  sessionId: string;
  code: string;
  last4: string;
  existingScannedBy: string;
  message: string;
  timestamp: number;
}

export type OptimisticScanResult =
  | { accepted: true; item: OutboxScanItem }
  | { accepted: false; reason: 'duplicate' | 'invalid'; existingScannedBy?: string; message: string };

export interface UseScanOutboxOptions {
  sessionId: string;
  isActive: boolean;
  onConflict?: (conflict: OutboxConflict) => void;
}

export interface UseScanOutboxReturn {
  pendingCount: number;
  pendingItems: OutboxScanItem[];
  operatorScanCounts: Record<string, number>;
  isOnline: boolean;
  lastConflict: OutboxConflict | null;
  dismissConflict: () => void;
  isCodeScanned: (code: string) => boolean;
  isCodePending: (code: string) => boolean;
  getScannedBy: (code: string) => string | undefined;
  enqueueScan: (input: RegisterPackageInput) => OptimisticScanResult;
  enqueueReassign: (input: TransferPackageInput) => Promise<{ queuedOffline: boolean }>;
  retrySync: () => void;
}

function isValidReassignItem(value: unknown): value is OutboxReassignItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<OutboxReassignItem>;
  return (
    typeof item.id === 'string' &&
    typeof item.sessionId === 'string' &&
    typeof item.code === 'string' &&
    typeof item.targetZoneId === 'string' &&
    typeof item.targetDriver === 'string' &&
    typeof item.by === 'string' &&
    typeof item.createdAt === 'number' &&
    typeof item.attempts === 'number'
  );
}

function isValidOutboxItem(value: unknown): value is OutboxScanItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<OutboxScanItem>;
  return (
    typeof item.id === 'string' &&
    typeof item.sessionId === 'string' &&
    typeof item.code === 'string' &&
    typeof item.colonia === 'string' &&
    typeof item.scannedBy === 'string' &&
    typeof item.zoneId === 'string' &&
    typeof item.assignedTo === 'string' &&
    typeof item.status === 'string' &&
    typeof item.createdAt === 'number' &&
    typeof item.attempts === 'number'
  );
}

function getFirestoreErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return '';
}

export function useScanOutbox({
  sessionId,
  isActive,
  onConflict,
}: UseScanOutboxOptions): UseScanOutboxReturn {
  const [pendingCount, setPendingCount] = useState(0);
  const [pendingItems, setPendingItems] = useState<OutboxScanItem[]>([]);
  const [operatorScanCounts, setOperatorScanCounts] = useState<Record<string, number>>({});
  const [isOnline, setIsOnline] = useState(true);
  const [lastConflict, setLastConflict] = useState<OutboxConflict | null>(null);

  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef(sessionId.trim());
  activeSessionIdRef.current = sessionId.trim();

  const onConflictRef = useRef(onConflict);
  onConflictRef.current = onConflict;

  // All known codes in the active session: union of remote snapshot + local outbox + recently synced
  const knownCodesRef = useRef<Set<string>>(new Set());
  const remoteCodesRef = useRef<Map<string, string>>(new Map());
  const localCodesRef = useRef<Map<string, string>>(new Map());
  const recentlySyncedRef = useRef<Map<string, string>>(new Map());

  const queueRef = useRef<OutboxScanItem[]>([]);
  const reassignQueueRef = useRef<OutboxReassignItem[]>([]);
  const isDrainingRef = useRef(false);
  const backoffAttemptRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistChainRef = useRef<Promise<void>>(Promise.resolve());

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const rebuildSessionCodeIndex = useCallback(() => {
    const activeId = activeSessionIdRef.current;
    const nextLocal = new Map<string, string>();
    const nextKnown = new Set<string>();

    for (const [code] of remoteCodesRef.current) {
      nextKnown.add(code);
    }
    for (const [code] of recentlySyncedRef.current) {
      nextKnown.add(code);
    }
    if (activeId) {
      for (const item of queueRef.current) {
        if (item.sessionId === activeId) {
          nextLocal.set(item.code, item.scannedBy);
          nextKnown.add(item.code);
        }
      }
    }

    localCodesRef.current = nextLocal;
    knownCodesRef.current = nextKnown;
  }, []);

  const syncQueueState = useCallback(() => {
    if (!mountedRef.current) return;
    const activeId = activeSessionIdRef.current;
    setPendingCount(queueRef.current.length + reassignQueueRef.current.length);
    setPendingItems(
      activeId ? queueRef.current.filter((item) => item.sessionId === activeId) : []
    );
  }, []);

  // Serialize AsyncStorage writes so rapid consecutive scans never overwrite a newer queue snapshot
  const persistQueue = useCallback((snapshot: OutboxScanItem[]) => {
    const serialized = JSON.stringify(snapshot);
    persistChainRef.current = persistChainRef.current
      .then(() => AsyncStorage.setItem(OUTBOX_STORAGE_KEY, serialized))
      .catch((err) => console.warn('Outbox persist error:', err));
  }, []);

  const persistReassignQueue = useCallback((snapshot: OutboxReassignItem[]) => {
    const serialized = JSON.stringify(snapshot);
    persistChainRef.current = persistChainRef.current
      .then(() => AsyncStorage.setItem(REASSIGN_OUTBOX_STORAGE_KEY, serialized))
      .catch((err) => console.warn('Reassign outbox persist error:', err));
  }, []);

  const drainQueueRef = useRef<() => Promise<void>>(async () => {});

  const scheduleRetry = useCallback(() => {
    clearRetryTimer();
    if (
      !mountedRef.current ||
      (queueRef.current.length === 0 && reassignQueueRef.current.length === 0)
    ) {
      return;
    }

    const attempt = backoffAttemptRef.current;
    const delayMs = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * Math.pow(2, attempt));
    backoffAttemptRef.current = Math.min(attempt + 1, 10);

    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void drainQueueRef.current();
    }, delayMs);
  }, [clearRetryTimer]);

  const removeQueueItem = useCallback(
    (itemId: string) => {
      const next = queueRef.current.filter((entry) => entry.id !== itemId);
      queueRef.current = next;
      persistQueue(next);
      rebuildSessionCodeIndex();
      syncQueueState();
    },
    [persistQueue, rebuildSessionCodeIndex, syncQueueState]
  );

  const removeReassignItem = useCallback(
    (itemId: string) => {
      const next = reassignQueueRef.current.filter((entry) => entry.id !== itemId);
      reassignQueueRef.current = next;
      persistReassignQueue(next);
      syncQueueState();
    },
    [persistReassignQueue, syncQueueState]
  );

  const drainQueue = useCallback(async () => {
    if (isDrainingRef.current || !mountedRef.current) return;
    if (queueRef.current.length === 0 && reassignQueueRef.current.length === 0) return;

    clearRetryTimer();
    isDrainingRef.current = true;

    try {
      while (mountedRef.current && queueRef.current.length > 0) {
        const item = queueRef.current[0];

        try {
          await registerPackage({
            sessionId: item.sessionId,
            code: item.code,
            colonia: item.colonia,
            scannedBy: item.scannedBy,
            cp: item.cp,
            rawColoniaHint: item.rawColoniaHint ?? null,
            zoneId: item.zoneId,
            assignedTo: item.assignedTo,
            status: item.status,
          });

          backoffAttemptRef.current = 0;
          if (mountedRef.current) setIsOnline(true);

          if (item.sessionId === activeSessionIdRef.current) {
            recentlySyncedRef.current.set(item.code, item.scannedBy);
          }
          removeQueueItem(item.id);
        } catch (err) {
          if (err instanceof DuplicatePackageError) {
            backoffAttemptRef.current = 0;
            if (mountedRef.current) setIsOnline(true);

            if (item.sessionId === activeSessionIdRef.current) {
              recentlySyncedRef.current.set(item.code, err.existingScannedBy);
            }
            removeQueueItem(item.id);

            const last4 = item.code.slice(-4);
            const conflict: OutboxConflict = {
              id: `${item.id}_${Date.now()}`,
              sessionId: item.sessionId,
              code: item.code,
              last4,
              existingScannedBy: err.existingScannedBy,
              message: `Duplicate on sync: ...${last4} (already scanned by ${err.existingScannedBy})`,
              timestamp: Date.now(),
            };

            if (mountedRef.current) {
              setLastConflict(conflict);
              onConflictRef.current?.(conflict);
            }
            continue;
          }

          if (err instanceof SessionClosedError) {
            backoffAttemptRef.current = 0;
            if (mountedRef.current) setIsOnline(true);
            removeQueueItem(item.id);
            continue;
          }

          const errCode = getFirestoreErrorCode(err);
          const nextAttempts = item.attempts + 1;

          // Avoid head-of-line blocking if a rule permanently denies one poisoned item
          if (errCode === 'permission-denied' && nextAttempts >= MAX_PERMISSION_DENIED_ATTEMPTS) {
            console.warn('Dropping outbox item after repeated permission-denied:', item.code);
            removeQueueItem(item.id);
            continue;
          }

          queueRef.current = queueRef.current.map((entry) =>
            entry.id === item.id ? { ...entry, attempts: nextAttempts } : entry
          );
          persistQueue(queueRef.current);
          syncQueueState();

          if (mountedRef.current) setIsOnline(false);
          scheduleRetry();
          break;
        }
      }

      // Drain pending offline colonia reassignments after scan creations are synced
      if (queueRef.current.length === 0) {
        while (mountedRef.current && reassignQueueRef.current.length > 0) {
          const op = reassignQueueRef.current[0];
          try {
            await transferPackage({
              sessionId: op.sessionId,
              code: op.code,
              targetZoneId: op.targetZoneId,
              targetDriver: op.targetDriver,
              by: op.by,
            });
            backoffAttemptRef.current = 0;
            if (mountedRef.current) setIsOnline(true);
            removeReassignItem(op.id);
          } catch (err) {
            if (err instanceof PackageNotFoundError) {
              removeReassignItem(op.id);
              continue;
            }
            const errCode = getFirestoreErrorCode(err);
            const nextAttempts = op.attempts + 1;
            if (errCode === 'permission-denied' && nextAttempts >= MAX_PERMISSION_DENIED_ATTEMPTS) {
              removeReassignItem(op.id);
              continue;
            }
            reassignQueueRef.current = reassignQueueRef.current.map((entry) =>
              entry.id === op.id ? { ...entry, attempts: nextAttempts } : entry
            );
            persistReassignQueue(reassignQueueRef.current);
            syncQueueState();
            if (mountedRef.current) setIsOnline(false);
            scheduleRetry();
            break;
          }
        }
      }
    } finally {
      isDrainingRef.current = false;
      // If a new item arrived right as the loop exited while online, drain it immediately
      if (
        mountedRef.current &&
        (queueRef.current.length > 0 || reassignQueueRef.current.length > 0) &&
        !retryTimerRef.current
      ) {
        if (backoffAttemptRef.current === 0) {
          void drainQueueRef.current();
        }
      }
    }
  }, [
    clearRetryTimer,
    persistQueue,
    persistReassignQueue,
    removeQueueItem,
    removeReassignItem,
    scheduleRetry,
    syncQueueState,
  ]);

  drainQueueRef.current = drainQueue;

  // Hydrate persisted outboxes from AsyncStorage once on mount
  useEffect(() => {
    mountedRef.current = true;
    Promise.all([
      AsyncStorage.getItem(OUTBOX_STORAGE_KEY),
      AsyncStorage.getItem(REASSIGN_OUTBOX_STORAGE_KEY),
    ])
      .then(([rawScans, rawReassigns]) => {
        if (!mountedRef.current) return;
        let hasPending = false;

        if (rawScans) {
          const parsed = JSON.parse(rawScans);
          if (Array.isArray(parsed)) {
            const restored = parsed.filter(isValidOutboxItem);
            if (restored.length > 0) {
              const mergedById = new Map<string, OutboxScanItem>();
              for (const item of restored) mergedById.set(item.id, item);
              for (const item of queueRef.current) mergedById.set(item.id, item);
              queueRef.current = Array.from(mergedById.values()).sort(
                (a, b) => a.createdAt - b.createdAt
              );
              hasPending = true;
            }
          }
        }

        if (rawReassigns) {
          const parsedR = JSON.parse(rawReassigns);
          if (Array.isArray(parsedR)) {
            const restoredR = parsedR.filter(isValidReassignItem);
            if (restoredR.length > 0) {
              const mergedR = new Map<string, OutboxReassignItem>();
              for (const item of restoredR) mergedR.set(item.id, item);
              for (const item of reassignQueueRef.current) mergedR.set(item.id, item);
              reassignQueueRef.current = Array.from(mergedR.values()).sort(
                (a, b) => a.createdAt - b.createdAt
              );
              hasPending = true;
            }
          }
        }

        if (hasPending) {
          rebuildSessionCodeIndex();
          syncQueueState();
          void drainQueueRef.current();
        }
      })
      .catch((err) => console.warn('Outbox hydration error:', err));

    return () => {
      mountedRef.current = false;
      clearRetryTimer();
    };
  }, [clearRetryTimer, rebuildSessionCodeIndex, syncQueueState]);

  // Subscribe to sessions/{sessionId}/packages to hydrate in-memory Set<string>
  useEffect(() => {
    const cleanSessionId = sessionId.trim();
    remoteCodesRef.current = new Map();
    recentlySyncedRef.current = new Map();
    setOperatorScanCounts({});
    rebuildSessionCodeIndex();
    syncQueueState();

    if (!isActive || !cleanSessionId) return;

    const unsubscribe = subscribeSessionPackages(
      cleanSessionId,
      ({ codesByCode, countsByOperator, fromCache }) => {
        if (!mountedRef.current || activeSessionIdRef.current !== cleanSessionId) return;

        remoteCodesRef.current = codesByCode;
        setOperatorScanCounts(countsByOperator);
        // Prune recentlySynced entries once confirmed in remote snapshot
        for (const code of codesByCode.keys()) {
          recentlySyncedRef.current.delete(code);
        }
        rebuildSessionCodeIndex();

        if (!fromCache) {
          setIsOnline(true);
          if (queueRef.current.length > 0 || reassignQueueRef.current.length > 0) {
            backoffAttemptRef.current = 0;
            clearRetryTimer();
            void drainQueueRef.current();
          }
        }
      },
      (error) => {
        console.warn('Session packages snapshot error:', error);
        if (mountedRef.current) {
          setIsOnline(false);
        }
      }
    );

    return () => unsubscribe();
  }, [clearRetryTimer, isActive, rebuildSessionCodeIndex, sessionId, syncQueueState]);

  // Re-trigger outbox drain whenever app returns to foreground
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (
        nextState === 'active' &&
        (queueRef.current.length > 0 || reassignQueueRef.current.length > 0)
      ) {
        backoffAttemptRef.current = 0;
        clearRetryTimer();
        void drainQueueRef.current();
      }
    });
    return () => sub.remove();
  }, [clearRetryTimer]);

  const getScannedBy = useCallback((code: string): string | undefined => {
    const cleanCode = code.trim();
    if (!cleanCode) return undefined;
    return (
      remoteCodesRef.current.get(cleanCode) ??
      localCodesRef.current.get(cleanCode) ??
      recentlySyncedRef.current.get(cleanCode)
    );
  }, []);

  const isCodeScanned = useCallback((code: string): boolean => {
    const cleanCode = code.trim();
    if (!cleanCode) return false;
    return knownCodesRef.current.has(cleanCode);
  }, []);

  const isCodePending = useCallback((code: string): boolean => {
    const cleanCode = code.trim();
    if (!cleanCode) return false;
    return localCodesRef.current.has(cleanCode);
  }, []);

  // Synchronous optimistic scan path (< 1 ms): checks in-memory Set, enqueues & persists without blocking
  const enqueueScan = useCallback(
    (input: RegisterPackageInput): OptimisticScanResult => {
      const cleanSessionId = input.sessionId.trim();
      const cleanCode = input.code.trim();
      const cleanScannedBy = input.scannedBy.trim();

      if (!cleanSessionId || !cleanCode || !cleanScannedBy) {
        return {
          accepted: false,
          reason: 'invalid',
          message: 'Sesión u operador inválido. Vuelve a iniciar sesión.',
        };
      }

      if (knownCodesRef.current.has(cleanCode)) {
        const existingScannedBy =
          remoteCodesRef.current.get(cleanCode) ??
          localCodesRef.current.get(cleanCode) ??
          recentlySyncedRef.current.get(cleanCode);
        return {
          accepted: false,
          reason: 'duplicate',
          existingScannedBy,
          message: existingScannedBy
            ? `¡Error!\nPaquete ya registrado por ${existingScannedBy}`
            : '¡Error!\nPaquete ya escaneado en esta sesión',
        };
      }

      const item: OutboxScanItem = {
        id: `${cleanSessionId}::${cleanCode}`,
        sessionId: cleanSessionId,
        code: cleanCode,
        colonia: input.colonia,
        scannedBy: cleanScannedBy,
        cp: input.cp ?? null,
        rawColoniaHint: input.rawColoniaHint ?? null,
        zoneId: input.zoneId?.trim() || UNASSIGNED_ZONE_ID,
        assignedTo: input.assignedTo?.trim() || UNASSIGNED_ZONE_FALLBACK.driverName,
        status: input.status ?? 'scanned',
        createdAt: Date.now(),
        attempts: 0,
      };

      knownCodesRef.current.add(cleanCode);
      if (cleanSessionId === activeSessionIdRef.current) {
        localCodesRef.current.set(cleanCode, cleanScannedBy);
      }

      const nextQueue = [...queueRef.current, item];
      queueRef.current = nextQueue;
      persistQueue(nextQueue);
      syncQueueState();

      backoffAttemptRef.current = 0;
      clearRetryTimer();
      void drainQueueRef.current();

      return { accepted: true, item };
    },
    [clearRetryTimer, persistQueue, syncQueueState]
  );

  const enqueueReassign = useCallback(
    async (input: TransferPackageInput): Promise<{ queuedOffline: boolean }> => {
      const cleanSessionId = input.sessionId.trim();
      const cleanCode = input.code.trim();
      const cleanTargetZoneId = input.targetZoneId.trim();
      const cleanTargetDriver = input.targetDriver.trim() || UNASSIGNED_ZONE_FALLBACK.driverName;
      const cleanBy = input.by.trim();

      const queueForOffline = () => {
        const op: OutboxReassignItem = {
          id: `${cleanSessionId}::${cleanCode}`,
          sessionId: cleanSessionId,
          code: cleanCode,
          targetZoneId: cleanTargetZoneId,
          targetDriver: cleanTargetDriver,
          by: cleanBy,
          createdAt: Date.now(),
          attempts: 0,
        };
        const next = [
          ...reassignQueueRef.current.filter((entry) => entry.id !== op.id),
          op,
        ];
        reassignQueueRef.current = next;
        persistReassignQueue(next);
        syncQueueState();
        scheduleRetry();
      };

      // If the package creation itself is still queued locally, queue reassignment behind it
      if (queueRef.current.some((item) => item.sessionId === cleanSessionId && item.code === cleanCode)) {
        queueForOffline();
        void drainQueueRef.current();
        return { queuedOffline: true };
      }

      try {
        await transferPackage({
          sessionId: cleanSessionId,
          code: cleanCode,
          targetZoneId: cleanTargetZoneId,
          targetDriver: cleanTargetDriver,
          by: cleanBy,
        });
        if (mountedRef.current) setIsOnline(true);
        return { queuedOffline: false };
      } catch (err) {
        if (err instanceof PackageNotFoundError) {
          throw err;
        }
        const errCode = getFirestoreErrorCode(err);
        if (errCode === 'permission-denied' || errCode === 'invalid-argument') {
          throw err;
        }
        if (mountedRef.current) setIsOnline(false);
        queueForOffline();
        return { queuedOffline: true };
      }
    },
    [persistReassignQueue, scheduleRetry, syncQueueState]
  );

  const retrySync = useCallback(() => {
    backoffAttemptRef.current = 0;
    clearRetryTimer();
    void drainQueueRef.current();
  }, [clearRetryTimer]);

  const dismissConflict = useCallback(() => {
    setLastConflict(null);
  }, []);

  return {
    pendingCount,
    pendingItems,
    operatorScanCounts,
    isOnline,
    lastConflict,
    dismissConflict,
    isCodeScanned,
    isCodePending,
    getScannedBy,
    enqueueScan,
    enqueueReassign,
    retrySync,
  };
}
