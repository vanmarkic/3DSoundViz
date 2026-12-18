// Fragment-shader generators. Each one draws a full layer from a handful of uniforms.
// Common uniforms: uTime (layer time, s), uRes (px), uP (4 params 0..1), uHue, uSat,
// uAudio (level, bass, mid, high), uBeat (decaying pulse), uFFT (row 0.25 = spectrum, 0.75 = waveform),
// uStereo (pan 0..1, width, brightness, L/R correlation), uHits (kick, snare, hat pulses, 0),
// uStage: soundstage, 64 log bands × (energy, pan, width) — read with stage(x), x = 0 low … 1 high.

export const SHADER_HEADER = /* glsl */ `
uniform float uTime;
uniform vec2 uRes;
uniform vec4 uP;
uniform float uHue;
uniform float uSat;
uniform vec4 uAudio;
uniform float uBeat;
uniform float uSeed;
uniform sampler2D uFFT;
uniform sampler2D uStage;
uniform vec4 uStereo;
uniform vec4 uHits;
varying vec2 vUv;

#define PI 3.14159265
#define TAU 6.2831853

vec3 hsv(float h, float s, float v) {
  vec3 k = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
  return v * mix(vec3(1.0), k, s);
}
vec3 pal(float t) { return hsv(uHue + t, uSat, 1.0); }
float fft(float x) { return texture2D(uFFT, vec2(clamp(x, 0.0, 1.0), 0.25)).r; }
vec3 stage(float x) { return texture2D(uStage, vec2(clamp(x, 0.0, 1.0), 0.5)).rgb; }
float wave(float x) { return texture2D(uFFT, vec2(clamp(x, 0.0, 1.0), 0.75)).r * 2.0 - 1.0; }
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21) + uSeed); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float hash1(float n) { return fract(sin(n * 12.9898 + uSeed) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + 1.7; a *= 0.5; }
  return v;
}
mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
vec2 centered() { return (vUv - 0.5) * vec2(uRes.x / uRes.y, 1.0); }
`

export interface ShaderGen {
  id: string
  name: string
  params: [string, string, string, string]
  defaults: [number, number, number, number]
  body: string // must define void main()
}

export const SHADER_GENS: ShaderGen[] = [
  {
    id: 'plasma',
    name: 'Plasma',
    params: ['Scale', 'Warp', 'Bands', 'Pulse'],
    defaults: [0.4, 0.4, 0.3, 0.5],
    body: /* glsl */ `
void main() {
  vec2 p = centered() * (2.0 + uP.x * 10.0);
  float t = uTime;
  p += uP.y * 2.0 * vec2(sin(p.y * 1.3 + t), cos(p.x * 1.1 - t * 0.8));
  float v = sin(p.x + t) + sin(p.y * 1.2 - t * 1.1) + sin(length(p) * 1.5 - t * 1.4) + sin((p.x + p.y) * 0.7 + t * 0.6);
  v = v * 0.25 * (1.0 + uP.z * 6.0);
  float b = 0.6 + 0.4 * sin(v * PI) + uP.w * uAudio.y * 0.8;
  gl_FragColor = vec4(pal(v * 0.15) * b, 1.0);
}`
  },
  {
    id: 'tunnel',
    name: 'Tunnel',
    params: ['Depth', 'Twist', 'Stripes', 'Bass push'],
    defaults: [0.5, 0.3, 0.4, 0.6],
    body: /* glsl */ `
void main() {
  vec2 p = centered();
  float r = length(p) + 1e-3;
  float a = atan(p.y, p.x);
  float z = (0.3 + uP.x) / r + uTime * (1.0 + uP.w * uAudio.y * 3.0);
  float tw = a / TAU + uP.y * z * 0.2;
  float stripes = 4.0 + floor(uP.z * 20.0);
  float s = step(0.5, fract(tw * stripes)) ;
  float ring = step(0.5, fract(z * 0.5));
  float v = mix(s, 1.0 - s, ring);
  float fog = clamp(r * 2.5, 0.0, 1.0);
  vec3 c = pal(z * 0.05 + v * 0.3) * (0.35 + 0.65 * v) * fog;
  gl_FragColor = vec4(c, 1.0);
}`
  },
  {
    id: 'bars',
    name: 'Spectrum Bars',
    params: ['Bars', 'Gain', 'Center', 'Glow'],
    defaults: [0.4, 0.5, 1.0, 0.4],
    body: /* glsl */ `
void main() {
  float n = 8.0 + floor(uP.x * 120.0);
  vec2 uv = vUv;
  float xx = uP.z > 0.5 ? abs(uv.x - 0.5) * 2.0 : uv.x;
  float id = floor(xx * n);
  float f = fft(pow((id + 0.5) / n, 1.6) * 0.8) * (0.4 + uP.y * 2.0);
  float yy = uP.z > 0.5 ? abs(uv.y - 0.5) * 2.0 : uv.y;
  float gx = fract(xx * n);
  float bar = step(0.12, gx) * step(gx, 0.88) * step(yy, f);
  float glow = uP.w * exp(-max(yy - f, 0.0) * 12.0) * step(0.12, gx) * step(gx, 0.88) * 0.6;
  vec3 c = pal(id / n * 0.5 + yy * 0.2) * (bar + glow);
  gl_FragColor = vec4(c, 1.0);
}`
  },
  {
    id: 'scope',
    name: 'Oscilloscope',
    params: ['Thickness', 'Gain', 'Lines', 'Circular'],
    defaults: [0.3, 0.5, 0.2, 0.0],
    body: /* glsl */ `
void main() {
  vec2 p = centered();
  float lines = 1.0 + floor(uP.z * 6.0);
  float th = 0.002 + uP.x * 0.02;
  vec3 col = vec3(0.0);
  for (int i = 0; i < 7; i++) {
    if (float(i) >= lines) break;
    float off = (float(i) - (lines - 1.0) * 0.5) * 0.12;
    // linear
    float x = vUv.x;
    float w = wave(x) * (0.1 + uP.y * 0.8);
    float dl = abs(p.y - off - w);
    // circular
    float a = atan(p.y, p.x) / TAU + 0.5;
    float rr = 0.25 + off + wave(a) * (0.05 + uP.y * 0.3);
    float dc = abs(length(p) - rr);
    float d = mix(dl, dc, uP.w);
    col += pal(float(i) * 0.08) * (smoothstep(th, 0.0, d) + 0.3 * smoothstep(th * 8.0, 0.0, d));
  }
  gl_FragColor = vec4(col, 1.0);
}`
  },
  {
    id: 'voronoi',
    name: 'Cells',
    params: ['Density', 'Motion', 'Edge', 'Fill'],
    defaults: [0.4, 0.5, 0.5, 0.3],
    body: /* glsl */ `
void main() {
  vec2 p = centered() * (3.0 + uP.x * 15.0);
  vec2 i = floor(p), f = fract(p);
  float d1 = 8.0, d2 = 8.0; float idv = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(float(x), float(y));
    vec2 o = vec2(hash(i + g), hash(i + g + 17.0));
    o = 0.5 + 0.5 * sin(uTime * (0.5 + uP.y * 2.0) + TAU * o);
    float d = length(g + o - f);
    if (d < d1) { d2 = d1; d1 = d; idv = hash(i + g + 3.0); } else if (d < d2) d2 = d;
  }
  float e = smoothstep(0.02 + uP.z * 0.15 + uAudio.y * 0.1, 0.0, d2 - d1);
  float fill = uP.w * step(0.6, idv + fft(idv) * 0.6);
  vec3 c = pal(idv * 0.3) * (e + fill * (0.5 + uBeat * 0.5));
  gl_FragColor = vec4(c, 1.0);
}`
  },
  {
    id: 'smoke',
    name: 'Noise Flow',
    params: ['Scale', 'Warp', 'Contrast', 'Audio'],
    defaults: [0.3, 0.6, 0.5, 0.5],
    body: /* glsl */ `
void main() {
  vec2 p = centered() * (1.0 + uP.x * 6.0);
  float t = uTime * 0.2;
  vec2 q = vec2(fbm(p + t), fbm(p + vec2(5.2, 1.3) - t));
  vec2 r = vec2(fbm(p + 4.0 * q * uP.y + vec2(1.7, 9.2) + t * 1.5), fbm(p + 4.0 * q * uP.y + vec2(8.3, 2.8)));
  float v = fbm(p + 4.0 * r * (uP.y + uP.w * uAudio.y));
  v = pow(clamp(v, 0.0, 1.0), 0.5 + uP.z * 3.0);
  vec3 c = pal(v * 0.3 + length(q) * 0.2) * v * 1.6;
  gl_FragColor = vec4(c, 1.0);
}`
  },
  {
    id: 'grid',
    name: 'Retro Grid',
    params: ['Speed', 'Density', 'Sun', 'Horizon'],
    defaults: [0.5, 0.4, 0.7, 0.45],
    body: /* glsl */ `
void main() {
  vec2 p = centered();
  float hz = (uP.w - 0.5) * 0.6;
  vec3 col = vec3(0.0);
  if (p.y < hz) {
    float d = hz - p.y + 1e-3;
    vec2 g = vec2(p.x / d, 1.0 / d + uTime * (1.0 + uP.x * 6.0));
    g *= 0.2 + uP.y;
    vec2 gl = abs(fract(g) - 0.5);
    float line = smoothstep(0.06 * d * 8.0, 0.0, min(gl.x, gl.y) );
    col = pal(0.0) * line * clamp(d * 4.0, 0.0, 1.0) * (1.0 + uAudio.y);
  } else {
    vec2 s = p - vec2(0.0, hz + 0.25);
    float sun = smoothstep(0.26 + uBeat * 0.02, 0.25, length(s)) * uP.z;
    float cut = step(0.5, fract((p.y - hz) * 30.0 - uTime * 0.5)) + step(0.12, p.y - hz);
    col = mix(pal(0.5), pal(0.1), (p.y - hz) * 2.0) * sun * min(cut, 1.0);
    col += pal(0.6) * 0.15 * exp(-(p.y - hz) * 6.0);
  }
  gl_FragColor = vec4(col, 1.0);
}`
  },
  {
    id: 'rings',
    name: 'Pulse Rings',
    params: ['Count', 'Width', 'Speed', 'Beat'],
    defaults: [0.4, 0.3, 0.4, 0.7],
    body: /* glsl */ `
void main() {
  vec2 p = centered();
  float r = length(p);
  float n = 3.0 + floor(uP.x * 30.0);
  float v = fract(r * n - uTime * (uP.z * 3.0) - uBeat * uP.w);
  float w = 0.05 + uP.y * 0.6;
  float ring = step(1.0 - w, 1.0 - abs(v - 0.5) * 2.0);
  float amp = 0.5 + fft(r * 0.6) * 1.2;
  gl_FragColor = vec4(pal(r * 0.4 + floor(r * n) * 0.03) * ring * amp, 1.0);
}`
  },
  {
    id: 'shapes',
    name: 'Strobe Shapes',
    params: ['Shape', 'Size', 'Count', 'Outline'],
    defaults: [0.0, 0.5, 0.0, 0.0],
    body: /* glsl */ `
float sdPoly(vec2 p, float n, float r) {
  float a = atan(p.x, p.y) + PI;
  float b = TAU / n;
  return cos(floor(0.5 + a / b) * b - a) * length(p) - r;
}
void main() {
  vec2 p = centered();
  float cnt = 1.0 + floor(uP.z * 4.0);
  p *= cnt;
  vec2 id = floor(p + 0.5);
  p = p - id;
  float shape = floor(uP.x * 3.99);
  float sz = (0.1 + uP.y * 0.4) * (0.7 + uBeat * 0.5);
  p *= rot(uTime * 0.5 + hash(id) * TAU);
  float d = shape < 1.0 ? length(p) - sz : sdPoly(p, shape < 2.0 ? 4.0 : (shape < 3.0 ? 3.0 : 6.0), sz);
  float fill = uP.w > 0.5 ? smoothstep(0.015, 0.0, abs(d) - 0.01) : smoothstep(0.01, 0.0, d);
  gl_FragColor = vec4(pal(hash(id) * 0.3) * fill, 1.0);
}`
  },
  {
    id: 'construct',
    name: 'Constructivist',
    params: ['Density', 'Tilt', 'Motion', 'Circles'],
    defaults: [0.5, 0.6, 0.3, 0.5],
    body: /* glsl */ `
void main() {
  vec2 p = centered();
  p *= rot((uP.y - 0.5) * 1.6);
  vec3 col = vec3(0.92, 0.9, 0.85) * 0.06;
  float n = 3.0 + floor(uP.x * 12.0);
  for (int i = 0; i < 15; i++) {
    if (float(i) >= n) break;
    float fi = float(i);
    float h = hash1(fi);
    float y = (h - 0.5) * 1.4 + sin(uTime * uP.z + fi) * 0.05;
    float th = 0.01 + hash1(fi + 3.0) * 0.08 * (1.0 + fft(h) * 1.5);
    float x0 = (hash1(fi + 7.0) - 0.5) * 1.6;
    float len = 0.2 + hash1(fi + 9.0) * 0.8;
    float bar = step(abs(p.y - y), th) * step(abs(p.x - x0), len);
    vec3 c = h > 0.66 ? vec3(0.85, 0.1, 0.1) : (h > 0.33 ? pal(0.0) : vec3(0.95));
    col = mix(col, c, bar);
  }
  for (int i = 0; i < 4; i++) {
    float fi = float(i) + 20.0;
    vec2 c = vec2(hash1(fi) - 0.5, hash1(fi + 1.0) - 0.5) * 1.2;
    float r = (0.05 + hash1(fi + 2.0) * 0.25) * (1.0 + uBeat * 0.15);
    float circ = step(length(p - c), r) * step(float(i), uP.w * 4.0 - 0.5);
    col = mix(col, i == 0 ? vec3(0.85, 0.1, 0.1) : pal(0.5), circ);
  }
  gl_FragColor = vec4(col, 1.0);
}`
  },
  {
    id: 'cubes',
    name: 'Raymarch Cubes',
    params: ['Spacing', 'Size', 'Fly speed', 'Twist'],
    defaults: [0.5, 0.4, 0.4, 0.3],
    body: /* glsl */ `
float map(vec3 p) {
  float sp = 2.0 + uP.x * 4.0;
  vec3 id = floor(p / sp + 0.5);
  vec3 q = p - sp * id;
  q.xy *= rot(uTime * 0.5 + id.z * uP.w);
  q.yz *= rot(uTime * 0.3 + id.x);
  float s = (0.3 + uP.y * 0.8) * (1.0 + uAudio.y * 0.4);
  vec3 d = abs(q) - s;
  return length(max(d, 0.0)) + min(max(d.x, max(d.y, d.z)), 0.0);
}
void main() {
  vec2 p = centered();
  vec3 ro = vec3(0.0, 0.0, uTime * (1.0 + uP.z * 8.0));
  vec3 rd = normalize(vec3(p, 1.2));
  rd.xy *= rot(uTime * 0.1);
  float t = 0.0; float hit = 0.0; int steps = 0;
  for (int i = 0; i < 64; i++) {
    float d = map(ro + rd * t);
    if (d < 0.002) { hit = 1.0; break; }
    t += d; steps = i;
    if (t > 40.0) break;
  }
  float glow = float(steps) / 64.0;
  vec3 c = pal(t * 0.02) * hit * exp(-t * 0.06) + pal(0.4) * glow * 0.4;
  gl_FragColor = vec4(c, 1.0);
}`
  },
  {
    id: 'julia',
    name: 'Julia Fractal',
    params: ['Zoom', 'Morph', 'Iter', 'Audio'],
    defaults: [0.3, 0.5, 0.6, 0.5],
    body: /* glsl */ `
void main() {
  vec2 z = centered() * (3.0 - uP.x * 2.5);
  float a = uTime * 0.2 + uP.y * TAU;
  vec2 c = vec2(-0.75 + 0.2 * cos(a), 0.15 + 0.2 * sin(a * 1.3)) + uP.w * uAudio.y * 0.05;
  float n = 0.0; float iters = 16.0 + uP.z * 80.0;
  for (int i = 0; i < 96; i++) {
    if (float(i) >= iters) break;
    z = vec2(z.x * z.x - z.y * z.y, 2.0 * z.x * z.y) + c;
    if (dot(z, z) > 16.0) break;
    n += 1.0;
  }
  float v = n / iters;
  vec3 col = n >= iters - 1.0 ? vec3(0.0) : pal(v * 0.6) * sqrt(v);
  gl_FragColor = vec4(col, 1.0);
}`
  },
  {
    id: 'stars',
    name: 'Warp Stars',
    params: ['Density', 'Speed', 'Streak', 'Twinkle'],
    defaults: [0.5, 0.5, 0.5, 0.3],
    body: /* glsl */ `
void main() {
  vec2 p = centered();
  vec3 col = vec3(0.0);
  float speed = 0.2 + uP.y * 3.0 + uAudio.y * 2.0;
  for (int l = 0; l < 4; l++) {
    float fl = float(l);
    float depth = fract(uTime * speed * 0.1 + fl * 0.25);
    float sc = mix(20.0, 0.5, depth) * (0.5 + uP.x);
    vec2 q = p * sc + fl * 13.0;
    vec2 id = floor(q); vec2 f = fract(q) - 0.5;
    float h = hash(id);
    vec2 o = vec2(hash(id + 1.0), hash(id + 2.0)) - 0.5;
    vec2 d = f - o * 0.7;
    vec2 dir = normalize(p + 1e-4);
    float along = dot(d, dir); float across = length(d - along * dir);
    float st = 1.0 + uP.z * 30.0 * depth;
    float s = smoothstep(0.06, 0.0, length(vec2(across, along / st))) * step(0.6, h);
    float fade = smoothstep(0.0, 0.3, depth) * smoothstep(1.0, 0.8, depth);
    col += pal(h * 0.3) * s * fade * (1.0 - uP.w + uP.w * fft(h));
  }
  gl_FragColor = vec4(col, 1.0);
}`
  },
  {
    id: 'stripes',
    name: 'Moire Stripes',
    params: ['Freq', 'Angle', 'Speed', 'Interfere'],
    defaults: [0.4, 0.2, 0.3, 0.5],
    body: /* glsl */ `
void main() {
  vec2 p = centered();
  float f = 10.0 + uP.x * 120.0;
  vec2 q = p * rot(uP.y * PI);
  float a = sin(q.x * f + uTime * uP.z * 10.0);
  vec2 q2 = p * rot(uP.y * PI + 0.08 + uAudio.y * 0.1);
  float b = sin(length(q2 - vec2(0.2 * sin(uTime * 0.3), 0.0)) * f);
  float v = mix(step(0.0, a), step(0.0, a * b), uP.w);
  gl_FragColor = vec4(pal(v * 0.2) * v, 1.0);
}`
  },
  {
    id: 'blobs',
    name: 'Metaballs',
    params: ['Count', 'Size', 'Speed', 'Hard'],
    defaults: [0.5, 0.4, 0.3, 0.6],
    body: /* glsl */ `
void main() {
  vec2 p = centered();
  float n = 2.0 + floor(uP.x * 10.0);
  float v = 0.0;
  for (int i = 0; i < 12; i++) {
    if (float(i) >= n) break;
    float fi = float(i);
    vec2 c = 0.6 * vec2(sin(uTime * (0.3 + uP.z) * (1.0 + hash1(fi)) + fi * 2.0), cos(uTime * (0.25 + uP.z) * (1.0 + hash1(fi + 5.0)) + fi));
    float r = (0.03 + uP.y * 0.1) * (1.0 + fft(hash1(fi)) * 0.8);
    v += r / dot(p - c, p - c);
  }
  float e = mix(smoothstep(0.5, 2.0, v), step(1.0, v), uP.w);
  gl_FragColor = vec4(pal(v * 0.05) * e, 1.0);
}`
  },
  {
    id: 'gradient',
    name: 'Color Wash',
    params: ['Spread', 'Angle', 'Motion', 'Flash'],
    defaults: [0.3, 0.25, 0.3, 0.0],
    body: /* glsl */ `
void main() {
  vec2 p = centered() * rot(uP.y * TAU);
  float t = p.x * uP.x + sin(uTime * uP.z * 2.0) * 0.2;
  vec3 c = pal(t) * (1.0 - uP.w + uP.w * uBeat);
  gl_FragColor = vec4(c, 1.0);
}`
  },
  {
    id: 'stereo',
    name: 'Stereo Field',
    params: ['Focus', 'Gain', 'Glow', 'Mirror'],
    defaults: [0.5, 0.5, 0.4, 0.0],
    body: /* glsl */ `
// Each row is a frequency band (low at the bottom); light sits where the band is heard (left…right)
// and spreads with its stereo width.
void main() {
  vec2 uv = vUv;
  float y = uP.w > 0.5 ? abs(uv.y - 0.5) * 2.0 : uv.y;
  vec3 s = stage(y);
  float e = s.r * (0.4 + uP.y * 2.0);
  float pan = s.g, w = s.b;
  float sig = mix(0.18, 0.012, uP.x) + w * 0.3;
  float d = (uv.x - pan) / sig;
  float core = exp(-d * d);
  float glow = uP.z * exp(-abs(d) * 1.5) * 0.4;
  float hit = uHits.x * smoothstep(0.25, 0.0, y) + uHits.y * smoothstep(0.15, 0.0, abs(y - 0.5)) * 0.7 + uHits.z * smoothstep(0.75, 1.0, y) * 0.6;
  vec3 c = pal(y * 0.6 + w * 0.3) * (core + glow) * e;
  c += pal(0.5) * hit * 0.15 * (core + 0.2);
  gl_FragColor = vec4(c, 1.0);
}`
  }
]
