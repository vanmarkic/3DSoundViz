// Tiny IndexedDB store so dropped media survives reloads.
const DB = 'vj3d-media'
const STORE = 'files'

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => r.result.createObjectStore(STORE)
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  })
}

export interface StoredMedia { id: string; name: string; blob: Blob }

export async function putMedia(m: StoredMedia) {
  const db = await open()
  await new Promise<void>((res, rej) => {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(m, m.id)
    tx.oncomplete = () => res()
    tx.onerror = () => rej(tx.error)
  })
}

export async function deleteMedia(id: string) {
  const db = await open()
  await new Promise<void>((res) => {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).delete(id)
    tx.oncomplete = () => res()
    tx.onerror = () => res()
  })
}

export async function allMedia(): Promise<StoredMedia[]> {
  try {
    const db = await open()
    return await new Promise((res) => {
      const tx = db.transaction(STORE, 'readonly')
      const r = tx.objectStore(STORE).getAll()
      r.onsuccess = () => res(r.result as StoredMedia[])
      r.onerror = () => res([])
    })
  } catch { return [] }
}
