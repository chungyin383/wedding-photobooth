import {element, effects, request, requireRole} from './common.js';

await requireRole('admin');

const search = element('search');
const sort = element('sort');
const orders = element('orders');
const message = element('queue-message');
const busy = new Set();
const timeFormatter = new Intl.DateTimeFormat('zh-HK', {
  timeZone:'Asia/Hong_Kong', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false
});
let records = [];
let printed = false;
let loaded = false;
let refreshVersion = 0;
const queueImages = new Set();
const mediaImages = new Set();

function clearImages(images) {
  for (const url of images) URL.revokeObjectURL(url);
  images.clear();
}

async function setImage(image, path, images, errorTarget) {
  try {
    const url = URL.createObjectURL(await (await request(path)).blob());
    if (!image.isConnected) {
      URL.revokeObjectURL(url);
      return;
    }
    images.add(url);
    image.src = url;
  } catch (failure) {
    if (image.isConnected) errorTarget.textContent = failure.message;
  }
}

function create(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function row(order) {
  const path = '/api/prints/' + order.code;
  const thumbnail = create('img', 'order-thumb');
  thumbnail.alt = '列印相片 ' + order.code;
  thumbnail.loading = 'lazy';
  const caption = create('div', '');
  caption.append(create('strong', 'order-code', order.code), create('span', 'order-effect', effects[order.effect]));
  const minutes = create('time', 'order-time', timeFormatter.format(new Date(order.uploadedAt)));
  minutes.dateTime = order.uploadedAt;
  const download = create('button', 'download', '下載 JPEG');
  download.type = 'button';
  download.addEventListener('click', async () => {
    download.disabled = true;
    try {
      const blob = await (await request(path + '?download=1')).blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = order.code + '.jpg';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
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
  queueMicrotask(() => setImage(thumbnail, path, queueImages, message));
  return wrapper;
}

function render() {
  if (!loaded) return;
  element('pending-count').value = records.filter(order => !order.printed).length + ' 張待列印';
  element('pending').setAttribute('aria-pressed', String(!printed));
  element('printed').setAttribute('aria-pressed', String(printed));
  const query = search.value;
  const matching = records.filter(order => {
    if (order.printed !== printed) return false;
    const photoCode = order.code.slice(1);
    return order.code.startsWith(query) || photoCode.startsWith(query) || photoCode + order.effect === query;
  });
  if (sort.value === 'code') matching.sort((a, b) => a.code.localeCompare(b.code));
  if (sort.value === 'old') matching.sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt) || a.code.localeCompare(b.code));
  if (sort.value === 'new') matching.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt) || a.code.localeCompare(b.code));
  const emptyMessage = query ? '找不到符合條件的編號。' : printed ? '目前沒有已列印的相片。' : '目前沒有待列印的相片。';
  const signature = matching.length ? JSON.stringify(matching) : emptyMessage;
  if (orders.dataset.signature === signature) return;
  orders.dataset.signature = signature;
  clearImages(queueImages);
  orders.replaceChildren(...(matching.length ? matching.map(row) : [
    create('p', 'empty', emptyMessage)
  ]));
}

async function refresh() {
  const version = ++refreshVersion;
  try {
    const response = await request('/api/prints');
    const data = await response.json();
    if (version !== refreshVersion) return;
    records = data;
    loaded = true;
    render();
  } catch (failure) {
    if (version !== refreshVersion) return;
    if (!loaded) orders.replaceChildren(create('p', 'empty', '載入失敗，請按「更新」重試。'));
    message.textContent = failure.message;
  }
}

search.addEventListener('input', () => {
  search.value = search.value.toUpperCase().replace(/[^A-C0-9]/g, '');
  render();
});
sort.addEventListener('change', render);
element('refresh').addEventListener('click', refresh);
element('pending').addEventListener('click', () => {printed = false; render();});
element('printed').addEventListener('click', () => {printed = true; render();});
refresh();
setInterval(refresh, 4000);

const mediaDialog = element('media-dialog');
const deleteDialog = element('delete-dialog');
const mediaList = element('media-list');
const mediaMessage = element('media-message');
let collection = 'originals';
let mediaVersion = 0;
let pendingDelete;

function mediaItem(image) {
  const item = document.createElement('li');
  const path = '/api/media/' + collection + '/' + image.code;
  const preview = image.ready ? document.createElement('img') : document.createElement('span');
  if (image.ready) {
    preview.alt = image.code;
    preview.loading = 'lazy';
    queueMicrotask(() => setImage(preview, path, mediaImages, mediaMessage));
  } else {
    preview.className = 'media-placeholder';
    preview.textContent = '生成中';
  }
  const code = document.createElement('strong');
  code.textContent = image.code;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.textContent = '刪除';
  button.setAttribute('aria-label', '刪除相片 ' + image.code);
  button.addEventListener('click', () => {
    pendingDelete = {path, code: image.code};
    element('delete-description').textContent = collection === 'originals'
      ? '刪除原相 ' + image.code + ' 後，相片亭將無法查找此原相。已生成的效果和列印工作會保留。'
      : '刪除效果 ' + image.code + ' 後，仍有原相的賓客可以重新取得此效果。列印工作會保留。';
    deleteDialog.returnValue = 'cancel';
    deleteDialog.showModal();
  });
  item.append(preview, code, button);
  return item;
}

async function loadMedia(kind = collection) {
  collection = kind;
  const version = ++mediaVersion;
  element('media-originals').setAttribute('aria-pressed', String(kind === 'originals'));
  element('media-effects').setAttribute('aria-pressed', String(kind === 'effects'));
  clearImages(mediaImages);
  mediaList.replaceChildren();
  mediaMessage.textContent = '載入中…';
  try {
    const response = await request('/api/media/' + kind);
    const images = await response.json();
    if (version !== mediaVersion) return;
    mediaList.replaceChildren(...images.map(mediaItem));
    mediaMessage.textContent = images.length ? '' : '暫無相片。';
  } catch (error) {
    if (version === mediaVersion) mediaMessage.textContent = error.message;
  }
}

element('open-media').addEventListener('click', () => {
  mediaDialog.showModal();
  void loadMedia('originals');
});
element('media-originals').addEventListener('click', () => loadMedia('originals'));
element('media-effects').addEventListener('click', () => loadMedia('effects'));
element('media-refresh').addEventListener('click', () => loadMedia());
mediaDialog.addEventListener('close', () => {
  mediaVersion++;
  mediaList.replaceChildren();
  clearImages(mediaImages);
});
deleteDialog.addEventListener('close', async () => {
  const selected = pendingDelete;
  pendingDelete = null;
  if (!selected || deleteDialog.returnValue !== 'delete') return;
  try {
    await request(selected.path, {method:'DELETE'});
    await loadMedia();
    if (mediaDialog.open) mediaMessage.textContent = '已刪除 ' + selected.code + '。';
  } catch (error) {
    if (mediaDialog.open) mediaMessage.textContent = error.message;
  }
});
