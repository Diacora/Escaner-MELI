import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  useCodeScanner,
  type Camera,
  type Code,
  type CodeScanner,
  type CodeType,
} from 'react-native-vision-camera';
import { recognizeLabelText } from '../../modules/label-scanner/src/LabelScannerModule';
import { parseMeliLabel } from './meliLabelParser';
import {
  extractTrackingIdFrom1D,
  extractTrackingIdFromQr,
  generateSyntheticNoId,
} from './trackingIdExtractor';
import type { DynamicZoneEntry, ParsedMeliLabel } from './types';

export type ScannerMode = 'sort' | 'return';

const SCANNER_CODE_TYPES: CodeType[] = ['code-128', 'code-39', 'ean-13', 'itf', 'qr'];
const CONTINUOUS_OCR_INTERVAL_MS = 850;
const INITIAL_OCR_WARMUP_MS = 350;
const ID_FIRST_PAIR_WINDOW_MS = 4000;
const COLONIA_FIRST_BUFFER_MS = 1100;
const OPTIMISTIC_VISUAL_DELAY_MS = 200;
const NOID_COOLDOWN_MS = 2000;
const POST_COMMIT_GRACE_MS = 2200;
const SAME_CODE_DEBOUNCE_MS = 1600;
const SNAPSHOT_QUALITY = 90;

export interface SortCommitMeta {
  alreadyNotifiedVisual: boolean;
  isSyntheticNoId: boolean;
}

export interface UseMeliScannerOptions {
  cameraRef: RefObject<Camera | null>;
  scanMode: ScannerMode;
  lookupScanActive: boolean;
  paused: boolean;
  activeZones: DynamicZoneEntry[];
  isCodeAlreadyScanned: (trackingId: string) => boolean;
  onSortVisualFeedback: (parsed: ParsedMeliLabel) => void;
  onSortCommit: (parsed: ParsedMeliLabel, meta: SortCommitMeta) => void;
  onSortUnresolved: (parsed: ParsedMeliLabel) => void;
  onSortDuplicate: (trackingId: string) => void;
  onReturnBarcode: (trackingId: string) => Promise<void> | void;
  onLookupBarcode: (trackingId: string) => void;
}

export interface UseMeliScannerReturn {
  codeScanner: CodeScanner;
  isCapturing: boolean;
  hudMessage: string | null;
  flushPendingScans: () => void;
  resetScannerState: () => void;
}

interface PendingIdState {
  trackingId: string;
  detectedAt: number;
  bestHint: string | null;
  bestCp: string | null;
  bestSnippet: string | null;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PendingColoniaState {
  parsed: ParsedMeliLabel;
  dedupKey: string;
  detectedAt: number;
  visualNotified: boolean;
  visualTimer: ReturnType<typeof setTimeout> | null;
  timer: ReturnType<typeof setTimeout> | null;
}

function extractTrackingIdFromCodes(codes: Code[]): string | null {
  // Check both 1D barcodes and MELI QR payloads (ignoring SESSION-* and non-MELI URLs)
  for (const code of codes) {
    if (code.type === 'unknown') continue;
    if (code.type === 'qr') {
      const fromQr = extractTrackingIdFromQr(code.value);
      if (fromQr) return fromQr;
    } else {
      const from1D = extractTrackingIdFrom1D(code.value);
      if (from1D) return from1D;
    }
  }
  return null;
}

function makeColoniaDedupKey(parsed: ParsedMeliLabel): string {
  return `${parsed.matchedZoneId ?? ''}|${parsed.postalCode ?? ''}`;
}

export function useMeliScanner({
  cameraRef,
  scanMode,
  lookupScanActive,
  paused,
  activeZones,
  isCodeAlreadyScanned,
  onSortVisualFeedback,
  onSortCommit,
  onSortUnresolved,
  onSortDuplicate,
  onReturnBarcode,
  onLookupBarcode,
}: UseMeliScannerOptions): UseMeliScannerReturn {
  const [isCapturing, setIsCapturing] = useState(false);
  const [hudMessage, setHudMessage] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const ocrInFlightRef = useRef(false);
  const returnInFlightRef = useRef(false);
  const ocrTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hudTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runTokenRef = useRef(0);

  // Asymmetric pairing & anti-bounce refs
  const pendingIdRef = useRef<PendingIdState | null>(null);
  const pendingColoniaRef = useRef<PendingColoniaState | null>(null);
  const noIdCooldownRef = useRef<Map<string, number>>(new Map());
  const lastCodeEventRef = useRef<{ trackingId: string; at: number } | null>(null);
  const recentlyCommittedRef = useRef<{ trackingId: string; at: number } | null>(null);

  const stateRef = useRef({
    scanMode,
    lookupScanActive,
    paused,
    activeZones,
    isCodeAlreadyScanned,
    onSortVisualFeedback,
    onSortCommit,
    onSortUnresolved,
    onSortDuplicate,
    onReturnBarcode,
    onLookupBarcode,
  });
  stateRef.current = {
    scanMode,
    lookupScanActive,
    paused,
    activeZones,
    isCodeAlreadyScanned,
    onSortVisualFeedback,
    onSortCommit,
    onSortUnresolved,
    onSortDuplicate,
    onReturnBarcode,
    onLookupBarcode,
  };

  const clearHudTimer = useCallback(() => {
    if (hudTimerRef.current) {
      clearTimeout(hudTimerRef.current);
      hudTimerRef.current = null;
    }
  }, []);

  const flashHudHint = useCallback(
    (msg: string | null, durationMs?: number) => {
      clearHudTimer();
      if (!mountedRef.current) return;
      setHudMessage(msg);
      if (msg && durationMs && durationMs > 0) {
        hudTimerRef.current = setTimeout(() => {
          hudTimerRef.current = null;
          if (mountedRef.current) setHudMessage(null);
        }, durationMs);
      }
    },
    [clearHudTimer]
  );

  const clearOcrTimer = useCallback(() => {
    if (ocrTimerRef.current) {
      clearTimeout(ocrTimerRef.current);
      ocrTimerRef.current = null;
    }
  }, []);

  const clearPendingId = useCallback(() => {
    const pending = pendingIdRef.current;
    if (pending?.timer) {
      clearTimeout(pending.timer);
    }
    pendingIdRef.current = null;
  }, []);

  const isInPostCommitGrace = useCallback((trackingId: string, now: number): boolean => {
    const recent = recentlyCommittedRef.current;
    return !!recent && recent.trackingId === trackingId && now - recent.at < POST_COMMIT_GRACE_MS;
  }, []);

  const emitDuplicate = useCallback(
    (trackingId: string) => {
      const now = Date.now();
      if (isInPostCommitGrace(trackingId, now)) return;
      const last = lastCodeEventRef.current;
      if (last && last.trackingId === trackingId && now - last.at < SAME_CODE_DEBOUNCE_MS) {
        return;
      }
      lastCodeEventRef.current = { trackingId, at: now };
      stateRef.current.onSortDuplicate(trackingId);
    },
    [isInPostCommitGrace]
  );

  const cancelPendingColonia = useCallback(() => {
    const pending = pendingColoniaRef.current;
    if (!pending) return;
    if (pending.visualTimer) clearTimeout(pending.visualTimer);
    if (pending.timer) clearTimeout(pending.timer);
    pendingColoniaRef.current = null;
  }, []);

  /**
   * Flushes any colonia-first buffered package to the outbox/Firestore.
   * - With overrideTrackingId: pairs into a single real-ID package (or aborts if duplicate).
   * - Without overrideTrackingId: assigns a unique NOID-XXXXXXXX synthetic ID.
   */
  const flushPendingColonia = useCallback(
    (overrideTrackingId?: string, suppressVisualOnFlush = false) => {
      const pending = pendingColoniaRef.current;
      if (!pending) return;

      if (pending.visualTimer) {
        clearTimeout(pending.visualTimer);
      }
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pendingColoniaRef.current = null;

      if (overrideTrackingId) {
        if (stateRef.current.isCodeAlreadyScanned(overrideTrackingId)) {
          emitDuplicate(overrideTrackingId);
          return;
        }
        recentlyCommittedRef.current = { trackingId: overrideTrackingId, at: Date.now() };
        stateRef.current.onSortCommit(
          {
            ...pending.parsed,
            trackingId: overrideTrackingId,
          },
          {
            alreadyNotifiedVisual: pending.visualNotified || suppressVisualOnFlush,
            isSyntheticNoId: false,
          }
        );
        return;
      }

      const syntheticId = generateSyntheticNoId();
      stateRef.current.onSortCommit(
        {
          ...pending.parsed,
          trackingId: syntheticId,
        },
        {
          alreadyNotifiedVisual: pending.visualNotified || suppressVisualOnFlush,
          isSyntheticNoId: true,
        }
      );
    },
    [emitDuplicate]
  );

  const escalatePendingId = useCallback(() => {
    const pending = pendingIdRef.current;
    if (!pending) return;

    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    pendingIdRef.current = null;

    if (stateRef.current.isCodeAlreadyScanned(pending.trackingId)) {
      return;
    }

    flashHudHint(null);
    stateRef.current.onSortUnresolved({
      trackingId: pending.trackingId,
      matchedZoneId: null,
      matchedColonia: null,
      rawColoniaHint: pending.bestHint,
      postalCode: pending.bestCp,
      stationCode: null,
      rawSnippet: pending.bestSnippet,
    });
  }, [flashHudHint]);

  const pruneCooldowns = useCallback((now: number) => {
    if (noIdCooldownRef.current.size < 20) return;
    for (const [key, ts] of noIdCooldownRef.current.entries()) {
      if (now - ts >= NOID_COOLDOWN_MS * 2) {
        noIdCooldownRef.current.delete(key);
      }
    }
  }, []);

  const runSingleOcrTickRef = useRef<() => Promise<void>>(async () => {});

  const scheduleNextOcr = useCallback(
    (delayMs: number) => {
      clearOcrTimer();
      if (
        !mountedRef.current ||
        stateRef.current.paused ||
        stateRef.current.scanMode !== 'sort' ||
        stateRef.current.lookupScanActive
      ) {
        return;
      }
      ocrTimerRef.current = setTimeout(() => {
        ocrTimerRef.current = null;
        void runSingleOcrTickRef.current();
      }, delayMs);
    },
    [clearOcrTimer]
  );

  const runSingleOcrTick = useCallback(async () => {
    const current = stateRef.current;
    if (
      !mountedRef.current ||
      ocrInFlightRef.current ||
      current.paused ||
      current.scanMode !== 'sort' ||
      current.lookupScanActive
    ) {
      return;
    }

    const cam = cameraRef.current;
    if (!cam) {
      scheduleNextOcr(CONTINUOUS_OCR_INTERVAL_MS);
      return;
    }

    const token = runTokenRef.current;
    ocrInFlightRef.current = true;
    let snapshotPath: string | null = null;
    let cleanedByNative = false;

    try {
      const snapshot = await cam.takeSnapshot({ quality: SNAPSHOT_QUALITY });
      snapshotPath = snapshot?.path ?? null;
      if (!snapshotPath) return;

      if (!mountedRef.current || token !== runTokenRef.current || stateRef.current.paused) {
        return;
      }

      cleanedByNative = true;
      const ocrResult = await recognizeLabelText(snapshotPath, true);
      if (!mountedRef.current || token !== runTokenRef.current || stateRef.current.paused) {
        return;
      }

      const activePendingId = pendingIdRef.current;
      const hintId = activePendingId?.trackingId ?? '';
      const parsed = parseMeliLabel(ocrResult, stateRef.current.activeZones, hintId);

      if (!parsed.matchedZoneId) {
        // Enrich waiting ID with any recognized colonia hint / CP / non-PII snippet, never blocking preview
        if (pendingIdRef.current) {
          if (parsed.rawColoniaHint) pendingIdRef.current.bestHint = parsed.rawColoniaHint;
          if (parsed.postalCode) pendingIdRef.current.bestCp = parsed.postalCode;
          if (parsed.rawSnippet) pendingIdRef.current.bestSnippet = parsed.rawSnippet;
        }
        return;
      }

      const now = Date.now();
      pruneCooldowns(now);
      const dedupKey = makeColoniaDedupKey(parsed);

      // Resolve real tracking ID: 1) active QR/1D pending ID (4s window), 2) OCR-extracted Envío ID
      const pairedId = pendingIdRef.current?.trackingId || parsed.trackingId || null;

      if (pairedId) {
        if (pendingIdRef.current?.trackingId === pairedId) {
          clearPendingId();
        }
        flashHudHint(null);

        if (stateRef.current.isCodeAlreadyScanned(pairedId)) {
          if (pendingColoniaRef.current?.dedupKey === dedupKey) {
            cancelPendingColonia();
          }
          emitDuplicate(pairedId);
          return;
        }

        const buffered = pendingColoniaRef.current;
        if (buffered) {
          if (buffered.dedupKey === dedupKey) {
            flushPendingColonia(pairedId);
            noIdCooldownRef.current.set(dedupKey, now);
            return;
          }
          // Different box detected before old 1.1s buffer expired: flush old box immediately as NOID
          flushPendingColonia();
        }

        noIdCooldownRef.current.set(dedupKey, now);
        recentlyCommittedRef.current = { trackingId: pairedId, at: now };
        stateRef.current.onSortCommit(
          { ...parsed, trackingId: pairedId },
          { alreadyNotifiedVisual: false, isSyntheticNoId: false }
        );
        return;
      }

      // Colonia/CP matched WITHOUT ID yet
      const buffered = pendingColoniaRef.current;
      if (buffered) {
        if (buffered.dedupKey === dedupKey) {
          // Same colonia/CP still in view while 1.1s buffer waits for QR/1D
          return;
        }
        // Colonia/CP changed during buffer: immediately flush previous package as NOID-XXXXXX
        flushPendingColonia();
      }

      // Anti-bounce (~2s cooldown for the same colonia/CP without ID)
      const lastNoIdAt = noIdCooldownRef.current.get(dedupKey);
      if (lastNoIdAt !== undefined && now - lastNoIdAt < NOID_COOLDOWN_MS) {
        return;
      }

      noIdCooldownRef.current.set(dedupKey, now);

      const entry: PendingColoniaState = {
        parsed,
        dedupKey,
        detectedAt: now,
        visualNotified: false,
        visualTimer: null,
        timer: null,
      };

      // Defer optimistic green flash by 200 ms so a fast duplicate QR/1D cancels it cleanly (no green->red flash)
      entry.visualTimer = setTimeout(() => {
        entry.visualTimer = null;
        if (pendingColoniaRef.current !== entry || !mountedRef.current || stateRef.current.paused) {
          return;
        }
        entry.visualNotified = true;
        stateRef.current.onSortVisualFeedback(parsed);
      }, OPTIMISTIC_VISUAL_DELAY_MS);

      entry.timer = setTimeout(() => {
        flushPendingColonia();
      }, COLONIA_FIRST_BUFFER_MS);

      pendingColoniaRef.current = entry;
    } catch {
      // Silently ignore transient camera/OCR frame errors — never pause or block preview
    } finally {
      if (snapshotPath && !cleanedByNative) {
        // Guarantee temp JPEG cleanup via native module's finally block even on pause, token change, or unmount
        void recognizeLabelText(snapshotPath, true).catch(() => {});
      }
      ocrInFlightRef.current = false;
      if (
        mountedRef.current &&
        token === runTokenRef.current &&
        !stateRef.current.paused &&
        stateRef.current.scanMode === 'sort' &&
        !stateRef.current.lookupScanActive
      ) {
        scheduleNextOcr(CONTINUOUS_OCR_INTERVAL_MS);
      }
    }
  }, [
    cameraRef,
    cancelPendingColonia,
    clearPendingId,
    emitDuplicate,
    flashHudHint,
    flushPendingColonia,
    pruneCooldowns,
    scheduleNextOcr,
  ]);

  runSingleOcrTickRef.current = runSingleOcrTick;

  const flushPendingScans = useCallback(() => {
    flushPendingColonia(undefined, true);
  }, [flushPendingColonia]);

  const resetScannerState = useCallback(() => {
    runTokenRef.current += 1;
    clearOcrTimer();
    flushPendingColonia(undefined, true);
    clearPendingId();
    clearHudTimer();
    noIdCooldownRef.current.clear();
    lastCodeEventRef.current = null;
    recentlyCommittedRef.current = null;
    ocrInFlightRef.current = false;
    returnInFlightRef.current = false;
    if (mountedRef.current) {
      setIsCapturing(false);
      setHudMessage(null);
    }
  }, [clearHudTimer, clearOcrTimer, clearPendingId, flushPendingColonia]);

  // Manage continuous OCR lifecycle: run ONLY in active Sort mode; flush & clean up on pause/exit/background
  useEffect(() => {
    const shouldRunContinuousOcr = !paused && scanMode === 'sort' && !lookupScanActive;

    if (!shouldRunContinuousOcr) {
      runTokenRef.current += 1;
      clearOcrTimer();
      flushPendingColonia(undefined, true);
      clearPendingId();
      flashHudHint(null);
      return;
    }

    const token = ++runTokenRef.current;
    scheduleNextOcr(INITIAL_OCR_WARMUP_MS);

    return () => {
      if (runTokenRef.current === token) {
        runTokenRef.current += 1;
      }
      clearOcrTimer();
      flushPendingColonia(undefined, true);
      clearPendingId();
    };
  }, [
    paused,
    scanMode,
    lookupScanActive,
    clearOcrTimer,
    clearPendingId,
    flashHudHint,
    flushPendingColonia,
    scheduleNextOcr,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runTokenRef.current += 1;
      clearOcrTimer();
      clearHudTimer();
      flushPendingColonia(undefined, true);
      clearPendingId();
    };
  }, [clearHudTimer, clearOcrTimer, clearPendingId, flushPendingColonia]);

  const handleCodeScanned = useCallback(
    (codes: Code[]) => {
      const current = stateRef.current;
      // TEMP DEBUG: inspect every raw code from VisionCamera + extractor result before any early return
      const debugPayload = (codes ?? []).map((code) => ({
        type: code.type,
        value: code.value,
        extracted:
          code.type === 'qr'
            ? extractTrackingIdFromQr(code.value)
            : code.type === 'unknown'
              ? null
              : extractTrackingIdFrom1D(code.value),
      }));
      console.log('[CodeScanner DEBUG]', {
        paused: current.paused,
        mode: current.scanMode,
        lookup: current.lookupScanActive,
        codes: debugPayload,
      });

      if (current.paused || !codes || codes.length === 0) return;

      const trackingId = extractTrackingIdFromCodes(codes);
      if (!trackingId) return;

      const now = Date.now();

      // 1. Quick lookup from ManagerDashboard: immediate QR or 1D (zero OCR)
      if (current.lookupScanActive) {
        const last = lastCodeEventRef.current;
        if (last && last.trackingId === trackingId && now - last.at < SAME_CODE_DEBOUNCE_MS) {
          return;
        }
        lastCodeEventRef.current = { trackingId, at: now };
        current.onLookupBarcode(trackingId);
        return;
      }

      // 2. Return mode: immediate QR or 1D (zero OCR)
      if (current.scanMode === 'return') {
        if (returnInFlightRef.current) return;
        const last = lastCodeEventRef.current;
        if (last && last.trackingId === trackingId && now - last.at < SAME_CODE_DEBOUNCE_MS) {
          return;
        }
        lastCodeEventRef.current = { trackingId, at: now };
        returnInFlightRef.current = true;
        if (mountedRef.current) setIsCapturing(true);
        Promise.resolve(current.onReturnBarcode(trackingId)).finally(() => {
          returnInFlightRef.current = false;
          if (mountedRef.current) setIsCapturing(false);
        });
        return;
      }

      // 3. Sort mode — Silently ignore the box that was just successfully committed
      if (isInPostCommitGrace(trackingId, now)) {
        return;
      }

      // 4. Sort mode — Check session duplicate Set first
      if (current.isCodeAlreadyScanned(trackingId)) {
        // Cancel any pending colonia buffer AND its 200ms optimistic green flash before showing duplicate error
        cancelPendingColonia();
        emitDuplicate(trackingId);
        return;
      }

      // 4. Sort mode — If a colonia arrived first within the 1.1s buffer, pair into ONE real-ID doc immediately
      if (pendingColoniaRef.current) {
        flushPendingColonia(trackingId);
        flashHudHint(`ID …${trackingId.slice(-5)} vinculado`, 1100);
        return;
      }

      // 5. Sort mode — ID arrived first: hold a 4s window waiting for continuous OCR to match Colonia/CP
      if (pendingIdRef.current?.trackingId === trackingId) {
        return;
      }

      // If another ID was already waiting unresolved, escalate it to local "Sin zona" queue before replacing
      if (pendingIdRef.current) {
        escalatePendingId();
      }

      const idTimer = setTimeout(() => {
        escalatePendingId();
      }, ID_FIRST_PAIR_WINDOW_MS);

      pendingIdRef.current = {
        trackingId,
        detectedAt: now,
        bestHint: null,
        bestCp: null,
        bestSnippet: null,
        timer: idTimer,
      };

      flashHudHint(`ID …${trackingId.slice(-5)} · leyendo colonia...`, ID_FIRST_PAIR_WINDOW_MS);

      // Accelerate OCR tick immediately if no snapshot is currently running
      if (!ocrInFlightRef.current) {
        clearOcrTimer();
        void runSingleOcrTickRef.current();
      }
    },
    [
      cancelPendingColonia,
      clearOcrTimer,
      emitDuplicate,
      escalatePendingId,
      flashHudHint,
      flushPendingColonia,
      isInPostCommitGrace,
    ]
  );

  const codeScanner = useCodeScanner({
    codeTypes: SCANNER_CODE_TYPES,
    onCodeScanned: handleCodeScanned,
  });

  return {
    codeScanner,
    isCapturing,
    hudMessage,
    flushPendingScans,
    resetScannerState,
  };
}
