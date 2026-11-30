import {element, loadImage, request, requireRole, toJpeg} from './common.js';
import {formatPrintCode} from './print-code.js';
import {drawPrintPanel, panelHeight, printHeight, printWidth} from './print-layout.js';

await requireRole('booth');

const input = element('code');
const find = element('find');
const generate = element('generate');
const confirm = element('confirm');
const change = element('change');
const original = element('original');
const composite = element('composite');
const styleMessage = element('style-message');
const printMessage = element('print-message');
let code, originalUrl, previewUrl, printCode, generationId, jpeg;
let previewRequest = 0;

function show(id) {
  for (const section of ['lookup', 'styles', 'preview', 'sent']) {
    element(section).hidden = section !== id;
  }
  window.scrollTo(0, 0);
}

function stopWaiting() {
  previewRequest++;
  generate.disabled = false;
  generate.textContent = '生成預覽';
  styleMessage.textContent = '';
}

function reset() {
  stopWaiting();
  if (originalUrl) URL.revokeObjectURL(originalUrl);
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  originalUrl = previewUrl = jpeg = null;
  original.removeAttribute('src');
  composite.removeAttribute('src');
  input.value = '';
  element('lookup-message').textContent = '';
  document.querySelector('[name=effect][value="1"]').checked = true;
  show('lookup');
  input.focus();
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

generate.addEventListener('click', async () => {
  const attempt = ++previewRequest;
  const selected = document.querySelector('[name=effect]:checked').value;
  const wanted = formatPrintCode(code, selected);
  const path = '/api/generations/' + wanted;
  generate.disabled = true;
  generate.textContent = '生成中…';
  styleMessage.textContent = '正在準備預覽…';
  try {
    let result = await (await request(path, {method:'POST'})).json();
    while (attempt === previewRequest && result.status === 'pending') {
      styleMessage.textContent = result.indeterminate
        ? '正在生成效果 ' + wanted[0] + '…'
        : '正在生成效果 ' + wanted[0] + '，約需 ' + Math.ceil(result.remainingMs / 1000) + ' 秒。';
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
    element('preview-code').value = printCode;
    printMessage.textContent = '';
    stopWaiting();
    show('preview');
  } catch (error) {
    if (attempt !== previewRequest) return;
    generate.disabled = false;
    generate.textContent = '重試預覽';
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
    element('restart').focus();
  } catch (error) {
    printMessage.textContent = error.message + ' 如需要協助，請向工作人員出示列印編號 ' + printCode + '。';
  } finally {
    confirm.disabled = change.disabled = false;
    confirm.textContent = '確認列印';
  }
});

document.querySelectorAll('[name=effect]').forEach(option => option.addEventListener('change', stopWaiting));
change.addEventListener('click', () => show('styles'));
element('restart').addEventListener('click', reset);
element('new-lookup').addEventListener('click', reset);
