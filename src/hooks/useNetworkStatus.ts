import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

const PROBE_INTERVAL_MS = 6000;
const PROBE_TIMEOUT_MS = 3000;
const PRIMARY_PROBE_URL = 'https://clients3.google.com/generate_204';
const FALLBACK_PROBE_URL = 'https://firestore.googleapis.com/';

async function probeEndpoint(url: string, timeoutMs: number): Promise<boolean> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => {
    controller?.abort();
  }, timeoutMs);

  try {
    const separator = url.includes('?') ? '&' : '?';
    const response = await fetch(`${url}${separator}_t=${Date.now()}`, {
      method: 'HEAD',
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    // Any HTTP response from the remote host proves IP/DNS/TLS reachability
    return response.status >= 200 && response.status < 600;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function checkInternetReachability(): Promise<boolean> {
  const primaryOk = await probeEndpoint(PRIMARY_PROBE_URL, PROBE_TIMEOUT_MS);
  if (primaryOk) return true;
  return probeEndpoint(FALLBACK_PROBE_URL, PROBE_TIMEOUT_MS);
}

export interface UseNetworkStatusOptions {
  enabled?: boolean;
  onReconnect?: () => void;
}

export interface UseNetworkStatusReturn {
  isOnline: boolean;
  checkNow: () => Promise<boolean>;
  markOffline: () => void;
}

export function useNetworkStatus({
  enabled = true,
  onReconnect,
}: UseNetworkStatusOptions = {}): UseNetworkStatusReturn {
  const [isOnline, setIsOnline] = useState(true);

  const mountedRef = useRef(true);
  const isOnlineRef = useRef(true);
  const probingRef = useRef(false);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const onReconnectRef = useRef(onReconnect);
  onReconnectRef.current = onReconnect;

  const applyStatus = useCallback((nextOnline: boolean) => {
    if (!mountedRef.current) return;
    const wasOnline = isOnlineRef.current;
    isOnlineRef.current = nextOnline;
    setIsOnline(nextOnline);
    if (!wasOnline && nextOnline) {
      onReconnectRef.current?.();
    }
  }, []);

  const checkNow = useCallback(async (): Promise<boolean> => {
    if (probingRef.current) return isOnlineRef.current;
    probingRef.current = true;
    try {
      const reachable = await checkInternetReachability();
      applyStatus(reachable);
      return reachable;
    } finally {
      probingRef.current = false;
    }
  }, [applyStatus]);

  const markOffline = useCallback(() => {
    applyStatus(false);
  }, [applyStatus]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;

    void checkNow();

    const interval = setInterval(() => {
      if (appStateRef.current === 'active') {
        void checkNow();
      }
    }, PROBE_INTERVAL_MS);

    const sub = AppState.addEventListener('change', (nextState) => {
      const wasBackground = appStateRef.current !== 'active';
      appStateRef.current = nextState;
      if (nextState === 'active' && wasBackground) {
        void checkNow();
      }
    });

    return () => {
      clearInterval(interval);
      sub.remove();
    };
  }, [enabled, checkNow]);

  return {
    isOnline,
    checkNow,
    markOffline,
  };
}
