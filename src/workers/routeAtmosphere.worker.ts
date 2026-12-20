import { createAtmospherePainter, type AtmosphereCommand } from './routeAtmospherePainter'

const endpoint = globalThis as unknown as {
  onmessage: ((message: MessageEvent<AtmosphereCommand>) => void) | null
  postMessage(data: 'unsupported'): void
}
let painter: ReturnType<typeof createAtmospherePainter>
endpoint.onmessage = ({ data }) => {
  if ('canvas' in data) {
    painter = createAtmospherePainter(data.canvas)
    data.canvas.addEventListener('contextlost', () => {
      painter?.dispose(); painter = undefined; endpoint.postMessage('unsupported')
    }, { once: true })
  }
  if (painter) painter.update(data.state)
  else endpoint.postMessage('unsupported')
}
