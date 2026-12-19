// Browser is ready before the gateway stopwatch starts. A clean, guest-guide-
// dismissed profile makes both binaries take the same returning-visitor path.
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Cdp, poll, stop } from '../maintenance/verify-visual-smoke.ts'

const ms = (start: number) => +(performance.now() - start).toFixed(2)

export async function prepareBrowser(executable: string, profile: string) {
  const chrome = spawn(executable, [
    '--headless=new', '--disable-gpu', '--disable-extensions', '--mute-audio', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--window-size=1440,900',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' })
  let failed = false
  chrome.on('error', () => { failed = true })
  let page: Cdp | undefined
  const close = async () => { page?.socket.close(); await stop(chrome) }
  try {
    const port = await poll('Chromium startup', async () => {
      if (failed || !chrome.pid || chrome.exitCode !== null) throw Error('Could not launch Chromium')
      const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
      return /^\d{1,5}\n/.test(file) ? Number.parseInt(file, 10) : undefined
    })
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json()
    const tab = (pages as { type: string; webSocketDebuggerUrl: string }[]).find(item => item.type === 'page')
    if (!tab) throw Error('No disposable Chromium page')
    const client = new Cdp(tab.webSocketDebuggerUrl)
    page = client
    await client.connect()
    await client.call('Page.enable')
    await client.call('Page.addScriptToEvaluateOnNewDocument', { source: "try { localStorage.setItem('aics_guest_guide_dismissed','1') } catch {}" })
    const browserVersion = await client.call('Browser.getVersion')

    return { close, version: String(browserVersion.product), async measure(origin: string, spawnAt: number) {
      await client.call('Page.navigate', { url: origin })
      // Select a visible, actually clickable Home action, not merely a DOM root or FCP.
      const point = (selector: string) => client.evaluate<{x: number; y: number} | null>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null
        const r = el.getBoundingClientRect(), x = r.left + r.width/2, y = r.top + r.height/2
        return r.width && r.height && el.contains(document.elementFromPoint(x,y)) && !el.closest('[inert]') ? {x,y} : null
      })()`)
      const muse = '.home-page .hero-muses button[aria-pressed="false"]'
      // Poll for observed input effects with a short timer, not the visual smoke’s 80 ms interval.
      const wait = async <T>(label: string, f: () => Promise<T | null | false>) => {
        const end = performance.now() + 20000
        while (performance.now() < end) {
          const value = await f()
          if (value) return value
          await new Promise(resolve => setTimeout(resolve, 8))
        }
        throw Error(`Timed out: ${label}`)
      }
      const target = await wait('Home switch', () => point(muse))
      const before = await client.evaluate<string>("document.querySelector('.home-hero').dataset.muse")
      const after = before === 'nene' ? 'natsume' : 'nene'
      const click = async (at: {x: number; y: number}) => {
        for (const type of ['mousePressed','mouseReleased']) {
          await client.call('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
        }
      }
      await click(target)
      await wait('Home responded to click', () => client.evaluate<boolean>(`document.querySelector('.home-hero')?.dataset.muse === ${JSON.stringify(after)}`))
      const homeActionMs = ms(spawnAt)
      // Real in-app navigation. A second Page.navigate would reload the entire
      // shell, measuring a deep link instead of the user's first room visit.
      const card = `.home-page a[href="/chat?character=${after}"]`
      await wait('room link', () => client.evaluate<boolean>(`(() => {
        const e = document.querySelector(${JSON.stringify(card)}); if (!e) return false
        e.scrollIntoView({ block: 'center', behavior: 'instant' }); return true
      })()`))
      await wait('focusable room link', () => client.evaluate<boolean>(`(() => {
        const e = document.querySelector(${JSON.stringify(card)}); if (!e || !e.getBoundingClientRect().height) return false
        e.focus({preventScroll: true}); return document.activeElement === e
      })()`))
      const chatAt = performance.now()
      // Activate the real focused link with the keyboard. Late-loaded artwork
      // can move a scrolled card between mouse press and release.
      for (const type of ['rawKeyDown','keyUp']) {
        await client.call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
      }
      await wait('room accepts focus', () => client.evaluate<boolean>(`(() => {
        const e = document.querySelector('#room-chat-input')
        if (location.pathname !== '/chat' || new URLSearchParams(location.search).get('character') !== ${JSON.stringify(after)} ||
            !e || e.disabled || e.readOnly || !e.getBoundingClientRect().height) return false
        e.focus(); return document.activeElement === e
      })()`)).catch(async error => {
        const flags = await client.evaluate(`({ onChat: location.pathname === '/chat',
          expectedCharacter: new URLSearchParams(location.search).get('character') === ${JSON.stringify(after)},
          hasComposer: !!document.querySelector('#room-chat-input'), dialog: !!document.querySelector('dialog[open]') })`)
        throw Error(`${String(error)}: ${JSON.stringify(flags)}`)
      })
      // Input is disposable. No Enter, generation, chat send, or external provider.
      await client.call('Input.insertText', { text: 'bench' })
      await wait('room accepted draft', () => client.evaluate<boolean>("document.querySelector('#room-chat-input')?.value === 'bench'"))
      return { homeActionMs, firstRoomDraftMs: ms(chatAt), spawnToRoomDraftMs: ms(spawnAt) }
    } }
  } catch (error) { await close(); throw error }
}
