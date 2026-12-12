import {loadImage, toJpeg} from './common.js';
import {printHeight, printWidth} from './print-layout.js';

const paperWidthMm = 100;
const paperHeightMm = 148;
const storageKey = 'photobooth_print_margins';
export const defaultPrintMargins = Object.freeze({top:5, bottom:5, left:5, right:5});

function validMargins(margins) {
  return margins && Object.keys(defaultPrintMargins).every(side =>
    Number.isFinite(margins[side]) && margins[side] >= 0
  ) && margins.left + margins.right <= paperWidthMm - 0.1
    && margins.top + margins.bottom <= paperHeightMm - 0.1;
}

export function loadPrintMargins() {
  try {
    const margins = JSON.parse(localStorage.getItem(storageKey));
    if (validMargins(margins)) return margins;
  } catch {
    // A browser with blocked storage can still download using the defaults.
  }
  return defaultPrintMargins;
}

export function savePrintMargins(margins) {
  if (!validMargins(margins)) throw new Error('左右白邊合計須少於 100 mm，上下白邊合計須少於 148 mm。');
  try {
    localStorage.setItem(storageKey, JSON.stringify(margins));
  } catch {
    throw new Error('此瀏覽器無法儲存列印白邊設定。');
  }
}

export function printPhotoBounds(sourceWidth, sourceHeight, margins) {
  const left = margins.left * printWidth / paperWidthMm;
  const top = margins.top * printHeight / paperHeightMm;
  const availableWidth = printWidth - left - margins.right * printWidth / paperWidthMm;
  const availableHeight = printHeight - top - margins.bottom * printHeight / paperHeightMm;
  const scale = Math.min(availableWidth / sourceWidth, availableHeight / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return {
    x:left + (availableWidth - width) / 2,
    y:top + (availableHeight - height) / 2,
    width,
    height,
  };
}

export async function printDownload(blob, margins) {
  if (Object.keys(defaultPrintMargins).every(side => margins[side] === 0)) return blob;
  const url = URL.createObjectURL(blob);
  try {
    const image = await loadImage(url);
    const canvas = document.createElement('canvas');
    canvas.width = printWidth;
    canvas.height = printHeight;
    const context = canvas.getContext('2d', {alpha:false});
    context.fillStyle = '#fff';
    context.fillRect(0, 0, printWidth, printHeight);
    context.imageSmoothingQuality = 'high';
    const {x, y, width, height} = printPhotoBounds(image.naturalWidth, image.naturalHeight, margins);
    context.drawImage(image, x, y, width, height);
    return await toJpeg(canvas);
  } finally {
    URL.revokeObjectURL(url);
  }
}
