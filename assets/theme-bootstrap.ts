// Runs before the application bundle so the saved theme also applies to the loading frame.
// Both the gateway path and the bundled hash route need the first-paint theme.
const startupRoute = (location.hash.startsWith('#/') ? location.hash.slice(1) : location.pathname)
  .split('?')[0]?.replace(/\/+$/, '') || '/'
const bootVisuals = (window as Window & { __HUIYU_BOOT__?: import('../types/desktop-boot').DesktopBootVisuals }).__HUIYU_BOOT__
const startupDesktop = '__TAURI_INTERNALS__' in window || '__HUIYU_BLOOD_SHELL__' in window || 'companionDesktop' in window
const atelierSeed = startupDesktop && window.top === window && bootVisuals?.version === 1 && bootVisuals.windowRole === 'atelier'
  && Object.isFrozen(bootVisuals) && (['http://tauri.localhost','https://tauri.localhost'].includes(location.origin)
    || bootVisuals.gatewayOrigin === location.origin && /^http:\/\/127\.0\.0\.1(?::[0-9]{1,5})?$/.test(location.origin)) ? bootVisuals : null
if (startupDesktop && (startupRoute === '/companion' || startupRoute === '/companion.html' || startupRoute === '/companion-chat')) {
  document.documentElement.classList.add('companion-mode', 'companion-desktop');
} else if (startupDesktop) {
  document.documentElement.classList.add('aics-desktop-shell');
}
// Match the static first-paint skeleton layout to the active route before JS arrives.
let effectiveBootRoute = startupRoute
if (startupDesktop && startupRoute === '/') {
  effectiveBootRoute = atelierSeed?.startPage || startupRoute
}
document.documentElement.dataset.bootRoute =
  effectiveBootRoute === '/prompt-builder' || effectiveBootRoute === '/qwen-studio' || effectiveBootRoute === '/moss-studio'
    ? 'director'
    : effectiveBootRoute === '/gallery'
      ? 'gallery'
      : effectiveBootRoute === '/control'
        ? 'control'
        : 'home'
// Default to inexpensive material before any app CSS or effect installation.
document.documentElement.dataset.glassMaterial = 'light';
document.documentElement.dataset.themeStyle = 'atelier';
let startupThemeMode: unknown;
try {
  const appearance = atelierSeed?.appearance ?? JSON.parse(localStorage.getItem('atelier-desktop-appearance-v1') || 'null');
  // The allowlist matches src/i18n/locales.ts. ProfilePort takes over when ready.
  if (appearance?.uiLocale === 'en' || appearance?.uiLocale === 'ja') {
    document.documentElement.lang = appearance.uiLocale;
    if (document.querySelector('title')) document.title = appearance.uiLocale === 'en'
      ? 'HUIYU · Give imagination a place to meet'
      : 'HUIYU · 想像をかたちに、物語をひとつに';
  }
  startupThemeMode = appearance?.theme;
  const pixelTheme = appearance?.style === 'terraria';
  document.documentElement.dataset.themeStyle = pixelTheme ? 'terraria' : appearance?.style === 'manga' ? 'manga' : 'atelier';
  if (document.documentElement.dataset.themeStyle === 'atelier' && appearance?.palette === 'yozakura') document.documentElement.dataset.themePalette = 'yozakura';
  const reduced = document.documentElement.dataset.themeStyle !== 'atelier' || appearance?.reducedGlass === true || ['(forced-colors: active)', '(prefers-contrast: more)', '(prefers-reduced-transparency: reduce)']
    .some(query => matchMedia(query).matches);
  document.documentElement.dataset.reducedGlass = String(reduced);
  if (appearance?.glass === 'liquid' && !reduced) document.documentElement.dataset.glassMaterial = 'liquid';
} catch { /* Invalid or unavailable preferences keep the light material. */ }
try {
  const selectedTheme = startupThemeMode ?? localStorage.getItem('aics_theme');
  const clock = new Date();
  const localMinute = clock.getHours() * 60 + clock.getMinutes();
  // Keep the classic first-paint script in step with terrariaDaylightTheme.
  const pixelDaylight = selectedTheme === 'daylight' && document.documentElement.dataset.themeStyle === 'terraria';
  const initialTheme = pixelDaylight ? (localMinute >= 360 && localMinute < 1110 ? 'light' : 'dark')
    : selectedTheme === 'dark' || selectedTheme === 'light' ? selectedTheme
    : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = initialTheme;
  document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.setAttribute('content', initialTheme);
} catch { /* Storage may be unavailable; the document's dark default remains usable. */ }
