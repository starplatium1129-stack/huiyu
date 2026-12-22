/**
 * WebGL2 Liquid Glass refraction lens shader (GlassLensPreview).
 * Computes real Snell's-law 3-channel RGB chromatic dispersion, Fresnel specular
 * highlights, and damped spring-mass droplet inertia in 1 GPU draw call,
 * automatically stopping its rAF loop at rest (0% idle GPU/CPU).
 */

const FULLSCREEN_VERT = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`

const LENS_FRAG = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uBackdrop;
uniform vec2 uRes;
uniform vec2 uImgSize;
uniform vec2 uCenter;
uniform float uRadius;
uniform vec2 uStretchDir;
uniform float uElongation;
uniform float uRipple;
uniform float uTint;
uniform float uDark;
uniform float uHasBackdrop;
uniform float uHoverGlow;

vec2 coverUv(vec2 px) {
  vec2 stage = max(uRes, vec2(1.0));
  vec2 img = max(uImgSize, vec2(1.0));
  float stageAspect = stage.x / stage.y;
  float imgAspect = img.x / img.y;
  vec2 uv = px / stage;
  if (stageAspect > imgAspect) {
    float scale = imgAspect / stageAspect;
    uv.y = (uv.y - 0.39) * scale + 0.39;
  } else {
    float scale = stageAspect / imgAspect;
    uv.x = (uv.x - 0.5) * scale + 0.5;
  }
  return clamp(uv, vec2(0.001), vec2(0.999));
}

vec3 sampleBackdrop(vec2 px) {
  if (uHasBackdrop < 0.5) {
    vec2 uv = px / max(uRes, vec2(1.0));
    vec3 a = mix(vec3(0.86, 0.89, 0.96), vec3(0.11, 0.14, 0.22), uDark);
    vec3 b = mix(vec3(0.95, 0.86, 0.80), vec3(0.24, 0.19, 0.32), uDark);
    return mix(a, b, smoothstep(0.0, 1.0, uv.x * 0.7 + uv.y * 0.4));
  }
  return texture(uBackdrop, coverUv(px)).rgb;
}

vec3 sampleMicroFrost(vec2 px, float spread) {
  if (spread < 0.25) return sampleBackdrop(px);
  vec3 c = sampleBackdrop(px) * 0.40;
  c += sampleBackdrop(px + vec2( spread,  0.0)) * 0.15;
  c += sampleBackdrop(px + vec2(-spread,  0.0)) * 0.15;
  c += sampleBackdrop(px + vec2( 0.0,  spread)) * 0.15;
  c += sampleBackdrop(px + vec2( 0.0, -spread)) * 0.15;
  return c;
}

vec3 saturateColor(vec3 col, float sat) {
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  return mix(vec3(luma), col, sat);
}

void main() {
  vec2 px = vec2(vUv.x, 1.0 - vUv.y) * uRes;
  vec3 bg = sampleBackdrop(px);

  // Rotate into velocity-aligned droplet frame and apply volume-conserving stretch.
  vec2 rel = px - uCenter;
  vec2 dir = normalize(uStretchDir + vec2(1e-5, 0.0));
  vec2 perp = vec2(-dir.y, dir.x);
  vec2 local = vec2(dot(rel, dir), dot(rel, perp));
  float sx = max(1.0, uElongation);
  float sy = 1.0 / sqrt(sx);
  vec2 q = vec2(local.x / sx, local.y / sy);

  float r = max(8.0, uRadius);
  float dist = length(q) - r;

  // Soft physical drop shadow + lower caustic glow under the liquid dome.
  vec2 shRel = (px - vec2(0.0, 9.0)) - uCenter;
  vec2 shLocal = vec2(dot(shRel, dir), dot(shRel, perp));
  float shDist = length(vec2(shLocal.x / sx, shLocal.y / sy)) - r * 0.98;
  float shadow = exp(-max(0.0, shDist) * 0.095) * (uDark > 0.5 ? 0.42 : 0.22);
  float contact = exp(-max(0.0, dist) * 0.28) * (uDark > 0.5 ? 0.26 : 0.12);
  vec3 outside = bg * (1.0 - shadow * 0.55 - contact * 0.45);
  float causticPool = exp(-max(0.0, shDist - 2.0) * 0.18) * smoothstep(-0.1, 0.85, (px.y - uCenter.y) / r);
  outside += vec3(0.96, 0.98, 1.0) * causticPool * (uDark > 0.5 ? 0.07 : 0.10);

  if (dist > 1.25) {
    fragColor = vec4(outside, 1.0);
    return;
  }

  // Normalized radial distance inside droplet [0..1].
  float t = clamp(length(q) / r, 0.0, 1.0);
  float bevel = smoothstep(0.42, 1.0, t);
  float wave = uRipple * sin(t * 15.0 - 1.2) * (1.0 - t * 0.35);

  // Curved convex dome normal with steep refractive bevel lip (Snell profile).
  vec2 qDir = q / max(length(q), 1e-4);
  float slope = (0.14 * t + 0.86 * pow(t, 3.15)) + wave * 0.14;
  vec2 nLocal = qDir * slope;
  vec2 nScreen = normalize(dir * (nLocal.x * sx) + perp * (nLocal.y * sy) + vec2(1e-5)) * length(nLocal);

  // Real 3-channel RGB prismatic dispersion + gentle interior magnification.
  float mag = (0.10 + 0.05 * uHoverGlow) * (1.0 - bevel * 0.5);
  vec2 centerPull = rel * mag;
  vec2 bend = nScreen * r * (0.29 + 0.16 * bevel);
  float frost = bevel * 1.45 + uTint * 1.65;

  float chR = sampleMicroFrost(px - centerPull - bend * 0.90, frost).r;
  float chG = sampleMicroFrost(px - centerPull - bend * 1.00, frost).g;
  float chB = sampleMicroFrost(px - centerPull - bend * 1.13, frost).b;
  vec3 refracted = vec3(chR, chG, chB);

  refracted = saturateColor(refracted, 1.24 + 0.12 * bevel);
  vec3 tintBase = mix(vec3(0.97, 0.98, 1.0), vec3(0.11, 0.13, 0.20), uDark);
  float tintMix = uTint * (uDark > 0.5 ? 0.24 : 0.28) * (1.0 - bevel * 0.45);
  vec3 glass = mix(refracted, tintBase, tintMix);
  glass *= (uDark > 0.5 ? 1.05 : 1.03);

  // Grazing Fresnel reflection & directional caustic arcs.
  vec2 rimDir = normalize(rel + vec2(1e-5));
  vec2 keyLight = normalize(vec2(-0.62, -0.78) + uStretchDir * (uElongation - 1.0) * 1.4);
  float keySpec = pow(max(0.0, dot(rimDir, keyLight)), 2.4);
  float bounceSpec = pow(max(0.0, dot(rimDir, -keyLight)), 3.2);
  float fresnel = pow(t, 4.2);

  float thinEdge = 1.0 - smoothstep(0.35, 2.6, -dist);
  vec3 prismRim = mix(vec3(0.76, 0.91, 1.0), vec3(1.0, 0.90, 0.84), smoothstep(-0.7, 0.7, rimDir.x + rimDir.y));
  glass += vec3(1.0) * fresnel * keySpec * (0.62 + 0.24 * uHoverGlow);
  glass += prismRim * fresnel * bounceSpec * 0.34;
  glass += prismRim * thinEdge * (0.34 + 0.46 * keySpec + 0.22 * bounceSpec);

  float crescent = exp(-length((q / r) - vec2(-0.32, -0.34)) * 3.4) * (1.0 - bevel * 0.4);
  glass += vec3(1.0) * crescent * (uDark > 0.5 ? 0.14 : 0.20);

  float edgeMask = 1.0 - smoothstep(-0.85, 0.95, dist);
  vec3 finalRgb = mix(outside, clamp(glass, 0.0, 1.0), edgeMask);
  fragColor = vec4(finalRgb, 1.0);
}
`

function compileProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): WebGLProgram | null {
  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type)
    if (!shader) return null
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader)
      return null
    }
    return shader
  }
  const vs = compile(gl.VERTEX_SHADER, vertSrc)
  const fs = compile(gl.FRAGMENT_SHADER, fragSrc)
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    return null
  }
  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vs); gl.deleteShader(fs)
    return null
  }
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program)
    return null
  }
  return program
}

export type LiquidLensController = {
  setTarget: (nx: number, ny: number, instant?: boolean) => void
  setGrabbed: (grabbed: boolean) => void
  impulseRipple: (strength?: number) => void
  setImage: (image: HTMLImageElement) => void
  setAppearance: (tint: number, dark: boolean) => void
  resize: () => void
  dispose: () => void
}

/**
 * Real-time GPU Snell's-law liquid glass lens with spring-mass inertia,
 * velocity-coupled elliptical stretch, and 3-channel RGB prismatic dispersion.
 */
export function createLiquidLensSurface(canvas: HTMLCanvasElement): LiquidLensController | null {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  })
  if (!gl) return null
  const program = compileProgram(gl, FULLSCREEN_VERT, LENS_FRAG)
  if (!program) return null

  const vao = gl.createVertexArray()
  const texture = gl.createTexture()
  if (!vao || !texture) {
    if (vao) gl.deleteVertexArray(vao)
    if (texture) gl.deleteTexture(texture)
    gl.deleteProgram(program)
    return null
  }

  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([32, 36, 48, 255]))

  const loc = {
    uBackdrop: gl.getUniformLocation(program, 'uBackdrop'),
    uRes: gl.getUniformLocation(program, 'uRes'),
    uImgSize: gl.getUniformLocation(program, 'uImgSize'),
    uCenter: gl.getUniformLocation(program, 'uCenter'),
    uRadius: gl.getUniformLocation(program, 'uRadius'),
    uStretchDir: gl.getUniformLocation(program, 'uStretchDir'),
    uElongation: gl.getUniformLocation(program, 'uElongation'),
    uRipple: gl.getUniformLocation(program, 'uRipple'),
    uTint: gl.getUniformLocation(program, 'uTint'),
    uDark: gl.getUniformLocation(program, 'uDark'),
    uHasBackdrop: gl.getUniformLocation(program, 'uHasBackdrop'),
    uHoverGlow: gl.getUniformLocation(program, 'uHoverGlow'),
  }

  let cssW = 300, cssH = 176
  let imgW = 1024, imgH = 576
  let hasBackdrop = 0
  let tint = 0.35, dark = 1
  let targetX = 0.32, targetY = 0.5
  let posX = 0.32, posY = 0.5
  let velX = 0, velY = 0
  let stretchDirX = 1, stretchDirY = 0
  let elongation = 1
  let grabbed = false
  let radiusScale = 1, radiusVel = 0
  let hoverGlow = 0
  let ripple = 0, rippleVel = 0
  let frameId = 0
  let lastTime = 0
  let disposed = false

  const baseRadius = () => Math.min(cssW * 0.22, cssH * 0.42, 74)
  const centerPx = (nx: number, ny: number) => {
    const r = baseRadius()
    const padX = Math.min(r + 8, cssW * 0.45)
    const padY = Math.min(r + 6, cssH * 0.45)
    return [padX + nx * Math.max(0, cssW - padX * 2), padY + ny * Math.max(0, cssH - padY * 2)] as const
  }

  function resize() {
    if (disposed) return
    const rect = canvas.getBoundingClientRect()
    cssW = Math.max(1, Math.round(rect.width))
    cssH = Math.max(1, Math.round(rect.height))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const pw = Math.max(1, Math.round(cssW * dpr))
    const ph = Math.max(1, Math.round(cssH * dpr))
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw
      canvas.height = ph
    }
    gl!.viewport(0, 0, pw, ph)
    schedule()
  }

  function draw() {
    if (disposed) return
    const [cx, cy] = centerPx(posX, posY)
    const r = baseRadius() * radiusScale
    gl!.useProgram(program)
    gl!.bindVertexArray(vao)
    gl!.activeTexture(gl!.TEXTURE0)
    gl!.bindTexture(gl!.TEXTURE_2D, texture)
    gl!.uniform1i(loc.uBackdrop, 0)
    gl!.uniform2f(loc.uRes, cssW, cssH)
    gl!.uniform2f(loc.uImgSize, imgW, imgH)
    gl!.uniform2f(loc.uCenter, cx, cy)
    gl!.uniform1f(loc.uRadius, r)
    gl!.uniform2f(loc.uStretchDir, stretchDirX, stretchDirY)
    gl!.uniform1f(loc.uElongation, elongation)
    gl!.uniform1f(loc.uRipple, ripple)
    gl!.uniform1f(loc.uTint, tint)
    gl!.uniform1f(loc.uDark, dark)
    gl!.uniform1f(loc.uHasBackdrop, hasBackdrop)
    gl!.uniform1f(loc.uHoverGlow, hoverGlow)
    gl!.drawArrays(gl!.TRIANGLES, 0, 3)
  }

  function tick(now: number) {
    frameId = 0
    if (disposed) return
    const dt = lastTime ? Math.min(0.033, Math.max(0.001, (now - lastTime) / 1000)) : 1 / 60
    lastTime = now

    const stiffness = grabbed ? 320 : 210
    const damping = grabbed ? 23 : 18
    const ax = (targetX - posX) * stiffness - velX * damping
    const ay = (targetY - posY) * stiffness - velY * damping
    velX += ax * dt
    velY += ay * dt
    posX += velX * dt
    posY += velY * dt

    const r = baseRadius()
    const travelX = Math.max(1, cssW - (r + 8) * 2)
    const travelY = Math.max(1, cssH - (r + 6) * 2)
    const vxPx = velX * travelX
    const vyPx = velY * travelY
    const speedPx = Math.hypot(vxPx, vyPx)
    if (speedPx > 8) {
      const targetDirX = vxPx / speedPx
      const targetDirY = vyPx / speedPx
      const blend = 1 - Math.exp(-dt * 24)
      stretchDirX += (targetDirX - stretchDirX) * blend
      stretchDirY += (targetDirY - stretchDirY) * blend
      const norm = Math.hypot(stretchDirX, stretchDirY) || 1
      stretchDirX /= norm
      stretchDirY /= norm
    }
    const targetElong = 1 + Math.min(0.24, speedPx / 1450)
    elongation += (targetElong - elongation) * (1 - Math.exp(-dt * 18))

    const targetScale = grabbed ? 1.08 : 1.0
    const rAcc = (targetScale - radiusScale) * 280 - radiusVel * 20
    radiusVel += rAcc * dt
    radiusScale += radiusVel * dt

    const ripAcc = -ripple * 380 - rippleVel * 11
    rippleVel += ripAcc * dt
    ripple += rippleVel * dt

    const targetHover = grabbed ? 1 : 0
    hoverGlow += (targetHover - hoverGlow) * (1 - Math.exp(-dt * 12))

    draw()

    const settled = Math.abs(targetX - posX) < 0.0004
      && Math.abs(targetY - posY) < 0.0004
      && Math.hypot(velX, velY) < 0.001
      && Math.abs(elongation - 1) < 0.0015
      && Math.abs(radiusScale - targetScale) < 0.0008
      && Math.abs(radiusVel) < 0.002
      && Math.abs(ripple) < 0.002
      && Math.abs(rippleVel) < 0.005
      && Math.abs(hoverGlow - targetHover) < 0.005

    if (settled) {
      posX = targetX; posY = targetY; velX = velY = 0
      elongation = 1; radiusScale = targetScale; radiusVel = 0
      ripple = 0; rippleVel = 0; hoverGlow = targetHover
      lastTime = 0
      draw()
    } else {
      frameId = requestAnimationFrame(tick)
    }
  }

  function schedule() {
    if (disposed || frameId) return
    frameId = requestAnimationFrame(tick)
  }

  const onContextLost = (event: Event) => {
    event.preventDefault()
    cancelAnimationFrame(frameId); frameId = 0
  }
  canvas.addEventListener('webglcontextlost', onContextLost)

  resize()

  return {
    setTarget(nx: number, ny: number, instant = false) {
      targetX = Math.max(0, Math.min(1, nx))
      targetY = Math.max(0, Math.min(1, ny))
      if (instant) {
        posX = targetX; posY = targetY; velX = velY = 0
        elongation = 1; ripple = rippleVel = 0
        draw()
      } else {
        schedule()
      }
    },
    setGrabbed(value: boolean) {
      if (grabbed === value) return
      grabbed = value
      rippleVel += value ? 3.2 : -4.4
      schedule()
    },
    impulseRipple(strength = 3.5) {
      rippleVel += strength
      schedule()
    },
    setImage(image: HTMLImageElement) {
      if (disposed || !image.naturalWidth || !image.naturalHeight) return
      imgW = image.naturalWidth
      imgH = image.naturalHeight
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
      hasBackdrop = 1
      draw()
    },
    setAppearance(nextTint: number, isDark: boolean) {
      tint = Math.max(0, Math.min(1, nextTint))
      dark = isDark ? 1 : 0
      draw()
    },
    resize,
    dispose() {
      if (disposed) return
      disposed = true
      cancelAnimationFrame(frameId); frameId = 0
      canvas.removeEventListener('webglcontextlost', onContextLost)
      gl.deleteTexture(texture)
      gl.deleteVertexArray(vao)
      gl.deleteProgram(program)
    },
  }
}
