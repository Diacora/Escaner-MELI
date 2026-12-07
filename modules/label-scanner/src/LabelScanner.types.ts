export interface OcrFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrBlock {
  text: string;
  frame: OcrFrame;
}

export interface LabelOcrResult {
  blocks: OcrBlock[];
  imageWidth: number;
  imageHeight: number;
}
