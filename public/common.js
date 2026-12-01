import {supabaseUrl, supabasePublishableKey, useLocalPrototype} from './config.js';
import {wedding} from './wedding.js';

export const element = id => document.getElementById(id);
if (typeof document !== 'undefined') {
  const names = document.querySelector('[data-wedding-names]');
  if (names) {
    names.textContent = wedding.names;
    const date = document.querySelector('[data-wedding-date]');
    date.dateTime = wedding.date;
    date.textContent = new Intl.DateTimeFormat('zh-HK', {
      timeZone:'Asia/Hong_Kong', year:'numeric', month:'long', day:'numeric'
    }).format(new Date(wedding.date));
  }
}

export const effects = {1:'效果 A', 2:'效果 B', 3:'效果 C', 4:'直接列印'};

const localPrototype = useLocalPrototype;
let role;

export async function request(path, options) {
  const headers = new Headers(options?.headers);
  let url = path;
  if (!localPrototype) {
    if (!supabaseUrl || !supabasePublishableKey) {
      throw new Error('系統尚未設定 Supabase，請聯絡工作人員。');
    }
    url = supabaseUrl.replace(/\/+$/, '') + '/functions/v1/api' + path;
    headers.set('apikey', supabasePublishableKey);
    if (role) {
      const token = localStorage.getItem('photobooth_' + role);
      if (token) headers.set('Authorization', 'Bearer ' + token);
    }
  }
  let response;
  try {
    response = await fetch(url, {...options, headers});
  } catch {
    throw new Error('網絡連線中斷，請稍後重試。');
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    if (!localPrototype && role && response.status === 401 && path !== '/api/login') {
      localStorage.removeItem('photobooth_' + role);
      const main = document.querySelector('main');
      main.hidden = true;
      location.reload();
    }
    const failure = new Error(payload?.error ?? '暫時未能完成，請再試一次。');
    failure.status = response.status;
    failure.reason = payload?.reason;
    throw failure;
  }
  return response;
}

export async function requireRole(selectedRole) {
  const main = document.querySelector('main');
  if (localPrototype) {
    main.hidden = false;
    return;
  }
  role = selectedRole;
  const tokenKey = 'photobooth_' + role;
  const token = localStorage.getItem(tokenKey);
  if (token) {
    // This only controls the initial UI. Every protected request still verifies the signed token.
    try {
      const [encoded] = token.split('.');
      const claims = JSON.parse(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')));
      if (claims.role === role && Number.isInteger(claims.exp) && claims.exp > Date.now() / 1000) {
        main.hidden = false;
        return;
      }
    } catch {
      // A malformed browser session should go straight to the sign-in form.
    }
    localStorage.removeItem(tokenKey);
  }
  const login = document.createElement('main');
  login.className = 'booth-layout password-layout';
  const title = role === 'admin' ? '列印管理' : '相片亭';
  login.innerHTML = `<section class="lookup">
    <h1>${title}登入</h1>
    <p class="intro">請由工作人員輸入此頁面的密碼。</p>
    <form class="card lookup-card">
      <label for="password">密碼</label>
      <input id="password" class="password-field" type="password" maxlength="128" autocomplete="current-password" required aria-describedby="login-message">
      <button class="primary" type="submit">登入</button>
      <p id="login-message" class="message" role="alert"></p>
    </form>
  </section>`;
  document.body.append(login);
  const form = login.querySelector('form');
  const input = login.querySelector('input');
  const button = login.querySelector('button');
  const message = login.querySelector('#login-message');
  input.focus();
  await new Promise(resolve => {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      button.disabled = true;
      message.textContent = '';
      try {
        const response = await request('/api/login', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({role, password:input.value})
        });
        const result = await response.json();
        if (typeof result.token !== 'string' || !result.token) throw new Error('登入回應無效，請稍後重試。');
        localStorage.setItem(tokenKey, result.token);
        input.value = '';
        login.remove();
        main.hidden = false;
        resolve();
      } catch (failure) {
        message.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    });
  });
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
