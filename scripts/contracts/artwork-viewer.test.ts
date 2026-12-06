import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { type TestContext } from 'node:test'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { createRenderer, nextTick, reactive, type Ref } from 'vue'

const srcRoot = new URL('../../src/', import.meta.url)
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) specifier = new URL(`${specifier.slice(2)}.ts`, srcRoot).href
    if (specifier === './motionPreference') specifier += '.ts'
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    // Node's default stripping cannot load FluidSpring's TypeScript constructor.
    if (url === new URL('utils/fluidSpring.ts', srcRoot).href) {
      const source = transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
      }).outputText
      return { format: 'module', source, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

type ViewerProps = { src: string; previewSrc: string; imageKey: string; loadFailed?: boolean; reload?: () => Promise<void> }
type ViewerImage = {
  imageEl: Ref<HTMLImageElement | null>; fullImageEl: Ref<HTMLImageElement | null>
  displayedSrc: Ref<string>; holdingFrame: Ref<boolean>; imageReady: Ref<boolean>; imageRevision: Ref<number>
  promotingUpgrade: Ref<boolean>; upgradeReady: Ref<boolean>; fullAttempt: Ref<number>; imageAttempt: Ref<number>
  onImageLoad: (event: Event) => Promise<void>; upgradeImage: (event: Event) => Promise<void>; retryImage: () => Promise<void>
}
const moduleUrl = new URL('composables/useImageViewport.ts', srcRoot).href
const { useViewerImage }: { useViewerImage: (props: ViewerProps, callbacks: Record<string, () => void>) => ViewerImage } = await import(moduleUrl)
hooks.deregister()

class TestImage extends EventTarget {
  constructor(src: string) { super(); this.src = src; this.currentSrc = src }
  src: string
  currentSrc: string
  complete = true
  naturalWidth = 200
  naturalHeight = 300
  dataset = { imageAttempt: '0' }
  getAttribute(name: string) { return name === 'src' ? this.src : null }
  decode = async () => {}
}

function mountViewer(t: TestContext, initial: ViewerProps) {
  const globals = { HTMLImageElement: TestImage, getComputedStyle: () => ({ opacity: '1' }) }
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const renderer = createRenderer({
    insert() {}, remove() {}, patchProp() {}, setText() {}, setElementText() {},
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    parentNode: () => null, nextSibling: () => null,
  })
  const props = reactive(initial)
  let image!: ViewerImage
  const loaded = t.mock.fn()
  const app = renderer.createApp({
    setup() {
      image = useViewerImage(props, { loaded, error() {}, focus() {}, reset() {} })
      return () => null
    },
  })
  app.mount({})
  t.after(() => app.unmount())
  return { props, image, loaded }
}

function imageEvent(target: TestImage) { return { target } as unknown as Event }

test('rapid Next keeps the painted node through a missing preview and ignores a superseded decode', async t => {
  const { props, image, loaded } = mountViewer(t, { src: 'blob:first', previewSrc: '', imageKey: 'first' })
  const base = new TestImage('blob:first')
  image.imageEl.value = base as unknown as HTMLImageElement
  await image.onImageLoad(imageEvent(base))
  const revision = image.imageRevision.value

  Object.assign(props, { imageKey: 'second', src: '' })
  await nextTick()
  assert.equal(image.displayedSrc.value, 'blob:first')
  assert.equal(image.holdingFrame.value, true)

  props.src = 'blob:second'
  await nextTick()
  base.src = 'blob:second'
  let releaseDecode!: () => void
  const stale = new Promise<void>(resolve => { releaseDecode = resolve })
  base.decode = () => stale
  const staleLoad = image.onImageLoad(imageEvent(base))

  base.complete = false
  Object.assign(props, { imageKey: 'third', src: 'blob:third' })
  await nextTick()
  base.src = 'blob:third'
  releaseDecode()
  await staleLoad
  assert.equal(image.imageRevision.value, revision)
  assert.equal(image.holdingFrame.value, true)
  assert.equal(image.imageReady.value, false)
  assert.equal(loaded.mock.callCount(), 1)

  base.complete = true
  base.currentSrc = base.src
  base.decode = async () => {}
  await image.onImageLoad(imageEvent(base))
  assert.equal(image.holdingFrame.value, false)
  assert.equal(image.imageReady.value, true)
  assert.equal(loaded.mock.callCount(), 2)
})

test('a decoded HD retry stays above the original img node until that node can paint it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { image } = mountViewer(t, { src: 'blob:original-hd', previewSrc: 'blob:small-preview', imageKey: 'retry' })
  const base = new TestImage('blob:small-preview')
  const upgrade = new TestImage('blob:original-hd')
  image.imageEl.value = base as unknown as HTMLImageElement
  image.fullImageEl.value = upgrade as unknown as HTMLImageElement
  await image.onImageLoad(imageEvent(base))
  const revision = image.imageRevision.value
  await image.retryImage()
  upgrade.dataset.imageAttempt = String(image.fullAttempt.value)
  assert.notEqual(image.imageAttempt.value, image.fullAttempt.value)

  await image.upgradeImage(imageEvent(upgrade))
  assert.equal(image.upgradeReady.value, true)
  t.mock.timers.tick(200)
  base.src = upgrade.src
  base.dataset.imageAttempt = upgrade.dataset.imageAttempt
  base.complete = false
  await nextTick()
  assert.equal(image.imageRevision.value, revision)
  assert.equal(image.displayedSrc.value, upgrade.src)
  assert.equal(image.promotingUpgrade.value, true)
  t.mock.timers.tick(150)
  assert.equal(image.upgradeReady.value, true)

  base.complete = true
  base.currentSrc = base.src
  await image.onImageLoad(imageEvent(base))
  assert.equal(image.promotingUpgrade.value, false)
  assert.equal(image.upgradeReady.value, false)
})
