import {element, loadImage, request, toJpeg} from './common.js';
import {cropQuality} from './print-layout.js';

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
  const quality = cropQuality(image.naturalWidth, image.naturalHeight, Number(zoom.value));
  qualityMessage.textContent = qualityMessages[quality];
  qualityMessage.classList.toggle('quality-warning', quality === 'soft');
  submit.disabled = busy || quality === 'low';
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
    zoom.value = 1;
    zoom.dataset.previous = 1;
    const ratio = scale();
    x = (canvas.width - image.naturalWidth * ratio) / 2;
    y = (canvas.height - image.naturalHeight * ratio) / 2;
    draw();
    updateQuality();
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
    const response = await request('/api/uploads', {method:'POST', body:await toJpeg(canvas)});
    element('upload-code').value = (await response.json()).code;
    element('choose').hidden = true;
    element('receipt').hidden = false;
    element('again').focus();
  } catch (failure) {
    message.textContent = failure.message;
  } finally {
    busy = false;
    element('replace').disabled = zoom.disabled = false;
    updateQuality();
    submit.textContent = '確認上載';
  }
});

element('again').addEventListener('click', () => {
  image = null;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  editor.hidden = element('receipt').hidden = true;
  picker.hidden = element('choose').hidden = false;
  file.focus();
});
