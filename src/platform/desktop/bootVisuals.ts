import type { DesktopBootVisuals } from '../../../types/desktop-boot'
import { hostApi } from './hostApi'

// Unknown hosts and old shells keep the original handshake-first path.
// Never use this hint as a URL for requests, as a capability, or as profile data.
export function readAtelierBoot(): DesktopBootVisuals | null {
  if (typeof window === 'undefined' || window !== window.top || hostApi()?.window.getCurrentWindow().label !== 'atelier') return null
  const boot = (window as Window & { __HUIYU_BOOT__?: DesktopBootVisuals }).__HUIYU_BOOT__
  if (boot?.version !== 1 || boot.windowRole !== 'atelier' || !Object.isFrozen(boot) || !Object.isFrozen(boot.appearance)) return null
  const origin = window.location.origin
  const gateway = boot.gatewayOrigin
  if (gateway !== null && (typeof gateway !== 'string' || !/^http:\/\/127\.0\.0\.1(?::[0-9]{1,5})?$/.test(gateway))) return null
  if (origin !== gateway && origin !== 'http://tauri.localhost' && origin !== 'https://tauri.localhost') return null
  const p = boot.appearance
  return p && ['/', '/gallery', '/video-studio', '/prompt-builder'].includes(boot.startPage)
    && ['system','dark','light','daylight'].includes(p.theme) && ['atelier','manga','terraria'].includes(p.style)
    && ['system','reduce','full'].includes(p.motion) && ['zh-CN','ja','en'].includes(p.uiLocale)
    && ['default','yozakura'].includes(p.palette) && ['light','liquid'].includes(p.glass)
    && typeof p.reducedGlass === 'boolean' && Number.isInteger(p.glassTint) && p.glassTint >= 0 && p.glassTint <= 100 ? boot : null
}
