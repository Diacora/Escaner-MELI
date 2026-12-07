import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import type { LabelOcrResult } from './LabelScanner.types';

export type { LabelOcrResult, OcrBlock, OcrFrame } from './LabelScanner.types';

interface NativeLabelScannerModule {
  recognizeLabelText(imageUri: string, deleteAfterRead: boolean): Promise<LabelOcrResult>;
}

const nativeModule = requireOptionalNativeModule<NativeLabelScannerModule>('LabelScanner');

export async function recognizeLabelText(
  imageUri: string,
  deleteAfterRead = false
): Promise<LabelOcrResult> {
  if (Platform.OS === 'ios') {
    throw new Error('iOS native OCR module not implemented yet');
  }

  if (!nativeModule || typeof nativeModule.recognizeLabelText !== 'function') {
    throw new Error(
      'LabelScanner native module is not available. Rebuild the Android dev client to link offline OCR.'
    );
  }

  return nativeModule.recognizeLabelText(imageUri, deleteAfterRead);
}
