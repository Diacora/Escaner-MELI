import type { LabelOcrResult } from './LabelScanner.types';

export type { LabelOcrResult, OcrBlock, OcrFrame } from './LabelScanner.types';

export async function recognizeLabelText(
  _imageUri: string,
  _deleteAfterRead = false
): Promise<LabelOcrResult> {
  throw new Error('LabelScanner native OCR is not supported on web');
}
