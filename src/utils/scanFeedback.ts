import { Platform, Vibration } from 'react-native';
import * as Haptics from 'expo-haptics';

export const VALID_FLASH_DURATION_MS = 400;
export const ERROR_FLASH_DURATION_MS = 450;
export const ERROR_FLASH_COLOR_HEX = '#FF0000';

let pendingIosErrorTimer: ReturnType<typeof setTimeout> | null = null;

export function triggerValidScanHaptic(): void {
  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
}

// Distinct short double-pulse warning when an ID has no matching zone (local "Sin zona" queue)
export function triggerWarningUnresolvedHaptic(): void {
  if (Platform.OS === 'android') {
    Vibration.vibrate([0, 55, 65, 55]);
    return;
  }

  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
}

// Harsh double-buzz for local duplicates, sync-conflict duplicates, and scan errors
export function triggerHarshDuplicateHaptic(): void {
  if (Platform.OS === 'android') {
    Vibration.vibrate([0, 120, 80, 200]);
    return;
  }

  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
  if (pendingIosErrorTimer) {
    clearTimeout(pendingIosErrorTimer);
  }
  pendingIosErrorTimer = setTimeout(() => {
    pendingIosErrorTimer = null;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
  }, 120);
}

export function clearPendingFeedbackHaptics(): void {
  if (pendingIosErrorTimer) {
    clearTimeout(pendingIosErrorTimer);
    pendingIosErrorTimer = null;
  }
}
