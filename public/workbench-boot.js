// Authenticate before fetching protected build artifacts. React owns subsequent reauthentication.
(() => {
  const storageKey = 'codex-tasks-auth-v1';
  const shell = document.getElementById('bootstrap');
  const status = document.getElementById('bootStatus');
  const form = document.getElementById('bootLogin');
  const retry = document.getElementById('bootRetry');
  let loading = false;
  let loaded = false;
  let moduleFailed = false;

  function readCredentials() {
    try { return JSON.parse(sessionStorage.getItem(storageKey) || 'null'); } catch { return null; }
  }
  function storeCredentials(value) {
    try {
      if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
      else sessionStorage.removeItem(storageKey);
    } catch { /* The HttpOnly session remains usable when browser storage is denied. */ }
  }
  function headers(auth) {
    return auth?.user && auth?.pass ? { Authorization: `Basic ${btoa(Array.from(new TextEncoder().encode(`${auth.user}:${auth.pass}`), byte => String.fromCharCode(byte)).join(''))}` } : {};
  }
  async function request(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', signal: AbortSignal.timeout(15000), ...options });
    const payload = await response.json();
    if (!response.ok) throw Object.assign(new Error(payload.error || `HTTP ${response.status}`), { status: response.status });
    return { response, payload };
  }
  function assetPath(file, extension) {
    if (typeof file !== 'string' || !/^assets\/[a-zA-Z0-9_./-]+$/.test(file)
      || file.split('/').includes('..') || !file.endsWith(extension)) throw new Error('Invalid frontend build manifest');
    return `/frontend/${file}`;
  }
  function attach(tag, attributes) {
    return new Promise((resolve, reject) => {
      const element = Object.assign(document.createElement(tag), attributes);
      element.onload = resolve;
      element.onerror = () => { element.remove(); reject(new Error('工作台资源加载失败，请重试 / Unable to load workbench assets')); };
      document.head.append(element);
    });
  }
  async function loadApplication() {
    if (loaded) return;
    form.hidden = true;
    status.textContent = '正在加载工作台 / Loading workbench…';
    const { payload: manifest } = await request('/frontend/.vite/manifest.json');
    const entry = manifest['index.html'];
    if (!entry?.isEntry) throw new Error('缺少前端构建，请运行 npm run web:build / Frontend build is missing');
    const styles = new Set();
    const visited = new Set();
    const collectStyles = item => {
      if (!item || visited.has(item)) return;
      visited.add(item);
      for (const css of item.css || []) styles.add(assetPath(css, '.css'));
      for (const key of item.imports || []) collectStyles(manifest[key]);
    };
    collectStyles(entry);
    await Promise.all([...styles].map(href => attach('link', { rel: 'stylesheet', href })));
    try {
      await attach('script', { type: 'module', src: assetPath(entry.file, '.js') });
    } catch (error) {
      // Browsers cache failed ES module fetches in the current document.
      moduleFailed = true;
      throw error;
    }
    loaded = true;
    shell.remove();
  }
  async function initialize(auth, explicitLogin = false) {
    if (loading || loaded) return;
    loading = true;
    retry.hidden = true;
    form.querySelector('button').disabled = true;
    try {
      const { response, payload } = await request('/api/auth/session', { headers: headers(auth) });
      if (response.headers.get('x-codex-auth-required') === '1' && payload.ok !== true) {
        if (!auth?.user || !auth?.pass) { form.hidden = false; status.textContent = '请登录 / Please sign in'; return; }
        await request('/api/auth/session', { method: 'POST', headers: headers(auth) });
        storeCredentials(auth);
      }
      form.elements.pass.value = '';
      await loadApplication();
    } catch (error) {
      status.textContent = error.message;
      if (error.status === 401) { storeCredentials(null); form.hidden = false; }
      else { retry.hidden = false; if (explicitLogin) form.hidden = true; }
    } finally { loading = false; form.querySelector('button').disabled = false; }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    void initialize({ user: form.elements.user.value.trim(), pass: form.elements.pass.value }, true);
  });
  retry.addEventListener('click', () => {
    if (moduleFailed) location.reload();
    else void initialize(readCredentials());
  });
  void initialize(readCredentials());
})();
