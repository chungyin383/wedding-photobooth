import {browserZipLimit, exportBytes, writePhotoZip} from './bulk-export.js';
import {useLocalPrototype} from './config.js';
import {element, effects, loadImage, request, requireRole, toJpeg} from './common.js';
import {defaultPrintMargins, loadPrintMargins, printDownload, savePrintMargins} from './print-download.js';
import {effectLetters} from './print-code.js';
import {drawPrintPanel, panelHeight, printWidth} from './print-layout.js';

await requireRole('admin');

const search = element('search');
const sortButtons = {code:element('sort-code'), time:element('sort-time')};
const orders = element('orders');
const message = element('queue-message');
const refreshButton = element('refresh');
const busy = new Set();
const timeFormatter = new Intl.DateTimeFormat('zh-HK', {
  timeZone:'Asia/Hong_Kong', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false
});
let records = [];
let sortColumn = 'time';
let sortDirection = 'desc';
let printed = false;
let loaded = false;
let refreshVersion = 0;
let queueRequest;
const imageCache = new Map();
const imageRequests = new Map();
const imageCacheLimit = 48 * 1024 * 1024;
let imageCacheBytes = 0;
const previewLoads = new WeakMap();
const previewObserver = new IntersectionObserver(entries => {
  for (const {target, isIntersecting} of entries) {
    if (!isIntersecting || !target.isConnected) continue;
    previewObserver.unobserve(target);
    void previewLoads.get(target)();
  }
}, {rootMargin:'160px'});

function create(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function forgetImage(key) {
  const image = imageCache.get(key);
  if (image) imageCacheBytes -= image.size;
  imageCache.delete(key);
}

function imageBlob(path, key = path) {
  const cached = imageCache.get(key);
  if (cached) {
    imageCache.delete(key);
    imageCache.set(key, cached);
    return Promise.resolve(cached);
  }
  if (imageRequests.has(key)) return imageRequests.get(key);
  const pending = request(path).then(response => response.blob()).then(blob => {
    if (imageRequests.get(key) === pending && blob.size <= imageCacheLimit) {
      while (imageCacheBytes + blob.size > imageCacheLimit) forgetImage(imageCache.keys().next().value);
      imageCache.set(key, blob);
      imageCacheBytes += blob.size;
    }
    return blob;
  }).finally(() => {
    if (imageRequests.get(key) === pending) imageRequests.delete(key);
  });
  imageRequests.set(key, pending);
  return pending;
}

function photoPreview(path, key, alt, className = '') {
  const preview = create('div', ('photo-preview ' + className).trim(), '載入中…');
  previewLoads.set(preview, async () => {
    let blob, url;
    try {
      blob = await imageBlob(path, key);
      if (!preview.isConnected) return;
      const image = create('img', '');
      image.alt = alt;
      url = URL.createObjectURL(blob);
      image.src = url;
      await image.decode();
      if (preview.isConnected) preview.replaceChildren(image);
    } catch {
      if (blob && imageCache.get(key) === blob) forgetImage(key);
      if (preview.isConnected) preview.textContent = '載入失敗';
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  });
  previewObserver.observe(preview);
  return preview;
}

function replaceRows(container, rows) {
  for (const preview of container.querySelectorAll('.photo-preview')) previewObserver.unobserve(preview);
  container.replaceChildren(...rows);
}

function downloadPhoto(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const printMarginsDialog = element('print-margins-dialog');
const printMarginsForm = element('print-margins-form');
const printMarginsMessage = element('print-margins-message');

function showPrintMargins(margins) {
  for (const [side, value] of Object.entries(margins)) {
    printMarginsForm.elements.namedItem(side).value = value;
  }
  printMarginsMessage.textContent = '';
}

element('open-print-margins').addEventListener('click', () => {
  showPrintMargins(loadPrintMargins());
  printMarginsDialog.showModal();
});

element('reset-print-margins').addEventListener('click', () => showPrintMargins(defaultPrintMargins));

printMarginsForm.addEventListener('submit', event => {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  const margins = Object.fromEntries(Object.keys(defaultPrintMargins).map(side => [
    side, printMarginsForm.elements.namedItem(side).valueAsNumber,
  ]));
  try {
    savePrintMargins(margins);
    printMarginsDialog.close();
  } catch (error) {
    printMarginsMessage.textContent = error.message;
  }
});

function queueTime(order) {
  return order.queuedAt ?? order.uploadedAt;
}

function row(order) {
  const path = '/api/prints/' + order.code;
  const key = path + '#' + (order.id ?? order.uploadedAt);
  const thumbnail = photoPreview(path, key, '列印相片 ' + order.code, 'order-thumb');
  const caption = create('div', '');
  caption.append(create('strong', 'order-code', order.code), create('span', 'order-effect', order.effectName ?? effects[order.effect]));
  const minutes = create('time', 'order-time', timeFormatter.format(new Date(queueTime(order))));
  minutes.dateTime = queueTime(order);
  const download = create('button', 'download', '下載 JPEG');
  download.type = 'button';
  download.addEventListener('click', async () => {
    download.disabled = true;
    message.textContent = '';
    const margins = loadPrintMargins();
    try {
      const blob = await imageBlob(path, key);
      downloadPhoto(await printDownload(blob, margins), order.code + '.jpg');
    } catch (failure) {
      message.textContent = failure.message;
    } finally {
      download.disabled = false;
    }
  });
  const button = create('button', 'secondary', order.printed ? '改為待列印' : '標記已列印');
  button.disabled = busy.has(order.code);
  button.addEventListener('click', async () => {
    busy.add(order.code);
    button.disabled = true;
    message.textContent = '';
    try {
      await request(path, {
        method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({printed:!order.printed})
      });
      refreshVersion++;
      busy.delete(order.code);
      records = records.map(item => item.code === order.code ? {...item, printed:!order.printed} : item);
      render();
      message.textContent = order.code + (order.printed ? ' 已改為待列印。' : ' 已標記為已列印。');
    } catch (failure) {
      message.textContent = failure.message;
    } finally {
      busy.delete(order.code);
      button.disabled = false;
    }
  });
  const actions = create('div', 'order-actions');
  actions.append(download, button);
  const wrapper = create('div', 'queue-row');
  wrapper.append(thumbnail, caption, minutes, actions);
  return wrapper;
}

function render() {
  if (!loaded || mediaDialog.open) return;
  element('pending-count').value = records.filter(order => !order.printed).length + ' 張待列印';
  element('pending').setAttribute('aria-pressed', String(!printed));
  element('printed').setAttribute('aria-pressed', String(printed));
  const query = search.value;
  const matching = records.filter(order => {
    if (order.printed !== printed) return false;
    const photoCode = order.code.slice(1);
    return order.code.startsWith(query) || photoCode.startsWith(query) || (order.effect !== 4 && photoCode + order.effect === query);
  });
  const direction = sortDirection === 'asc' ? 1 : -1;
  matching.sort((a, b) => sortColumn === 'code'
    ? direction * a.code.localeCompare(b.code)
    : direction * (Date.parse(queueTime(a)) - Date.parse(queueTime(b))) || a.code.localeCompare(b.code));
  const emptyMessage = query ? '找不到符合條件的編號。' : printed ? '目前沒有已列印的相片。' : '目前沒有待列印的相片。';
  const signature = matching.length ? JSON.stringify(matching) : emptyMessage;
  if (orders.dataset.signature === signature) return;
  orders.dataset.signature = signature;
  replaceRows(orders, matching.length ? matching.map(row) : [
    create('p', 'empty', emptyMessage)
  ]);
}

async function refresh({manual = false, restart = manual} = {}) {
  if (queueRequest && !restart) return;
  if (manual) {
    refreshButton.disabled = true;
    clearAdminCache();
  }
  if (restart) queueRequest?.abort();
  const controller = new AbortController();
  queueRequest = controller;
  const version = refreshVersion;
  try {
    const response = await request('/api/prints', {signal:controller.signal});
    const data = await response.json();
    if (controller.signal.aborted || version !== refreshVersion) return;
    records = data;
    loaded = true;
    render();
    if (message.dataset.refreshError === message.textContent) message.textContent = '';
    delete message.dataset.refreshError;
  } catch (failure) {
    if (controller.signal.aborted || version !== refreshVersion) return;
    if (!loaded) orders.replaceChildren(create('p', 'empty', '載入失敗，請按「更新」重試。'));
    message.dataset.refreshError = message.textContent = failure.message;
  } finally {
    if (queueRequest === controller) {
      queueRequest = null;
      refreshButton.disabled = false;
    }
  }
}

search.addEventListener('input', () => {
  search.value = search.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  render();
});
function updateSortButtons() {
  for (const [column, button] of Object.entries(sortButtons)) {
    const label = button.firstElementChild.textContent;
    if (column === sortColumn) {
      button.dataset.direction = sortDirection;
      button.setAttribute('aria-label', label + (sortDirection === 'asc' ? '，目前升序，按此改為降序' : '，目前降序，按此改為升序'));
    } else {
      delete button.dataset.direction;
      button.setAttribute('aria-label', '按' + label + '排序');
    }
  }
}

for (const [column, button] of Object.entries(sortButtons)) {
  button.addEventListener('click', () => {
    sortDirection = column === sortColumn
      ? (sortDirection === 'asc' ? 'desc' : 'asc')
      : (column === 'code' ? 'asc' : 'desc');
    sortColumn = column;
    updateSortButtons();
    render();
  });
}
updateSortButtons();
refreshButton.addEventListener('click', () => refresh({manual:true}));
element('pending').addEventListener('click', () => {printed = false; render();});
element('printed').addEventListener('click', () => {printed = true; render();});

const mediaDialog = element('media-dialog');
const deleteDialog = element('delete-dialog');
const mediaList = element('media-list');
const mediaMessage = element('media-message');
const mediaRefresh = element('media-refresh');
const addEffect = element('add-effect');
const effectDialog = element('effect-dialog');
const effectForm = element('effect-form');
const effectCode = element('effect-code');
const effectFile = element('effect-file');
const effectMessage = element('effect-message');
const cancelEffect = element('cancel-effect');
let collection = 'originals';
const media = {originals:{}, effects:{}};
let pendingDelete;

function clearAdminCache() {
  imageCache.clear();
  imageRequests.clear();
  imageCacheBytes = 0;
  media.originals = {};
  media.effects = {};
  delete orders.dataset.signature;
}

function mediaItem(image, kind) {
  const item = document.createElement('li');
  const path = '/api/media/' + kind + '/' + image.code;
  const key = path + '#' + (image.id ?? image.at ?? '');
  const preview = image.ready ? photoPreview(path, key, image.code) : create('span', 'media-placeholder', '生成中');
  const code = document.createElement('strong');
  code.textContent = image.code;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.textContent = '刪除';
  button.setAttribute('aria-label', '刪除相片 ' + image.code);
  button.addEventListener('click', () => {
    pendingDelete = {path, key, kind, code: image.code};
    element('delete-description').textContent = kind === 'originals'
      ? '刪除原相 ' + image.code + ' 後，相片亭將無法查找此原相。已生成的效果和列印工作會保留。'
      : '刪除效果 ' + image.code + ' 會一併刪除此編號的合成相片及列印紀錄（包括已列印）。原相會保留，可重新生成效果。';
    deleteDialog.returnValue = 'cancel';
    deleteDialog.showModal();
  });
  const actions = create('div', 'media-actions');
  const original = kind === 'originals';
  const action = create('button', 'secondary', original ? '下載' : '替換');
  action.type = 'button';
  action.setAttribute('aria-label', action.textContent + '相片 ' + image.code);
  action.addEventListener('click', async () => {
    if (!original) {
      showEffectUpload(image.code);
      return;
    }
    action.disabled = true;
    try {
      downloadPhoto(await imageBlob(path, key), image.code + '.jpg');
    } catch (error) {
      mediaMessage.textContent = error.message;
    } finally {
      action.disabled = false;
    }
  });
  actions.append(action, button);
  item.append(preview, code, actions);
  return item;
}

function renderMedia() {
  if (!mediaDialog.open) return;
  const {images, error, notice, pending} = media[collection];
  mediaRefresh.disabled = Boolean(pending);
  const signature = JSON.stringify([collection, images]);
  if (mediaList.dataset.signature !== signature) {
    mediaList.dataset.signature = signature;
    replaceRows(mediaList, images?.map(image => mediaItem(image, collection)) ?? []);
  }
  mediaMessage.textContent = error || notice || (images ? (images.length ? '' : '暫無相片。') : '載入中…');
}

function showMedia(kind) {
  collection = kind;
  addEffect.hidden = kind !== 'effects';
  element('media-originals').setAttribute('aria-pressed', String(kind === 'originals'));
  element('media-effects').setAttribute('aria-pressed', String(kind === 'effects'));
  renderMedia();
  if (!media[kind].images) void refreshMedia(kind);
}

function refreshMedia(kind = collection) {
  const state = media[kind];
  if (state.pending) return state.pending;
  const previous = state.images;
  state.pending = request('/api/media/' + kind).then(response => response.json()).then(images => {
    if (state.images !== previous) return;
    state.images = images;
    state.error = '';
  }).catch(error => {
    if (state.images === previous) state.error = error.message;
  }).finally(() => {
    state.pending = null;
    if (kind === collection && media[kind] === state) renderMedia();
  });
  if (kind === collection) renderMedia();
  return state.pending;
}

element('open-media').addEventListener('click', () => {
  mediaDialog.showModal();
  showMedia('originals');
});
element('media-originals').addEventListener('click', () => showMedia('originals'));
element('media-effects').addEventListener('click', () => showMedia('effects'));
addEffect.addEventListener('click', () => showEffectUpload());

function showEffectUpload(code = '') {
  effectForm.reset();
  effectCode.value = code;
  effectCode.readOnly = Boolean(code);
  effectMessage.textContent = '';
  effectDialog.showModal();
  (code ? effectFile : effectCode).focus();
}

cancelEffect.addEventListener('click', () => effectDialog.close());
effectDialog.addEventListener('cancel', event => {
  if (cancelEffect.disabled) event.preventDefault();
});
effectForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (cancelEffect.disabled) return;
  const code = effectCode.value.toUpperCase();
  const submit = event.submitter || effectForm.querySelector('[type=submit]');
  const url = URL.createObjectURL(effectFile.files[0]);
  submit.disabled = cancelEffect.disabled = effectCode.disabled = effectFile.disabled = true;
  effectMessage.textContent = '正在上載…';
  try {
    const image = await loadImage(url).catch(() => {throw new Error('未能開啟此圖片，請選擇另一張。');});
    const canvas = document.createElement('canvas');
    canvas.width = printWidth;
    canvas.height = panelHeight;
    drawPrintPanel(canvas.getContext('2d', {alpha:false}), image, 0);
    const jpeg = await toJpeg(canvas);
    const path = '/api/media/effects/' + code;
    const stored = await (await request(path, {method:'PUT', body:jpeg})).json();
    const previous = media.effects.images?.find(image => image.code === code);
    if (previous) {
      const key = path + '#' + previous.id;
      forgetImage(key);
      imageRequests.delete(key);
    }
    const images = media.effects.images;
    media.effects = {
      images: images?.some(image => image.code === code)
        ? images.map(image => image.code === code ? stored : image)
        : [stored, ...(images ?? [])],
      notice: '已上載效果 ' + code + '。'
    };
    effectDialog.close();
    renderMedia();
    void refreshMedia('effects');
  } catch (error) {
    effectMessage.textContent = error.message;
  } finally {
    URL.revokeObjectURL(url);
    submit.disabled = cancelEffect.disabled = effectCode.disabled = effectFile.disabled = false;
  }
});
mediaRefresh.addEventListener('click', () => {
  clearAdminCache();
  void refreshMedia();
});
mediaDialog.addEventListener('close', () => {
  replaceRows(mediaList, []);
  delete mediaList.dataset.signature;
  for (const state of Object.values(media)) state.notice = '';
  render();
});
deleteDialog.addEventListener('close', async () => {
  const selected = pendingDelete;
  pendingDelete = null;
  if (!selected || deleteDialog.returnValue !== 'delete') return;
  try {
    await request(selected.path, {method:'DELETE'});
    forgetImage(selected.key);
    imageRequests.delete(selected.key);
    const state = media[selected.kind];
    state.images = state.images?.filter(image => image.code !== selected.code) ?? [];
    state.error = '';
    state.notice = '已刪除 ' + selected.code + '。';
    if (selected.kind === 'effects') {
      records = records.filter(order => order.code !== selected.code);
      render();
      void refresh({restart:true});
    }
  } catch (error) {
    media[selected.kind].notice = error.message;
  }
  if (selected.kind === collection) renderMedia();
});

function pollQueue() {
  if (!document.hidden) void refresh();
}

pollQueue();
setInterval(pollQueue, 4000);
document.addEventListener('visibilitychange', pollQueue);

const resetDialog = element('reset-dialog');
const resetConfirmDialog = element('reset-confirm-dialog');
const resetInput = element('reset-confirmation');
const resetMessage = element('reset-message');
const confirmReset = element('confirm-reset');
const cancelReset = element('cancel-reset');
let resetId;

element('open-reset').addEventListener('click', () => {
  resetDialog.returnValue = 'cancel';
  resetDialog.showModal();
  if (useLocalPrototype) return;
  const usage = element('usage');
  const status = element('usage-message');
  usage.hidden = true;
  status.textContent = '正在載入使用量…';
  void request('/api/admin/usage').then(response => response.json()).then(data => {
    element('database-bytes').textContent = formatBytes(data.databaseBytes);
    element('storage-bytes').textContent = formatBytes(data.storageBytes);
    element('original-count').textContent = data.originals;
    element('generated-count').textContent = data.generated;
    element('print-count').textContent = data.prints;
    usage.hidden = false;
    status.textContent = data.unknownObjectSizes ? data.unknownObjectSizes + ' 個檔案未有大小紀錄。' : '';
  }).catch(error => {status.textContent = error.message;});
});
resetDialog.addEventListener('close', () => {
  if (resetDialog.returnValue !== 'continue') return;
  resetId = crypto.randomUUID();
  resetInput.value = '';
  confirmReset.disabled = true;
  resetMessage.textContent = '';
  resetConfirmDialog.showModal();
});
resetInput.addEventListener('input', () => {confirmReset.disabled = resetInput.value !== 'RESET';});
cancelReset.addEventListener('click', () => resetConfirmDialog.close());
resetConfirmDialog.addEventListener('cancel', event => {
  if (cancelReset.disabled) event.preventDefault();
});
element('reset-confirm-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (resetInput.value !== 'RESET' || cancelReset.disabled) return;
  resetInput.disabled = confirmReset.disabled = cancelReset.disabled = true;
  resetMessage.textContent = '正在清空相片亭資料…';
  try {
    await request('/api/admin/reset', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({confirmation:resetInput.value, id:resetId})
    });
    refreshVersion++;
    clearAdminCache();
    records = [];
    loaded = true;
    search.value = '';
    printed = false;
    render();
    message.textContent = '已清空相片亭資料，下一張相片編號為 001 或 X001。';
    resetConfirmDialog.close();
  } catch (error) {
    resetMessage.textContent = error.message;
  } finally {
    resetInput.disabled = confirmReset.disabled = cancelReset.disabled = false;
  }
});

const openEffectSettings = element('open-effect-settings');
const effectSettingsDialog = element('effect-settings-dialog');
const effectSettingsForm = element('effect-settings-form');
const settingsEffect = element('settings-effect');
const settingsName = element('settings-name');
const settingsModel = element('settings-model');
const toggleEffect = element('toggle-effect');
const newEffect = element('new-effect');
const settingsQuality = element('settings-quality');
const settingsPrompt = element('settings-prompt');
const settingsMessage = element('effect-settings-message');
const settingsControls = Array.from(effectSettingsForm.elements);
let effectDrafts;
let settingsBusy = false;

function updateEffectOptions(selected) {
  const options = [...effectDrafts.values()].filter(item => item.effect).map(item => new Option(
    effectLetters[item.effect] + ' · ' + item.name + (item.active ? '' : '（已停用）'), item.effect
  ));
  newEffect.hidden = effectDrafts.size - 1 >= Object.keys(effectLetters).length;
  if (!newEffect.hidden) options.push(new Option('新增效果', 0));
  settingsEffect.replaceChildren(...options);
  settingsEffect.value = selected || options[0].value;
}

function showEffectSettings() {
  const current = effectDrafts.get(Number(settingsEffect.value));
  settingsName.value = current.name;
  settingsModel.value = current.model;
  settingsQuality.value = current.quality;
  settingsPrompt.value = current.prompt;
  toggleEffect.hidden = !current.effect;
  toggleEffect.textContent = current.active ? '停用此效果' : '重新啟用';
  settingsMessage.textContent = '';
}

async function saveEffectChange(path, method, body) {
  settingsBusy = true;
  settingsControls.forEach(control => {control.disabled = true;});
  settingsMessage.textContent = '儲存中…';
  try {
    const saved = await (await request(path, {
      method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
    })).json();
    const previous = effectDrafts.get(saved.effect);
    if (method === 'PATCH') {
      // Keep edits made before the status change while showing the saved status.
      previous.active = saved.active;
    } else {
      effectDrafts.set(saved.effect, saved);
      if (method === 'POST') effectDrafts.set(0, {...effectDrafts.get(0), name:'', prompt:'', quality:'low'});
    }
    updateEffectOptions(saved.effect);
    showEffectSettings();
    const action = method === 'PATCH' ? (saved.active ? '已重新啟用' : '已停用') : '已儲存';
    settingsMessage.textContent = action + '「' + saved.name + '」。';
    void refresh();
  } catch (error) {
    settingsMessage.textContent = error.message;
  } finally {
    settingsBusy = false;
    settingsControls.forEach(control => {control.disabled = false;});
  }
}

openEffectSettings.hidden = useLocalPrototype;
openEffectSettings.addEventListener('click', async () => {
  if (settingsBusy) return;
  settingsBusy = true;
  effectSettingsForm.hidden = true;
  settingsMessage.textContent = '載入中…';
  effectSettingsDialog.showModal();
  try {
    const response = await request('/api/admin/effect-settings');
    const {models, qualities, effects: saved} = await response.json();
    effectDrafts = new Map(saved.map(settings => [settings.effect, settings]));
    effectDrafts.set(0, {effect:0, name:'', model:models[0], quality:'low', prompt:'', active:true});
    updateEffectOptions();
    settingsModel.replaceChildren(...models.map(model => new Option(model, model)));
    const labels = {low:'低（Low）', medium:'中（Medium）', high:'高（High）'};
    settingsQuality.replaceChildren(...qualities.map(quality => new Option(labels[quality], quality)));
    showEffectSettings();
    effectSettingsForm.hidden = false;
  } catch (error) {
    settingsMessage.textContent = error.message;
  } finally {
    settingsBusy = false;
  }
});

settingsEffect.addEventListener('change', showEffectSettings);
newEffect.addEventListener('click', () => {
  settingsEffect.value = '0';
  showEffectSettings();
  settingsName.focus();
});
effectSettingsForm.addEventListener('input', event => {
  if (![settingsName, settingsModel, settingsQuality, settingsPrompt].includes(event.target)) return;
  const current = effectDrafts.get(Number(settingsEffect.value));
  current.name = settingsName.value;
  current.model = settingsModel.value;
  current.quality = settingsQuality.value;
  current.prompt = settingsPrompt.value;
  settingsMessage.textContent = '未儲存的更改';
});

const effectSettingsPath = '/api/admin/effect-settings';

effectSettingsForm.addEventListener('submit', event => {
  event.preventDefault();
  if (settingsBusy) return;
  const effect = Number(settingsEffect.value);
  const {name, model, quality, prompt} = effectDrafts.get(effect);
  const suffix = effect ? '/' + effect : '';
  void saveEffectChange(effectSettingsPath + suffix, effect ? 'PUT' : 'POST', {name, model, quality, prompt});
});

toggleEffect.addEventListener('click', () => {
  if (settingsBusy) return;
  const effect = Number(settingsEffect.value);
  const current = effectDrafts.get(effect);
  if (current.active && !window.confirm('停用此效果？賓客仍可重印已有的效果相片。')) return;
  void saveEffectChange(effectSettingsPath + '/' + effect, 'PATCH', {active:!current.active});
});

function formatBytes(bytes) {
  const count = new Intl.NumberFormat('zh-HK').format(bytes);
  if (bytes < 1024) return count + ' 位元組';
  const [unit, divisor] = bytes < 1024 * 1024 ? ['KiB', 1024] : ['MiB', 1024 * 1024];
  return (bytes / divisor).toFixed(2) + ' ' + unit + '（' + count + ' 位元組）';
}

const modeForm = element('mode-form');
const modeSelect = element('upload-mode');
const modeMessage = element('mode-message');
const modeDialog = element('mode-dialog');
const openMode = element('open-mode');
let modeState;
let modeBusy = false;

async function loadMode() {
  modeForm.hidden = true;
  modeMessage.textContent = '正在載入上載模式…';
  try {
    modeState = await (await request('/api/upload-state')).json();
    modeSelect.value = modeState.mode;
    modeForm.hidden = modeState.resetting;
    modeMessage.textContent = modeState.resetting ? '相片亭正重設資料，請稍後再試。' : '';
  } catch (error) {
    modeMessage.textContent = error.message;
  }
}

openMode.hidden = useLocalPrototype;
openMode.addEventListener('click', async () => {
  if (modeBusy) return;
  modeBusy = true;
  modeDialog.showModal();
  await loadMode();
  modeBusy = false;
});

modeForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (modeBusy) return;
  modeBusy = true;
  const button = modeForm.querySelector('button');
  button.disabled = modeSelect.disabled = true;
  modeMessage.textContent = '正在切換模式…';
  try {
    modeState = await (await request('/api/admin/upload-mode', {
      method:'PUT', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({mode:modeSelect.value, revision:modeState.revision}),
    })).json();
    modeSelect.value = modeState.mode;
    modeMessage.textContent = '已套用' + (modeState.mode === 'direct' ? '緊急直接列印' : 'AI 效果') + '模式。';
  } catch (error) {
    if (error.status === 409) await loadMode();
    modeMessage.textContent = error.message;
  } finally {
    modeBusy = false;
    button.disabled = modeSelect.disabled = false;
  }
});

const openExport = element('open-export');
const exportDialog = element('export-dialog');
const startExport = element('start-export');
const closeExport = element('close-export');
const exportProgress = element('export-progress');
const exportMessage = element('export-message');

openExport.hidden = useLocalPrototype;
openExport.addEventListener('click', () => exportDialog.showModal());
exportDialog.addEventListener('cancel', event => {
  if (startExport.disabled) event.preventDefault();
});
startExport.addEventListener('click', async () => {
  startExport.disabled = closeExport.disabled = true;
  exportProgress.hidden = true;
  exportMessage.textContent = '正在準備匯出…';
  const filename = 'photobooth-' + new Date().toISOString().replace(/[:.]/g, '-') + '.zip';
  let writable;
  try {
    // The native save dialog must start directly from the click on supporting browsers.
    const file = window.showSaveFilePicker ? await window.showSaveFilePicker({
      suggestedName:filename,
      types:[{description:'ZIP', accept:{'application/zip':['.zip']}}],
    }) : null;
    const entries = await (await request('/api/admin/export')).json();
    if (!entries.length) {
      exportMessage.textContent = '目前沒有相片可匯出。';
      return;
    }
    if (!file && exportBytes(entries) > browserZipLimit) {
      throw new Error('此匯出超出瀏覽器下載上限，請在桌面版 Chrome 或 Edge 匯出。');
    }
    await import('./zip-core.min.js');
    const {BlobWriter, ZipWriter} = globalThis.zip;
    writable = file ? await file.createWritable() : null;
    const zip = new ZipWriter(writable ?? new BlobWriter('application/zip'), {level:0, useWebWorkers:false});
    exportProgress.hidden = false;
    exportProgress.max = entries.length;
    exportProgress.value = 0;
    const {archive, failed} = await writePhotoZip(entries, zip, async entry => {
      const path = '/api/admin/export/' + entry.kind + '/' + entry.id;
      return (await request(path, {signal:AbortSignal.timeout(30_000)})).blob();
    }, (done, failures) => {
      exportProgress.value = done;
      exportMessage.textContent = '已處理 ' + done + '/' + entries.length + ' 張，' + failures + ' 張下載失敗。';
    }, file ? Infinity : browserZipLimit);
    writable = null;
    if (!file) downloadPhoto(archive, filename);
    exportMessage.textContent = failed.length
      ? '已匯出 ' + (entries.length - failed.length) + ' 張。' + failed.length + ' 張下載失敗，詳情見 ZIP 內的 failed-downloads.txt。'
      : '已匯出 ' + entries.length + ' 張。';
  } catch (error) {
    if (writable) await writable.abort().catch(() => {});
    exportMessage.textContent = error.name === 'AbortError' ? '已取消匯出。' : error.message;
  } finally {
    startExport.disabled = closeExport.disabled = false;
  }
});
