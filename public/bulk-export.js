export const browserZipLimit = 128 * 1024 * 1024;
const maxPhotoBytes = 4 * 1024 * 1024;

export function exportBytes(entries) {
  return entries.reduce((total, entry) => total + (entry.size ?? maxPhotoBytes) + 1024, 0);
}

export async function writePhotoZip(entries, zip, download, progress, byteLimit = Infinity) {
  const failed = [];
  let usedBytes = 0;
  for (const [index, entry] of entries.entries()) {
    const name = entry.kind + '/' + entry.code + '.jpg';
    let photo;
    try {
      photo = await download(entry);
      if (!photo.size || photo.type !== 'image/jpeg') throw new Error('相片檔案無效。');
    } catch (error) {
      failed.push(name + ' — ' + error.message);
    }
    if (photo?.type === 'image/jpeg' && photo.size) {
      usedBytes += photo.size + 1024;
      if (usedBytes > byteLimit) throw new Error('檔案超出瀏覽器下載上限，請在桌面版 Chrome 或 Edge 匯出。');
      await zip.add(name, photo.stream(), {level:0, useWebWorkers:false});
    }
    progress(index + 1, failed.length);
  }
  if (failed.length) {
    await zip.add('failed-downloads.txt', new Blob([failed.join('\n') + '\n']).stream(),
      {level:0, useWebWorkers:false});
  }
  return {archive:await zip.close(), failed};
}
