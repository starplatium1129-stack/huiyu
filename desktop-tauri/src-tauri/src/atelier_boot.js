// Executed at document creation. WebView2 also runs init scripts in iframes.
// Do not pass any session descriptor, workspace identity, API token or caller URL.
(() => {
  const seed = /*NATIVE_VISUAL_DESCRIPTOR*/null;
  const documentUrl = new URL(location.href);
  if (!seed || window.top !== window || documentUrl.username || documentUrl.password) return;
  if (seed.bundled ? !(['https://tauri.localhost', 'http://tauri.localhost'].includes(location.origin)
    && (location.pathname === '/index.html' || location.pathname === '/'))
    : location.origin !== seed.gatewayOrigin || location.pathname !== seed.path) return;
  const age = Date.now() - seed.issued;
  if (age < 0 || age > 30_000) return;
  try {
    // The script is registered for the lifetime of the window, not the document.
    // Reloads, navigations and back/forward must never reuse the opening snapshot.
    if (sessionStorage.getItem('huiyu.visualBootLoad.v1') === seed.loadId) return;
    sessionStorage.setItem('huiyu.visualBootLoad.v1', seed.loadId);
    const one = (v, choices, fallback) => choices.includes(v) ? v : fallback;
    let p = seed.prefs, inherited, target;
    if (p === null) {
      if (seed.bundled) return;
      const raw = localStorage.getItem('atelier-desktop-appearance-v1');
      if (raw && raw.length > 8192) return;
      p = JSON.parse(raw || '{}') || {};
      inherited = one(localStorage.getItem('aics_theme'), ['dark','light'], 'system');
      const start = localStorage.getItem('aics_desktop_start_page');
      target = start === 'last' ? localStorage.getItem('aics_desktop_last_page') : start;
    } else target = p.startPage;
    const appearance = Object.freeze({
      theme: one(p.theme, ['light','dark','system','daylight'], inherited || 'system'),
      style: one(p.style, ['manga','terraria'], 'atelier'), palette: one(p.palette, ['yozakura'], 'default'),
      motion: one(p.motion, ['reduce','full'], 'system'), reducedGlass: p.reducedGlass === true,
      glass: one(p.glass, ['liquid'], 'light'), glassTint: Number.isFinite(p.glassTint) ? Math.round(Math.max(0, Math.min(100, p.glassTint))) : 35,
      uiLocale: one(p.uiLocale, ['en','ja'], 'zh-CN'),
    });
    Object.defineProperty(window, '__HUIYU_BOOT__', { value: Object.freeze({
      version: 1, windowRole: 'atelier', gatewayOrigin: seed.gatewayOrigin, appearance,
      startPage: one(target, ['/prompt-builder','/gallery','/video-studio'], '/'),
    }) });
  } catch { /* A blocked store, bad value or second document uses normal startup. */ }
})();
