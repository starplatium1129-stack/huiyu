export const DESPECKLE_SHADER = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  var uvs = array<vec2f, 3>(
    vec2f(0.0, 1.0),
    vec2f(2.0, 1.0),
    vec2f(0.0, -1.0)
  );
  var out: VsOut;
  out.pos = vec4f(positions[idx], 0.0, 1.0);
  out.uv = uvs[idx];
  return out;
}

@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var srcTex: texture_2d<f32>;

fn clampUv(uv: vec2f) -> vec2f {
  return clamp(uv, vec2f(0.002), vec2f(0.998));
}

@fragment
fn fs_despeckle(in: VsOut) -> @location(0) vec4f {
  let c0 = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv), 0.0).rgb;
  let invDim = vec2f(1.0) / max(vec2f(textureDimensions(srcTex)), vec2f(1.0));
  let ox = vec2f(invDim.x * 1.15, 0.0);
  let oy = vec2f(0.0, invDim.y * 1.15);
  let cL = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv - ox), 0.0).rgb;
  let cR = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv + ox), 0.0).rgb;
  let cU = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv - oy), 0.0).rgb;
  let cD = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv + oy), 0.0).rgb;
  let lo = min(min(cL, cR), min(cU, cD));
  let hi = max(max(cL, cR), max(cU, cD));
  return vec4f(mix(c0, clamp(c0, lo, hi), 0.94), 1.0);
}
`

export const FULLSCREEN_SHADER = /* wgsl */ `
struct Uniforms {
  // x: blend, y: visualProgress (0..1), z: time (sec), w: aspect
  p0: vec4f,
  // x: stepPulse, y: decodeMix (0..1), z: darkMode (0..1), w: themeStyle (0=atelier, 1=manga, 2=terraria)
  p1: vec4f,
  // x: texelW, y: texelH, z: decodeTime (sec), w: frameReveal (0..1)
  p2: vec4f,
  // x: focalX, y: focalY, z: brushX, w: brushY
  p3: vec4f,
  // rgb: paper color, w: brushEnergy (0..1)
  paper: vec4f,
  // rgb: ink color, w: standbyProgress (0..1)
  ink: vec4f,
  // rgb: theme accent color, w: handoverActive (0 or 1)
  accent: vec4f,
  // rgb: secondary glaze color, w: reserved
  secondary: vec4f,
  // rgb: early-step exposure/white-balance stabilization gain, w: handoverMix (0..1)
  tone: vec4f,
};

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  var uvs = array<vec2f, 3>(
    vec2f(0.0, 1.0),
    vec2f(2.0, 1.0),
    vec2f(0.0, -1.0)
  );
  var out: VsOut;
  out.pos = vec4f(positions[idx], 0.0, 1.0);
  out.uv = uvs[idx];
  return out;
}

@group(0) @binding(0) var previewSampler: sampler;
@group(0) @binding(1) var prevTex: texture_2d<f32>;
@group(0) @binding(2) var currTex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> u: Uniforms;

fn hash21(p: vec2f) -> f32 {
  var q = fract(p * vec2f(123.34, 456.21));
  q = q + dot(q, q + 45.32);
  return fract(q.x * q.y);
}

fn valueNoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  let a = hash21(i);
  let b = hash21(i + vec2f(1.0, 0.0));
  let c = hash21(i + vec2f(0.0, 1.0));
  let d = hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

fn fbm2(p: vec2f) -> f32 {
  let a = valueNoise(p);
  let b = valueNoise(p * 2.07 + vec2f(13.4, 7.9));
  let c = valueNoise(p * 4.19 + vec2f(29.1, 17.3));
  return a * 0.56 + b * 0.30 + c * 0.14;
}

fn luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.299, 0.587, 0.114));
}

fn clampUv(uv: vec2f) -> vec2f {
  return clamp(uv, vec2f(0.002), vec2f(0.998));
}

fn sampleMorphFast(uv: vec2f, t: f32) -> vec3f {
  let c = clampUv(uv);
  if (t <= 0.001) {
    return textureSampleLevel(prevTex, previewSampler, c, 0.0).rgb;
  }
  if (t >= 0.999) {
    return textureSampleLevel(currTex, previewSampler, c, 0.0).rgb;
  }
  let a = textureSampleLevel(prevTex, previewSampler, c, 0.0).rgb;
  let b = textureSampleLevel(currTex, previewSampler, c, 0.0).rgb;
  return mix(a, b, t);
}

fn computePaperBase(
  uv: vec2f,
  aspectVec: vec2f,
  paperCol: vec3f,
  isDark: f32,
  isManga: f32,
) -> vec3f {
  let fineGrain = (hash21(floor(uv * aspectVec * 420.0)) - 0.5) * mix(0.016, 0.011, isDark);
  let fiberWave = (valueNoise(uv * aspectVec * vec2f(42.0, 128.0)) - 0.5) * mix(0.012, 0.009, isDark);
  let paperTone = clamp(paperCol + vec3f(fineGrain + fiberWave), vec3f(0.0), vec3f(1.0));
  let edgeVignette = smoothstep(0.32, 0.96, length((uv - vec2f(0.5)) * vec2f(1.05, 1.0)));
  return mix(
    paperTone,
    mix(paperTone * 0.972, paperTone * 0.89, isDark),
    edgeVignette * mix(0.42, 0.28, isManga)
  );
}

fn computeStandbySheet(
  uv: vec2f,
  aspect: f32,
  aspectVec: vec2f,
  time: f32,
  standbyProg: f32,
  paperBase: vec3f,
  inkCol: vec3f,
  accentCol: vec3f,
  secondaryCol: vec3f,
  isDark: f32,
  isManga: f32,
  toneDist: f32,
  toneFw: f32,
  mangaInnerFrame: f32,
  mangaCropMarks: f32,
) -> vec3f {
  let driftA = vec2f(time * 0.040, -time * 0.028);
  let driftB = vec2f(-time * 0.030, time * 0.042);
  let wCoord = uv * aspectVec * 2.15;
  let warpOffset = vec2f(
    fbm2(wCoord + driftA) - 0.5,
    fbm2(wCoord + driftB + vec2f(4.7, 2.3)) - 0.5
  ) * 0.72;
  let washFieldA = fbm2(wCoord + warpOffset + vec2f(0.0, time * 0.018));
  let washFieldB = fbm2(wCoord * 1.35 - warpOffset * 0.65 + vec2f(8.2, 3.1));

  let standbyCenter = vec2f(0.5 + sin(time * 0.30) * 0.04, 0.45 + cos(time * 0.24) * 0.035);
  let dStandby = length((uv - standbyCenter) * vec2f(aspect * 0.92, 0.86));
  let bloomReach = mix(0.44, 0.64, standbyProg);
  let washMaskA = smoothstep(bloomReach + 0.18, 0.08, dStandby + (washFieldA - 0.5) * 0.38);
  let washMaskB = smoothstep(bloomReach + 0.24, 0.16, dStandby + (washFieldB - 0.5) * 0.44);

  let standbyBreath = 0.86 + 0.14 * sin(time * 1.05);
  var standbySheet = paperBase;
  let washAlphaA = washMaskA * mix(0.095, 0.16, isDark) * standbyBreath;
  let washAlphaB = washMaskB * mix(0.065, 0.115, isDark) * standbyBreath;
  standbySheet = mix(standbySheet, accentCol, washAlphaA * (1.0 - isManga * 0.58));
  standbySheet = mix(standbySheet, secondaryCol, washAlphaB * (1.0 - isManga * 0.68));

  let standbyDiag = uv.x * 0.58 + uv.y * 0.52;
  let standbySweep = fract(time * 0.16) * 1.70 - 0.35;
  let mangaSheenBand = exp(-pow((standbyDiag - standbySweep) * 4.2, 2.0)) * isManga;
  let mangaToneRadius = clamp((0.08 + mangaSheenBand * 0.16) * washMaskA, 0.0, 0.24);
  let standbyToneDot = (1.0 - smoothstep(mangaToneRadius - toneFw, mangaToneRadius + toneFw, toneDist))
    * smoothstep(0.04, 0.10, mangaToneRadius)
    * isManga;
  let mangaSubtleInk = mix(inkCol, accentCol, mix(0.22, 0.30, isDark));
  standbySheet = mix(standbySheet, mangaSubtleInk, standbyToneDot * mix(0.08, 0.13, isDark));
  standbySheet = mix(standbySheet, inkCol, mangaInnerFrame * mix(0.13, 0.20, isDark));
  standbySheet = mix(standbySheet, inkCol, mangaCropMarks * mix(0.22, 0.30, isDark));
  return standbySheet;
}

fn sampleOpticalFocus(tex: texture_2d<f32>, uv: vec2f, radiusUv: vec2f) -> vec3f {
  let c0 = textureSampleLevel(tex, previewSampler, clampUv(uv), 0.0).rgb;
  if (radiusUv.x <= 0.00008 && radiusUv.y <= 0.00008) {
    return c0;
  }
  let r1 = radiusUv * 0.55;
  let r2 = radiusUv;
  var acc = c0 * 0.24;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( r1.x,  0.0)), 0.0).rgb * 0.11;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f(-r1.x,  0.0)), 0.0).rgb * 0.11;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( 0.0,  r1.y)), 0.0).rgb * 0.11;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( 0.0, -r1.y)), 0.0).rgb * 0.11;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( r2.x * 0.7071,  r2.y * 0.7071)), 0.0).rgb * 0.08;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f(-r2.x * 0.7071,  r2.y * 0.7071)), 0.0).rgb * 0.08;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( r2.x * 0.7071, -r2.y * 0.7071)), 0.0).rgb * 0.08;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f(-r2.x * 0.7071, -r2.y * 0.7071)), 0.0).rgb * 0.08;
  return acc;
}

fn sectorVariance(a: vec3f, b: vec3f, c: vec3f, d: vec3f, mean: vec3f) -> f32 {
  let da = a - mean;
  let db = b - mean;
  let dc = c - mean;
  let dd = d - mean;
  return (dot(da, da) + dot(db, db) + dot(dc, dc) + dot(dd, dd)) * 0.25;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4f {
  let t = smoothstep(0.0, 1.0, clamp(u.p0.x, 0.0, 1.0));
  let p = clamp(u.p0.y, 0.0, 1.0);
  let time = u.p0.z;
  let aspect = max(u.p0.w, 0.25);
  let stepPulse = clamp(u.p1.x, 0.0, 1.0);
  let decodeMix = clamp(u.p1.y, 0.0, 1.0);
  let isDark = step(0.5, u.p1.z);
  let themeStyle = u.p1.w;
  let isManga = 1.0 - step(0.5, abs(themeStyle - 1.0));
  let isTerraria = step(1.5, themeStyle);
  let texel = vec2f(u.p2.x, u.p2.y);
  let decodeTime = u.p2.z;
  let reveal = smoothstep(0.0, 1.0, clamp(u.p2.w, 0.0, 1.0));
  let focalCenter = vec2f(u.p3.x, u.p3.y);
  let brushPos = vec2f(u.p3.z, u.p3.w);
  let standbyProg = clamp(u.ink.w, 0.0, 1.0);

  let aspectVec = vec2f(aspect, 1.0);
  let paperCol = u.paper.rgb;
  let inkCol = u.ink.rgb;
  let accentCol = u.accent.rgb;
  let secondaryCol = u.secondary.rgb;
  let handoverActive = step(0.5, u.accent.w);
  let handoverFromStandby = step(0.5, u.secondary.w);
  let handoverMix = clamp(u.tone.w, 0.0, 1.0);
  let handoverFade = handoverActive * smoothstep(0.0, 0.46, handoverMix);
  let earlyToneWeight = (1.0 - smoothstep(0.42, 0.78, p)) * (1.0 - decodeMix) * (1.0 - handoverFade);
  let toneGain = mix(vec3f(1.0), u.tone.rgb, earlyToneWeight);

  // Top-level screen-space derivatives (strictly uniform control flow for Dawn/Tint).
  let pHatch = in.uv * aspectVec * 112.0;
  let hHCoord = pHatch.y;
  let hVCoord = pHatch.x;
  let hD1Coord = pHatch.x * 0.7071 + pHatch.y * 0.7071;
  let hD2Coord = pHatch.x * 0.7071 - pHatch.y * 0.7071;
  let hHFw = max(fwidth(hHCoord), 0.002);
  let hVFw = max(fwidth(hVCoord), 0.002);
  let hD1Fw = max(fwidth(hD1Coord), 0.002);
  let hD2Fw = max(fwidth(hD2Coord), 0.002);
  let hHoriz = 1.0 - smoothstep(hHFw * 0.35, hHFw * 1.3, abs(fract(hHCoord - 0.5) - 0.5));
  let hVert = 1.0 - smoothstep(hVFw * 0.35, hVFw * 1.3, abs(fract(hVCoord - 0.5) - 0.5));
  let hDiag1 = 1.0 - smoothstep(hD1Fw * 0.35, hD1Fw * 1.3, abs(fract(hD1Coord - 0.5) - 0.5));
  let hDiag2 = 1.0 - smoothstep(hD2Fw * 0.35, hD2Fw * 1.3, abs(fract(hD2Coord - 0.5) - 0.5));

  // Rotated 45-degree authentic manga halftone screentone cell coordinates (top-level fwidth).
  let toneScale = mix(68.0, 56.0, isTerraria);
  let toneRot = vec2f(
    in.uv.x * aspect * 0.7071 - in.uv.y * 0.7071,
    in.uv.x * aspect * 0.7071 + in.uv.y * 0.7071
  ) * toneScale;
  let toneCell = fract(toneRot) - 0.5;
  let toneDist = length(toneCell);
  let toneFw = max(fwidth(toneDist), 0.012);

  // Subtle manga manuscript inner bleed margin & crisp corner crop marks (トンボ, top-level fwidth).
  let marginX = min(in.uv.x, 1.0 - in.uv.x) * aspect;
  let marginY = min(in.uv.y, 1.0 - in.uv.y);
  let marginDist = min(marginX, marginY);
  let marginFw = max(fwidth(marginDist), 0.0008);
  let mangaInnerFrame = (1.0 - smoothstep(marginFw * 0.4, marginFw * 1.5, abs(marginDist - 0.036))) * isManga;
  let cropLen = 0.022;
  let cropOff = 0.018;
  let cropArmH = (1.0 - smoothstep(marginFw * 0.4, marginFw * 1.5, abs(marginY - cropOff)))
    * smoothstep(cropOff - 0.002, cropOff, marginX)
    * (1.0 - smoothstep(cropOff + cropLen - 0.002, cropOff + cropLen, marginX));
  let cropArmV = (1.0 - smoothstep(marginFw * 0.4, marginFw * 1.5, abs(marginX - cropOff)))
    * smoothstep(cropOff - 0.002, cropOff, marginY)
    * (1.0 - smoothstep(cropOff + cropLen - 0.002, cropOff + cropLen, marginY));
  let mangaCropMarks = max(cropArmH, cropArmV) * isManga;

  // ── Act 0 (Standby Paper): Early-exit before any sampling/texture work ──
  if (reveal <= 0.0001 && handoverActive < 0.5) {
    let paperBase0 = computePaperBase(in.uv, aspectVec, paperCol, isDark, isManga);
    let standby0 = computeStandbySheet(
      in.uv, aspect, aspectVec, time, standbyProg,
      paperBase0, inkCol, accentCol, secondaryCol,
      isDark, isManga, toneDist, toneFw, mangaInnerFrame, mangaCropMarks
    );
    return vec4f(clamp(standby0, vec3f(0.0), vec3f(1.0)), 1.0);
  }

  // Area-balanced organic contour wavefront coordinates (reused by sampling & optical focus handover).
  let halfSpan = max(focalCenter, vec2f(1.0) - focalCenter);
  let rel = (in.uv - focalCenter) / max(halfSpan, vec2f(0.35));
  let dEllip = length(rel);
  let dBox = max(abs(rel.x), abs(rel.y));
  let rBalanced = mix(dEllip * 0.80, dBox, 0.45);
  let flowNoise = fbm2(in.uv * aspectVec * 3.8 + vec2f(time * 0.035, -time * 0.055));

  // ── Act 4 Fast Path: Optical Rack-Focus Handover once bridge finishes or from standby ──
  var focusedTarget = vec3f(0.0);
  var bridgeT = 0.0;
  if (handoverActive > 0.5) {
    let h = clamp(handoverMix, 0.0, 1.0);
    let maxBlurUv = vec2f(0.0145 / aspect, 0.0145);
    let focusField = clamp(rBalanced * 0.64 + (flowNoise - 0.5) * 0.08, 0.0, 1.0);
    let localFocus = smoothstep(0.14 + focusField * 0.34, 0.72 + focusField * 0.26, h);
    var focusEase = localFocus * localFocus * (3.0 - 2.0 * localFocus);
    focusEase = mix(focusEase, 1.0, smoothstep(0.92, 0.996, h));
    let blurScale = pow(max(0.0, 1.0 - focusEase), 1.55);
    focusedTarget = sampleOpticalFocus(currTex, in.uv, maxBlurUv * blurScale);
    bridgeT = smoothstep(0.0, 0.46, h);
    if (bridgeT >= 0.999) {
      return vec4f(clamp(focusedTarget, vec3f(0.0), vec3f(1.0)), 1.0);
    }
    if (handoverFromStandby > 0.5) {
      let paperBaseH = computePaperBase(in.uv, aspectVec, paperCol, isDark, isManga);
      let standbyH = computeStandbySheet(
        in.uv, aspect, aspectVec, time, standbyProg,
        paperBaseH, inkCol, accentCol, secondaryCol,
        isDark, isManga, toneDist, toneFw, mangaInnerFrame, mangaCropMarks
      );
      return vec4f(clamp(mix(standbyH, focusedTarget, bridgeT), vec3f(0.0), vec3f(1.0)), 1.0);
    }
  }

  let sampleT = select(t, 0.0, handoverActive > 0.5);
  let centerUv = clampUv(in.uv);

  // ── Act 3 Fast Path: Steady VAE Decode (all sketch/Kuwahara/DoG weights are strictly 0) ──
  if (decodeMix >= 0.999 && p >= 0.99 && sampleT >= 0.999 && reveal >= 0.9999 && handoverActive < 0.5) {
    let baseRgb = textureSampleLevel(currTex, previewSampler, centerUv, 0.0).rgb;
    let sCurve = baseRgb * baseRgb * (3.0 - 2.0 * baseRgb);
    let polishedBase = mix(baseRgb, sCurve, 0.10);
    let polishedLuma = luma(polishedBase);
    var artworkColor = clamp(mix(vec3f(polishedLuma), polishedBase, 1.05), vec3f(0.0), vec3f(1.0));
    let diag = in.uv.x * 0.62 + in.uv.y * 0.54;
    let cycle = fract(decodeTime * 0.31);
    let sweep = mix(-0.32, 1.48, smoothstep(0.0, 0.82, cycle));
    let cycleEnv = smoothstep(0.0, 0.10, cycle) * (1.0 - smoothstep(0.76, 0.92, cycle));
    let sheen = exp(-pow((diag - sweep) * 7.2, 2.0)) * cycleEnv;
    let warmBreath = (0.5 + 0.5 * sin(decodeTime * 1.9)) * (0.025 + 0.035 * polishedLuma);
    let glazeTone = mix(vec3f(1.0, 0.985, 0.955), mix(accentCol, secondaryCol, 0.55), mix(0.20, 0.38, isDark));
    artworkColor = mix(artworkColor, glazeTone, clamp(sheen * mix(0.18, 0.22, isDark) + warmBreath, 0.0, 0.26));
    return vec4f(clamp(artworkColor, vec3f(0.0), vec3f(1.0)), 1.0);
  }

  // ── Act 1 & 2 (Sampling): Pre-despeckled 3x3 Neighborhood for Optical Flow, Structure Tensor & Soft-Kuwahara ──
  // prevTex and currTex are already despeckled once at upload time on source resolution.
  let prevRgb = textureSampleLevel(prevTex, previewSampler, centerUv, 0.0).rgb;
  let currRgb = select(
    textureSampleLevel(currTex, previewSampler, centerUv, 0.0).rgb,
    prevRgb,
    handoverActive > 0.5 && stepPulse <= 0.001
  );
  let eStep = texel * mix(1.20, 0.88, p);
  let tl = sampleMorphFast(in.uv + vec2f(-eStep.x, -eStep.y), sampleT);
  let tc = sampleMorphFast(in.uv + vec2f(0.0, -eStep.y), sampleT);
  let tr = sampleMorphFast(in.uv + vec2f( eStep.x, -eStep.y), sampleT);
  let ml = sampleMorphFast(in.uv + vec2f(-eStep.x, 0.0), sampleT);
  let mr = sampleMorphFast(in.uv + vec2f( eStep.x, 0.0), sampleT);
  let bl = sampleMorphFast(in.uv + vec2f(-eStep.x,  eStep.y), sampleT);
  let bc = sampleMorphFast(in.uv + vec2f(0.0,  eStep.y), sampleT);
  let br = sampleMorphFast(in.uv + vec2f( eStep.x,  eStep.y), sampleT);

  let gxL = -luma(tl) - 2.0 * luma(ml) - luma(bl) + luma(tr) + 2.0 * luma(mr) + luma(br);
  let gyL = -luma(tl) - 2.0 * luma(tc) - luma(tr) + luma(bl) + 2.0 * luma(bc) + luma(br);
  let lumaGrad = length(vec2f(gxL, gyL));
  let chromaGrad = length(mr - ml) + length(bc - tc);
  let sobelRaw = max(lumaGrad * 1.18, chromaGrad * 0.52);

  // Invisible Craft #1: Regularized Lucas-Kanade optical-flow warp for smooth step transitions.
  var baseRgb = mix(prevRgb, currRgb, sampleT);
  if (sampleT > 0.005 && sampleT < 0.995) {
    let dt = luma(currRgb) - luma(prevRgb);
    let flowDenom = gxL * gxL + gyL * gyL + 0.055;
    let flowTex = clamp(-vec2f(gxL, gyL) * (dt / flowDenom), vec2f(-1.5), vec2f(1.5));
    let flowUv = flowTex * texel;
    let warpedPrev = textureSampleLevel(prevTex, previewSampler, clampUv(centerUv - flowUv * sampleT * 0.62), 0.0).rgb;
    let warpedCurr = textureSampleLevel(currTex, previewSampler, clampUv(centerUv + flowUv * (1.0 - sampleT) * 0.62), 0.0).rgb;
    baseRgb = mix(warpedPrev, warpedCurr, sampleT);
  }

  // Gentle early softening converging smoothly to native sharpness right through the final steps.
  let softAmt = mix(0.38, 0.0, smoothstep(0.05, 0.92, p)) * (1.0 - handoverFade);
  let crossMean = (ml + mr + tc + bc) * 0.25;
  baseRgb = mix(baseRgb, crossMean, softAmt * 0.42);
  baseRgb = clamp(baseRgb * toneGain, vec3f(0.0), vec3f(1.0));
  let baseLuma = luma(baseRgb);

  // Invisible Craft #2: 2x2 Structure Tensor for tangent-aligned strokes & coherent lineart.
  let ixC = luma(mr) - luma(ml);
  let iyC = luma(bc) - luma(tc);
  let jxx = gxL * gxL * 0.25 + ixC * ixC * 0.5;
  let jyy = gyL * gyL * 0.25 + iyC * iyC * 0.5;
  let jxy = gxL * gyL * 0.25 + ixC * iyC * 0.5;
  let jTrace = jxx + jyy;
  let jDisc = sqrt(max(0.0, (jxx - jyy) * (jxx - jyy) + 4.0 * jxy * jxy));
  let lam1 = 0.5 * (jTrace + jDisc);
  let lam2 = 0.5 * (jTrace - jDisc);
  let coherence = clamp((lam1 - lam2) / (lam1 + lam2 + 0.008), 0.0, 1.0);

  let evA = vec2f(lam1 - jyy, jxy);
  let evB = vec2f(jxy, lam1 - jxx);
  let evRaw = select(evB, evA, dot(evA, evA) >= dot(evB, evB));
  let evLen = length(evRaw);
  let gradNormal = select(vec2f(0.7071, 0.7071), evRaw / max(evLen, 0.0001), evLen > 0.0005);
  let tangent = vec2f(-gradNormal.y, gradNormal.x);

  let wH = tangent.y * tangent.y * (1.0 - abs(tangent.x * tangent.y));
  let wV = tangent.x * tangent.x * (1.0 - abs(tangent.x * tangent.y));
  let wD1 = max(0.0, tangent.x * tangent.y) * 2.0;
  let wD2 = max(0.0, -tangent.x * tangent.y) * 2.0;
  let wSum = wH + wV + wD1 + wD2 + 0.0001;
  let tangentHatch = (hHoriz * wH + hVert * wV + hDiag1 * wD1 + hDiag2 * wD2) / wSum;
  let crossHatch = (hHoriz * wV + hVert * wH + hDiag1 * wD2 + hDiag2 * wD1) / wSum;

  // DoG dark-ridge + coherence-weighted Sobel genga / G-pen lineart.
  let wStep = texel * 2.35;
  let wMean = (
    baseLuma
    + luma(sampleMorphFast(in.uv + vec2f( wStep.x, 0.0), sampleT))
    + luma(sampleMorphFast(in.uv + vec2f(-wStep.x, 0.0), sampleT))
    + luma(sampleMorphFast(in.uv + vec2f(0.0,  wStep.y), sampleT))
    + luma(sampleMorphFast(in.uv + vec2f(0.0, -wStep.y), sampleT))
  ) * 0.2;
  let dogRidge = max(0.0, wMean - baseLuma);

  let strokeConf = 0.74 + 0.26 * coherence;
  let dogStroke = smoothstep(0.020, 0.128, dogRidge);
  let sobelStroke = smoothstep(0.082, 0.34, sobelRaw) * strokeConf;
  let gengaLine = max(dogStroke * 0.94, sobelStroke * 0.90);
  let fineInkLine = max(smoothstep(0.030, 0.148, dogRidge) * 0.92, smoothstep(0.112, 0.39, sobelRaw) * 0.82 * strokeConf);

  // Invisible Craft #3: Register-reused 4-sector Soft-Kuwahara gouache/watercolor painterly bridge.
  let m0 = (baseRgb + tl + tc + ml) * 0.25;
  let m1 = (baseRgb + tr + tc + mr) * 0.25;
  let m2 = (baseRgb + bl + bc + ml) * 0.25;
  let m3 = (baseRgb + br + bc + mr) * 0.25;
  let v0 = sectorVariance(baseRgb, tl, tc, ml, m0);
  let v1 = sectorVariance(baseRgb, tr, tc, mr, m1);
  let v2 = sectorVariance(baseRgb, bl, bc, ml, m2);
  let v3 = sectorVariance(baseRgb, br, bc, mr, m3);
  let kw0 = exp(-v0 * 58.0);
  let kw1 = exp(-v1 * 58.0);
  let kw2 = exp(-v2 * 58.0);
  let kw3 = exp(-v3 * 58.0);
  let kuwaharaRgb = (m0 * kw0 + m1 * kw1 + m2 * kw2 + m3 * kw3) / max(kw0 + kw1 + kw2 + kw3, 0.0001);

  let waveField = rBalanced + (baseLuma - 0.5) * 0.10 + (flowNoise - 0.5) * 0.13;

  // Slightly back-loaded curve keeps late sampling steps (including MOSS post-Spectrum tail) visibly painting to the end.
  let waveT = clamp((p - 0.03) / 0.97, 0.0, 1.0);
  let waveEase = pow(waveT, 1.08);
  let waveFront = mix(-0.10, 1.14, waveEase);
  let sd = waveField - waveFront;

  var paintedMask = 1.0 - smoothstep(-0.075, 0.075, sd);
  paintedMask = mix(paintedMask, 1.0, max(smoothstep(0.985, 1.0, p), decodeMix));
  let watercolorLead = 1.0 - smoothstep(-0.02, 0.22, sd);

  let paperBase = computePaperBase(in.uv, aspectVec, paperCol, isDark, isManga);

  // Theme-faithful hand-drawn sketch layer (Atelier pencil / Manga G-pen + screentone / Terraria sepia ink).
  let softWashTint = mix(vec3f(baseLuma), baseRgb, mix(0.46, 0.28, isManga));
  var sketchRgb = mix(paperBase, softWashTint, mix(0.11, 0.34, watercolorLead));
  let midShadow = smoothstep(0.54, 0.20, baseLuma);
  let deepShadow = smoothstep(0.30, 0.08, baseLuma);

  // Atelier & Terraria: tangent-aligned pencil hatching in shadows.
  let pencilHatch = tangentHatch * midShadow * (0.10 + 0.05 * coherence) + crossHatch * deepShadow * 0.085;
  let pencilInk = mix(inkCol, accentCol, mix(0.28, 0.18, isTerraria));

  // Manga: authentic halftone screentone dots in midtones & shadows + crisp sumi G-pen lineart.
  let toneRadius = clamp(midShadow * 0.34 + deepShadow * 0.16, 0.0, 0.46);
  let mangaTone = (1.0 - smoothstep(toneRadius - toneFw, toneRadius + toneFw, toneDist)) * smoothstep(0.06, 0.14, toneRadius);
  let mangaToneInk = mix(inkCol, accentCol, mix(0.26, 0.34, isDark));

  sketchRgb = mix(sketchRgb, pencilInk, pencilHatch * (1.0 - isManga));
  sketchRgb = mix(sketchRgb, mangaToneInk, mangaTone * isManga * mix(0.26, 0.34, isDark));
  sketchRgb = mix(sketchRgb, inkCol, mangaInnerFrame * (1.0 - smoothstep(0.20, 0.85, p)) * mix(0.14, 0.20, isDark));

  let sketchLineCol = mix(mix(inkCol, accentCol, mix(0.32, 0.10, isManga)), inkCol, smoothstep(0.18, 0.72, p));
  sketchRgb = mix(sketchRgb, sketchLineCol, clamp(gengaLine * mix(0.84, 0.76, isDark), 0.0, 0.88));

  // Painterly gouache/watercolor -> crisp native detail (finishes early enough that late steps already read clearly).
  let kuwaharaBlend = (1.0 - smoothstep(0.22, 0.86, p)) * 0.52 * (1.0 - decodeMix);
  let bridgedRgb = mix(baseRgb, kuwaharaRgb, kuwaharaBlend);
  let sCurve = bridgedRgb * bridgedRgb * (3.0 - 2.0 * bridgedRgb);
  let polishedBase = mix(bridgedRgb, sCurve, 0.10 * (1.0 - handoverFade));
  let polishedLuma = luma(polishedBase);
  let vibrantBase = clamp(mix(vec3f(polishedLuma), polishedBase, mix(1.05, 1.0, handoverFade)), vec3f(0.0), vec3f(1.0));
  let settleInkFade = (1.0 - smoothstep(0.40, 0.90, p)) * smoothstep(-0.28, -0.01, sd) * (1.0 - decodeMix);
  var paintedRgb = mix(vibrantBase, inkCol, clamp(fineInkLine * settleInkFade * mix(0.22, 0.28, isManga), 0.0, 0.30));

  // Composite hand-drawn sketch -> vibrant painted illustration across the organic wavefront.
  var artworkColor = mix(sketchRgb, paintedRgb, paintedMask);

  // Delicate wet-watercolor pigment rim along the advancing edge (no sci-fi cyan laser!).
  let waveActive = smoothstep(0.02, 0.10, p) * (1.0 - smoothstep(0.98, 1.0, p)) * (1.0 - decodeMix);
  let wetRim = exp(-abs(sd) * 42.0) * waveActive;
  let wetWash = exp(-abs(sd) * 14.0) * waveActive;
  let localPigment = clamp(mix(vibrantBase, accentCol, 0.26), vec3f(0.0), vec3f(1.0));
  let wetEdgeTone = mix(localPigment * mix(0.84, 1.12, isDark), secondaryCol, 0.18);
  artworkColor = mix(artworkColor, wetEdgeTone, clamp(wetRim * 0.34, 0.0, 0.38));
  artworkColor = artworkColor + mix(accentCol, secondaryCol, 0.45) * wetWash * mix(0.025, 0.065, isDark);

  // Subtle living brush-wash shimmer on newly refined regions each sampling step + soft ambient brush warmth.
  let stepDelta = length(currRgb - prevRgb);
  let activeBrush = smoothstep(0.04, 0.20, stepDelta)
    * stepPulse
    * (1.0 - decodeMix)
    * (0.35 + 0.65 * fineInkLine);
  let dBrush = length((in.uv - brushPos) * aspectVec);
  let brushAura = exp(-dBrush * 5.2) * (0.30 + 0.70 * stepPulse) * (1.0 - decodeMix) * (1.0 - smoothstep(0.95, 1.0, p));
  let brushTone = mix(vibrantBase, mix(accentCol, secondaryCol, 0.42), 0.48);
  artworkColor = mix(artworkColor, brushTone, clamp(activeBrush * mix(0.22, 0.30, isDark), 0.0, 0.34));
  artworkColor = artworkColor + mix(paperCol, secondaryCol, 0.55) * (brushAura * mix(0.035, 0.065, isDark));

  // Continuous living studio sunlight breath while actively finishing late steps (so slow steps never look frozen).
  let lateSampling = smoothstep(0.58, 0.92, p) * (1.0 - decodeMix);
  if (lateSampling > 0.005) {
    let liveDiag = in.uv.x * 0.58 + in.uv.y * 0.54;
    let liveSweep = fract(time * 0.22) * 1.65 - 0.30;
    let liveGlint = exp(-pow((liveDiag - liveSweep) * 6.5, 2.0)) * lateSampling * (0.35 + 0.65 * polishedLuma);
    let liveTone = mix(vec3f(1.0, 0.985, 0.96), mix(accentCol, secondaryCol, 0.5), mix(0.18, 0.36, isDark));
    artworkColor = mix(artworkColor, liveTone, clamp(liveGlint * mix(0.11, 0.14, isDark), 0.0, 0.16));
  }

  // ── Act 3 (VAE Decode & Final Polish): Continuous Meditative Sunlit Studio Glaze (Never Freezes!) ──
  let activeDecode = decodeMix * (1.0 - handoverActive * smoothstep(0.0, 0.55, handoverMix));
  if (activeDecode > 0.005) {
    let diag = in.uv.x * 0.62 + in.uv.y * 0.54;
    let cycle = fract(decodeTime * 0.31);
    let sweep = mix(-0.32, 1.48, smoothstep(0.0, 0.82, cycle));
    let cycleEnv = smoothstep(0.0, 0.10, cycle) * (1.0 - smoothstep(0.76, 0.92, cycle));
    let sheen = exp(-pow((diag - sweep) * 7.2, 2.0)) * cycleEnv * activeDecode;
    let warmBreath = (0.5 + 0.5 * sin(decodeTime * 1.9)) * activeDecode * (0.025 + 0.035 * polishedLuma);
    let glazeTone = mix(vec3f(1.0, 0.985, 0.955), mix(accentCol, secondaryCol, 0.55), mix(0.20, 0.38, isDark));
    artworkColor = mix(artworkColor, glazeTone, clamp(sheen * mix(0.18, 0.22, isDark) + warmBreath, 0.0, 0.26));
  }

  // ── Act 4 (First half of Optical Rack-Focus Handover from previous preview) ──
  if (handoverActive > 0.5) {
    artworkColor = mix(artworkColor, focusedTarget, bridgeT);
    return vec4f(clamp(artworkColor, vec3f(0.0), vec3f(1.0)), 1.0);
  }

  // Seamless handoff from standby paper into live artwork (skip standby FBM once revealed).
  if (reveal < 0.9999) {
    let standbySheet = computeStandbySheet(
      in.uv, aspect, aspectVec, time, standbyProg,
      paperBase, inkCol, accentCol, secondaryCol,
      isDark, isManga, toneDist, toneFw, mangaInnerFrame, mangaCropMarks
    );
    artworkColor = mix(standbySheet, artworkColor, reveal);
  }
  return vec4f(clamp(artworkColor, vec3f(0.0), vec3f(1.0)), 1.0);
}
`
