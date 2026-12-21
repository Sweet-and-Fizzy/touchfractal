import { ref } from 'vue'
import LZString from 'lz-string'
import type { Transform } from '../components/AffineGesture.vue'
import type { GUIControls } from './useGUI'
import type { AudiomaticState } from './useAudiomatic'

// Shareable snapshot data (excludes thumbnail to reduce size)
export type ShareableSnapshot = Omit<Snapshot, 'thumbnail'>

export interface Snapshot {
  id: string
  timestamp: number
  thumbnail: string // base64 data URL
  transforms: {
    'gesture-1': Transform
    'gesture-2': Transform
  }
  guiControls: Partial<GUIControls>
  // Per-envelope shape key values (optional for backward compatibility)
  shapeKeys?: {
    env0?: Record<string, number>
    env1?: Record<string, number>
  }
  // Per-envelope GLB trackball rotations (quaternion x,y,z,w) and velocity
  trackball?: {
    env0?: { rotation: { x: number; y: number; z: number; w: number }; velocityX: number; velocityY: number }
    env1?: { rotation: { x: number; y: number; z: number; w: number }; velocityX: number; velocityY: number }
    spiro3d?: { rotation: { x: number; y: number; z: number; w: number }; velocityX: number; velocityY: number }
  }
  // Audiomatic bindings (only enabled params saved)
  audiomatic?: AudiomaticState
}

const DB_NAME = 'touch-fractal-snapshots'
const OLD_DB_NAME = 'affine-gesture-snapshots'
const DB_VERSION = 1
const STORE_NAME = 'snapshots'

// One-time migration from old DB name to new DB name
async function migrateFromOldDB(): Promise<void> {
  // Check if old DB exists by trying to open it
  const oldDB = await new Promise<IDBDatabase | null>((resolve) => {
    const request = indexedDB.open(OLD_DB_NAME, DB_VERSION)
    request.onerror = () => resolve(null)
    request.onsuccess = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.close()
        resolve(null)
        return
      }
      resolve(db)
    }
    request.onupgradeneeded = () => {
      // Old DB doesn't exist — abort (don't create it)
      request.transaction!.abort()
      resolve(null)
    }
  })

  if (!oldDB) return

  // Read all snapshots from old DB
  const oldSnapshots = await new Promise<Snapshot[]>((resolve, reject) => {
    const tx = oldDB.transaction(STORE_NAME, 'readonly')
    const store = tx.objectStore(STORE_NAME)
    const req = store.getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(new Error('Failed to read old snapshots'))
  })

  oldDB.close()

  if (oldSnapshots.length === 0) {
    indexedDB.deleteDatabase(OLD_DB_NAME)
    return
  }

  // Write snapshots into new DB
  const newDB = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onerror = () => reject(new Error('Failed to open new DB for migration'))
    request.onsuccess = () => resolve(request.result)
    request.onupgradeneeded = (event) => {
      const database = (event.target as IDBOpenDBRequest).result
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        const store = database.createObjectStore(STORE_NAME, { keyPath: 'id' })
        store.createIndex('timestamp', 'timestamp', { unique: false })
      }
    }
  })

  const tx = newDB.transaction(STORE_NAME, 'readwrite')
  const store = tx.objectStore(STORE_NAME)
  for (const snapshot of oldSnapshots) {
    store.put(snapshot)
  }

  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(new Error('Failed to write migrated snapshots'))
  })

  newDB.close()

  // Delete old DB
  indexedDB.deleteDatabase(OLD_DB_NAME)
  console.log(`Migrated ${oldSnapshots.length} snapshots from ${OLD_DB_NAME} to ${DB_NAME}`)
}

// Run migration once at module load
const migrationDone = migrateFromOldDB().catch(e => {
  console.warn('Snapshot migration failed:', e)
})

export function useSnapshotDB() {
  const snapshots = ref<Snapshot[]>([])
  const isLoading = ref(false)
  let db: IDBDatabase | null = null

  const openDB = (): Promise<IDBDatabase> => {
    return new Promise((resolve, reject) => {
      if (db) {
        resolve(db)
        return
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION)

      request.onerror = () => {
        reject(new Error('Failed to open IndexedDB'))
      }

      request.onsuccess = () => {
        db = request.result
        resolve(db)
      }

      request.onupgradeneeded = (event) => {
        const database = (event.target as IDBOpenDBRequest).result
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          const store = database.createObjectStore(STORE_NAME, { keyPath: 'id' })
          store.createIndex('timestamp', 'timestamp', { unique: false })
        }
      }
    })
  }

  const loadSnapshots = async (): Promise<Snapshot[]> => {
    isLoading.value = true
    try {
      await migrationDone
      const database = await openDB()
      return new Promise((resolve, reject) => {
        const transaction = database.transaction(STORE_NAME, 'readonly')
        const store = transaction.objectStore(STORE_NAME)
        const index = store.index('timestamp')
        const request = index.getAll()

        request.onsuccess = () => {
          // Reverse so newest snapshots appear first (IndexedDB timestamp index is ascending)
          snapshots.value = (request.result || []).reverse()
          resolve(snapshots.value)
        }

        request.onerror = () => {
          reject(new Error('Failed to load snapshots'))
        }
      })
    } finally {
      isLoading.value = false
    }
  }

  const saveSnapshot = async (snapshot: Snapshot): Promise<void> => {
    const database = await openDB()
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.put(snapshot)

      request.onsuccess = () => {
        snapshots.value.unshift(snapshot)
        resolve()
      }

      request.onerror = () => {
        reject(new Error('Failed to save snapshot'))
      }
    })
  }

  const updateSnapshot = async (snapshot: Snapshot): Promise<void> => {
    const database = await openDB()
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.put(snapshot)

      request.onsuccess = () => {
        // Update existing snapshot in array (use splice for reactivity)
        const index = snapshots.value.findIndex(s => s.id === snapshot.id)
        if (index >= 0) {
          snapshots.value.splice(index, 1, snapshot)
        }
        resolve()
      }

      request.onerror = () => {
        reject(new Error('Failed to update snapshot'))
      }
    })
  }

  const deleteSnapshot = async (id: string): Promise<void> => {
    const database = await openDB()
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.delete(id)

      request.onsuccess = () => {
        snapshots.value = snapshots.value.filter(s => s.id !== id)
        resolve()
      }

      request.onerror = () => {
        reject(new Error('Failed to delete snapshot'))
      }
    })
  }

  const clearAll = async (): Promise<void> => {
    const database = await openDB()
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.clear()

      request.onsuccess = () => {
        snapshots.value = []
        resolve()
      }

      request.onerror = () => {
        reject(new Error('Failed to clear snapshots'))
      }
    })
  }

  const loadPresetSnapshots = async (): Promise<Snapshot[]> => {
    try {
      const base = import.meta.env.BASE_URL // e.g. '/touchfractal/'
      const response = await fetch(`${base}assets/snapshots/snapshots.json`)
      if (!response.ok) return []
      const data = await response.json() as Snapshot[]
      // Resolve relative thumbnail paths to absolute URLs under public/
      return data.map(s => ({
        ...s,
        thumbnail: s.thumbnail ? `${base}assets/snapshots/${s.thumbnail}` : '',
      }))
    } catch (e) {
      console.warn('Failed to load preset snapshots:', e)
      return []
    }
  }

  const deleteByIds = async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return
    const database = await openDB()
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    const store = transaction.objectStore(STORE_NAME)
    for (const id of ids) {
      store.delete(id)
    }
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => {
        snapshots.value = snapshots.value.filter(s => !ids.includes(s.id))
        resolve()
      }
      transaction.onerror = () => reject(new Error('Failed to delete snapshots'))
    })
  }

  const reorderSnapshots = async (fromIndex: number, toIndex: number): Promise<void> => {
    if (fromIndex === toIndex) return
    if (fromIndex < 0 || fromIndex >= snapshots.value.length) return
    if (toIndex < 0 || toIndex >= snapshots.value.length) return

    // Reorder local array
    const [moved] = snapshots.value.splice(fromIndex, 1)
    snapshots.value.splice(toIndex, 0, moved)

    // Update timestamps to reflect new order (use index * 1000 as base, preserving order)
    const database = await openDB()
    const baseTime = Date.now()

    const updates = snapshots.value.map((snapshot, index) => {
      return new Promise<void>((resolve, reject) => {
        const updatedSnapshot = { ...snapshot, timestamp: baseTime + index }
        const transaction = database.transaction(STORE_NAME, 'readwrite')
        const store = transaction.objectStore(STORE_NAME)
        const request = store.put(updatedSnapshot)

        request.onsuccess = () => {
          snapshots.value[index] = updatedSnapshot
          resolve()
        }
        request.onerror = () => reject(new Error('Failed to update snapshot order'))
      })
    })

    await Promise.all(updates)
  }

  return {
    snapshots,
    isLoading,
    loadSnapshots,
    loadPresetSnapshots,
    saveSnapshot,
    updateSnapshot,
    deleteSnapshot,
    deleteByIds,
    clearAll,
    reorderSnapshots
  }
}

// Utility functions for sharing snapshots via URL

/**
 * Round a number to specified decimal places
 */
function round(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals)
  return Math.round(value * factor) / factor
}

/**
 * Recursively process an object, rounding numbers based on key names
 * - Drift values: 6 decimal places (need precision for slow drift)
 * - Most values: 3 decimal places (sufficient for transforms, colors, etc.)
 */
function compactNumbers(obj: unknown): unknown {
  if (obj === null || obj === undefined) return obj
  if (typeof obj === 'number') {
    return round(obj, 3) // Default precision
  }
  if (Array.isArray(obj)) {
    return obj.map(item => compactNumbers(item))
  }
  if (typeof obj === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      if (typeof value === 'number') {
        // Use 6 decimals for drift-related values, 3 for everything else
        const isDrift = key.toLowerCase().includes('drift') ||
                        key.toLowerCase().includes('velocity')
        result[key] = round(value, isDrift ? 6 : 3)
      } else {
        result[key] = compactNumbers(value)
      }
    }
    return result
  }
  return obj
}

/**
 * Create a shareable URL from a snapshot (excludes thumbnail to reduce size)
 * Uses query string (?s=) for better compatibility with messaging apps
 */
export function createShareURL(snapshot: Snapshot): string {
  // Exclude thumbnail, id, and timestamp (not needed for loading)
  const { thumbnail, id, timestamp, ...essentialData } = snapshot

  // Compact numbers to reduce size
  const compacted = compactNumbers(essentialData)

  const json = JSON.stringify(compacted)
  const compressed = LZString.compressToEncodedURIComponent(json)
  const baseURL = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? 'https://touchfractal.com/'
    : `${window.location.origin}${window.location.pathname}`
  return `${baseURL}?s=${compressed}`
}

/**
 * Parse a shared snapshot from the current URL (query string or hash)
 * Supports both ?s= (preferred) and #s= (legacy) formats
 * Returns object with snapshot (if valid) or error message
 */
export function parseShareURL(): { snapshot: ShareableSnapshot | null; error: string | null } {
  // Check query string first (preferred), then hash (legacy)
  const urlParams = new URLSearchParams(window.location.search)
  const queryData = urlParams.get('s')
  const hashData = window.location.hash.startsWith('#s=') ? window.location.hash.slice(3) : null

  const compressed = queryData || hashData
  if (!compressed) {
    return { snapshot: null, error: null }
  }

  // Check if the hash data is empty or truncated
  if (!compressed || compressed.length < 10) {
    return {
      snapshot: null,
      error: 'The shared link appears to be incomplete. The snapshot data may have been cut off when copying or sending the link.'
    }
  }

  try {
    const json = LZString.decompressFromEncodedURIComponent(compressed)
    if (!json) {
      return {
        snapshot: null,
        error: 'Failed to decode the shared link. The link may have been truncated or corrupted during sharing.'
      }
    }
    const snapshot = JSON.parse(json) as ShareableSnapshot

    // Validate that essential fields exist
    if (!snapshot.transforms) {
      return {
        snapshot: null,
        error: 'The shared snapshot data is incomplete. Some required fields are missing.'
      }
    }

    // Generate id and timestamp if missing (stripped for shorter URLs)
    if (!snapshot.id) {
      snapshot.id = `shared-${Date.now()}`
    }
    if (!snapshot.timestamp) {
      snapshot.timestamp = Date.now()
    }

    return { snapshot, error: null }
  } catch (e) {
    console.error('Failed to parse shared snapshot:', e)
    return {
      snapshot: null,
      error: 'Failed to parse the shared link. The link may have been truncated or corrupted during sharing.'
    }
  }
}

/**
 * Clear the share data from the URL without triggering navigation
 * Handles both ?s= (query string) and #s= (hash) formats
 */
export function clearShareURL(): void {
  const urlParams = new URLSearchParams(window.location.search)
  const hasQueryParam = urlParams.has('s')
  const hasHashParam = window.location.hash.startsWith('#s=')

  if (hasQueryParam || hasHashParam) {
    urlParams.delete('s')
    const newSearch = urlParams.toString()
    const newURL = window.location.pathname + (newSearch ? `?${newSearch}` : '')
    history.replaceState(null, '', newURL)
  }
}

/**
 * Shorten a URL using Cloudflare Worker. Falls back to the original URL on any error.
 */
async function shortenURL(longUrl: string, thumbnail?: string): Promise<string> {
  const workerUrl = import.meta.env.VITE_SHORTEN_URL
  if (!workerUrl) return longUrl
  try {
    const resp = await fetch(`${workerUrl}/shorten`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: longUrl, thumbnail }),
    })
    if (!resp.ok) return longUrl
    const data = await resp.json()
    return data.shortUrl || longUrl
  } catch {
    return longUrl
  }
}

/**
 * Share a snapshot using native share API (mobile) or copy to clipboard (desktop)
 * Returns success status and method used
 */
export async function shareSnapshot(snapshot: Snapshot): Promise<{ success: boolean; method: 'share' | 'clipboard' }> {
  const longUrl = createShareURL(snapshot)
  const url = await shortenURL(longUrl, snapshot.thumbnail)

  // Try native share API first (works on mobile and some desktop browsers)
  if (navigator.share) {
    try {
      await navigator.share({
        title: 'Touch Fractal Snapshot',
        url: url
      })
      return { success: true, method: 'share' }
    } catch (e) {
      // User cancelled or share failed, fall through to clipboard
      if ((e as Error).name === 'AbortError') {
        return { success: false, method: 'share' }
      }
    }
  }

  // Fall back to clipboard
  try {
    await navigator.clipboard.writeText(url)
    return { success: true, method: 'clipboard' }
  } catch (e) {
    console.error('Failed to copy to clipboard:', e)
    return { success: false, method: 'clipboard' }
  }
}
