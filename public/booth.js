import {useLocalPrototype} from './config.js';
import qrCode from './qrcode.js';
import {element, effects, loadImage, request, requireRole, toJpeg} from './common.js';
import {effectLetters, formatPrintCode} from './print-code.js';
import {drawPrintPanel, panelHeight, printHeight, printWidth} from './print-layout.js';

await requireRole('booth');

const input = element('code');
const find = element('find');
const generate = element('generate');
const confirm = element('confirm');
const change = element('change');
const original = element('original');
const composite = element('composite');
const livePreview = element('live-preview');
const liveStatus = element('live-preview-status');
livePreview.width = printWidth;
livePreview.height = printHeight;
const liveContext = livePreview.getContext('2d', {alpha:false});
const styleMessage = element('style-message');
const printMessage = element('print-message');
const downloadPanel = element('guest-download');
const downloadLink = element('download-link');
const downloadQr = element('download-qr');
const downloadStatus = element('download-status');
const retryDownload = element('retry-download');
let code, originalUrl, previewUrl, printCode, generationId, jpeg;
let previewRequest = 0;
let generationRequest;
let sentTimer;

function show(id) {
  for (const section of ['lookup', 'styles', 'generating', 'preview', 'sent']) {
    element(section).hidden = section !== id;
  }
  if (id !== 'preview') {
    downloadLink.hidden = true;
    downloadLink.removeAttribute('href');
    downloadQr.removeAttribute('src');
  }
  window.scrollTo(0, 0);
}

function stopWaiting() {
  previewRequest++;
  generationRequest?.abort();
  generationRequest = null;
  generate.disabled = false;
  generate.textContent = '生成預覽';
  styleMessage.textContent = '';
}

function reset() {
  clearTimeout(sentTimer);
  stopWaiting();
  if (originalUrl) URL.revokeObjectURL(originalUrl);
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  originalUrl = previewUrl = jpeg = null;
  original.removeAttribute('src');
  composite.removeAttribute('src');
  input.value = '';
  element('lookup-message').textContent = '';
  show('lookup');
  input.focus();
}

async function showDownloadQr() {
  const attempt = previewRequest;
  downloadPanel.hidden = false;
  downloadLink.hidden = true;
  retryDownload.hidden = true;
  downloadStatus.textContent = '正在準備 QR Code…';
  try {
    const {url} = await (await request('/api/uploads/' + code + '?share=1')).json();
    if (attempt !== previewRequest || element('preview').hidden) return;
    const qr = qrCode(0, 'M');
    qr.addData(url);
    qr.make();
    downloadQr.src = qr.createDataURL(3, 12);
    downloadLink.href = url;
    downloadLink.hidden = false;
    downloadStatus.textContent = '';
  } catch {
    if (attempt !== previewRequest || element('preview').hidden) return;
    downloadStatus.textContent = '未能取得下載連結，請重試。';
    retryDownload.hidden = false;
  }
}

async function loadEffects() {
  const options = element('effect-options');
  const selected = options.querySelector(':checked')?.value;
  const available = useLocalPrototype
    ? [1, 2, 3].map(effect => ({effect, name:effects[effect]}))
    : await (await request('/api/booth/effects/' + code)).json();
  const keepSelection = available.some(item => String(item.effect) === selected);
  options.replaceChildren(...available.map(({effect, name}, index) => {
    const label = document.createElement('label');
    label.className = 'effect';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'effect';
    radio.value = effect;
    radio.checked = keepSelection ? radio.value === selected : index === 0;
    const letter = document.createElement('span');
    letter.className = 'effect-letter';
    letter.setAttribute('aria-hidden', 'true');
    letter.textContent = effectLetters[effect];
    const title = document.createElement('strong');
    title.textContent = name;
    label.append(radio, letter, title);
    return label;
  }));
  generate.disabled = available.length === 0;
  styleMessage.textContent = available.length ? '' : '暫時沒有可選的效果，請聯絡工作人員。';
}

input.addEventListener('input', () => {input.value = input.value.replace(/\D/g, '');});
element('lookup-form').addEventListener('submit', async event => {
  event.preventDefault();
  code = input.value;
  find.disabled = input.disabled = true;
  find.textContent = '搜尋中…';
  const message = element('lookup-message');
  message.textContent = '';
  try {
    const response = await request('/api/uploads/' + code);
    originalUrl = URL.createObjectURL(await response.blob());
    original.src = originalUrl;
    await original.decode().catch(() => {
      throw new Error('無法載入相片，請重試。');
    });
    element('effect-options').replaceChildren();
    await loadEffects();
    element('original-code').textContent = code;
    show('styles');
  } catch (error) {
    if (originalUrl) URL.revokeObjectURL(originalUrl);
    originalUrl = null;
    message.textContent = error.message;
  } finally {
    find.disabled = input.disabled = false;
    find.textContent = '查找相片';
  }
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function watchLivePreview(response, attempt, name) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let pending;
  try {
    while (attempt === previewRequest) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (pending && attempt === previewRequest) return pending;
        throw error;
      }
      if (chunk.done) break;
      buffer += chunk.value;
      let newline;
      while (attempt === previewRequest && (newline = buffer.indexOf('\n')) !== -1) {
        const event = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (event.type === 'pending') {
          pending = {id:event.id, status:'pending', indeterminate:true, remainingMs:1000};
          liveContext.fillStyle = '#f8f4ed';
          liveContext.fillRect(0, 0, printWidth, printHeight);
          drawPrintPanel(liveContext, original, 0);
          liveStatus.textContent = '正在生成「' + name + '」' + '…';
          show('generating');
        } else if (event.type === 'preview' && pending) {
          const image = await loadImage('data:image/jpeg;base64,' + event.image).catch(() => null);
          if (image && attempt === previewRequest) {
            drawPrintPanel(liveContext, image, panelHeight);
          }
        } else if (event.type === 'ready') {
          return {id:event.id, status:'ready'};
        } else if (event.type === 'error') {
          throw Object.assign(new Error(event.error), {status:502});
        }
      }
    }
    return pending;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

generate.addEventListener('click', async () => {
  const attempt = ++previewRequest;
  const controller = new AbortController();
  generationRequest = controller;
  const selected = document.querySelector('[name=effect]:checked');
  if (!selected) return;
  const name = selected.parentElement.querySelector('strong').textContent;
  const wanted = formatPrintCode(code, selected.value);
  const path = '/api/generations/' + wanted;
  generate.disabled = true;
  generate.textContent = '生成中…';
  styleMessage.textContent = '正在準備預覽…';
  try {
    const start = await request(path, {
      method:'POST', headers:{Accept:'application/x-ndjson'}, signal:controller.signal,
    });
    if (attempt !== previewRequest) return;
    const streaming = start.headers.get('Content-Type')?.includes('application/x-ndjson');
    let result = streaming ? await watchLivePreview(start, attempt, name) : await start.json();
    if (attempt !== previewRequest) return;
    if (!result) result = await (await request(path)).json();
    while (attempt === previewRequest && result.status === 'pending') {
      styleMessage.textContent = result.indeterminate
        ? '正在生成「' + name + '」' + '…'
        : '正在生成「' + name + '」' + '，約需 ' + Math.ceil(result.remainingMs / 1000) + ' 秒。';
      await delay(Math.min(1000, Math.max(50, result.remainingMs)));
      if (attempt !== previewRequest) return;
      result = await (await request(path)).json();
    }
    if (attempt !== previewRequest) return;
    const response = await request(path + '?image=' + encodeURIComponent(result.id));
    const imageUrl = URL.createObjectURL(await response.blob());
    let nextJpeg;
    try {
      const generated = await loadImage(imageUrl);
      if (attempt !== previewRequest) return;
      const canvas = document.createElement('canvas');
      canvas.width = printWidth;
      canvas.height = printHeight;
      const context = canvas.getContext('2d', {alpha:false});
      drawPrintPanel(context, original, 0);
      drawPrintPanel(context, generated, panelHeight);
      nextJpeg = await toJpeg(canvas);
    } finally {
      URL.revokeObjectURL(imageUrl);
    }
    if (attempt !== previewRequest) return;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    jpeg = nextJpeg;
    previewUrl = URL.createObjectURL(jpeg);
    composite.src = previewUrl;
    printCode = wanted;
    generationId = result.id;
    printMessage.textContent = '';
    stopWaiting();
    show('preview');
    if (!useLocalPrototype) void showDownloadQr();
  } catch (error) {
    if (attempt !== previewRequest) return;
    stopWaiting();
    show('styles');
    generate.textContent = '重試預覽';
    if (error.reason === 'effect_unavailable') {
      generate.disabled = true;
      try {
        await loadEffects();
        if (!generate.disabled) styleMessage.textContent = error.message;
      } catch (failure) {
        styleMessage.textContent = failure.message;
      }
      return;
    }
    styleMessage.textContent = error.status ? error.message : '未能準備預覽，請重試。';
  }
});

confirm.addEventListener('click', async () => {
  confirm.disabled = change.disabled = true;
  confirm.textContent = '提交中…';
  printMessage.textContent = '';
  try {
    const response = await request('/api/prints/' + printCode, {
      method:'POST', body:jpeg, headers:{'X-Generation-Id':generationId}
    });
    element('print-code').value = (await response.json()).code;
    show('sent');
    sentTimer = setTimeout(reset, 150_000);
    element('restart').focus();
  } catch (error) {
    printMessage.textContent = error.message + ' 如需要協助，請聯絡兄弟。';
  } finally {
    confirm.disabled = change.disabled = false;
    confirm.textContent = '確定列印';
  }
});

retryDownload.addEventListener('click', showDownloadQr);
element('effect-options').addEventListener('change', stopWaiting);
change.addEventListener('click', () => show('styles'));
element('leave-generation').addEventListener('click', () => {
  stopWaiting();
  show('styles');
});
element('restart').addEventListener('click', reset);
element('new-lookup').addEventListener('click', reset);
