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
import type { DynamicZoneEntry, ParsedMeliLabel } from './types';

export type ScannerMode = 'sort' | 'return';

const SCANNER_CODE_TYPES: CodeType[] = ['code-128', 'code-39', 'ean-13', 'itf', 'qr'];
const TRACKING_1D_RE = /^\d{10,15}$/;
const BARCODE_ONLY_FALLBACK_MS = 700;
const OCR_RETRY_DELAY_MS = 250;
const SAME_CODE_DEBOUNCE_MS = 1600;
const SNAPSHOT_QUALITY = 90;

export interface UseMeliScannerOptions {
  cameraRef: RefObject<Camera | null>;
  scanMode: ScannerMode;
  lookupScanActive: boolean;
  paused: boolean;
  activeZones: DynamicZoneEntry[];
  isCodeAlreadyScanned: (trackingId: string) => boolean;
  onSortResolved: (parsed: ParsedMeliLabel) => void;
  onSortUnresolved: (parsed: ParsedMeliLabel) => void;
  onSortDuplicate: (trackingId: string) => void;
  onReturnBarcode: (trackingId: string) => Promise<void> | void;
  onLookupBarcode: (trackingId: string) => void;
}

export interface UseMeliScannerReturn {
  codeScanner: CodeScanner;
  isCapturing: boolean;
  lockedBarcode: string | null;
  hudMessage: string | null;
  triggerManualSnapshot: () => void;
  resetScannerState: () => void;
}

function extractValid1DTrackingId(codes: Code[]): string | null {
  for (const code of codes) {
    if (code.type === 'qr' || code.type === 'unknown') continue;
    const cleaned = (code.value ?? '').trim();
    if (TRACKING_1D_RE.test(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

function hasLabelQrCode(codes: Code[]): boolean {
  for (const code of codes) {
    if (code.type !== 'qr') continue;
    const value = (code.value ?? '').trim();
    if (!value || value.startsWith('SESSION-')) continue;
    return true;
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function useMeliScanner({
  cameraRef,
  scanMode,
  lookupScanActive,
  paused,
  activeZones,
  isCodeAlreadyScanned,
  onSortResolved,
  onSortUnresolved,
  onSortDuplicate,
  onReturnBarcode,
  onLookupBarcode,
}: UseMeliScannerOptions): UseMeliScannerReturn {
  const [isCapturing, setIsCapturing] = useState(false);
  const [lockedBarcode, setLockedBarcode] = useState<string | null>(null);
  const [hudMessage, setHudMessage] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const isCapturingRef = useRef(false);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lockedBarcodeRef = useRef<string | null>(null);
  const lastHandledRef = useRef<{ trackingId: string; at: number } | null>(null);
  const captureRunIdRef = useRef(0);

  // Latest-value refs so VisionCamera's codeScanner callback never reads stale state
  const stateRef = useRef({
    scanMode,
    lookupScanActive,
    paused,
    activeZones,
    isCodeAlreadyScanned,
    onSortResolved,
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
    onSortResolved,
    onSortUnresolved,
    onSortDuplicate,
    onReturnBarcode,
    onLookupBarcode,
  };

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const resetScannerState = useCallback(() => {
    captureRunIdRef.current += 1;
    clearFallbackTimer();
    lockedBarcodeRef.current = null;
    lastHandledRef.current = null;
    isCapturingRef.current = false;
    if (mountedRef.current) {
      setLockedBarcode(null);
      setIsCapturing(false);
      setHudMessage(null);
    }
  }, [clearFallbackTimer]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      captureRunIdRef.current += 1;
      clearFallbackTimer();
    };
  }, [clearFallbackTimer]);

  // Clear pending lock/timer when paused or switching modes
  useEffect(() => {
    if (paused) {
      clearFallbackTimer();
      lockedBarcodeRef.current = null;
      setLockedBarcode(null);
      setHudMessage(null);
    }
  }, [paused, clearFallbackTimer]);

  const runSortSnapshotOcr = useCallback(
    async (trackingId: string) => {
      if (isCapturingRef.current || stateRef.current.paused) return;

      clearFallbackTimer();
      lockedBarcodeRef.current = null;
      isCapturingRef.current = true;
      const runId = ++captureRunIdRef.current;

      if (mountedRef.current) {
        setLockedBarcode(null);
        setIsCapturing(true);
        setHudMessage('Leyendo etiqueta...');
      }

      const captureAndParse = async (): Promise<ParsedMeliLabel> => {
        const cam = cameraRef.current;
        if (!cam) {
          throw new Error('Cámara no disponible para captura');
        }
        const snapshot = await cam.takeSnapshot({ quality: SNAPSHOT_QUALITY });
        const ocrResult = await recognizeLabelText(snapshot.path, true);
        return parseMeliLabel(ocrResult, stateRef.current.activeZones, trackingId);
      };

      const emptyParsed: ParsedMeliLabel = {
        trackingId,
        matchedZoneId: null,
        matchedColonia: null,
        rawColoniaHint: null,
        postalCode: null,
        stationCode: null,
        rawSnippet: null,
      };

      try {
        let firstResult = emptyParsed;
        try {
          firstResult = await captureAndParse();
        } catch {
          firstResult = emptyParsed;
        }

        if (!mountedRef.current || captureRunIdRef.current !== runId || stateRef.current.paused) {
          return;
        }

        if (firstResult.matchedZoneId) {
          lastHandledRef.current = { trackingId, at: Date.now() };
          stateRef.current.onSortResolved(firstResult);
          return;
        }

        // At most 1 quick automatic retry (~250ms later) before escalating to modal
        if (mountedRef.current) {
          setHudMessage('Reintentando lectura...');
        }
        await sleep(OCR_RETRY_DELAY_MS);

        if (!mountedRef.current || captureRunIdRef.current !== runId || stateRef.current.paused) {
          return;
        }

        let secondResult = emptyParsed;
        try {
          secondResult = await captureAndParse();
        } catch {
          secondResult = emptyParsed;
        }

        if (!mountedRef.current || captureRunIdRef.current !== runId || stateRef.current.paused) {
          return;
        }

        lastHandledRef.current = { trackingId, at: Date.now() };

        if (secondResult.matchedZoneId) {
          stateRef.current.onSortResolved(secondResult);
        } else {
          stateRef.current.onSortUnresolved({
            trackingId,
            matchedZoneId: null,
            matchedColonia: null,
            rawColoniaHint: secondResult.rawColoniaHint ?? firstResult.rawColoniaHint,
            postalCode: secondResult.postalCode ?? firstResult.postalCode,
            stationCode: secondResult.stationCode ?? firstResult.stationCode,
            rawSnippet: secondResult.rawSnippet ?? firstResult.rawSnippet ?? null,
          });
        }
      } finally {
        if (captureRunIdRef.current === runId) {
          isCapturingRef.current = false;
          if (mountedRef.current) {
            setIsCapturing(false);
            setHudMessage(null);
          }
        }
      }
    },
    [cameraRef, clearFallbackTimer]
  );

  const triggerManualSnapshot = useCallback(() => {
    const currentLocked = lockedBarcodeRef.current;
    if (!currentLocked || isCapturingRef.current || stateRef.current.paused) return;
    if (stateRef.current.scanMode !== 'sort' || stateRef.current.lookupScanActive) return;
    void runSortSnapshotOcr(currentLocked);
  }, [runSortSnapshotOcr]);

  const handleCodeScanned = useCallback(
    (codes: Code[]) => {
      const current = stateRef.current;
      if (current.paused || isCapturingRef.current || !codes || codes.length === 0) return;

      const trackingId = extractValid1DTrackingId(codes);
      if (!trackingId) return;

      const now = Date.now();
      const last = lastHandledRef.current;
      if (last && last.trackingId === trackingId && now - last.at < SAME_CODE_DEBOUNCE_MS) {
        return;
      }

      // 1. Quick lookup from ManagerDashboard: immediate barcode-only (zero snapshot/OCR)
      if (current.lookupScanActive) {
        lastHandledRef.current = { trackingId, at: now };
        clearFallbackTimer();
        lockedBarcodeRef.current = null;
        if (mountedRef.current) {
          setLockedBarcode(null);
          setHudMessage(null);
        }
        current.onLookupBarcode(trackingId);
        return;
      }

      // 2. Return mode: act immediately on 1D barcode with ZERO snapshot/OCR
      if (current.scanMode === 'return') {
        lastHandledRef.current = { trackingId, at: now };
        isCapturingRef.current = true;
        if (mountedRef.current) setIsCapturing(true);
        Promise.resolve(current.onReturnBarcode(trackingId)).finally(() => {
          isCapturingRef.current = false;
          if (mountedRef.current) setIsCapturing(false);
        });
        return;
      }

      // 3. Sort mode: short-circuit known duplicates before snapshot/OCR
      if (current.isCodeAlreadyScanned(trackingId)) {
        lastHandledRef.current = { trackingId, at: now };
        clearFallbackTimer();
        lockedBarcodeRef.current = null;
        if (mountedRef.current) {
          setLockedBarcode(null);
          setHudMessage(null);
        }
        current.onSortDuplicate(trackingId);
        return;
      }

      // 4. Sort mode Dual-Anchor Trigger:
      // Primary: valid 1D tracking barcode + QR in same frame -> immediate snapshot + OCR
      if (hasLabelQrCode(codes)) {
        void runSortSnapshotOcr(trackingId);
        return;
      }

      // Fallback: 1D barcode only -> start 700ms timer (upgrades immediately if QR appears or user taps)
      if (lockedBarcodeRef.current !== trackingId) {
        clearFallbackTimer();
        lockedBarcodeRef.current = trackingId;
        const last5 = trackingId.slice(-5);
        if (mountedRef.current) {
          setLockedBarcode(trackingId);
          setHudMessage(`Código ...${last5} detectado — acerca QR o toca para capturar`);
        }
        fallbackTimerRef.current = setTimeout(() => {
          fallbackTimerRef.current = null;
          if (lockedBarcodeRef.current === trackingId && !isCapturingRef.current && !stateRef.current.paused) {
            void runSortSnapshotOcr(trackingId);
          }
        }, BARCODE_ONLY_FALLBACK_MS);
      }
    },
    [clearFallbackTimer, runSortSnapshotOcr]
  );

  const codeScanner = useCodeScanner({
    codeTypes: SCANNER_CODE_TYPES,
    onCodeScanned: handleCodeScanned,
  });

  return {
    codeScanner,
    isCapturing,
    lockedBarcode,
    hudMessage,
    triggerManualSnapshot,
    resetScannerState,
  };
}
