// Three.js 3D generators. Each renders its own scene into a layer render target.
// They are seeded so the control-room preview and the output window draw the same thing.
import * as THREE from 'three'
import type { LayerFrame } from '../types'

export function rng(seed: number) {
  let a = Math.floor(seed * 4294967296) >>> 0 || 1
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface AudioIn {
  level: number; bass: number; mid: number; high: number; beat: number
  kick?: number; snare?: number; hat?: number; pan?: number; width?: number; bright?: number; corr?: number
}

export interface Scene3D {
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  /** stage: 64 bands × RGBA (energy, pan, width, 255) */
  update(f: LayerFrame, a: AudioIn, fft: Uint8Array, aspect: number, stage: Uint8Array): void
  dispose(): void
}

export interface Scene3DDef {
  id: string
  name: string
  params: [string, string, string, string]
  defaults: [number, number, number, number]
  create(): Scene3D
}

const col = (h: number, s: number, l = 0.55) => new THREE.Color().setHSL(((h % 1) + 1) % 1, s, l)

function base(fov = 60) {
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(fov, 16 / 9, 0.1, 200)
  return { scene, camera }
}

function disposeScene(scene: THREE.Scene) {
  scene.traverse((o: any) => {
    o.geometry?.dispose?.()
    if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m: any) => m.dispose())
  })
}

const blocks: Scene3DDef = {
  id: 'blocks',
  name: '3D Blocks',
  params: ['Count', 'Spread', 'Spin', 'Bass scale'],
  defaults: [0.5, 0.5, 0.3, 0.6],
  create() {
    const { scene, camera } = base(50)
    const N = 220
    const geo = new THREE.BoxGeometry(1, 1, 1)
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.4, metalness: 0.2 })
    const mesh = new THREE.InstancedMesh(geo, mat, N)
    scene.add(mesh)
    scene.add(new THREE.HemisphereLight(0xffffff, 0x222233, 1.6))
    const dl = new THREE.DirectionalLight(0xffffff, 2)
    dl.position.set(3, 5, 2)
    scene.add(dl)
    const r = rng(0.4242)
    const items = Array.from({ length: N }, (_, i) => ({
      p: new THREE.Vector3(r() - 0.5, r() - 0.5, r() - 0.5),
      s: new THREE.Vector3(0.05 + r() * (r() > 0.7 ? 1.2 : 0.25), 0.05 + r() * 0.3, 0.05 + r() * 0.3),
      rs: new THREE.Vector3(r() - 0.5, r() - 0.5, r() - 0.5),
      h: r(),
      band: Math.floor(r() * 64)
    }))
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), v = new THREE.Vector3(), sc = new THREE.Vector3()
    return {
      scene, camera,
      update(f, a, fft, aspect) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const t = f.time
        camera.position.set(Math.sin(t * 0.1) * 6, 3 + Math.sin(t * 0.07), Math.cos(t * 0.1) * 6)
        camera.lookAt(0, 0, 0)
        const count = Math.max(1, Math.floor(f.p[0] * N))
        mesh.count = count
        const spread = 2 + f.p[1] * 8
        for (let i = 0; i < count; i++) {
          const it = items[i]
          const bandV = fft[it.band] / 255
          v.copy(it.p).multiplyScalar(spread)
          e.set(it.rs.x * t * f.p[2] * 3, it.rs.y * t * f.p[2] * 3, it.rs.z * t * f.p[2] * 3)
          q.setFromEuler(e)
          sc.copy(it.s).multiplyScalar(1 + (a.bass * f.p[3] * 2 + bandV) * 1.2)
          m.compose(v, q, sc)
          mesh.setMatrixAt(i, m)
          mesh.setColorAt(i, it.h > 0.8 ? new THREE.Color(0.9, 0.1, 0.1) : it.h > 0.5 ? col(f.hue + it.h * 0.1, f.sat) : new THREE.Color(0.92, 0.92, 0.9))
        }
        mesh.instanceMatrix.needsUpdate = true
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      },
      dispose() { disposeScene(scene) }
    }
  }
}

const particles: Scene3DDef = {
  id: 'particles',
  name: '3D Particles',
  params: ['Size', 'Explode', 'Rotation', 'Noise'],
  defaults: [0.4, 0.5, 0.3, 0.4],
  create() {
    const { scene, camera } = base(60)
    const N = 20000
    const pos = new Float32Array(N * 3), basePos = new Float32Array(N * 3), band = new Float32Array(N)
    const r = rng(0.1337)
    for (let i = 0; i < N; i++) {
      const u = r() * 2 - 1, th = r() * Math.PI * 2, s = Math.sqrt(1 - u * u)
      basePos.set([s * Math.cos(th), u, s * Math.sin(th)], i * 3)
      band[i] = Math.floor(r() * 128)
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    const mat = new THREE.PointsMaterial({ size: 0.02, sizeAttenuation: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    const pts = new THREE.Points(geo, mat)
    scene.add(pts)
    camera.position.set(0, 0, 3.2)
    return {
      scene, camera,
      update(f, a, fft, aspect) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const t = f.time
        mat.size = 0.005 + f.p[0] * 0.05
        mat.color = col(f.hue, f.sat, 0.6)
        for (let i = 0; i < N; i++) {
          const b = fft[band[i]] / 255
          const bx = basePos[i * 3], by = basePos[i * 3 + 1], bz = basePos[i * 3 + 2]
          const n = Math.sin(bx * 5 + t) * Math.cos(by * 4 - t * 0.7) * f.p[3] * 0.4
          const rr = 1 + b * f.p[1] * 1.5 + a.bass * f.p[1] * 0.5 + n
          pos[i * 3] = bx * rr; pos[i * 3 + 1] = by * rr; pos[i * 3 + 2] = bz * rr
        }
        geo.attributes.position.needsUpdate = true
        pts.rotation.y = t * f.p[2]
        pts.rotation.x = t * f.p[2] * 0.4
      },
      dispose() { disposeScene(scene) }
    }
  }
}

const terrain: Scene3DDef = {
  id: 'terrain',
  name: '3D Wire Terrain',
  params: ['Height', 'Speed', 'Detail', 'FFT ridge'],
  defaults: [0.5, 0.4, 0.5, 0.5],
  create() {
    const { scene, camera } = base(70)
    const W = 100, H = 100
    const geo = new THREE.PlaneGeometry(20, 20, W, H)
    geo.rotateX(-Math.PI / 2)
    const mat = new THREE.MeshBasicMaterial({ wireframe: true })
    const mesh = new THREE.Mesh(geo, mat)
    scene.add(mesh)
    scene.fog = new THREE.Fog(0x000000, 4, 16)
    camera.position.set(0, 2, 8)
    camera.lookAt(0, 0, 0)
    const pos = geo.attributes.position as THREE.BufferAttribute
    const n2 = (x: number, y: number) => Math.sin(x * 1.3 + Math.sin(y * 0.7)) * Math.cos(y * 1.1 + Math.sin(x * 0.5)) + 0.5 * Math.sin(x * 2.7 + y * 2.1)
    return {
      scene, camera,
      update(f, a, fft, aspect) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const t = f.time * (0.5 + f.p[1] * 4)
        mat.color = col(f.hue, f.sat, 0.6)
        const detail = 0.2 + f.p[2] * 0.8
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i), z = pos.getZ(i)
          const bi = Math.floor(Math.abs(x) / 10 * 100)
          const ridge = (fft[Math.min(bi, 255)] / 255) * f.p[3] * 2.5 * Math.exp(-Math.abs(z + 2) * 0.2)
          pos.setY(i, n2(x * detail, (z - t) * detail) * f.p[0] * 2 * (1 + a.bass) + ridge)
        }
        pos.needsUpdate = true
      },
      dispose() { disposeScene(scene) }
    }
  }
}

const torus: Scene3DDef = {
  id: 'torus',
  name: '3D Ring Stack',
  params: ['Rings', 'Thickness', 'Spin', 'Wobble'],
  defaults: [0.5, 0.3, 0.4, 0.5],
  create() {
    const { scene, camera } = base(55)
    const rings: THREE.Mesh[] = []
    for (let i = 0; i < 24; i++) {
      const m = new THREE.Mesh(new THREE.TorusGeometry(1 + i * 0.18, 0.03, 8, 96), new THREE.MeshBasicMaterial())
      scene.add(m)
      rings.push(m)
    }
    camera.position.set(0, 0, 9)
    return {
      scene, camera,
      update(f, a, fft, aspect) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const n = 1 + Math.floor(f.p[0] * 23)
        rings.forEach((m, i) => {
          m.visible = i < n
          const b = fft[i * 6] / 255
          m.scale.setScalar(1)
          m.scale.z = 1 + f.p[1] * 12
          m.rotation.x = f.time * f.p[2] * (1 + i * 0.07) + Math.sin(f.time + i) * f.p[3]
          m.rotation.y = f.time * f.p[2] * 0.6 * (1 + i * 0.05)
          ;(m.material as THREE.MeshBasicMaterial).color = col(f.hue + i * 0.02, f.sat, 0.3 + b * 0.5 + a.beat * 0.15)
        })
      },
      dispose() { disposeScene(scene) }
    }
  }
}

const soundstage: Scene3DDef = {
  id: 'soundstage',
  name: '3D Soundstage',
  params: ['Spread', 'Trail', 'Size', 'Orbit'],
  defaults: [0.5, 0.5, 0.4, 0.3],
  create() {
    // A waterfall of the stereo image: each band is a light placed where it is heard
    // (x = pan, y = pitch), each new frame pushes the previous ones back in depth.
    const { scene, camera } = base(55)
    const B = 64, HIST = 40
    const geo = new THREE.SphereGeometry(1, 10, 8)
    const mat = new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    const mesh = new THREE.InstancedMesh(geo, mat, B * HIST)
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    mesh.setColorAt(0, new THREE.Color(0, 0, 0)) // allocate instance colours up front
    mesh.count = 0
    scene.add(mesh)
    const hist = Array.from({ length: HIST }, () => new Float32Array(B * 3)) // energy, pan, width
    let head = 0
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), v = new THREE.Vector3(), sc = new THREE.Vector3(), c = new THREE.Color()
    return {
      scene, camera,
      update(f, a, _fft, aspect, stage) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const t = f.time
        const orb = f.p[3] * 1.2
        camera.position.set(Math.sin(t * 0.15) * 6 * orb, 1.2 + Math.sin(t * 0.1) * orb, 9 - orb * 2)
        camera.lookAt(0, 0, -3)
        head = (head + 1) % HIST
        const row = hist[head]
        for (let b = 0; b < B; b++) {
          row[b * 3] = (stage[b * 4] ?? 0) / 255
          row[b * 3 + 1] = (stage[b * 4 + 1] ?? 128) / 255
          row[b * 3 + 2] = (stage[b * 4 + 2] ?? 0) / 255
        }
        const spread = 2 + f.p[0] * 10
        const len = Math.max(1, Math.round(2 + f.p[1] * (HIST - 2)))
        const size = 0.04 + f.p[2] * 0.4
        let n = 0
        for (let age = 0; age < len; age++) {
          const r = hist[(head - age + HIST) % HIST]
          const fade = 1 - age / len
          for (let b = 0; b < B; b++) {
            const e = r[b * 3]
            if (e < 0.04) continue
            const pan = r[b * 3 + 1] - 0.5, w = r[b * 3 + 2]
            v.set(pan * spread, (b / (B - 1) - 0.5) * 6, -age * 0.35)
            const s = size * e * (0.4 + fade) * (1 + (age === 0 ? (a.kick ?? 0) * 0.6 : 0))
            sc.set(s * (1 + w * 3), s, s)
            m.compose(v, q, sc)
            mesh.setMatrixAt(n, m)
            c.setHSL(((f.hue + b / B * 0.5 + w * 0.2) % 1 + 1) % 1, f.sat, 0.5)
            c.multiplyScalar(fade * e)
            mesh.setColorAt(n, c)
            n++
          }
        }
        mesh.count = n
        mesh.instanceMatrix.needsUpdate = true
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      },
      dispose() { disposeScene(scene) }
    }
  }
}

/** Per-band helpers on the stage array (64 bands × RGBA: energy, pan, width). */
const stE = (st: Uint8Array, b: number) => (st[b * 4] ?? 0) / 255
const stP = (st: Uint8Array, b: number) => (st[b * 4 + 1] ?? 128) / 255
const stW = (st: Uint8Array, b: number) => (st[b * 4 + 2] ?? 0) / 255

/** A ring buffer of stage snapshots, pushed at a fixed rate of layer time (so speed follows the layer). */
function stageHistory(len: number, rate = 30) {
  const rows = Array.from({ length: len }, () => new Uint8Array(256))
  let head = 0, lastT = -1
  return {
    push(t: number, st: Uint8Array) {
      if (lastT < 0 || t < lastT) lastT = t
      let n = Math.min(len, Math.floor((t - lastT) * rate))
      if (n <= 0) return
      lastT += n / rate
      while (n-- > 0) { head = (head + 1) % len; rows[head].set(st.subarray(0, 256)) }
    },
    /** age 0 = newest */
    row(age: number) { return rows[(head - age + len * 2) % len] }
  }
}

const city: Scene3DDef = {
  id: 'city',
  name: '3D Spectral City',
  params: ['Height', 'Depth', 'Fly', 'Stereo tilt'],
  defaults: [0.5, 0.5, 0.4, 0.5],
  create() {
    // A spectrogram built as a city: x = pitch, z = time (newest in front), height = energy.
    // Colour follows where the band is heard (left = palette, right = shifted), width makes towers fat.
    const { scene, camera } = base(60)
    const B = 32, D = 40
    const geo = new THREE.BoxGeometry(1, 1, 1)
    geo.translate(0, 0.5, 0)
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.35, metalness: 0.4 })
    const mesh = new THREE.InstancedMesh(geo, mat, B * D)
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    mesh.setColorAt(0, new THREE.Color())
    scene.add(mesh)
    scene.add(new THREE.HemisphereLight(0xffffff, 0x111122, 1.4))
    const dl = new THREE.DirectionalLight(0xffffff, 2.2); dl.position.set(-3, 6, 4); scene.add(dl)
    scene.fog = new THREE.Fog(0x000000, 8, 30)
    const hist = stageHistory(D, 12)
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), v = new THREE.Vector3(), sc = new THREE.Vector3(), c = new THREE.Color()
    return {
      scene, camera,
      update(f, a, _fft, aspect, stage) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const t = f.time
        hist.push(t, stage)
        const fly = f.p[2]
        camera.position.set(Math.sin(t * 0.13) * 6 * fly, 3 + Math.sin(t * 0.21) * 1.5 * fly + (a.kick ?? 0) * 0.3, 9)
        camera.lookAt(0, 0.5, -6)
        const depth = Math.max(4, Math.round(4 + f.p[1] * (D - 4)))
        const H = 0.3 + f.p[0] * 7
        const bend = 1.2 * Math.sin(t * 0.037), curve = 0.04 * Math.sin(t * 0.053 + 1)
        let n = 0
        for (let z = 0; z < depth; z++) {
          const r = hist.row(z)
          const fade = 1 - z / depth
          for (let b = 0; b < B; b++) {
            const e = (r[b * 8] / 255 + r[b * 8 + 4] / 255) / 2 // two stage bands per column
            const pan = (r[b * 8 + 1] + r[b * 8 + 5]) / 510, w = (r[b * 8 + 2] + r[b * 8 + 6]) / 510
            const h = 0.02 + e * e * H
            const xx = (b - B / 2 + 0.5) * 0.42 + (pan - 0.5) * f.p[3] * 1.5
            v.set(xx, Math.sin(z * 0.15 + t * 0.11) * bend + xx * xx * curve, -z * 0.45)
            sc.set(0.3 * (1 + w * 1.5), h, 0.36)
            m.compose(v, q, sc)
            mesh.setMatrixAt(n, m)
            c.setHSL(((f.hue + (pan - 0.5) * 0.6 + e * 0.1) % 1 + 1) % 1, f.sat, 0.2 + 0.45 * e)
            c.multiplyScalar(0.3 + 0.7 * fade)
            mesh.setColorAt(n, c)
            n++
          }
        }
        mesh.count = n
        mesh.instanceMatrix.needsUpdate = true
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      },
      dispose() { disposeScene(scene) }
    }
  }
}

const sphere: Scene3DDef = {
  id: 'sphere',
  name: '3D Spectral Sphere',
  params: ['Bulge', 'Spikes', 'Spin', 'Wire'],
  defaults: [0.5, 0.3, 0.3, 0.0],
  create() {
    // Latitude = pitch (south pole = bass, north = treble); longitude = stereo side.
    // Each band swells the sphere on the side where it is heard; kick inflates, snare spikes, hats shimmer.
    const { scene, camera } = base(50)
    const geo = new THREE.IcosahedronGeometry(1.6, 6)
    const pos = geo.attributes.position as THREE.BufferAttribute
    const N = pos.count
    const base0 = new Float32Array(pos.array as Float32Array)
    const band = new Float32Array(N), side = new Float32Array(N), jitter = new Float32Array(N)
    const r = rng(0.777)
    for (let i = 0; i < N; i++) {
      const x = base0[i * 3], y = base0[i * 3 + 1]
      band[i] = Math.min(63, Math.max(0, Math.round(((y / 1.6) * 0.5 + 0.5) * 63)))
      side[i] = Math.max(-1, Math.min(1, x / 1.6 / Math.max(0.2, Math.sqrt(1 - (y / 1.6) ** 2)))) // −1 left … +1 right
      jitter[i] = r()
    }
    const solid = new THREE.MeshStandardMaterial({ roughness: 0.3, metalness: 0.5, flatShading: true })
    const wire = new THREE.MeshBasicMaterial({ wireframe: true })
    const mesh = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(geo, solid)
    scene.add(mesh)
    scene.add(new THREE.HemisphereLight(0xffffff, 0x220011, 1.3))
    const dl = new THREE.DirectionalLight(0xffffff, 2.5); dl.position.set(3, 3, 5); scene.add(dl)
    camera.position.set(0, 0, 6.5)
    let spin = 0, lastT = 0
    return {
      scene, camera,
      update(f, a, _fft, aspect, stage) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const t = f.time
        const dt = Math.min(0.1, Math.max(0, t - lastT)); lastT = t
        mesh.material = f.p[3] > 0.5 ? wire : solid
        const colr = col(f.hue, f.sat, 0.45 + (a.snare ?? 0) * 0.2)
        solid.color = colr; wire.color = colr
        const kick = a.kick ?? 0, snare = a.snare ?? 0, hat = a.hat ?? 0
        const bulge = f.p[0] * 1.6, spikes = f.p[1]
        const la = 1.5 + 1.5 * Math.sin(t * 0.031), lb = 1.5 + 1.5 * Math.sin(t * 0.043 + 1), lc = 1 + 2 * Math.sin(t * 0.027 + 2) ** 2
        for (let i = 0; i < N; i++) {
          const b = band[i]
          const e = stE(stage, b), pan = stP(stage, b) * 2 - 1, w = stW(stage, b)
          const d = (side[i] - pan) / (0.35 + w * 1.2)
          let k = 1 + kick * 0.12 + e * bulge * Math.exp(-d * d)
          k += spikes * snare * (jitter[i] > 0.85 ? jitter[i] * 0.8 : 0)
          k += hat * 0.04 * Math.sin(jitter[i] * 40 + t * 30) * (b > 40 ? 1 : 0.2)
          // slow, never-repeating mutation: lobes whose count and direction drift
          k *= 1 + 0.18 * Math.sin(base0[i * 3] * la + t * 0.23) * Math.cos(base0[i * 3 + 2] * lb - t * 0.17) * Math.sin(base0[i * 3 + 1] * lc + t * 0.11)
          pos.setXYZ(i, base0[i * 3] * k, base0[i * 3 + 1] * k, base0[i * 3 + 2] * k)
        }
        pos.needsUpdate = true
        geo.computeVertexNormals()
        spin += dt * f.p[2] * 1.5
        mesh.rotation.set(Math.sin(t * 0.2) * 0.25, spin * 0.3, 0)
      },
      dispose() { solid.dispose(); wire.dispose(); disposeScene(scene) }
    }
  }
}

const swarm: Scene3DDef = {
  id: 'swarm',
  name: '3D Stereo Swarm',
  params: ['Spread', 'Orbit', 'Size', 'Scatter'],
  defaults: [0.5, 0.5, 0.4, 0.5],
  create() {
    // Each particle belongs to a band and circles the point where that band is heard
    // (x = pan, y = pitch). Wide sounds make wide orbits, the snare scatters, the kick pulls in.
    const { scene, camera } = base(60)
    const N = 6000
    const pos = new Float32Array(N * 3), colr = new Float32Array(N * 3)
    const band = new Uint8Array(N), ph = new Float32Array(N), sp = new Float32Array(N), tilt = new Float32Array(N), rad = new Float32Array(N)
    const r = rng(0.31415)
    for (let i = 0; i < N; i++) {
      band[i] = Math.floor(r() * 64); ph[i] = r() * Math.PI * 2; sp[i] = 0.4 + r() * 1.6; tilt[i] = (r() - 0.5) * Math.PI; rad[i] = 0.3 + r()
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(colr, 3))
    const mat = new THREE.PointsMaterial({ size: 0.05, vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    scene.add(new THREE.Points(geo, mat))
    const cx = new Float32Array(64), cy = new Float32Array(64), ce = new Float32Array(64), cw = new Float32Array(64)
    const c = new THREE.Color()
    return {
      scene, camera,
      update(f, a, _fft, aspect, stage) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const t = f.time
        camera.position.set(Math.sin(t * 0.1) * 2, Math.sin(t * 0.07), 9)
        camera.lookAt(0, 0, 0)
        const spread = 3 + f.p[0] * 9
        for (let b = 0; b < 64; b++) {
          // smooth the band centres so particles glide instead of jumping
          cx[b] += ((stP(stage, b) - 0.5) * spread - cx[b]) * 0.15
          cy[b] = (b / 63 - 0.5) * 6
          ce[b] += (stE(stage, b) - ce[b]) * 0.3
          cw[b] += (stW(stage, b) - cw[b]) * 0.2
        }
        mat.size = 0.015 + f.p[2] * 0.12
        const orbit = f.p[1], scatter = f.p[3] * (a.snare ?? 0) * 2.5, pull = 1 - (a.kick ?? 0) * 0.35
        for (let i = 0; i < N; i++) {
          const b = band[i], e = ce[b]
          const R = (rad[i] * (0.15 + orbit * 0.8) * (0.3 + e + cw[b] * 2) + scatter * rad[i]) * pull
          const ang = ph[i] + t * sp[i] * (0.5 + orbit)
          const ca = Math.cos(ang), sa = Math.sin(ang)
          pos[i * 3] = cx[b] + ca * R
          const tl = tilt[i] + t * 0.07
          pos[i * 3 + 1] = cy[b] + sa * R * Math.cos(tl) * 0.5 + Math.sin(cx[b] * 0.5 + t * 0.13) * 0.6
          pos[i * 3 + 2] = sa * R * Math.sin(tl) * 2 + Math.sin(cy[b] * 0.7 + t * 0.09) * 1.5
          c.setHSL(((f.hue + b / 64 * 0.5 + cw[b] * 0.2) % 1 + 1) % 1, f.sat, 0.15 + 0.5 * e)
          colr[i * 3] = c.r; colr[i * 3 + 1] = c.g; colr[i * 3 + 2] = c.b
        }
        geo.attributes.position.needsUpdate = true
        geo.attributes.color.needsUpdate = true
      },
      dispose() { disposeScene(scene) }
    }
  }
}

const pulseTunnel: Scene3DDef = {
  id: 'ptunnel',
  name: '3D Pulse Tunnel',
  params: ['Amplitude', 'Speed', 'Twist', 'Rings'],
  defaults: [0.5, 0.5, 0.3, 0.6],
  create() {
    // Rings fly towards the camera; each one keeps the shape of the sound at the moment it was born.
    // Around the ring: bottom = bass, top = treble, the left half swells with left-panned sound, the right with right.
    const { scene, camera } = base(70)
    const R = 64, SEG = 128
    const hist = stageHistory(R, 20)
    const lines: THREE.Line[] = []
    const prof = new Float32Array(SEG)
    for (let k = 0; k < R; k++) {
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array((SEG + 1) * 3), 3))
      const l = new THREE.Line(g, new THREE.LineBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }))
      l.frustumCulled = false
      scene.add(l); lines.push(l)
    }
    camera.position.set(0, 0, 2)
    camera.lookAt(0, 0, -10)
    return {
      scene, camera,
      update(f, a, _fft, aspect, stage) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const t = f.time
        const rate = 10 + f.p[1] * 30
        hist.push(t * rate / 20, stage)
        const n = Math.max(8, Math.round(8 + f.p[3] * (R - 8)))
        const amp = f.p[0] * 2.5
        const frac = ((t * rate / 20) * 20) % 1
        // ring outline drifts between circle, polygons and stars
        const lobes = 3 + Math.round(2.5 + 2.5 * Math.sin(t * 0.05)), depth = 0.25 * Math.max(0, Math.sin(t * 0.08))
        const shape = (ang: number) => 1 + depth * Math.cos(lobes * ang + t * 0.2)
        for (let k = 0; k < R; k++) {
          const l = lines[k]
          l.visible = k < n
          if (!l.visible) continue
          const st = hist.row(k)
          for (let s = 0; s < SEG; s++) {
            const ang = (s / SEG) * Math.PI * 2 // 0 = right, π/2 = top
            const y = Math.sin(ang), x = Math.cos(ang)
            const b = Math.min(63, Math.round((y * 0.5 + 0.5) * 63))
            const e = st[b * 4] / 255, pan = st[b * 4 + 1] / 255
            const sideGain = x > 0 ? pan * 2 : (1 - pan) * 2 // how much this band is heard on this side
            prof[s] = (2 + e * amp * Math.min(1.5, sideGain * Math.abs(x) + (1 - Math.abs(x)))) * shape(ang)
          }
          // smooth the outline (no needle spikes) and keep rings well in front of the camera
          for (let pass = 0; pass < 2; pass++) for (let s = 0; s < SEG; s++) prof[s] = (prof[(s + SEG - 1) % SEG] + 2 * prof[s] + prof[(s + 1) % SEG]) / 4
          const z = -1.5 - (k + frac) * 0.6
          const tw = f.p[2] * k * 0.08 + t * f.p[2] * 0.5
          const arr = (l.geometry.attributes.position as THREE.BufferAttribute).array as Float32Array
          for (let s = 0; s < SEG; s++) {
            const ang = (s / SEG) * Math.PI * 2 + tw
            arr[s * 3] = Math.cos(ang) * prof[s]; arr[s * 3 + 1] = Math.sin(ang) * prof[s]; arr[s * 3 + 2] = z
          }
          arr[SEG * 3] = arr[0]; arr[SEG * 3 + 1] = arr[1]; arr[SEG * 3 + 2] = arr[2] // close the ring
          l.geometry.attributes.position.needsUpdate = true
          const fade = (1 - k / n) * Math.min(1, (k + 1 - frac) / 3)
          ;(l.material as THREE.LineBasicMaterial).color = col(f.hue + k * 0.01, f.sat, 0.15 + 0.5 * fade + (k < 3 ? (a.kick ?? 0) * 0.3 : 0))
          ;(l.material as THREE.LineBasicMaterial).opacity = fade
        }
      },
      dispose() { disposeScene(scene) }
    }
  }
}

const metamorph: Scene3DDef = {
  id: 'metamorph',
  name: '3D Metamorph',
  params: ['Morph speed', 'Sound', 'Size', 'Chaos'],
  defaults: [0.35, 0.6, 0.35, 0.3],
  create() {
    // A cloud that never stops changing shape: it glides through a cycle of forms
    // (sphere, torus, knot, helix, galaxy, cube, flower, Möbius…), each kick nudges the morph forward,
    // bands push points outwards on the side where they are heard, the snare shatters, width breathes.
    const { scene, camera } = base(55)
    const N = 12000
    const pos = new Float32Array(N * 3), colr = new Float32Array(N * 3)
    const U = new Float32Array(N), V = new Float32Array(N), J = new Float32Array(N)
    const r = rng(0.5151)
    for (let i = 0; i < N; i++) { U[i] = r(); V[i] = r(); J[i] = r() }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(colr, 3))
    const mat = new THREE.PointsMaterial({ size: 0.04, vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    const pts = new THREE.Points(geo, mat)
    scene.add(pts)
    camera.position.set(0, 0, 7)
    const TAU = Math.PI * 2
    type V3 = [number, number, number]
    // each form maps (u, v, j) in [0,1)³ to a point, roughly within radius 2
    const forms: ((u: number, v: number, j: number, t: number, o: V3) => void)[] = [
      (u, v, _j, _t, o) => { const th = u * TAU, ph = Math.acos(2 * v - 1); o[0] = 1.8 * Math.sin(ph) * Math.cos(th); o[1] = 1.8 * Math.cos(ph); o[2] = 1.8 * Math.sin(ph) * Math.sin(th) },
      (u, v, _j, _t, o) => { const a = u * TAU, b = v * TAU; o[0] = (1.4 + 0.55 * Math.cos(b)) * Math.cos(a); o[1] = 0.55 * Math.sin(b); o[2] = (1.4 + 0.55 * Math.cos(b)) * Math.sin(a) },
      (u, v, _j, _t, o) => { // trefoil knot tube
        const a = u * TAU, b = v * TAU
        const x = Math.sin(a) + 2 * Math.sin(2 * a), y = Math.cos(a) - 2 * Math.cos(2 * a), z = -Math.sin(3 * a)
        o[0] = 0.55 * x + 0.18 * Math.cos(b); o[1] = 0.55 * y + 0.18 * Math.sin(b); o[2] = 0.55 * z + 0.18 * Math.cos(b + a)
      },
      (u, v, _j, _t, o) => { const a = u * TAU * 4, h = v * 2 - 1, s = v > 0.5 ? 1 : -1; o[0] = Math.cos(a) * (0.7 + 0.2 * s); o[1] = h * 2.2 - (u - 0.5) * 0.4; o[2] = Math.sin(a) * (0.7 + 0.2 * s) }, // double helix
      (u, v, j, _t, o) => { const arm = Math.floor(j * 3), rr = Math.sqrt(u) * 2.2, a = rr * 2.2 + arm * TAU / 3 + (v - 0.5) * 0.6; o[0] = Math.cos(a) * rr; o[1] = (v - 0.5) * 0.25 * (2.2 - rr); o[2] = Math.sin(a) * rr }, // galaxy
      (u, v, j, _t, o) => { const f = Math.floor(j * 6), a = u * 2 - 1, b = v * 2 - 1; const p: V3 = f < 2 ? [f ? 1 : -1, a, b] : f < 4 ? [a, f % 2 ? 1 : -1, b] : [a, b, f % 2 ? 1 : -1]; o[0] = p[0] * 1.2; o[1] = p[1] * 1.2; o[2] = p[2] * 1.2 }, // cube shell
      (u, v, _j, _t, o) => { const th = u * TAU, ph = v * Math.PI, rr = 1.2 + 0.6 * Math.sin(5 * th) * Math.sin(ph); o[0] = rr * Math.sin(ph) * Math.cos(th); o[1] = rr * Math.cos(ph); o[2] = rr * Math.sin(ph) * Math.sin(th) }, // flower
      (u, v, _j, _t, o) => { const a = u * TAU, w = (v - 0.5) * 1.2; o[0] = (1.5 + w * Math.cos(a / 2)) * Math.cos(a); o[1] = w * Math.sin(a / 2); o[2] = (1.5 + w * Math.cos(a / 2)) * Math.sin(a) }, // Möbius
      (u, v, j, t, o) => { const a = u * TAU, b = v * TAU, k = 2 + Math.floor(j * 3); o[0] = Math.sin(a * k + t * 0.3) * 1.6; o[1] = Math.sin(b * (k + 1)) * 1.6; o[2] = Math.cos(a + b * k) * 1.6 } // Lissajous web
    ]
    const A: V3 = [0, 0, 0], B: V3 = [0, 0, 0]
    let phase = 0, lastT = 0
    const c = new THREE.Color()
    const order = [0, 2, 4, 1, 6, 3, 8, 5, 7]
    return {
      scene, camera,
      update(f, a, _fft, aspect, stage) {
        camera.aspect = aspect; camera.updateProjectionMatrix()
        const t = f.time
        const dt = Math.min(0.1, Math.max(0, t - lastT)); lastT = t
        // the morph clock: steady drift plus a push on every kick
        phase += dt * (0.03 + f.p[0] * 0.4) + (a.kick ?? 0) * dt * f.p[0] * 2
        const k = Math.floor(phase) % order.length, frac = phase - Math.floor(phase)
        const fa = forms[order[k]], fb = forms[order[(k + 1) % order.length]]
        const sm = frac * frac * (3 - 2 * frac)
        const snd = f.p[1], chaos = f.p[3]
        const snare = a.snare ?? 0, width = a.width ?? 0
        mat.size = 0.012 + f.p[2] * 0.08
        for (let i = 0; i < N; i++) {
          // each point leaves at its own moment, so the change ripples through the cloud
          const d = Math.max(0, Math.min(1, (sm - J[i] * 0.35) / 0.65))
          fa(U[i], V[i], J[i], t, A); fb(U[i], V[i], J[i], t, B)
          let x = A[0] + (B[0] - A[0]) * d, y = A[1] + (B[1] - A[1]) * d, z = A[2] + (B[2] - A[2]) * d
          const rr = Math.hypot(x, y, z) || 1
          // pitch by height, stereo side by x: the band swells where it is heard
          const b = Math.min(63, Math.max(0, Math.round((y / rr * 0.5 + 0.5) * 63)))
          const e = stE(stage, b), pan = stP(stage, b) * 2 - 1
          const side = x / rr
          const g = 1 + snd * e * 0.8 * Math.exp(-((side - pan) ** 2) * 2) + width * 0.15 * snd
          const n = chaos * 0.35 * Math.sin(x * 3 + t * 0.9 + J[i] * 6) * Math.cos(z * 2.3 - t * 0.7)
          const sh = snare * snd * (J[i] - 0.5) * 1.2
          const kk = g + n + sh
          pos[i * 3] = x * kk; pos[i * 3 + 1] = y * kk; pos[i * 3 + 2] = z * kk
          c.setHSL(((f.hue + (y / rr) * 0.15 + phase * 0.05 + e * 0.1) % 1 + 1) % 1, f.sat, 0.12 + 0.45 * e + 0.08)
          colr[i * 3] = c.r; colr[i * 3 + 1] = c.g; colr[i * 3 + 2] = c.b
        }
        geo.attributes.position.needsUpdate = true
        geo.attributes.color.needsUpdate = true
        pts.rotation.y = t * 0.12 + phase * 0.5
        pts.rotation.x = Math.sin(t * 0.07 + phase) * 0.4
      },
      dispose() { disposeScene(scene) }
    }
  }
}

export const SCENE_GENS: Scene3DDef[] = [blocks, particles, terrain, torus, soundstage, city, sphere, swarm, pulseTunnel, metamorph]
