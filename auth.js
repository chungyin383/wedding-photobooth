const sessionSeconds = 18 * 60 * 60;
const encoder = new TextEncoder();
const authRoles = {
  booth: {title: '相片亭'},
  admin: {title: '列印管理'}
};

async function signingKey(env, role) {
  const password = env.PASSWORD;
  if (!password || !env.SESSION_SECRET) return null;
  return crypto.subtle.importKey(
    'raw', encoder.encode(env.SESSION_SECRET + '\n' + role + '\n' + password),
    {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify']
  );
}

function sessionName(role) {
  return 'photobooth_' + role;
}

function signatureText(signature) {
  return btoa(String.fromCharCode(...new Uint8Array(signature))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function hasSession(request, env, role) {
  const prefix = sessionName(role) + '=';
  const cookie = request.headers.get('Cookie')?.split(';').map(value => value.trim()).find(value => value.startsWith(prefix));
  const session = cookie?.slice(prefix.length).match(/^(\d{10})\.([A-Za-z0-9_-]{43})$/);
  if (!session || Number(session[1]) <= Math.floor(Date.now() / 1000)) return false;
  const key = await signingKey(env, role);
  if (!key) return false;
  const bytes = Uint8Array.from(atob(session[2].replaceAll('-', '+').replaceAll('_', '/')), ch => ch.charCodeAt(0));
  return crypto.subtle.verify('HMAC', key, bytes, encoder.encode('session:' + session[1]));
}

async function readPassword(request) {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded') return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = '';
  for await (const chunk of request.body ?? []) {
    bytes += chunk.length;
    if (bytes > 4096) return null;
    body += decoder.decode(chunk, {stream: true});
  }
  body += decoder.decode();
  return new URLSearchParams(body).get('password');
}

export function renderPasswordPage(template, role, message = '', status = 200) {
  const body = template.replaceAll('{{TITLE}}', authRoles[role].title)
    .replace('{{MESSAGE}}', message);
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY'
    }
  });
}

export async function handlePassword(request, env, url, role, template) {
  const key = await signingKey(env, role);
  if (!key) return renderPasswordPage(template, role, '此頁面尚未設定密碼。請聯絡工作人員。', 503);

  const password = await readPassword(request);
  if (!password) return renderPasswordPage(template, role, '請輸入密碼。', 400);

  const expected = encoder.encode('password:' + env.PASSWORD);
  const proof = await crypto.subtle.sign('HMAC', key, expected);
  if (!await crypto.subtle.verify('HMAC', key, proof, encoder.encode('password:' + password))) {
    return renderPasswordPage(template, role, '密碼不正確，請再試一次。', 401);
  }

  const expiry = Math.floor(Date.now() / 1000) + sessionSeconds;
  const signature = signatureText(await crypto.subtle.sign('HMAC', key, encoder.encode('session:' + expiry)));
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return new Response(null, {
    status: 303,
    headers: {
      Location: '/' + role,
      'Set-Cookie': sessionName(role) + '=' + expiry + '.' + signature + '; Max-Age=' + sessionSeconds + '; Path=/; HttpOnly; SameSite=Strict' + secure,
      'Cache-Control': 'no-store'
    }
  });
}
