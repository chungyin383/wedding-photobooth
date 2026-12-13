import {element, loadImage, request} from './common.js';
import {composePrint} from './print-layout.js?v=2';

export async function showGuestPhoto(token) {
  document.title = '下載合併相片';
  element('guest-photo').hidden = false;
  const status = element('guest-photo-status');
  const path = '/api/shared-photo/' + encodeURIComponent(token);
  const sources = [];
  try {
    const responses = await Promise.all(['original', 'effect'].map(panel => request(path + '?panel=' + panel)));
    const blobs = await Promise.all(responses.map(response => response.blob()));
    sources.push(...blobs.map(blob => URL.createObjectURL(blob)));
    const images = await Promise.all(sources.map(loadImage));
    const jpeg = await composePrint(...images);
    const url = URL.createObjectURL(jpeg);
    const save = element('guest-photo-save');
    const preview = element('guest-photo-preview');
    save.href = url;
    save.download = 'Helena-and-Pingu-' + token.split('.')[0] + '.jpg';
    save.hidden = false;
    preview.src = url;
    preview.hidden = false;
    status.textContent = '';
  } catch (error) {
    status.textContent = error.status === 404 ? error.message : '未能下載相片，請重新整理頁面再試。';
  } finally {
    sources.forEach(url => URL.revokeObjectURL(url));
  }
}
