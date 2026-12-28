// WebGL rendering engine shared by the control-room preview and the output window.
// Pipeline: layers -> render targets -> one composite pass (blend modes, transforms)
// -> FX pass with feedback (ping-pong) -> grade/master pass to the canvas.
import * as THREE from 'three'
import { SHADER_GENS, SHADER_HEADER } from './gen/shaders'
import { SCENE_GENS, type Scene3D } from './gen/scenes'
import { LAYER_COUNT, type Frame, type LayerFrame } from './types'
import { parseIsf, isfValue, type IsfInfo } from './isf'

// Shaders output display values directly; keep three.js from converting colours.
THREE.ColorManagement.enabled = false

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`

const BLEND_GLSL = /* glsl */ `
vec3 blendMode(vec3 b, vec3 c, float m) {
  if (m < 0.5) return c;
  if (m < 1.5) return b + c;
  if (m < 2.5) return 1.0 - (1.0 - b) * (1.0 - c);
  if (m < 3.5) return b * c;
  if (m < 4.5) return abs(b - c);
  if (m < 5.5) return mix(2.0 * b * c, 1.0 - 2.0 * (1.0 - b) * (1.0 - c), step(0.5, b));
  if (m < 6.5) return max(b, c);
  return min(b, c);
}
`

function compositeFrag(n: number) {
  let decl = ''
  let body = ''
  for (let i = 0; i < n; i++) {
    decl += `uniform sampler2D uL${i}; uniform vec4 uT${i}; uniform vec4 uM${i}; uniform vec4 uF${i}; uniform vec4 uG${i}; uniform vec4 uC${i}; uniform vec4 uK${i}; uniform vec4 uR${i};\n`
    // uT: scale, rot, x, y ; uM: opacity, blend, mirror, invert
    body += `
  if (uM${i}.x > 0.001) {
    vec2 uv = vUv - 0.5;
    uv.x *= uAspect;
    uv -= uT${i}.zw;
    float vis${i} = 1.0;
    if (abs(uR${i}.x) + abs(uR${i}.y) > 0.0005) uv = tilt(uv, uR${i}.x, uR${i}.y, uR${i}.z, vis${i});
    uv = rot2(-uT${i}.y) * uv;
    uv /= max(uT${i}.x, 0.01);
    uv.x /= uAspect;
    uv += 0.5;
    float mir = uM${i}.z;
    if (mir > 3.5) {
      float fm = mir - 3.0;
      if (mod(fm, 2.0) > 0.5) uv.x = 1.0 - uv.x;
      if (fm > 1.5) uv.y = 1.0 - uv.y;
    } else {
      if (mod(mir, 2.0) > 0.5) uv.x = uv.x > 0.5 ? 1.0 - uv.x : uv.x;
      if (mir > 1.5) uv.y = uv.y > 0.5 ? 1.0 - uv.y : uv.y;
    }
    float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0) * vis${i};
    if (uF${i}.x > 0.001) { vec2 g = vec2(mix(240.0, 8.0, uF${i}.x) * uAspect, mix(240.0, 8.0, uF${i}.x)); uv = (floor(uv * g) + 0.5) / g; }
    vec2 ro = vec2(uF${i}.y * 0.025, 0.0);
    vec3 c;
    if (uG${i}.z > 0.001) {
      // soft blur: two rings of 8 taps around the centre
      vec2 r = vec2(uG${i}.z * 0.012 / uAspect, uG${i}.z * 0.012);
      c = texture2D(uL${i}, uv).rgb;
      for (int k = 0; k < 8; k++) {
        float ang = float(k) * 0.7853982;
        vec2 d = vec2(cos(ang), sin(ang)) * r;
        c += texture2D(uL${i}, uv + d + ro).rgb + texture2D(uL${i}, uv + 2.2 * d - ro).rgb;
      }
      c /= 17.0;
    } else c = vec3(texture2D(uL${i}, uv + ro).r, texture2D(uL${i}, uv).g, texture2D(uL${i}, uv - ro).b);
    c *= inside;
    float a = uM${i}.x;
    if (uG${i}.w > 0.001) {
      // chroma key on the source colour: distance in the chroma plane, plus a little luma
      vec3 kk = uK${i}.rgb;
      vec2 cc = vec2(dot(c, vec3(-0.169, -0.331, 0.5)), dot(c, vec3(0.5, -0.419, -0.081)));
      vec2 ck = vec2(dot(kk, vec3(-0.169, -0.331, 0.5)), dot(kk, vec3(0.5, -0.419, -0.081)));
      float dd = length(cc - ck) + 0.15 * abs(dot(c - kk, vec3(0.299, 0.587, 0.114)));
      float t = uG${i}.w * 0.45;
      a *= smoothstep(t, t + 0.08, dd);
    }
    if (uM${i}.w > 0.5) c = 1.0 - c;
    if (uF${i}.z > 0.001) a *= smoothstep(uF${i}.z - 0.06, uF${i}.z + 0.06, dot(c, vec3(0.299, 0.587, 0.114)));
    float con = uG${i}.y < 0.5 ? uG${i}.y * 2.0 : 1.0 + (uG${i}.y - 0.5) * 4.0;
    c = clamp((c - 0.5) * con + 0.5 + (uG${i}.x - 0.5), 0.0, 1.0) * uC${i}.rgb;
    acc = mix(acc, clamp(blendMode(acc, c, uM${i}.y), 0.0, 1.0), a);
  }`
  }
  return /* glsl */ `
varying vec2 vUv;
uniform float uAspect;
${decl}
${BLEND_GLSL}
mat2 rot2(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
vec3 rotX(vec3 p, float a) { float c = cos(a), s = sin(a); return vec3(p.x, p.y * c - p.z * s, p.y * s + p.z * c); }
vec3 rotY(vec3 p, float a) { float c = cos(a), s = sin(a); return vec3(p.x * c + p.z * s, p.y, -p.x * s + p.z * c); }
// the layer as a plane tilted around X and Y, seen by a camera at distance D: screen point -> plane point
vec2 tilt(vec2 p, float ax, float ay, float D, inout float vis) {
  vec3 o = rotX(rotY(vec3(0.0, 0.0, D), -ay), -ax);
  vec3 d = rotX(rotY(vec3(p, -D), -ay), -ax);
  if (abs(d.z) < 1e-4) { vis = 0.0; return p; }
  float t = -o.z / d.z;
  if (t <= 0.0) { vis = 0.0; return p; }
  return (o + t * d).xy;
}
void main() {
  vec3 acc = vec3(0.0);
  ${body}
  gl_FragColor = vec4(acc, 1.0);
}`
}

const FX_FRAG = /* glsl */ `
varying vec2 vUv;
uniform sampler2D uComp;
uniform sampler2D uPrev;
uniform float uAspect;
uniform float uTime;
uniform float uFeedback, uFbZoom, uFbRot, uKaleido, uRgb, uPixel, uGlitch, uMirror;
#define PI 3.14159265
float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
mat2 rot2(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
void main() {
  vec2 uv = vUv;
  if (mod(uMirror, 2.0) > 0.5) uv.x = uv.x > 0.5 ? 1.0 - uv.x : uv.x;
  if (uMirror > 1.5) uv.y = uv.y > 0.5 ? 1.0 - uv.y : uv.y;
  if (uKaleido > 0.001) {
    vec2 p = (uv - 0.5) * vec2(uAspect, 1.0);
    float seg = 2.0 + floor(uKaleido * 10.0);
    float a = atan(p.y, p.x) + uTime * 0.1;
    float r = length(p);
    float s = 2.0 * PI / seg;
    a = mod(a, s);
    a = abs(a - s * 0.5);
    p = r * vec2(cos(a), sin(a));
    uv = p / vec2(uAspect, 1.0) + 0.5;
    uv = abs(mod(uv + 1.0, 2.0) - 1.0);
  }
  if (uPixel > 0.001) {
    float cells = mix(240.0, 12.0, uPixel);
    vec2 g = vec2(cells * uAspect, cells);
    uv = (floor(uv * g) + 0.5) / g;
  }
  if (uGlitch > 0.001) {
    float row = floor(uv.y * 24.0);
    float tt = floor(uTime * 12.0);
    float h = h21(vec2(row, tt));
    if (h < uGlitch * 0.6) uv.x += (h21(vec2(tt, row)) - 0.5) * uGlitch * 0.4;
  }
  vec2 off = vec2(uRgb * 0.02, 0.0);
  vec3 c;
  c.r = texture2D(uComp, uv + off).r;
  c.g = texture2D(uComp, uv).g;
  c.b = texture2D(uComp, uv - off).b;
  if (uFeedback > 0.001) {
    vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
    p = rot2((uFbRot - 0.5) * 0.2) * p;
    p /= 1.0 + (uFbZoom - 0.5) * 0.1;
    vec2 puv = p / vec2(uAspect, 1.0) + 0.5;
    vec3 prev = texture2D(uPrev, puv).rgb * uFeedback * 0.98;
    c = max(c, prev);
  }
  gl_FragColor = vec4(c, 1.0);
}`

const FINAL_FRAG = /* glsl */ `
varying vec2 vUv;
uniform sampler2D uSrc;
uniform float uHueShift, uBright, uContrast, uSat, uPoster, uInvert, uVignette, uFlash, uMaster;
uniform float uAspect;
vec3 hueRot(vec3 c, float a) {
  const vec3 k = vec3(0.57735);
  float ca = cos(a);
  return c * ca + cross(k, c) * sin(a) + k * dot(k, c) * (1.0 - ca);
}
void main() {
  vec3 c = texture2D(uSrc, vUv).rgb;
  if (uHueShift > 0.001) c = hueRot(c, uHueShift * 6.2831853);
  c = (c - 0.5) * (uContrast * 2.0) + 0.5 + (uBright - 0.5);
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(l), c, uSat * 2.0);
  if (uPoster > 0.001) { float lv = mix(16.0, 2.0, uPoster); c = floor(c * lv + 0.5) / lv; }
  if (uInvert > 0.5) c = 1.0 - c;
  if (uVignette > 0.001) {
    vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
    c *= 1.0 - smoothstep(0.3, 1.0, length(p)) * uVignette;
  }
  c = mix(c, vec3(1.0), uFlash);
  gl_FragColor = vec4(clamp(c, 0.0, 1.0) * uMaster, 1.0);
}`

const COPY_FRAG = /* glsl */ `
varying vec2 vUv;
uniform sampler2D uSrc;
void main() { gl_FragColor = vec4(texture2D(uSrc, vUv).rgb, 1.0); }
`

const MEDIA_FRAG = /* glsl */ `
uniform sampler2D uTex;
uniform float uTexAspect;
uniform float uHasTex;
void main() {
  vec2 p = vUv - 0.5;
  float ar = uRes.x / uRes.y;
  // cover fit
  if (ar > uTexAspect) p.y *= uTexAspect / ar; else p.x *= ar / uTexAspect;
  p /= 1.0 + uP.x * 2.0 + uP.w * uAudio.y * 0.5;
  vec2 uv = p + 0.5;
  vec4 t = texture2D(uTex, uv);
  vec3 c = t.rgb * t.a * uHasTex; // transparent becomes black, which the blend modes and luma key treat as empty
  c = (c - 0.5) * (uP.z * 2.0) + 0.5;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  if (uP.y > 0.001) c *= smoothstep(uP.y - 0.05, uP.y + 0.05, l);
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`

const TEXT_FRAG = /* glsl */ `
uniform sampler2D uTex;
uniform float uTexAspect;
void main() {
  vec2 p = centered();
  float s = 0.3 + uP.x * 1.6;
  s *= 1.0 + uBeat * uP.y * 0.3;
  p.x += uTime * uP.z * 0.5;
  p.y += sin(uTime * 3.0 + p.x * 6.0) * uP.w * 0.08;
  vec2 box = vec2(uTexAspect, 1.0) * s * 0.25;
  vec2 uv = p / (2.0 * box) + 0.5;
  if (uP.z > 0.001) uv.x = fract(uv.x);
  float a = texture2D(uTex, uv).a * step(0.0, uv.y) * step(uv.y, 1.0) * step(0.0, uv.x) * step(uv.x, 1.0);
  gl_FragColor = vec4(pal(uv.x * 0.2) * a, 1.0);
}`

interface MediaItem {
  el: HTMLVideoElement | HTMLImageElement
  tex: THREE.Texture
  aspect: number
  kind: 'video' | 'image'
}

export interface EngineOptions {
  /** Draw layer thumbnails under the program monitor (control room). */
  thumbs?: boolean
  preserve?: boolean
}

export class Engine {
  readonly renderer: THREE.WebGLRenderer
  private cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  private quadScene = new THREE.Scene()
  private quad: THREE.Mesh
  private layerRT: THREE.WebGLRenderTarget[] = []
  private compRT: THREE.WebGLRenderTarget
  private nextRT: THREE.WebGLRenderTarget // off-air group preview (control room)
  private previewRT: THREE.WebGLRenderTarget // selected layer alone (control room)
  /** Layer shown in the PREVIEW pane (control room). */
  previewLayer = 0
  /** Show the PREVIEW and NEXT panes beside PROGRAM (control room). */
  panes = true
  private fbRT: THREE.WebGLRenderTarget[]
  private fbIndex = 0
  private genMats = new Map<string, THREE.ShaderMaterial>()
  private compMat: THREE.ShaderMaterial
  private fxMat: THREE.ShaderMaterial
  private finalMat: THREE.ShaderMaterial
  private copyMat: THREE.ShaderMaterial
  private mediaMat: THREE.ShaderMaterial
  private textMat: THREE.ShaderMaterial
  private fftTex: THREE.DataTexture
  private fftData = new Uint8Array(256 * 2)
  private specTex: THREE.DataTexture
  private stageData = new Uint8Array(64 * 4)
  private stageTex: THREE.DataTexture
  private waveTex: THREE.DataTexture
  private isfCache = new Map<string, { info: IsfInfo; mat: THREE.ShaderMaterial | null }>()
  private black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1)
  private frameIndex = 0
  private scenes: (null | { id: string; s: Scene3D })[] = new Array(LAYER_COUNT).fill(null)
  private media = new Map<string, MediaItem>()
  onMediaMeta: ((id: string) => void) | null = null
  private driven = new Set<string>() // videos already driven this frame (one playhead per file)
  private webcam: MediaItem | null = null
  private webcamPending = false
  private texts: ({ text: string; canvas: HTMLCanvasElement; tex: THREE.CanvasTexture } | null)[] = new Array(LAYER_COUNT).fill(null)
  private w = 1280
  private h = 720
  private cssW = 1280
  private cssH = 720
  private aspect = 16 / 9
  private opts: EngineOptions
  onWebcamError: ((e: Error) => void) | null = null
  private codeMats = new Map<string, THREE.ShaderMaterial>()
  private codeLast: (string | null)[] = new Array(LAYER_COUNT).fill(null)
  /** Last compile error per layer for the live-code generator ('' = ok). */
  readonly codeErrors: string[] = new Array(LAYER_COUNT).fill('')

  constructor(canvas: HTMLCanvasElement, opts: EngineOptions = {}) {
    this.opts = opts
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      preserveDrawingBuffer: !!opts.preserve,
      powerPreference: 'high-performance'
    })
    this.renderer.autoClear = false // we clear explicitly; several viewports share the canvas
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2))
    this.quad.frustumCulled = false
    this.quadScene.add(this.quad)

    this.fftTex = new THREE.DataTexture(this.fftData, 256, 2, THREE.RedFormat, THREE.UnsignedByteType)
    this.fftTex.magFilter = THREE.LinearFilter
    this.fftTex.minFilter = THREE.LinearFilter
    this.fftTex.needsUpdate = true

    this.specTex = new THREE.DataTexture(this.fftData.subarray(0, 256), 256, 1, THREE.RedFormat, THREE.UnsignedByteType)
    this.waveTex = new THREE.DataTexture(this.fftData.subarray(256, 512), 256, 1, THREE.RedFormat, THREE.UnsignedByteType)
    for (const t of [this.specTex, this.waveTex]) { t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearFilter; t.needsUpdate = true }
    this.stageTex = new THREE.DataTexture(this.stageData, 64, 1, THREE.RGBAFormat, THREE.UnsignedByteType)
    this.stageTex.magFilter = THREE.LinearFilter
    this.stageTex.minFilter = THREE.LinearFilter
    this.stageTex.needsUpdate = true
    this.black.needsUpdate = true

    const rtOpts = { depthBuffer: true, stencilBuffer: false, type: THREE.UnsignedByteType }
    for (let i = 0; i < LAYER_COUNT; i++) this.layerRT.push(new THREE.WebGLRenderTarget(this.w, this.h, rtOpts))
    this.compRT = new THREE.WebGLRenderTarget(this.w, this.h, { depthBuffer: false })
    this.nextRT = new THREE.WebGLRenderTarget(this.w, this.h, { depthBuffer: false })
    this.previewRT = new THREE.WebGLRenderTarget(this.w, this.h, { depthBuffer: false })
    this.fbRT = [0, 1].map(() => new THREE.WebGLRenderTarget(this.w, this.h, { depthBuffer: false }))

    const uniforms: Record<string, THREE.IUniform> = { uAspect: { value: 16 / 9 } }
    for (let i = 0; i < LAYER_COUNT; i++) {
      uniforms[`uL${i}`] = { value: this.layerRT[i].texture }
      uniforms[`uT${i}`] = { value: new THREE.Vector4(1, 0, 0, 0) }
      uniforms[`uM${i}`] = { value: new THREE.Vector4(0, 0, 0, 0) }
      uniforms[`uF${i}`] = { value: new THREE.Vector4(0, 0, 0, 0) }
      uniforms[`uG${i}`] = { value: new THREE.Vector4(0.5, 0.5, 0, 0) }
      uniforms[`uC${i}`] = { value: new THREE.Vector4(1, 1, 1, 0) }
      uniforms[`uK${i}`] = { value: new THREE.Vector4(0, 1, 0, 0) }
      uniforms[`uR${i}`] = { value: new THREE.Vector4(0, 0, 2, 0) }
    }
    this.compMat = this.mat(compositeFrag(LAYER_COUNT), uniforms)
    this.fxMat = this.mat(FX_FRAG, {
      uComp: { value: this.compRT.texture }, uPrev: { value: null }, uAspect: { value: 16 / 9 }, uTime: { value: 0 },
      uFeedback: { value: 0 }, uFbZoom: { value: 0.5 }, uFbRot: { value: 0.5 }, uKaleido: { value: 0 }, uRgb: { value: 0 },
      uPixel: { value: 0 }, uGlitch: { value: 0 }, uMirror: { value: 0 }
    })
    this.finalMat = this.mat(FINAL_FRAG, {
      uSrc: { value: null }, uHueShift: { value: 0 }, uBright: { value: 0.5 }, uContrast: { value: 0.5 }, uSat: { value: 0.5 },
      uPoster: { value: 0 }, uInvert: { value: 0 }, uVignette: { value: 0 }, uFlash: { value: 0 }, uMaster: { value: 1 }, uAspect: { value: 16 / 9 }
    })
    this.copyMat = this.mat(COPY_FRAG, { uSrc: { value: null } })
    this.mediaMat = this.genMat(MEDIA_FRAG, { uTex: { value: null }, uTexAspect: { value: 1 }, uHasTex: { value: 0 } })
    this.textMat = this.genMat(TEXT_FRAG, { uTex: { value: null }, uTexAspect: { value: 4 } })
    for (const g of SHADER_GENS) this.genMats.set(g.id, this.genMat(g.body, {}))
  }

  private mat(frag: string, uniforms: Record<string, THREE.IUniform>) {
    return new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false })
  }

  private genMat(body: string, extra: Record<string, THREE.IUniform>) {
    return this.mat(SHADER_HEADER + body, {
      uTime: { value: 0 }, uRes: { value: new THREE.Vector2(1, 1) }, uP: { value: new THREE.Vector4() },
      uHue: { value: 0 }, uSat: { value: 1 }, uAudio: { value: new THREE.Vector4() }, uBeat: { value: 0 },
      uSeed: { value: 0 }, uFFT: { value: this.fftTex }, uStage: { value: this.stageTex },
      uStereo: { value: new THREE.Vector4(0.5, 0, 0, 1) }, uHits: { value: new THREE.Vector4() }, ...extra
    })
  }

  /** Force-compile every shader up front so switching generators live does not stutter. */
  warmup() {
    const all = [...this.genMats.values(), this.mediaMat, this.textMat, this.compMat, this.fxMat, this.finalMat, this.copyMat]
    for (const m of all) {
      this.quad.material = m
      this.renderer.compile(this.quadScene, this.cam)
    }
  }

  /** Set canvas CSS size and internal render resolution (scale = fraction of device pixels). */
  setSize(cssW: number, cssH: number, scale = 1) {
    this.cssW = Math.max(1, cssW)
    this.cssH = Math.max(1, cssH)
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    this.renderer.setPixelRatio(dpr)
    this.renderer.setSize(this.cssW, this.cssH, false)
    const prog = this.programRect()
    this.w = Math.max(16, Math.round(prog.w * dpr * scale))
    this.h = Math.max(16, Math.round(prog.h * dpr * scale))
    this.aspect = prog.w / prog.h
    for (const rt of [...this.layerRT, this.compRT, ...this.fbRT]) rt.setSize(this.w, this.h)
    this.nextRT.setSize(Math.max(16, this.w >> 1), Math.max(16, this.h >> 1))
    this.previewRT.setSize(Math.max(16, this.w >> 1), Math.max(16, this.h >> 1))
  }

  /** Control-room layout: a row of 6 layer thumbnails on top; under it PROGRAM (2/3 of the width)
   *  and, on its right, PREVIEW (selected layer) above NEXT (the off-air side). */
  monitorLayout() {
    const thumbH = this.cssW / LAYER_COUNT / (16 / 9)
    const top = thumbH + 4
    const progW = this.panes ? Math.round(this.cssW * 2 / 3) : this.cssW
    const progH = Math.max(1, this.cssH - top)
    const sideX = progW + 4, sideW = Math.max(1, this.cssW - sideX)
    const paneH = Math.max(1, (progH - 4) / 2)
    return {
      thumbH,
      program: { x: 0, y: top, w: progW, h: progH },
      preview: { x: sideX, y: top, w: sideW, h: paneH },
      next: { x: sideX, y: top + paneH + 4, w: sideW, h: paneH }
    }
  }

  programRect() {
    if (!this.opts.thumbs) return { x: 0, y: 0, w: this.cssW, h: this.cssH }
    return this.monitorLayout().program
  }

  // ---- media ----
  addMedia(id: string, blob: Blob) {
    if (this.media.has(id)) return
    const url = URL.createObjectURL(blob)
    if (blob.type.startsWith('video')) {
      const v = document.createElement('video')
      v.src = url; v.loop = true; v.muted = true; v.playsInline = true; v.crossOrigin = 'anonymous'
      v.play().catch(() => {})
      const tex = new THREE.VideoTexture(v)
      const item: MediaItem = { el: v, tex, aspect: 16 / 9, kind: 'video' }
      v.addEventListener('loadedmetadata', () => { item.aspect = v.videoWidth / v.videoHeight || 16 / 9; this.onMediaMeta?.(id) })
      this.media.set(id, item)
    } else {
      const img = new Image()
      const tex = new THREE.Texture(img)
      const item: MediaItem = { el: img, tex, aspect: 1, kind: 'image' }
      img.onload = () => { item.aspect = img.naturalWidth / img.naturalHeight; tex.needsUpdate = true }
      img.src = url
      this.media.set(id, item)
    }
  }

  removeMedia(id: string) {
    const m = this.media.get(id)
    if (!m) return
    m.tex.dispose()
    if (m.kind === 'video') (m.el as HTMLVideoElement).pause()
    URL.revokeObjectURL(m.el.src)
    this.media.delete(id)
  }

  syncVideo(id: string, time: number) {
    const m = this.media.get(id)
    if (m?.kind === 'video') {
      const v = m.el as HTMLVideoElement
      if (Math.abs(v.currentTime - time) > 0.15) v.currentTime = time
      if (v.paused) v.play().catch(() => {})
    }
  }

  videoDuration(id: string): number {
    const m = this.media.get(id)
    if (m?.kind !== 'video') return 0
    const d = (m.el as HTMLVideoElement).duration
    return isFinite(d) ? d : 0
  }

  /** Follow the playhead the control room computes: play natively when going forward, seek when reversed/paused. */
  private driveVideo(v: HTMLVideoElement, t: number, r: number) {
    if (t < 0 || !(v.readyState >= 1)) return
    if (r >= 0.0625 && r <= 16) {
      if (Math.abs(v.playbackRate - r) > 0.001) v.playbackRate = r
      if (v.paused) v.play().catch(() => {})
      if (!v.seeking && Math.abs(v.currentTime - t) > 0.3 * Math.max(1, r)) v.currentTime = t
    } else {
      if (!v.paused) v.pause()
      if (!v.seeking && Math.abs(v.currentTime - t) > 0.02) v.currentTime = t
    }
  }

  videoTime(id: string): number | null {
    const m = this.media.get(id)
    return m?.kind === 'video' ? (m.el as HTMLVideoElement).currentTime : null
  }

  private ensureWebcam() {
    if (this.webcam || this.webcamPending) return
    this.webcamPending = true
    navigator.mediaDevices?.getUserMedia({ video: { width: 1280, height: 720 }, audio: false }).then((stream) => {
      const v = document.createElement('video')
      v.srcObject = stream; v.muted = true; v.playsInline = true
      v.play().catch(() => {})
      const item: MediaItem = { el: v, tex: new THREE.VideoTexture(v), aspect: 16 / 9, kind: 'video' }
      v.addEventListener('loadedmetadata', () => { item.aspect = v.videoWidth / v.videoHeight || 16 / 9 })
      this.webcam = item
    }).catch((e) => { this.onWebcamError?.(e) }).finally(() => { this.webcamPending = false })
  }

  private textTexture(i: number, text: string) {
    let t = this.texts[i]
    if (t && t.text === text) return t
    if (!t) {
      const canvas = document.createElement('canvas')
      canvas.width = 2048; canvas.height = 256
      t = { text: '', canvas, tex: new THREE.CanvasTexture(canvas) }
      this.texts[i] = t
    }
    const ctx = t.canvas.getContext('2d')!
    ctx.clearRect(0, 0, 2048, 256)
    ctx.fillStyle = '#fff'
    ctx.font = '900 200px "Helvetica Neue", Arial, sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(text || ' ', 1024, 135, 2000)
    t.text = text
    t.tex.needsUpdate = true
    return t
  }

  // ---- rendering ----
  private drawQuad(m: THREE.Material, target: THREE.WebGLRenderTarget | null) {
    this.quad.material = m
    this.renderer.setRenderTarget(target)
    this.renderer.render(this.quadScene, this.cam)
  }

  private setGenUniforms(m: THREE.ShaderMaterial, l: LayerFrame, f: Frame) {
    const u = m.uniforms
    u.uTime.value = l.time
    u.uRes.value.set(this.w, this.h)
    u.uP.value.set(l.p[0], l.p[1], l.p[2], l.p[3])
    u.uHue.value = l.hue
    u.uSat.value = l.sat
    u.uAudio.value.set(f.audio.level, f.audio.bass, f.audio.mid, f.audio.high)
    u.uBeat.value = f.audio.beat
    const a = f.audio
    u.uStereo.value.set(a.pan ?? 0.5, a.width ?? 0, a.bright ?? 0, a.corr ?? 1)
    u.uHits.value.set(a.kick ?? 0, a.snare ?? 0, a.hat ?? 0, 0)
    u.uSeed.value = l.seed
  }

  private renderLayer(i: number, l: LayerFrame, f: Frame) {
    const rt = this.layerRT[i]
    const shader = this.genMats.get(l.gen)
    if (shader) {
      this.setGenUniforms(shader, l, f)
      this.drawQuad(shader, rt)
      return
    }
    const sceneDef = SCENE_GENS.find((s) => s.id === l.gen)
    if (sceneDef) {
      let slot = this.scenes[i]
      if (!slot || slot.id !== l.gen) {
        slot?.s.dispose()
        slot = { id: l.gen, s: sceneDef.create() }
        this.scenes[i] = slot
      }
      slot.s.update(l, f.audio, f.fft, this.aspect, f.stage ?? this.stageData)
      this.renderer.setRenderTarget(rt)
      this.renderer.setClearColor(0x000000, 1)
      this.renderer.clear()
      this.renderer.render(slot.s.scene, slot.s.camera)
      return
    }
    if (l.gen === 'media' || l.gen === 'webcam') {
      let item: MediaItem | null | undefined = null
      if (l.gen === 'webcam') { this.ensureWebcam(); item = this.webcam } else item = this.media.get(l.mediaId)
      if (item?.kind === 'video' && l.gen === 'media' && !this.driven.has(l.mediaId)) {
        this.driven.add(l.mediaId)
        this.driveVideo(item.el as HTMLVideoElement, l.vt, l.vr)
      }
      const m = this.mediaMat
      this.setGenUniforms(m, l, f)
      m.uniforms.uTex.value = item?.tex ?? null
      m.uniforms.uHasTex.value = item ? 1 : 0
      m.uniforms.uTexAspect.value = item?.aspect ?? 1
      this.drawQuad(m, rt)
      return
    }
    if (l.gen === 'isf') {
      const e = this.isfEntry(i, l.code)
      if (e?.mat) { this.setIsfUniforms(e, i, l, f); this.drawQuad(e.mat, rt); return }
    }
    if (l.gen === 'code') {
      const m = this.codeMaterial(i, l.code)
      if (m) { this.setGenUniforms(m, l, f); this.drawQuad(m, rt); return }
    }
    if (l.gen === 'text') {
      const t = this.textTexture(i, l.text)
      const m = this.textMat
      this.setGenUniforms(m, l, f)
      m.uniforms.uTex.value = t.tex
      m.uniforms.uTexAspect.value = 8
      this.drawQuad(m, rt)
      return
    }
    // unknown/empty
    this.renderer.setRenderTarget(rt)
    this.renderer.setClearColor(0x000000, 1)
    this.renderer.clear()
  }

  /** Parse + compile an ISF source once; keep the last good one per layer when a new one fails. */
  private isfLast: (string | null)[] = new Array(LAYER_COUNT).fill(null)
  private isfEntry(i: number, src: string) {
    let e = this.isfCache.get(src)
    if (!e) {
      const info = parseIsf(src)
      let mat: THREE.ShaderMaterial | null = null
      if (!info.error) {
        const err = this.checkRaw('precision highp float;\nvarying vec2 vUv;\n' + info.glsl)
        if (err) info.error = err
        else {
          const uniforms: Record<string, THREE.IUniform> = {
            TIME: { value: 0 }, TIMEDELTA: { value: 1 / 60 }, RENDERSIZE: { value: new THREE.Vector2() }, FRAMEINDEX: { value: 0 },
            PASSINDEX: { value: 0 }, DATE: { value: new THREE.Vector4() }
          }
          for (const inp of info.inputs) {
            const d = inp.DEFAULT
            switch (inp.TYPE) {
              case 'float': uniforms[inp.NAME] = { value: typeof d === 'number' ? d : 0 }; break
              case 'long': uniforms[inp.NAME] = { value: typeof d === 'number' ? d : 0 }; break
              case 'bool': case 'event': uniforms[inp.NAME] = { value: !!d }; break
              case 'color': uniforms[inp.NAME] = { value: new THREE.Vector4(...(Array.isArray(d) ? d : [1, 1, 1, 1])) }; break
              case 'point2D': uniforms[inp.NAME] = { value: new THREE.Vector2(...(Array.isArray(d) ? d : [0, 0])) }; break
              case 'image': uniforms[inp.NAME] = { value: this.black }; break
              case 'audio': uniforms[inp.NAME] = { value: this.waveTex }; break
              case 'audioFFT': uniforms[inp.NAME] = { value: this.specTex }; break
            }
          }
          mat = this.mat('varying vec2 vUv;\n' + info.glsl, uniforms)
        }
      }
      e = { info, mat }
      this.isfCache.set(src, e)
      if (this.isfCache.size > 12) {
        for (const [k, v] of this.isfCache) {
          if (k === src || this.isfLast.includes(k)) continue
          v.mat?.dispose(); this.isfCache.delete(k)
          if (this.isfCache.size <= 12) break
        }
      }
    }
    if (e.mat) { this.isfLast[i] = src; this.isfErrors[i] = ''; return e }
    this.isfErrors[i] = e.info.error
    const last = this.isfLast[i]
    return last ? this.isfCache.get(last) ?? null : null
  }
  readonly isfErrors: string[] = new Array(LAYER_COUNT).fill('')

  private setIsfUniforms(e: { info: IsfInfo; mat: THREE.ShaderMaterial | null }, i: number, l: LayerFrame, f: Frame) {
    const u = e.mat!.uniforms
    u.TIME.value = l.time
    u.RENDERSIZE.value.set(this.w, this.h)
    u.FRAMEINDEX.value = this.frameIndex
    const d = new Date()
    u.DATE.value.set(d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds())
    e.info.mapped.forEach((inp, k) => { u[inp.NAME].value = isfValue(inp, l.p[k]) })
    let ci = 0
    for (const inp of e.info.inputs) {
      if (inp.TYPE === 'color') {
        const c = new THREE.Color().setHSL(((l.hue + ci * 0.25) % 1 + 1) % 1, l.sat, 0.55)
        u[inp.NAME].value.set(c.r, c.g, c.b, 1)
        ci++
      } else if (inp.TYPE === 'image') {
        u[inp.NAME].value = i > 0 ? this.layerRT[i - 1].texture : this.black
      }
    }
  }

  private checkRaw(src: string): string {
    const gl = this.renderer.getContext()
    const sh = gl.createShader(gl.FRAGMENT_SHADER)
    if (!sh) return 'no shader'
    gl.shaderSource(sh, src)
    gl.compileShader(sh)
    const ok = gl.getShaderParameter(sh, gl.COMPILE_STATUS)
    const log = ok ? '' : (gl.getShaderInfoLog(sh) || 'compile error')
    gl.deleteShader(sh)
    return log
  }

  /** Compile-check user GLSL as GLSL ES 1.00; keep the last good material when it fails. */
  private codeMaterial(i: number, code: string): THREE.ShaderMaterial | null {
    let m = this.codeMats.get(code)
    if (!m) {
      const err = this.checkFragment(code)
      if (err) {
        this.codeErrors[i] = err
        const last = this.codeLast[i]
        return last !== null ? this.codeMats.get(last) ?? null : null
      }
      m = this.genMat(code, {})
      this.codeMats.set(code, m)
      // drop materials nobody uses any more
      for (const [k, mat] of this.codeMats) {
        if (k !== code && !this.codeLast.includes(k)) { mat.dispose(); this.codeMats.delete(k) }
      }
    }
    this.codeErrors[i] = ''
    this.codeLast[i] = code
    return m
  }

  private checkFragment(code: string): string {
    const gl = this.renderer.getContext()
    const sh = gl.createShader(gl.FRAGMENT_SHADER)
    if (!sh) return 'no shader'
    const head = 'precision highp float;\nvarying vec2 vUv;\n' + SHADER_HEADER.replace('varying vec2 vUv;', '')
    const offset = head.split('\n').length - 1
    gl.shaderSource(sh, head + code)
    gl.compileShader(sh)
    const ok = gl.getShaderParameter(sh, gl.COMPILE_STATUS)
    const log = ok ? '' : (gl.getShaderInfoLog(sh) || 'compile error')
      .replace(/ERROR: \d+:(\d+):/g, (_, n) => `line ${Number(n) - offset}:`)
    gl.deleteShader(sh)
    return log
  }

  render(f: Frame) {
    const r = this.renderer
    this.driven.clear()
    const prog = this.programRect()
    if (!f.freeze) {
      this.fftData.set(f.fft.subarray(0, 512))
      this.fftTex.needsUpdate = true
      if (f.stage) { this.stageData.set(f.stage.subarray(0, 256)); this.stageTex.needsUpdate = true }
      this.specTex.needsUpdate = true
      this.waveTex.needsUpdate = true
      this.frameIndex++
      // free 3D scenes of layers that changed away
      f.layers.forEach((l, i) => {
        const s = this.scenes[i]
        if (s && s.id !== l.gen) { s.s.dispose(); this.scenes[i] = null }
      })

      const cu = this.compMat.uniforms
      cu.uAspect.value = this.aspect
      f.layers.forEach((l, i) => {
        const active = l.on && l.opacity > 0.001 && l.gen !== ''
        // the control room also renders faded-out layers so their thumbnails stay live
        const cued = this.opts.thumbs && i === this.previewLayer && l.gen !== ''
        if (active || cued || (this.opts.thumbs && l.on && l.alpha > 0.001)) this.renderLayer(i, l, f)
        cu[`uT${i}`].value.set(l.scale, l.rot, l.x, l.y)
        cu[`uM${i}`].value.set(active ? l.opacity : 0, l.blend, l.mirror, l.invert)
        const lf = l.lfx ?? [0, 0, 0, 0]
        cu[`uF${i}`].value.set(lf[0], lf[1], lf[2], lf[3])
        const g = l.img ?? [0.5, 0.5, 0, 0], t = l.tint ?? [1, 1, 1, 0], k = l.ckey ?? [0, 1, 0, 0]
        cu[`uG${i}`].value.set(g[0], g[1], g[2], g[3])
        cu[`uC${i}`].value.set(t[0], t[1], t[2], 0)
        cu[`uK${i}`].value.set(k[0], k[1], k[2], 0)
        const r3 = l.r3 ?? [0, 0, 2, 0]
        cu[`uR${i}`].value.set(r3[0], r3[1], r3[2], 0)
      })
      this.drawQuad(this.compMat, this.compRT)
      if (this.opts.thumbs) {
        // what the audience would see if the crossfader went to the other side (no master FX)
        const off = f.crossfade < 0.5 ? 1 : 0
        f.layers.forEach((l, i) => {
          const a = l.on && l.gen && l.group === off ? l.alpha : 0
          cu[`uM${i}`].value.x = a
        })
        this.drawQuad(this.compMat, this.nextRT)
        // the selected layer alone, at full strength over black, with its own transform and layer FX
        f.layers.forEach((l, i) => {
          const sel = i === this.previewLayer && l.gen !== ''
          cu[`uM${i}`].value.x = sel ? 1 : 0
          if (sel) cu[`uM${i}`].value.y = 0
        })
        this.drawQuad(this.compMat, this.previewRT)
      }

      const fx = f.fx
      const prev = this.fbRT[this.fbIndex]
      const next = this.fbRT[1 - this.fbIndex]
      const u = this.fxMat.uniforms
      u.uPrev.value = prev.texture
      u.uAspect.value = this.aspect
      u.uTime.value = f.t
      u.uFeedback.value = fx.feedback
      u.uFbZoom.value = fx.fbZoom
      u.uFbRot.value = fx.fbRot
      u.uKaleido.value = fx.kaleido
      u.uRgb.value = fx.rgb
      u.uPixel.value = fx.pixel
      u.uGlitch.value = fx.glitch
      u.uMirror.value = fx.mirror
      this.drawQuad(this.fxMat, next)
      this.fbIndex = 1 - this.fbIndex
    }

    const src = this.fbRT[this.fbIndex]
    const fu = this.finalMat.uniforms
    fu.uSrc.value = src.texture
    fu.uHueShift.value = f.fx.hueShift
    fu.uBright.value = f.fx.bright
    fu.uContrast.value = f.fx.contrast
    fu.uSat.value = f.fx.saturation
    fu.uPoster.value = f.fx.posterize
    fu.uInvert.value = f.fx.invert
    fu.uVignette.value = f.fx.vignette
    fu.uFlash.value = f.blackout ? 0 : f.fx.flash
    fu.uMaster.value = f.blackout ? 0 : f.master
    fu.uAspect.value = this.aspect

    r.setRenderTarget(null)
    r.setScissorTest(false)
    r.setClearColor(0x050505, 1)
    r.clear()
    // canvas coordinates: y from bottom
    const H = this.cssH
    r.setViewport(prog.x, H - prog.y - prog.h, prog.w, prog.h)
    this.quad.material = this.finalMat
    r.render(this.quadScene, this.cam)

    if (this.opts.thumbs) {
      const lay = this.monitorLayout()
      const tw = this.cssW / LAYER_COUNT
      const th = lay.thumbH
      this.quad.material = this.copyMat
      for (let i = 0; i < LAYER_COUNT; i++) {
        const l = f.layers[i]
        const show = l && l.gen && ((l.on && l.alpha > 0.001) || i === this.previewLayer)
        if (!show) continue
        r.setViewport(i * tw + 1, H - th, tw - 2, th)
        this.copyMat.uniforms.uSrc.value = this.layerRT[i].texture
        r.render(this.quadScene, this.cam)
      }
      if (this.panes) for (const [rect, rt] of [[lay.preview, this.previewRT], [lay.next, this.nextRT]] as const) {
        r.setViewport(rect.x, H - rect.y - rect.h, rect.w, rect.h)
        this.copyMat.uniforms.uSrc.value = rt.texture
        r.render(this.quadScene, this.cam)
      }
    }
    r.setViewport(0, 0, this.cssW, this.cssH)
  }

  dispose() {
    this.scenes.forEach((s) => s?.s.dispose())
    for (const id of [...this.media.keys()]) this.removeMedia(id)
    this.renderer.dispose()
  }
}
