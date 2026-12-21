import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import PartySocket from 'partysocket'
import type { Transform } from '../components/AffineGesture.vue'
import type { GUIControls } from './useGUI'

// Message types (must match server)
interface StateUpdateMessage {
  type: 'state-update'
  clientId: string
  timestamp: number
  payload: {
    controls?: Record<string, unknown>
    transforms?: Record<string, TransformData>
    trackball?: Record<string, TrackballState>
    shapeKeys?: Record<string, Record<string, number>>
  }
}

interface FullStateMessage {
  type: 'full-state'
  clientId: string
  timestamp: number
  payload: RoomState
}

interface SnapshotSyncMessage {
  type: 'snapshot-sync'
  clientId: string
  timestamp: number
  action: 'add' | 'update' | 'delete' | 'reorder'
  snapshot?: SnapshotMetadata
  snapshotId?: string
  fromIndex?: number
  toIndex?: number
}

interface ClientJoinedMessage {
  type: 'client-joined'
  clientId: string
  clientCount: number
  clients?: Array<{ id: string; username?: string }>
}

interface ClientLeftMessage {
  type: 'client-left'
  clientId: string
  clientCount: number
  clients?: Array<{ id: string; username?: string }>
}

// Lock messages for exclusive control
interface LockMessage {
  type: 'lock'
  clientId: string
  timestamp: number
  resourceId: string // 'gesture-1' or 'gesture-2'
  action: 'acquire' | 'release'
}

interface LockStateMessage {
  type: 'lock-state'
  locks: Record<string, string | null> // resourceId → clientId or null
}

interface DriftStartedMessage {
  type: 'drift-started'
  clientId: string
  timestamp: number
  resourceId: string
  linearDriftX: number
  linearDriftY: number
  rotationDrift: number
  transform: TransformData
}

interface DriftCancelledMessage {
  type: 'drift-cancelled'
  clientId: string
  timestamp: number
  resourceId: string
}

interface SnapshotLoadMessage {
  type: 'snapshot-load'
  clientId: string
  timestamp: number
  snapshot: SnapshotMetadata
  duration: number // transition duration in ms
}

interface ThumbnailRequestMessage {
  type: 'thumbnail-request'
  clientId: string
  timestamp: number
  snapshotIds: string[]
}

interface ThumbnailResponseMessage {
  type: 'thumbnail-response'
  clientId: string
  timestamp: number
  thumbnails: Record<string, string> // snapshotId → base64 data URL
}

interface TrailDownMessage {
  type: 'trail-down'
  clientId: string
  timestamp: number
  x: number
  y: number
}

interface TrailMoveMessage {
  type: 'trail-move'
  clientId: string
  timestamp: number
  x: number
  y: number
}

interface TrailUpMessage {
  type: 'trail-up'
  clientId: string
  timestamp: number
}

interface SetUsernameMessage {
  type: 'set-username'
  clientId: string
  timestamp: number
  username: string
}

interface ChatMessageOut {
  type: 'chat-message'
  clientId: string
  timestamp: number
  text: string
  toClientId?: string
}

interface ChatDeliveryMessage {
  type: 'chat-delivery'
  from: string
  fromId: string
  text: string
  isDirect: boolean
  timestamp: number
}

interface ClientListMessage {
  type: 'client-list'
  clients: Array<{ id: string; username?: string }>
}

// Late-joiner live-sync request/response: a newly-connected client asks any peer
// (the elected sync driver) for its *current* live state — including values that
// may be mid-transition (snapshot crossfades) and so wouldn't match the server's
// persisted (stale/target) state.
interface SyncRequestMessage {
  type: 'sync-request'
  clientId: string
  timestamp: number
}

interface SyncStateMessage {
  type: 'sync-state'
  clientId: string
  timestamp: number
  to: string
  payload: {
    controls?: Record<string, unknown>
    transforms?: Record<string, TransformData>
    trackball?: Record<string, TrackballState>
  }
}

type IncomingMessage =
  | StateUpdateMessage
  | FullStateMessage
  | SnapshotSyncMessage
  | ClientJoinedMessage
  | ClientLeftMessage
  | LockStateMessage
  | DriftStartedMessage
  | DriftCancelledMessage
  | SnapshotLoadMessage
  | ThumbnailRequestMessage
  | ThumbnailResponseMessage
  | TrailDownMessage
  | TrailMoveMessage
  | TrailUpMessage
  | ChatDeliveryMessage
  | ClientListMessage
  | SyncRequestMessage
  | SyncStateMessage

// Data structures
export interface TransformData {
  id: string
  translateX: number
  translateY: number
  rotate: number
  scale: number
  scaleX: number
  scaleY: number
  origin: { x: number; y: number }
  inMotion?: boolean
  linearDriftX?: number
  linearDriftY?: number
  rotationDrift?: number
  trackball?: { x: number; y: number; z: number; w: number }
  timestamp?: number
}

interface TrackballState {
  rotation: { x: number; y: number; z: number; w: number }
  velocityX: number
  velocityY: number
  timestamp?: number
}

interface SnapshotMetadata {
  id: string
  timestamp: number
  thumbnail?: string
  transforms: Record<string, TransformData>
  guiControls: Record<string, unknown>
  shapeKeys?: Record<string, Record<string, number>>
  trackball?: Record<string, TrackballState>
}

interface RoomState {
  controls: Record<string, unknown>
  transforms: Record<string, TransformData>
  trackball: Record<string, TrackballState>
  shapeKeys: Record<string, Record<string, number>>
  snapshots: SnapshotMetadata[]
  locks: Record<string, string> // resourceId → clientId for exclusive control
  activeSnapshotId?: string | null
  activeSnapshotDuration?: number
  activeSnapshotLoadTime?: number
}

// Callbacks for applying remote state updates
export interface PartySyncCallbacks {
  onControlsUpdate?: (controls: Partial<GUIControls>) => void
  onTransformUpdate?: (transform: Transform) => void
  onTrackballUpdate?: (envId: string, state: TrackballState) => void
  onShapeKeysUpdate?: (envId: string, values: Record<string, number>) => void
  onSnapshotAdd?: (snapshot: SnapshotMetadata) => void
  onSnapshotUpdate?: (snapshot: SnapshotMetadata) => void
  onSnapshotDelete?: (snapshotId: string) => void
  onSnapshotReorder?: (fromIndex: number, toIndex: number) => void
  onClientCountChange?: (count: number) => void
  onFullState?: (state: RoomState) => void
  onLockStateChange?: (locks: Record<string, string | null>) => void
  onSnapshotLoad?: (snapshot: SnapshotMetadata, duration: number) => void
  onDriftStarted?: (resourceId: string, linearDriftX: number, linearDriftY: number,
    rotationDrift: number, transform: Transform) => void
  onDriftCancelled?: (resourceId: string) => void
  onThumbnailRequest?: (snapshotIds: string[]) => void
  onThumbnailResponse?: (thumbnails: Record<string, string>) => void
  onTrailDown?: (x: number, y: number) => void
  onTrailMove?: (x: number, y: number) => void
  onTrailUp?: () => void
  onClientListUpdate?: (clients: Array<{ id: string; username?: string }>) => void
  onChatMessage?: (from: string, fromId: string, text: string, isDirect: boolean, timestamp: number) => void
  onIdle?: () => void
  onUnknownMessage?: (msg: Record<string, unknown>) => void
  onSyncRequest?: (fromClientId: string) => void
  onSyncState?: (payload: SyncStateMessage['payload']) => void
}

// Debounce helper (trailing edge only — waits for silence before firing)
function debounce<T extends (...args: unknown[]) => void>(
  fn: T,
  ms: number,
): T {
  let timeoutId: ReturnType<typeof setTimeout> | null = null
  return ((...args: unknown[]) => {
    if (timeoutId) clearTimeout(timeoutId)
    timeoutId = setTimeout(() => fn(...args), ms)
  }) as T
}

// Throttle helper (leading + trailing — fires immediately, then at most once per interval)
function throttle<T extends (...args: unknown[]) => void>(
  fn: T,
  ms: number,
): T {
  let lastCallTime = 0
  let timeoutId: ReturnType<typeof setTimeout> | null = null
  return ((...args: unknown[]) => {
    const now = Date.now()
    const elapsed = now - lastCallTime
    if (elapsed >= ms) {
      // Enough time passed — send immediately
      lastCallTime = now
      if (timeoutId) { clearTimeout(timeoutId); timeoutId = null }
      fn(...args)
    } else {
      // Too soon — schedule trailing call with latest data
      if (timeoutId) clearTimeout(timeoutId)
      timeoutId = setTimeout(() => {
        lastCallTime = Date.now()
        timeoutId = null
        fn(...args)
      }, ms - elapsed)
    }
  }) as T
}

export function usePartySync(callbacks: PartySyncCallbacks = {}) {
  const route = useRoute()
  const socket = ref<PartySocket | null>(null)
  const isConnected = ref(false)
  const clientCount = ref(0)
  const clientId = ref<string>('')

  // Idle timer — fires onIdle callback after IDLE_TIMEOUT ms of no send/receive activity
  let idleTimerId: ReturnType<typeof setTimeout> | null = null
  const IDLE_TIMEOUT = 3000

  const resetIdleTimer = () => {
    if (idleTimerId) clearTimeout(idleTimerId)
    idleTimerId = setTimeout(() => { callbacks.onIdle?.() }, IDLE_TIMEOUT)
  }
  const clearIdleTimer = () => {
    if (idleTimerId) { clearTimeout(idleTimerId); idleTimerId = null }
  }

  // Lock state: resourceId → clientId
  const locks = ref<Record<string, string | null>>({})

  // Check if a resource is locked by a remote user (not us)
  const isLockedByRemote = (resourceId: string): boolean => {
    const owner = locks.value[resourceId]
    return !!owner && owner !== clientId.value
  }

  // Check if we own the lock for a resource
  const isLockedByMe = (resourceId: string): boolean => {
    return locks.value[resourceId] === clientId.value
  }

  // Check if we're in a party route
  const isPartyRoute = computed(() => {
    return route.path.startsWith('/party')
  })

  // Get room ID from route (default to 'default' for /party without ID)
  const roomId = computed(() => {
    const id = route.params.roomId as string | undefined
    return id || 'default'
  })

  // PartyKit server URL - in dev, proxy through Vite (same origin) to avoid mixed-content block.
  // Use window.location.host (not hardcoded localhost) so LAN devices (iPad, etc.) that reach
  // the dev server via its local IP still connect to the same host they loaded the page from.
  const getPartyHost = () => {
    if (import.meta.env.DEV) return window.location.host
    return 'touch-fractal-party.cloudflare-pk.workers.dev'
  }

  // Connect to PartyKit room
  const connect = () => {
    if (socket.value || !isPartyRoute.value) return

    const host = getPartyHost()
    socket.value = new PartySocket({
      host,
      room: roomId.value,
      // PartySocket forces ws:// for localhost regardless of page protocol; override
      // so the HTTPS Vite dev server's WSS proxy isn't blocked as mixed content.
      ...(import.meta.env.DEV ? { protocol: 'wss' } : {}),
    })

    socket.value.addEventListener('open', () => {
      isConnected.value = true
      clientId.value = socket.value?.id || ''
      resetIdleTimer()
      console.log(`[PartySync] Connected to room: ${roomId.value}`)
    })

    socket.value.addEventListener('close', () => {
      isConnected.value = false
      console.log('[PartySync] Disconnected')
    })

    socket.value.addEventListener('message', (event: MessageEvent) => {
      handleMessage(event.data)
    })

    socket.value.addEventListener('error', (event: Event) => {
      console.error('[PartySync] WebSocket error:', event)
    })
  }

  // Disconnect from PartyKit room
  const disconnect = () => {
    if (socket.value) {
      clearIdleTimer()
      socket.value.close()
      socket.value = null
      isConnected.value = false
    }
  }

  // Handle incoming messages
  const handleMessage = (data: string) => {
    resetIdleTimer()

    let msg: IncomingMessage
    try {
      msg = JSON.parse(data)
    } catch {
      console.error('[PartySync] Failed to parse message:', data)
      return
    }

    // Handle client-joined/left before self-filter (joining client needs its own count)
    if (msg.type === 'client-joined' || msg.type === 'client-left') {
      clientCount.value = msg.clientCount
      callbacks.onClientCountChange?.(msg.clientCount)
      if (msg.clients) {
        callbacks.onClientListUpdate?.(msg.clients)
      }
      return
    }

    // Handle client-list before self-filter (username updates include self)
    if (msg.type === 'client-list') {
      callbacks.onClientListUpdate?.(msg.clients)
      return
    }

    // Handle chat-delivery before self-filter (sender gets DM echo from server)
    if (msg.type === 'chat-delivery') {
      callbacks.onChatMessage?.(msg.from, msg.fromId, msg.text, msg.isDirect, msg.timestamp)
      return
    }

    // Ignore messages from self
    if ('clientId' in msg && msg.clientId === clientId.value) return

    switch (msg.type) {
      case 'full-state':
        handleFullState(msg)
        break
      case 'state-update':
        handleStateUpdate(msg)
        break
      case 'snapshot-sync':
        handleSnapshotSync(msg)
        break
      case 'lock-state': {
        const activeLocks = clientCount.value <= 1 ? {} : msg.locks
        locks.value = activeLocks
        callbacks.onLockStateChange?.(activeLocks)
        break
      }
      case 'snapshot-load':
        callbacks.onSnapshotLoad?.(msg.snapshot, msg.duration)
        break
      case 'drift-started':
        callbacks.onDriftStarted?.(msg.resourceId, msg.linearDriftX, msg.linearDriftY,
          msg.rotationDrift, msg.transform as Transform)
        break
      case 'drift-cancelled':
        callbacks.onDriftCancelled?.(msg.resourceId)
        break
      case 'thumbnail-request':
        callbacks.onThumbnailRequest?.(msg.snapshotIds)
        break
      case 'thumbnail-response':
        callbacks.onThumbnailResponse?.(msg.thumbnails)
        break
      case 'trail-down':
        callbacks.onTrailDown?.(msg.x, msg.y)
        break
      case 'trail-move':
        callbacks.onTrailMove?.(msg.x, msg.y)
        break
      case 'trail-up':
        callbacks.onTrailUp?.()
        break
      case 'sync-request':
        callbacks.onSyncRequest?.(msg.clientId)
        break
      case 'sync-state':
        callbacks.onSyncState?.(msg.payload)
        break
      // client-joined/client-left handled above (before self-filter)
      default:
        callbacks.onUnknownMessage?.(msg as unknown as Record<string, unknown>)
    }
  }

  const handleFullState = (msg: FullStateMessage) => {
    const { payload } = msg
    console.log('[PartySync] Received full state:', payload)

    // Call the full state callback if provided
    callbacks.onFullState?.(payload)

    // Apply controls
    if (payload.controls && Object.keys(payload.controls).length > 0) {
      callbacks.onControlsUpdate?.(payload.controls as Partial<GUIControls>)
    }

    // Apply transforms
    if (payload.transforms) {
      Object.values(payload.transforms).forEach(transform => {
        callbacks.onTransformUpdate?.(transform as Transform)
      })
    }

    // Apply trackball states
    if (payload.trackball) {
      Object.entries(payload.trackball).forEach(([envId, state]) => {
        callbacks.onTrackballUpdate?.(envId, state)
      })
    }

    // Apply shape keys
    if (payload.shapeKeys) {
      Object.entries(payload.shapeKeys).forEach(([envId, values]) => {
        callbacks.onShapeKeysUpdate?.(envId, values)
      })
    }

    // Add synced snapshots (metadata only)
    if (payload.snapshots) {
      payload.snapshots.forEach(snapshot => {
        callbacks.onSnapshotAdd?.(snapshot)
      })
    }

    // Apply lock state from server (ignore stale locks if we're the only client)
    if (payload.locks) {
      const activeLocks = clientCount.value <= 1 ? {} : payload.locks
      locks.value = activeLocks
      callbacks.onLockStateChange?.(activeLocks)
    }
  }

  const handleStateUpdate = (msg: StateUpdateMessage) => {
    const { payload } = msg

    // Apply controls
    if (payload.controls) {
      callbacks.onControlsUpdate?.(payload.controls as Partial<GUIControls>)
    }

    // Apply transforms
    if (payload.transforms) {
      Object.values(payload.transforms).forEach(transform => {
        callbacks.onTransformUpdate?.(transform as Transform)
      })
    }

    // Apply trackball states
    if (payload.trackball) {
      Object.entries(payload.trackball).forEach(([envId, state]) => {
        callbacks.onTrackballUpdate?.(envId, state)
      })
    }

    // Apply shape keys
    if (payload.shapeKeys) {
      Object.entries(payload.shapeKeys).forEach(([envId, values]) => {
        callbacks.onShapeKeysUpdate?.(envId, values)
      })
    }
  }

  const handleSnapshotSync = (msg: SnapshotSyncMessage) => {
    const { action, snapshot, snapshotId, fromIndex, toIndex } = msg

    switch (action) {
      case 'add':
        if (snapshot) callbacks.onSnapshotAdd?.(snapshot)
        break
      case 'update':
        if (snapshot) callbacks.onSnapshotUpdate?.(snapshot)
        break
      case 'delete':
        if (snapshotId) callbacks.onSnapshotDelete?.(snapshotId)
        break
      case 'reorder':
        if (fromIndex !== undefined && toIndex !== undefined) {
          callbacks.onSnapshotReorder?.(fromIndex, toIndex)
        }
        break
    }
  }

  // Send a message to the server
  const send = (msg: object) => {
    if (!socket.value || !isConnected.value) return
    socket.value.send(JSON.stringify(msg))
    resetIdleTimer()
  }

  // Broadcast control changes (debounced for sliders)
  const pendingControls: Record<string, unknown> = {}

  // Immediate flush (no debounce) for time-sensitive controls
  const flushControlsNow = () => {
    if (Object.keys(pendingControls).length === 0) return
    const msg: StateUpdateMessage = {
      type: 'state-update',
      clientId: clientId.value,
      timestamp: Date.now(),
      payload: { controls: { ...pendingControls } },
    }
    send(msg)
    // Clear pending
    Object.keys(pendingControls).forEach(key => delete pendingControls[key])
  }

  const flushControls = debounce(flushControlsNow, 50) // 50ms debounce for sliders

  const broadcastControlChange = (
    key: string,
    value: unknown,
    immediate = false,
  ) => {
    if (!isConnected.value) return
    pendingControls[key] = value
    if (immediate) {
      // Flush immediately for time-sensitive controls (e.g., transitionTime before transforms)
      // Note: pendingControls is cleared by flushControlsNow, so any pending debounce will be a no-op
      flushControlsNow()
    } else {
      // Debounced for sliders
      flushControls()
    }
  }

  // Broadcast transform updates (16ms throttle — sends immediately, then at ~60fps)
  const pendingTransforms: Record<string, TransformData> = {}
  const flushTransforms = throttle(() => {
    if (Object.keys(pendingTransforms).length === 0) return
    const msg: StateUpdateMessage = {
      type: 'state-update',
      clientId: clientId.value,
      timestamp: Date.now(),
      payload: { transforms: { ...pendingTransforms } },
    }
    send(msg)
    Object.keys(pendingTransforms).forEach(key => delete pendingTransforms[key])
  }, 16) // ~60fps

  const broadcastTransform = (transform: Transform) => {
    if (!isConnected.value) return
    pendingTransforms[transform.id] = transform
    flushTransforms()
  }

  // Broadcast drift-started (one-time, immediate)
  const broadcastDrift = (resourceId: string, linearDriftX: number, linearDriftY: number,
    rotationDrift: number, transform: Transform) => {
    if (!isConnected.value) return
    // Cancel any pending debounced transform for this gesture.
    // The last move frame's transform is still in pendingTransforms and its
    // debounce timer fires AFTER this synchronous call, which would send a
    // stale inMotion:true transform that arrives after drift-started and
    // undoes the remote coasting.
    delete pendingTransforms[resourceId]
    send({
      type: 'drift-started',
      clientId: clientId.value,
      timestamp: Date.now(),
      resourceId,
      linearDriftX,
      linearDriftY,
      rotationDrift,
      transform,
    })
  }

  // Broadcast drift cancellation (immediate, when user starts interacting)
  const broadcastDriftCancel = (resourceId: string) => {
    if (!isConnected.value) return
    send({
      type: 'drift-cancelled',
      clientId: clientId.value,
      timestamp: Date.now(),
      resourceId,
    })
  }

  // Ask peers for their current live state (late-joiner catch-up for in-progress transitions)
  const broadcastSyncRequest = () => {
    if (!isConnected.value) return
    send({
      type: 'sync-request',
      clientId: clientId.value,
      timestamp: Date.now(),
    })
  }

  // Respond to a sync-request with our current live state
  const sendSyncState = (to: string, payload: SyncStateMessage['payload']) => {
    if (!isConnected.value) return
    send({
      type: 'sync-state',
      clientId: clientId.value,
      timestamp: Date.now(),
      to,
      payload,
    })
  }

  // Broadcast trackball state updates
  const pendingTrackball: Record<string, TrackballState> = {}
  const flushTrackball = throttle(() => {
    if (Object.keys(pendingTrackball).length === 0) return
    const msg: StateUpdateMessage = {
      type: 'state-update',
      clientId: clientId.value,
      timestamp: Date.now(),
      payload: { trackball: { ...pendingTrackball } },
    }
    send(msg)
    Object.keys(pendingTrackball).forEach(key => delete pendingTrackball[key])
  }, 16)

  const broadcastTrackball = (envId: string, state: TrackballState) => {
    if (!isConnected.value) return
    pendingTrackball[envId] = state
    flushTrackball()
  }

  // Broadcast shape key updates
  const pendingShapeKeys: Record<string, Record<string, number>> = {}
  const flushShapeKeys = debounce(() => {
    if (Object.keys(pendingShapeKeys).length === 0) return
    const msg: StateUpdateMessage = {
      type: 'state-update',
      clientId: clientId.value,
      timestamp: Date.now(),
      payload: { shapeKeys: { ...pendingShapeKeys } },
    }
    send(msg)
    Object.keys(pendingShapeKeys).forEach(key => delete pendingShapeKeys[key])
  }, 50)

  const broadcastShapeKeys = (
    envId: string,
    values: Record<string, number>,
  ) => {
    if (!isConnected.value) return
    pendingShapeKeys[envId] = values
    flushShapeKeys()
  }

  // Broadcast full snapshot load (immediate, no debounce)
  // Remote clients run handleLoadSnapshot with the same data and duration
  const broadcastSnapshotLoad = (snapshot: SnapshotMetadata, duration: number) => {
    if (!isConnected.value) return
    send({
      type: 'snapshot-load',
      clientId: clientId.value,
      timestamp: Date.now(),
      snapshot,
      duration,
    })
  }

  // Broadcast snapshot operations (immediate, no debounce)
  const broadcastSnapshotAdd = (snapshot: SnapshotMetadata) => {
    if (!isConnected.value) return
    const msg: SnapshotSyncMessage = {
      type: 'snapshot-sync',
      clientId: clientId.value,
      timestamp: Date.now(),
      action: 'add',
      snapshot,
    }
    send(msg)
  }

  const broadcastSnapshotUpdate = (snapshot: SnapshotMetadata) => {
    if (!isConnected.value) return
    const msg: SnapshotSyncMessage = {
      type: 'snapshot-sync',
      clientId: clientId.value,
      timestamp: Date.now(),
      action: 'update',
      snapshot,
    }
    send(msg)
  }

  const broadcastSnapshotDelete = (snapshotId: string) => {
    if (!isConnected.value) return
    const msg: SnapshotSyncMessage = {
      type: 'snapshot-sync',
      clientId: clientId.value,
      timestamp: Date.now(),
      action: 'delete',
      snapshotId,
    }
    send(msg)
  }

  const broadcastSnapshotReorder = (fromIndex: number, toIndex: number) => {
    if (!isConnected.value) return
    const msg: SnapshotSyncMessage = {
      type: 'snapshot-sync',
      clientId: clientId.value,
      timestamp: Date.now(),
      action: 'reorder',
      fromIndex,
      toIndex,
    }
    send(msg)
  }

  // Broadcast thumbnail request (ask peers for missing thumbnails)
  const broadcastThumbnailRequest = (snapshotIds: string[]) => {
    if (!isConnected.value || snapshotIds.length === 0) return
    send({
      type: 'thumbnail-request',
      clientId: clientId.value,
      timestamp: Date.now(),
      snapshotIds,
    })
  }

  // Broadcast thumbnail response (send thumbnails to requesting peer)
  const broadcastThumbnailResponse = (thumbnails: Record<string, string>) => {
    if (!isConnected.value || Object.keys(thumbnails).length === 0) return
    send({
      type: 'thumbnail-response',
      clientId: clientId.value,
      timestamp: Date.now(),
      thumbnails,
    })
  }

  // Trail drawing broadcast functions
  const broadcastTrailDown = (x: number, y: number) => {
    if (!isConnected.value) return
    send({
      type: 'trail-down',
      clientId: clientId.value,
      timestamp: Date.now(),
      x,
      y,
    })
  }

  let pendingTrailMove: { x: number; y: number } | null = null
  const flushTrailMove = throttle(() => {
    if (!pendingTrailMove) return
    send({
      type: 'trail-move',
      clientId: clientId.value,
      timestamp: Date.now(),
      x: pendingTrailMove.x,
      y: pendingTrailMove.y,
    })
    pendingTrailMove = null
  }, 16) // ~60fps

  const broadcastTrailMove = (x: number, y: number) => {
    if (!isConnected.value) return
    pendingTrailMove = { x, y }
    flushTrailMove()
  }

  const broadcastTrailUp = () => {
    if (!isConnected.value) return
    send({
      type: 'trail-up',
      clientId: clientId.value,
      timestamp: Date.now(),
    })
  }

  // Request exclusive lock on a resource (gesture-1 or gesture-2)
  const requestLock = (resourceId: string) => {
    if (!isConnected.value) return
    const msg: LockMessage = {
      type: 'lock',
      clientId: clientId.value,
      timestamp: Date.now(),
      resourceId,
      action: 'acquire',
    }
    send(msg)
  }

  // Release lock on a resource
  const releaseLock = (resourceId: string) => {
    if (!isConnected.value) return
    const msg: LockMessage = {
      type: 'lock',
      clientId: clientId.value,
      timestamp: Date.now(),
      resourceId,
      action: 'release',
    }
    send(msg)
  }

  // Broadcast username to server
  const broadcastSetUsername = (username: string) => {
    if (!isConnected.value) return
    send({
      type: 'set-username',
      clientId: clientId.value,
      timestamp: Date.now(),
      username,
    })
  }

  // Broadcast chat message (broadcast or DM)
  const broadcastChatMessage = (text: string, toClientId?: string) => {
    if (!isConnected.value) return
    send({
      type: 'chat-message',
      clientId: clientId.value,
      timestamp: Date.now(),
      text,
      toClientId,
    })
  }

  // Watch for route changes to connect/disconnect
  watch(
    isPartyRoute,
    inParty => {
      if (inParty) {
        connect()
      } else {
        disconnect()
      }
    },
    { immediate: true },
  )

  // Watch for room ID changes
  watch(roomId, (newRoomId, oldRoomId) => {
    if (newRoomId !== oldRoomId && isPartyRoute.value) {
      disconnect()
      connect()
    }
  })

  // Cleanup on unmount
  onUnmounted(() => {
    disconnect()
  })

  return {
    isConnected,
    isPartyRoute,
    roomId,
    clientCount,
    clientId,
    // Broadcast functions
    broadcastControlChange,
    broadcastTransform,
    broadcastDrift,
    broadcastDriftCancel,
    broadcastTrackball,
    broadcastShapeKeys,
    broadcastSnapshotLoad,
    broadcastSnapshotAdd,
    broadcastSnapshotUpdate,
    broadcastSnapshotDelete,
    broadcastSnapshotReorder,
    broadcastThumbnailRequest,
    broadcastThumbnailResponse,
    broadcastTrailDown,
    broadcastTrailMove,
    broadcastTrailUp,
    broadcastSyncRequest,
    sendSyncState,
    // Chat functions
    broadcastSetUsername,
    broadcastChatMessage,
    // Lock functions for exclusive control
    locks,
    isLockedByRemote,
    isLockedByMe,
    requestLock,
    releaseLock,
    // Manual connect/disconnect (usually automatic via route)
    connect,
    disconnect,
    socket,
  }
}

// Export types for use in other files
export type { TrackballState, SnapshotMetadata, RoomState }
