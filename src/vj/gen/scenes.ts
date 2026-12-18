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

export const SCENE_GENS: Scene3DDef[] = [blocks, particles, terrain, torus, soundstage]
