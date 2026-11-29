export const element = id => document.getElementById(id);
export const effects = {1:'效果 A', 2:'效果 B', 3:'效果 C'};

export async function request(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error('網絡連線中斷，請稍後重試。');
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const failure = new Error(payload?.error ?? '暫時未能完成，請再試一次。');
    failure.status = response.status;
    throw failure;
  }
  return response;
}

export function toJpeg(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('未能處理相片。')), 'image/jpeg', 0.92);
  });
}

export function loadImage(url) {
  const image = new Image();
  image.src = url;
  return image.decode().then(() => image);
}
