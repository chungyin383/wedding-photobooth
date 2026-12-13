import {toJpeg} from './common.js';

// Canon SELPHY postcard print. Each panel fills exactly half of the JPEG.
export const printWidth = 1181;
export const panelHeight = 874;
export const printHeight = panelHeight * 2;

export function cropQuality(sourceWidth, sourceHeight, zoom, cropHeight = panelHeight) {
  const nativeWidth = Math.min(sourceWidth, sourceHeight * printWidth / cropHeight) / zoom;
  if (nativeWidth < 800) return 'low';
  if (nativeWidth < printWidth) return 'soft';
  return 'good';
}

export function coverCrop(sourceWidth, sourceHeight) {
  const width = Math.min(sourceWidth, sourceHeight * printWidth / panelHeight);
  const height = Math.min(sourceHeight, sourceWidth * panelHeight / printWidth);
  return {x: (sourceWidth - width) / 2, y: (sourceHeight - height) / 2, width, height};
}

export function drawPrintPanel(context, image, top) {
  const {x, y, width, height} = coverCrop(image.naturalWidth, image.naturalHeight);
  context.drawImage(image, x, y, width, height, 0, top, printWidth, panelHeight);
}

export function composePrint(original, effect) {
  const canvas = document.createElement('canvas');
  canvas.width = printWidth;
  canvas.height = printHeight;
  const context = canvas.getContext('2d', {alpha:false});
  drawPrintPanel(context, original, 0);
  drawPrintPanel(context, effect, panelHeight);
  return toJpeg(canvas);
}
