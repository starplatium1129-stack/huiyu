import assert from 'node:assert/strict'
import test from 'node:test'
import { ANIMA_PIXEL_UPSCALERS, animaResultSize, animaResultUpscaleSettings, animaUpscaleResourceId } from './animaHires.ts'

test('UltraSharp uses the refinement preset for an existing image', () => {
  assert.deepEqual(animaResultUpscaleSettings('4x-UltraSharp'), {
    hiresFix: true, hiresOnly: true, hiresScale: 1.5, hiresUpscaler: '4x-UltraSharp',
    hiresSteps: 10, hiresCfg: 5.5, hiresDenoise: 0.8, teaCache: false,
  })
})

test('classic convolution applies to this UltraSharp request only', () => {
  const regular = animaResultUpscaleSettings('4x-UltraSharp')
  assert.deepEqual(animaResultUpscaleSettings('4x-UltraSharp', true), { ...regular, ultraSharpClassic: true })
  assert.equal(animaResultUpscaleSettings('4x-UltraSharp').ultraSharpClassic, undefined)
  assert.deepEqual(animaResultUpscaleSettings('Remacri', true), animaResultUpscaleSettings('Remacri'))
})

test('Remacri submits only pixel upscale parameters', () => {
  assert.deepEqual(animaResultUpscaleSettings('Remacri'), {
    hiresFix: true, hiresOnly: true, hiresScale: 1.5, hiresUpscaler: 'Remacri', teaCache: false,
  })
})

test('UltraSharp deep links select the managed weight entry', () => {
  assert.equal(animaUpscaleResourceId('ultrasharp'), ANIMA_PIXEL_UPSCALERS['4x-UltraSharp'].resource)
  assert.equal(animaUpscaleResourceId('ultrasharp-4x'), 'ultrasharp-4x')
  assert.equal(animaUpscaleResourceId('remacri-4x'), ANIMA_PIXEL_UPSCALERS.Remacri.resource)
})

test('Native result dimensions already describe the enlarged image', () => {
  assert.equal(animaResultSize({ width: 768, height: 960, provider: 'native', hiresOnly: true, hiresScale: 1.5 }), '768x960')
  assert.equal(animaResultSize({ width: 512, height: 640, provider: 'comfy', hiresOnly: true, hiresScale: 1.5 }), '768x960')
})
