<script setup lang="ts">
import {
  ref,
  shallowRef,
  onMounted,
  onUnmounted,
  toRaw,
  withDefaults,
} from 'vue'
import {
  useSnapshotDB,
  shareSnapshot,
  type Snapshot,
} from '../composables/useSnapshotDB'
import type { Transform } from './AffineGesture.vue'
import type { GUIControls } from '../composables/useGUI'
import type { AudiomaticState } from '../composables/useAudiomatic'
import type { SnapshotMetadata } from '../composables/usePartySync'

interface Props {
  canvasEl: HTMLCanvasElement | null
  requestCapture?: () => Promise<string | null> // Render-synchronized canvas capture
  transforms: () => Map<string, Transform>
  guiControls: GUIControls
  shapeKeys?: {
    env0: Record<string, number>
    env1: Record<string, number>
  }
  trackball?: {
    env0: {
      rotation: { x: number; y: number; z: number; w: number }
      velocityX: number
      velocityY: number
    }
    env1: {
      rotation: { x: number; y: number; z: number; w: number }
      velocityX: number
      velocityY: number
    }
  }
  audiomaticState?: AudiomaticState
  transitionTime?: number // Transition duration in seconds
  selectedSnapshotId?: string | null // ID of currently selected snapshot
  // PartyKit sync functions
  broadcastSnapshotAdd?: (snapshot: SnapshotMetadata) => void
  broadcastSnapshotDelete?: (snapshotId: string) => void
  broadcastSnapshotReorder?: (fromIndex: number, toIndex: number) => void
  preloadSnapshot?: (snapshot: Snapshot) => void
}

const props = withDefaults(defineProps<Props>(), {
  transitionTime: 1.0,
  selectedSnapshotId: null,
  broadcastSnapshotAdd: undefined,
  broadcastSnapshotDelete: undefined,
  broadcastSnapshotReorder: undefined,
  preloadSnapshot: undefined,
})

const emit = defineEmits<{
  loadSnapshot: [snapshot: Snapshot, duration: number]
  snapshotSaved: [snapshotId: string]
}>()

const {
  snapshots,
  loadSnapshots,
  loadPresetSnapshots,
  saveSnapshot,
  updateSnapshot,
  deleteSnapshot,
  deleteByIds,
  reorderSnapshots,
} = useSnapshotDB()
const presetSnapshots = shallowRef<Snapshot[]>([])
let dbLoaded = false
const pendingRemoteSnapshots: SnapshotMetadata[] = []
const isCapturing = ref(false)
const draggedIndex = ref<number | null>(null)
const shareNotification = ref<string | null>(null)

// Keyboard handler for 's' key to take snapshot, Option+S to update selected
// Export all snapshots as JSON + PNG thumbnails to a user-chosen directory
const handleExportSnapshots = async () => {
  if (snapshots.value.length === 0) return

  if (!('showDirectoryPicker' in window)) {
    alert('Export requires a Chromium-based browser (Chrome, Edge).')
    return
  }

  try {
    const dirHandle = await (window as any).showDirectoryPicker({
      mode: 'readwrite',
    })

    // Create thumbnails subdirectory
    const thumbsDir = await dirHandle.getDirectoryHandle('thumbnails', {
      create: true,
    })

    // Save each thumbnail as PNG and build export array
    const exportSnapshots = await Promise.all(
      snapshots.value.map(async snapshot => {
        const { thumbnail, ...data } = snapshot
        const filename = `${snapshot.id}.png`

        if (thumbnail) {
          const response = await fetch(thumbnail)
          const blob = await response.blob()
          const fileHandle = await thumbsDir.getFileHandle(filename, {
            create: true,
          })
          const writable = await fileHandle.createWritable()
          await writable.write(blob)
          await writable.close()
        }

        return { ...data, thumbnail: `thumbnails/${filename}` }
      }),
    )

    // Save JSON
    const jsonHandle = await dirHandle.getFileHandle('snapshots.json', {
      create: true,
    })
    const jsonWritable = await jsonHandle.createWritable()
    await jsonWritable.write(JSON.stringify(exportSnapshots, null, 2))
    await jsonWritable.close()

    console.log(`Exported ${exportSnapshots.length} snapshots`)
    shareNotification.value = `Exported ${exportSnapshots.length} snapshots`
    setTimeout(() => {
      shareNotification.value = null
    }, 2000)
  } catch (e) {
    if ((e as Error).name === 'AbortError') return // User cancelled picker
    console.error('Export failed:', e)
    shareNotification.value = 'Export failed'
    setTimeout(() => {
      shareNotification.value = null
    }, 2000)
  }
}

const handleKeyDown = (event: KeyboardEvent) => {
  // Check for 's' key using code (KeyS) to handle Option+S on Mac which produces 'ß'
  // Skip if target is an input field (let user type in dat.gui inputs)
  const target = event.target as HTMLElement
  const isInputField =
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.isContentEditable

  if (event.code === 'KeyS') {
    if (event.metaKey && event.altKey && event.shiftKey && !isInputField) {
      // Cmd+Option+Shift+S: export all snapshots to disk
      event.preventDefault()
      handleExportSnapshots()
    } else if (event.altKey && props.selectedSnapshotId) {
      // Option+S: update selected snapshot — fires even if a slider has focus
      event.preventDefault()
      handleUpdateSelectedSnapshot()
    } else if (
      !event.altKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !isInputField
    ) {
      // Regular S (without modifiers): create new snapshot
      event.preventDefault()
      handleSnap()
    }
  }

  // Option+D: dedupe — remove IndexedDB snapshots that match preset IDs
  if (
    event.code === 'KeyD' &&
    event.altKey &&
    !event.metaKey &&
    !isInputField
  ) {
    event.preventDefault()
    handleDedupePresets()
  }

  // Option+T: batch populate missing thumbnails
  if (
    event.code === 'KeyT' &&
    event.altKey &&
    !event.metaKey &&
    !isInputField
  ) {
    event.preventDefault()
    handlePopulateThumbnails()
  }
}

// Batch populate thumbnails for snapshots that have missing/empty thumbnails
const handlePopulateThumbnails = async () => {
  if (isCapturing.value) return

  // Collect all snapshots missing thumbnails
  const needsThumbnail = [
    ...snapshots.value.filter(s => !s.thumbnail),
    ...presetSnapshots.value.filter(s => !s.thumbnail),
  ]

  if (needsThumbnail.length === 0) {
    shareNotification.value = 'All snapshots already have thumbnails'
    setTimeout(() => {
      shareNotification.value = null
    }, 2000)
    return
  }

  isCapturing.value = true
  shareNotification.value = `Populating 0/${needsThumbnail.length} thumbnails...`

  try {
    for (let i = 0; i < needsThumbnail.length; i++) {
      const snapshot = needsThumbnail[i]
      shareNotification.value = `Populating ${i + 1}/${needsThumbnail.length} thumbnails...`

      // Load snapshot instantly (duration=0)
      emit('loadSnapshot', snapshot, 0)

      // Wait for render to settle (a few frames)
      await new Promise<void>(resolve => {
        let frames = 3
        const tick = () => {
          if (--frames > 0) {
            requestAnimationFrame(tick)
          } else {
            resolve()
          }
        }
        requestAnimationFrame(tick)
      })

      // Capture canvas
      const thumbnail = await captureCanvas()
      if (!thumbnail) continue

      // Update the snapshot with the new thumbnail
      snapshot.thumbnail = thumbnail

      // Persist to IndexedDB if it's a user snapshot
      const isUserSnapshot = snapshots.value.some(s => s.id === snapshot.id)
      if (isUserSnapshot) {
        await updateSnapshot(snapshot)
      }
    }

    shareNotification.value = `Populated ${needsThumbnail.length} thumbnails`
    setTimeout(() => {
      shareNotification.value = null
    }, 2000)
  } catch (err) {
    console.error('Failed to populate thumbnails:', err)
    shareNotification.value = 'Thumbnail population failed'
    setTimeout(() => {
      shareNotification.value = null
    }, 2000)
  } finally {
    isCapturing.value = false
  }
}

// Remove IndexedDB snapshots that duplicate preset IDs (manual cleanup, not auto)
const handleDedupePresets = async () => {
  const presetIds = new Set(presetSnapshots.value.map(p => p.id))
  const dupeIds = snapshots.value
    .filter(s => presetIds.has(s.id))
    .map(s => s.id)
  if (dupeIds.length > 0) {
    await deleteByIds(dupeIds)
    console.log(
      `Dedupe: removed ${dupeIds.length} IndexedDB snapshots matching presets`,
    )
  } else {
    console.log('Dedupe: no duplicates found')
  }
}

onMounted(async () => {
  // Load presets and user snapshots independently (don't let one failure block the other)
  const [presets] = await Promise.all([
    loadPresetSnapshots().catch(e => {
      console.warn('Preset load failed:', e)
      return [] as Snapshot[]
    }),
    loadSnapshots().catch(e => {
      console.warn('IndexedDB load failed:', e)
      return [] as Snapshot[]
    }),
  ])
  presetSnapshots.value = presets

  // Mark DB as loaded, then process any remote snapshots that arrived during loading
  dbLoaded = true
  if (pendingRemoteSnapshots.length > 0) {
    const pending = pendingRemoteSnapshots.splice(0)
    pending.forEach(processRemoteSnapshot)
  }

  window.addEventListener('keydown', handleKeyDown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeyDown)
})

// Capture canvas thumbnail synchronized with render loop (avoids mid-frame dark captures)
const captureCanvas = async (): Promise<string | null> => {
  // Use render-synchronized capture if available
  if (props.requestCapture) {
    return props.requestCapture()
  }
  // Fallback: direct capture from canvas element
  if (!props.canvasEl) return null
  const thumbCanvas = document.createElement('canvas')
  thumbCanvas.width = 100
  thumbCanvas.height = 100
  const ctx = thumbCanvas.getContext('2d')
  if (!ctx) return null
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(props.canvasEl, 0, 0, 100, 100)
  return thumbCanvas.toDataURL('image/png')
}

const handleSnap = async () => {
  if (isCapturing.value) return
  isCapturing.value = true

  try {
    const thumbnail = await captureCanvas()
    if (!thumbnail) {
      console.error('Failed to capture canvas')
      return
    }

    // Get current transforms
    const gesture1 = props.transforms().get('gesture-1')
    const gesture2 = props.transforms().get('gesture-2')

    if (!gesture1 || !gesture2) {
      console.error('Transforms not available')
      return
    }

    // Use JSON.parse/stringify to create plain objects (IndexedDB can't clone Vue proxies)
    // Exclude inMotion from transforms (runtime state only)
    const { inMotion: inMotion1, ...transform1 } = gesture1
    const { inMotion: inMotion2, ...transform2 } = gesture2

    const snapshot: Snapshot = {
      id: `snapshot-${Date.now()}`,
      timestamp: Date.now(),
      thumbnail,
      transforms: {
        'gesture-1': JSON.parse(JSON.stringify(transform1)),
        'gesture-2': JSON.parse(JSON.stringify(transform2)),
      },
      guiControls: (() => {
        // Exclude runtime/device-specific controls from snapshot
        const {
          camera,
          audioInput,
          showEvents,
          beatSyncEnabled,
          beatsPerAdvance,
          bpmDisplay,
          beatThreshold,
          transitionTime,
          canvasResolution,
          canvasScale,
          trailSize,
          trailInputEnabled,
          env0Rotation,
          env0Scale,
          env0PositionX,
          env0PositionY,
          env1Rotation,
          env1Scale,
          env1PositionX,
          env1PositionY,
          partyUsers,
          partyLocks,
          strobeGuardExposure,
          strobeGuardLuminanceDelta,
          showEnvelopeBorders,
          envelopeBorderOpacity,
          ...controlsToSave
        } = props.guiControls
        delete (controlsToSave as Partial<GUIControls>).interactionTarget
        return JSON.parse(JSON.stringify(controlsToSave))
      })(),
      // Include shape key values only for envelopes where GLB is enabled
      shapeKeys: (() => {
        if (!props.shapeKeys) return undefined
        const result: {
          env0?: Record<string, number>
          env1?: Record<string, number>
        } = {}
        if (props.guiControls.env0UseGLB && props.shapeKeys.env0) {
          result.env0 = JSON.parse(JSON.stringify(props.shapeKeys.env0))
        }
        if (props.guiControls.env1UseGLB && props.shapeKeys.env1) {
          result.env1 = JSON.parse(JSON.stringify(props.shapeKeys.env1))
        }
        return Object.keys(result).length > 0 ? result : undefined
      })(),
      // Include trackball rotations and velocities when GLB or trackball mode is enabled
      trackball: (() => {
        if (!props.trackball) return undefined
        const isTrackballMode =
          props.guiControls.interactionTarget === 'env-trackball'
        const result: Snapshot['trackball'] = {}
        if (props.guiControls.env0UseGLB || isTrackballMode) {
          result.env0 = JSON.parse(JSON.stringify(props.trackball.env0))
        }
        if (props.guiControls.env1UseGLB || isTrackballMode) {
          result.env1 = JSON.parse(JSON.stringify(props.trackball.env1))
        }
        return Object.keys(result).length > 0 ? result : undefined
      })(),
      // Include active audiomatic bindings
      audiomatic:
        props.audiomaticState?.params ||
        props.audiomaticState?.shapeKeys ||
        props.audiomaticState?.controls ||
        props.audiomaticState?.booleans
          ? JSON.parse(JSON.stringify(props.audiomaticState))
          : undefined,
    }

    await saveSnapshot(snapshot)
    console.log('Snapshot saved:', snapshot.id)
    emit('snapshotSaved', snapshot.id)

    // Broadcast snapshot add for party sync (includes thumbnail)
    props.broadcastSnapshotAdd?.(snapshot as SnapshotMetadata)
  } catch (err) {
    console.error('Failed to save snapshot:', err)
  } finally {
    isCapturing.value = false
  }
}

// Update the selected snapshot in place with current state
const handleUpdateSelectedSnapshot = async () => {
  if (isCapturing.value || !props.selectedSnapshotId) return
  isCapturing.value = true

  try {
    const thumbnail = await captureCanvas()
    if (!thumbnail) {
      console.error('Failed to capture canvas')
      return
    }

    // Get current transforms
    const gesture1 = props.transforms().get('gesture-1')
    const gesture2 = props.transforms().get('gesture-2')

    if (!gesture1 || !gesture2) {
      console.error('Transforms not available')
      return
    }

    // Exclude inMotion from transforms (runtime state only)
    const { inMotion: inMotion1, ...transform1 } = gesture1
    const { inMotion: inMotion2, ...transform2 } = gesture2

    // Create updated snapshot with same ID
    const snapshot: Snapshot = {
      id: props.selectedSnapshotId,
      timestamp: Date.now(),
      thumbnail,
      transforms: {
        'gesture-1': JSON.parse(JSON.stringify(transform1)),
        'gesture-2': JSON.parse(JSON.stringify(transform2)),
      },
      guiControls: (() => {
        // Exclude runtime/device-specific controls from snapshot
        const {
          camera,
          audioInput,
          showEvents,
          beatSyncEnabled,
          beatsPerAdvance,
          bpmDisplay,
          beatThreshold,
          transitionTime,
          canvasResolution,
          canvasScale,
          trailSize,
          trailInputEnabled,
          env0Rotation,
          env0Scale,
          env0PositionX,
          env0PositionY,
          env1Rotation,
          env1Scale,
          env1PositionX,
          env1PositionY,
          partyUsers,
          partyLocks,
          strobeGuardExposure,
          strobeGuardLuminanceDelta,
          showEnvelopeBorders,
          envelopeBorderOpacity,
          ...controlsToSave
        } = props.guiControls
        delete (controlsToSave as Partial<GUIControls>).interactionTarget
        return JSON.parse(JSON.stringify(controlsToSave))
      })(),
      shapeKeys: (() => {
        if (!props.shapeKeys) return undefined
        const result: {
          env0?: Record<string, number>
          env1?: Record<string, number>
        } = {}
        if (props.guiControls.env0UseGLB && props.shapeKeys.env0) {
          result.env0 = JSON.parse(JSON.stringify(props.shapeKeys.env0))
        }
        if (props.guiControls.env1UseGLB && props.shapeKeys.env1) {
          result.env1 = JSON.parse(JSON.stringify(props.shapeKeys.env1))
        }
        return Object.keys(result).length > 0 ? result : undefined
      })(),
      trackball: (() => {
        if (!props.trackball) return undefined
        const isTrackballMode =
          props.guiControls.interactionTarget === 'env-trackball'
        const result: Snapshot['trackball'] = {}
        if (props.guiControls.env0UseGLB || isTrackballMode) {
          result.env0 = JSON.parse(JSON.stringify(props.trackball.env0))
        }
        if (props.guiControls.env1UseGLB || isTrackballMode) {
          result.env1 = JSON.parse(JSON.stringify(props.trackball.env1))
        }
        return Object.keys(result).length > 0 ? result : undefined
      })(),
      // Include active audiomatic bindings
      audiomatic:
        props.audiomaticState?.params ||
        props.audiomaticState?.shapeKeys ||
        props.audiomaticState?.controls ||
        props.audiomaticState?.booleans
          ? JSON.parse(JSON.stringify(props.audiomaticState))
          : undefined,
    }

    await updateSnapshot(snapshot)
    // Also update presetSnapshots in memory if this is a preset being resaved
    const presetIdx = presetSnapshots.value.findIndex(s => s.id === snapshot.id)
    if (presetIdx >= 0) {
      const updated = [...presetSnapshots.value]
      updated[presetIdx] = snapshot
      presetSnapshots.value = updated
    }
    console.log('Snapshot updated:', snapshot.id)
  } catch (err) {
    console.error('Failed to update snapshot:', err)
  } finally {
    isCapturing.value = false
  }
}

const handleLoadSnapshot = (snapshot: Snapshot) => {
  emit('loadSnapshot', snapshot, props.transitionTime * 1000) // Convert seconds to ms
}

// iOS: draggable="true" divs eat the first tap (enters drag-ready state) — click fires on tap 2.
// Detect taps via touchstart/touchend and fire load directly.
// On iOS, touchend + e.preventDefault() should suppress the 300ms-delayed synthetic click,
// but it's unreliable in Safari. Use a timestamp guard on @click as a backstop.
let tapStartX = 0,
  tapStartY = 0
let lastTouchLoadTime = 0

const handleSnapshotTouchStart = (e: TouchEvent) => {
  tapStartX = e.touches[0].clientX
  tapStartY = e.touches[0].clientY
}
const handleSnapshotTouchEnd = (e: TouchEvent, snapshot: Snapshot) => {
  // Let button children handle their own click — don't preventDefault or they'll be suppressed on iOS
  if ((e.target as Element).closest('button')) return
  const dx = Math.abs(e.changedTouches[0].clientX - tapStartX)
  const dy = Math.abs(e.changedTouches[0].clientY - tapStartY)
  if (dx < 10 && dy < 10) {
    e.preventDefault()
    lastTouchLoadTime = Date.now()
    handleLoadSnapshot(snapshot)
  }
}
// Guard for @click: skip if touchend already fired this tap (prevents double-load on iOS)
const handleSnapshotClick = (snapshot: Snapshot) => {
  if (Date.now() - lastTouchLoadTime < 500) return
  handleLoadSnapshot(snapshot)
}

const pendingDeleteSnapshot = ref<Snapshot | null>(null)
const pendingDeleteRect = ref<{ left: number; top: number; width: number; height: number } | null>(null)
let lastDeleteClickTime = 0
let lastDeleteClickId = ''

const handleDeleteSnapshot = (event: MouseEvent | TouchEvent, snapshot: Snapshot) => {
  event.stopPropagation()
  const now = Date.now()
  const isDoubleClick = now - lastDeleteClickTime < 400 && lastDeleteClickId === snapshot.id
  lastDeleteClickTime = now
  lastDeleteClickId = snapshot.id
  if (isDoubleClick) {
    pendingDeleteSnapshot.value = null
    pendingDeleteRect.value = null
    confirmDelete(snapshot)
  } else {
    const el = (event.target as Element).closest('.snapshot-button')
    pendingDeleteRect.value = el ? el.getBoundingClientRect() : null
    pendingDeleteSnapshot.value = snapshot
  }
}

const confirmDelete = async (snapshot: Snapshot) => {
  pendingDeleteSnapshot.value = null
  pendingDeleteRect.value = null
  await deleteSnapshot(snapshot.id)
  props.broadcastSnapshotDelete?.(snapshot.id)
}

const cancelDelete = () => {
  pendingDeleteSnapshot.value = null
  pendingDeleteRect.value = null
}

const handleShareSnapshot = async (event: MouseEvent | TouchEvent, snapshot: Snapshot) => {
  event.stopPropagation()
  const result = await shareSnapshot(snapshot)
  if (result.success) {
    shareNotification.value =
      result.method === 'share' ? 'Shared!' : 'Link copied!'
    setTimeout(() => {
      shareNotification.value = null
    }, 2000)
  } else {
    shareNotification.value = 'Failed to share'
    setTimeout(() => {
      shareNotification.value = null
    }, 2000)
  }
}

// Drag and drop handlers for reordering
const handleDragStart = (event: DragEvent, index: number) => {
  draggedIndex.value = index
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', index.toString())
  }
}

const handleDragOver = (event: DragEvent) => {
  event.preventDefault()
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'move'
  }
}

const handleDrop = async (event: DragEvent, toIndex: number) => {
  event.preventDefault()
  if (draggedIndex.value !== null && draggedIndex.value !== toIndex) {
    const fromIndex = draggedIndex.value
    await reorderSnapshots(fromIndex, toIndex)
    // Broadcast snapshot reorder for party sync
    props.broadcastSnapshotReorder?.(fromIndex, toIndex)
  }
  draggedIndex.value = null
}

const handleDragEnd = () => {
  draggedIndex.value = null
}

// Handle remote snapshot operations (from other clients via party sync)
const addRemoteSnapshot = (snapshotMetadata: SnapshotMetadata) => {
  // Buffer if IndexedDB hasn't loaded yet (prevents race where dupe check fails)
  if (!dbLoaded) {
    pendingRemoteSnapshots.push(snapshotMetadata)
    return
  }
  processRemoteSnapshot(snapshotMetadata)
}

const processRemoteSnapshot = (snapshotMetadata: SnapshotMetadata) => {
  // Skip if we already have this snapshot locally (IndexedDB or presets)
  if (snapshots.value.some(s => s.id === snapshotMetadata.id)) return
  if (presetSnapshots.value.some(s => s.id === snapshotMetadata.id)) return

  const snapshot: Snapshot = {
    id: snapshotMetadata.id,
    timestamp: snapshotMetadata.timestamp,
    thumbnail: snapshotMetadata.thumbnail || '',
    transforms: snapshotMetadata.transforms as Snapshot['transforms'],
    guiControls: snapshotMetadata.guiControls as Snapshot['guiControls'],
    shapeKeys: snapshotMetadata.shapeKeys,
    trackball: snapshotMetadata.trackball as Snapshot['trackball'],
  }
  // Persist to IndexedDB (saveSnapshot also adds to in-memory snapshots.value)
  saveSnapshot(snapshot)
  console.log('Added remote snapshot:', snapshot.id)
}

const deleteRemoteSnapshot = (snapshotId: string) => {
  const index = snapshots.value.findIndex(s => s.id === snapshotId)
  if (index >= 0) {
    snapshots.value.splice(index, 1)
    deleteSnapshot(snapshotId)
    console.log('Deleted remote snapshot:', snapshotId)
  }
}

const reorderRemoteSnapshots = (fromIndex: number, toIndex: number) => {
  if (fromIndex >= 0 && fromIndex < snapshots.value.length) {
    const [removed] = snapshots.value.splice(fromIndex, 1)
    if (removed) {
      snapshots.value.splice(toIndex, 0, removed)
      console.log('Reordered remote snapshots:', fromIndex, '->', toIndex)
    }
  }
}

const updateSnapshotThumbnail = (id: string, thumbnail: string) => {
  const snapshot = snapshots.value.find(s => s.id === id)
  if (snapshot && !snapshot.thumbnail) {
    snapshot.thumbnail = thumbnail
  }
}

// Expose methods for external access (beat sync and party sync)
defineExpose({
  getSnapshots: () => [...snapshots.value, ...presetSnapshots.value],
  addRemoteSnapshot,
  deleteRemoteSnapshot,
  reorderRemoteSnapshots,
  updateSnapshotThumbnail,
})
</script>

<template>
  <div class="snapshot-panel">
    <button class="snap-button" @click="handleSnap" :disabled="isCapturing">
      snap
    </button>

    <div class="snapshots-container">
      <!-- User snapshots (top, draggable, deletable) -->
      <div
        v-for="(snapshot, index) in snapshots"
        :key="snapshot.id"
        v-memo="[
          snapshot.id === props.selectedSnapshotId,
          draggedIndex === index,
        ]"
        :class="[
          'snapshot-button',
          {
            selected: snapshot.id === props.selectedSnapshotId,
            dragging: draggedIndex === index,
          },
        ]"
        :style="{ backgroundImage: `url(${snapshot.thumbnail})` }"
        draggable="true"
        @click="handleSnapshotClick(snapshot)"
        @mousedown="() => props.preloadSnapshot?.(snapshot)"
        @touchstart.passive="
          e => {
            handleSnapshotTouchStart(e)
            props.preloadSnapshot?.(snapshot)
          }
        "
        @touchend="e => handleSnapshotTouchEnd(e, snapshot)"
        @dragstart="e => handleDragStart(e, index)"
        @dragover="handleDragOver"
        @drop="e => handleDrop(e, index)"
        @dragend="handleDragEnd"
        :title="new Date(snapshot.timestamp).toLocaleString()"
      >
        <button
          class="share-button"
          @click="e => handleShareSnapshot(e, snapshot)"
          @touchend.stop.prevent="e => handleShareSnapshot(e, snapshot)"
          title="Share snapshot link"
        >
          ↗
        </button>
        <button
          class="delete-button"
          @click="e => handleDeleteSnapshot(e, snapshot)"
          @touchend.stop.prevent="e => handleDeleteSnapshot(e, snapshot)"
          @dblclick.stop
        >
          ×
        </button>
      </div>

      <!-- Divider between user and preset snapshots -->
      <div
        v-if="snapshots.length > 0 && presetSnapshots.length > 0"
        class="snapshot-divider"
      >
        <span>presets</span>
      </div>

      <!-- Preset snapshots (bottom, no delete button) -->
      <div
        v-for="snapshot in presetSnapshots"
        :key="'preset-' + snapshot.id"
        v-memo="[snapshot.id === props.selectedSnapshotId]"
        :class="[
          'snapshot-button',
          'preset',
          {
            selected: snapshot.id === props.selectedSnapshotId,
          },
        ]"
        :style="{ backgroundImage: `url(${snapshot.thumbnail})` }"
        @click="handleSnapshotClick(snapshot)"
        @mousedown="() => props.preloadSnapshot?.(snapshot)"
        @touchstart.passive="
          e => {
            handleSnapshotTouchStart(e)
            props.preloadSnapshot?.(snapshot)
          }
        "
        @touchend="e => handleSnapshotTouchEnd(e, snapshot)"
        :title="new Date(snapshot.timestamp).toLocaleString()"
      >
        <button
          class="share-button"
          @click="e => handleShareSnapshot(e, snapshot)"
          title="Share snapshot link"
        >
          ↗
        </button>
      </div>
    </div>
    <div v-if="shareNotification" class="share-notification">
      {{ shareNotification }}
    </div>

    <div
      v-if="pendingDeleteSnapshot && pendingDeleteRect"
      class="delete-confirm-overlay"
      :style="{
        left: pendingDeleteRect.left + 'px',
        top: pendingDeleteRect.top + 'px',
        width: pendingDeleteRect.width + 'px',
        height: pendingDeleteRect.height + 'px',
      }"
      @click.stop
      @touchend.stop
    >
      <button
        class="delete-confirm-yes"
        @click.stop="confirmDelete(pendingDeleteSnapshot)"
        @touchend.stop.prevent="confirmDelete(pendingDeleteSnapshot)"
      >delete</button>
      <button
        class="delete-confirm-no"
        @click.stop="cancelDelete"
        @touchend.stop.prevent="cancelDelete"
      >cancel</button>
    </div>
  </div>
</template>

<style scoped>
.snapshot-panel {
  position: fixed;
  top: 0px;
  left: 0px;
  width: 320px;
  max-height: calc(100vh - 20px);
  overflow-y: hidden;
  z-index: 10000;
  display: flex;
  flex-direction: column;
  gap: 5px;
  pointer-events: auto;
  background-color: #000000aa;
  transform: translateX(0);
  transition: transform 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94);
  &.panel-hidden { transform: translateX(calc(-100% - 20px)); }
  &::-webkit-scrollbar {
    width: 5px;
    background-color: black;
  }
  &::-webkit-scrollbar-thumb {
    background-color: #555;
    border-radius: 10px;
  }
}

.snapshot-panel:hover {
  overflow-y: auto;
}

.snap-button {
  position: sticky;
  top: 0px;
  left: 0px;
  width: 310px;
  height: 60px;
  flex-shrink: 0;
  background: rgba(0, 0, 0, 0.7);
  border: 2px solid rgba(255, 255, 255, 0.5);
  color: white;
  font-size: 14px;
  font-weight: bold;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition:
    background 0.2s,
    border-color 0.2s;
  z-index: 10001;
  box-sizing: border-box;
}

.snap-button:hover {
  background: rgba(0, 0, 0, 0.9);
  border-color: rgba(255, 255, 255, 0.8);
}

.snap-button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.snapshots-container {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.snapshot-button {
  width: 100px;
  height: 100px;
  background-size: cover;
  background-position: center;
  border: 2px solid rgba(128, 128, 128, 0.7);
  cursor: pointer;
  position: relative;
  z-index: 0;
  transition:
    border-color 0.2s,
    transform 0.2s;
}

.snapshot-button:hover {
  border-color: rgba(200, 200, 200, 1);
  transform: scale(1.05);
}

@media (pointer: coarse) {
  .snapshot-button:hover {
    transform: none;
  }
}

.snapshot-button.selected {
  border-color: rgba(255, 255, 255, 1);
}

.snapshot-button.preset {
  border-style: dashed;
}

.snapshot-button.dragging {
  opacity: 0.5;
  transform: scale(0.95);
}

.snapshot-button {
  cursor: grab;
}

.snapshot-button:active {
  cursor: grabbing;
}

.delete-button {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 20px;
  height: 20px;
  background: rgba(255, 0, 0, 0.7);
  border: none;
  border-radius: 50%;
  color: white;
  font-size: 12px;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.2s;
  display: flex;
  align-items: center;
  justify-content: center;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

.snapshot-button:hover .delete-button {
  opacity: 1;
}

.delete-button:hover {
  background: rgba(255, 0, 0, 1);
}

.share-button {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 20px;
  height: 20px;
  background: rgba(0, 128, 255, 0.7);
  border: none;
  border-radius: 50%;
  color: white;
  font-size: 12px;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.2s;
  display: flex;
  align-items: center;
  justify-content: center;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

.snapshot-button:hover .share-button {
  opacity: 1;
}

.share-button:hover {
  background: rgba(0, 128, 255, 1);
}

@media (pointer: coarse) {
  .delete-button,
  .share-button {
    opacity: 0;
    width: 34px;
    height: 34px;
    font-size: 17px;
    border-radius: 50%;
  }

  .delete-button {
    top: 4px;
    right: 4px;
    background: rgba(255, 0, 0, 0.88);
  }

  .share-button {
    top: 4px;
    left: 4px;
    background: rgba(0, 128, 255, 0.88);
  }

  .snapshot-button.selected .delete-button,
  .snapshot-button.selected .share-button {
    opacity: 1;
  }
}

.delete-confirm-overlay {
  position: fixed;
  z-index: 20000;
  background: rgba(0, 0, 0, 0.82);
  border-radius: 6px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
}

.delete-confirm-yes,
.delete-confirm-no {
  width: 72px;
  padding: 5px 0;
  border: none;
  border-radius: 4px;
  font-size: 11px;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

.delete-confirm-yes {
  background: rgba(200, 40, 40, 0.9);
  color: white;
}

.delete-confirm-no {
  background: rgba(70, 70, 70, 0.9);
  color: white;
}

.snapshot-divider {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
}

.snapshot-divider::before,
.snapshot-divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: rgba(255, 255, 255, 0.2);
}

.snapshot-divider span {
  color: rgba(255, 255, 255, 0.4);
  font-size: 11px;
  text-transform: lowercase;
  white-space: nowrap;
}

.share-notification {
  position: fixed;
  bottom: 20px;
  left: 50%;
  transform: translateX(-50%);
  background: rgba(0, 0, 0, 0.8);
  color: white;
  padding: 10px 20px;
  border-radius: 5px;
  font-size: 14px;
  z-index: 10002;
  animation: fadeIn 0.2s ease-out;
}

@keyframes fadeIn {
  from {
    opacity: 0;
    transform: translateX(-50%) translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }
}

/* Smartphone: single column layout */
@media (max-width: 600px) {
  .snapshot-panel {
    width: 110px;
  }

  .snap-button {
    width: 100px;
    height: 45px;
  }

  .snapshots-container {
    flex-direction: column;
    flex-wrap: nowrap;
  }
}
</style>
