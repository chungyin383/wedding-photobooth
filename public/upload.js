import {useLocalPrototype} from './config.js';
import {savedCodes, saveCode} from './guest-receipts.js';
import {element, loadImage, request, toJpeg} from './common.js';
import {cropQuality, panelHeight, printHeight} from './print-layout.js';

const file = element('file');
const canvas = element('crop');
const zoom = element('zoom');
const ctx = canvas.getContext('2d', {alpha:false});
const picker = element('picker');
const editor = element('editor');
const submit = element('submit');
const message = element('message');
const qualityMessage = element('crop-quality');
let busy = false;
let state;
let submissionId;
let stateRequest;
const retryState = element('retry-state');
const saved = element('saved-codes');
const aiInstructions = '請在長桌上的 iPad 輸入以下編號，以查找你的相片。';
const directInstructions = '相片已加入列印佇列。取相時請向工作人員出示列印編號。';

function showSavedCodes() {
  const codes = state ? savedCodes(state.epoch) : [];
  const list = element('saved-code-list');
  list.replaceChildren(...codes.map(code => {
    const item = document.createElement('li');
    item.textContent = code + (code.startsWith('D') ? '　列印編號' : '　相片編號');
    return item;
  }));
  saved.hidden = codes.length === 0;
}

function centerCrop() {
  zoom.value = zoom.dataset.previous = 1;
  const ratio = scale();
  x = (canvas.width - image.naturalWidth * ratio) / 2;
  y = (canvas.height - image.naturalHeight * ratio) / 2;
  draw();
  updateQuality();
}

function refreshState() {
  if (stateRequest) return stateRequest;
  saved.hidden = file.disabled = true;
  const receipt = element('receipt');
  const checkingReceipt = !receipt.hidden;
  if (checkingReceipt) {
    receipt.hidden = true;
    element('choose').hidden = false;
  }
  if (image) submit.disabled = true;
  retryState.hidden = true;
  stateRequest = (async () => {
    try {
      const next = useLocalPrototype ? {mode:'ai', epoch:'prototype', revision:0}
        : await (await request('/api/upload-state', {cache:'no-store'})).json();
      const expired = state && next.epoch !== state.epoch;
      if (expired) {
        element('receipt').hidden = true;
        element('choose').hidden = false;
        message.textContent = '相片亭已重設，之前的相片編號已失效。';
      }
      if (state?.epoch !== next.epoch) submissionId = null;
      state = next;
      showSavedCodes();
      const height = state.mode === 'direct' ? printHeight : panelHeight;
      if (canvas.height !== height) {
        canvas.height = height;
        if (image) centerCrop();
      }
      element('upload-intro').textContent = state.mode === 'direct'
        ? '裁剪相片至明信片尺寸，提交後會直接加入列印佇列。'
        : '選擇並裁剪相片，上載後即可取得相片編號。';
      if (state.resetting) throw new Error('相片亭正重設資料，請稍後再試。');
      if (checkingReceipt && !expired) {
        receipt.hidden = false;
        element('choose').hidden = true;
      }
      file.disabled = false;
      if (image) updateQuality();
      return true;
    } catch (failure) {
      message.textContent = failure.message;
      retryState.hidden = false;
      return false;
    }
  })().finally(() => {stateRequest = null;});
  return stateRequest;
}

const qualityMessages = {
  low: '裁剪後的相片解像度不足，請縮小裁剪倍率或更換相片。',
  soft: '目前的裁剪範圍解像度較低，列印時可能不夠清晰。',
  good: ''
};
let image, x, y, pointer;

function scale() {
  return Math.max(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight) * Number(zoom.value);
}

function updateQuality() {
  const quality = cropQuality(image.naturalWidth, image.naturalHeight, Number(zoom.value), canvas.height);
  qualityMessage.textContent = qualityMessages[quality];
  qualityMessage.classList.toggle('quality-warning', quality === 'soft');
  submit.disabled = busy || file.disabled || quality === 'low';
}

function draw() {
  const ratio = scale();
  const w = image.naturalWidth * ratio;
  const h = image.naturalHeight * ratio;
  x = Math.max(canvas.width - w, Math.min(0, x));
  y = Math.max(canvas.height - h, Math.min(0, y));
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, x, y, w, h);
}

file.addEventListener('change', async () => {
  const selected = file.files[0];
  if (!selected) return;
  const url = URL.createObjectURL(selected);
  message.textContent = '';
  try {
    image = await loadImage(url);
    submissionId = null;
    centerCrop();
    picker.hidden = true;
    editor.hidden = false;
  } catch {
    message.textContent = '無法開啟此相片，請使用 JPEG 或 PNG 格式。';
  } finally {
    file.value = '';
    URL.revokeObjectURL(url);
  }
});

zoom.addEventListener('input', () => {
  const old = Number(zoom.dataset.previous || 1);
  const change = Number(zoom.value) / old;
  x = canvas.width / 2 - (canvas.width / 2 - x) * change;
  y = canvas.height / 2 - (canvas.height / 2 - y) * change;
  zoom.dataset.previous = zoom.value;
  draw();
  updateQuality();
});

canvas.addEventListener('pointerdown', event => {
  if (pointer || busy) return;
  canvas.setPointerCapture(event.pointerId);
  pointer = {id:event.pointerId, x:event.clientX, y:event.clientY};
});
canvas.addEventListener('pointermove', event => {
  if (pointer?.id !== event.pointerId || busy) return;
  const ratio = canvas.width / canvas.clientWidth;
  x += (event.clientX - pointer.x) * ratio;
  y += (event.clientY - pointer.y) * ratio;
  pointer = {id:event.pointerId, x:event.clientX, y:event.clientY};
  draw();
});
canvas.addEventListener('lostpointercapture', () => {pointer = null;});

element('replace').addEventListener('click', () => file.click());
submit.addEventListener('click', async () => {
  if (submit.disabled) return;
  busy = true;
  submit.disabled = element('replace').disabled = zoom.disabled = true;
  submit.textContent = '上載中…';
  message.textContent = '';
  try {
    const headers = useLocalPrototype ? {} : {
      'X-Upload-Session': [state.mode, state.epoch, state.revision].join(':'),
      'X-Submission-Id': submissionId ??= crypto.randomUUID(),
    };
    const response = await request('/api/uploads', {method:'POST', headers, body:await toJpeg(canvas)});
    const result = await response.json();
    const code = result.code;
    saveCode(result.epoch ?? state.epoch, code);
    showSavedCodes();
    element('receipt-instructions').textContent = code.startsWith('D') ? directInstructions : aiInstructions;
    element('upload-code').value = code;
    element('choose').hidden = true;
    element('receipt').hidden = false;
    element('again').focus();
  } catch (failure) {
    message.textContent = failure.message;
    if (failure.reason === 'upload_session_changed') await refreshState();
  } finally {
    busy = false;
    element('replace').disabled = zoom.disabled = false;
    updateQuality();
    submit.textContent = '確認上載';
  }
});

element('again').addEventListener('click', () => {
  image = null;
  submissionId = null;
  message.textContent = '';
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  editor.hidden = element('receipt').hidden = true;
  picker.hidden = element('choose').hidden = false;
  file.focus();
});

retryState.addEventListener('click', refreshState);
window.addEventListener('pageshow', event => {
  if (event.persisted && !busy) void refreshState();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !busy) void refreshState();
});
void refreshState();
