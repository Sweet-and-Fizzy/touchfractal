import { Server, routePartykitRequest } from 'partyserver'
import type { Connection } from 'partyserver'

// Message types for state synchronization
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

interface TrailMessage {
  type: 'trail-down' | 'trail-move' | 'trail-up'
  clientId: string
  timestamp: number
  x?: number
  y?: number
}

interface SetUsernameMessage {
  type: 'set-username'
  clientId: string
  timestamp: number
  username: string
}

interface ChatMessage {
  type: 'chat-message'
  clientId: string
  timestamp: number
  text: string
  toClientId?: string // undefined = broadcast, set = DM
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

interface VoiceJoinMessage {
  type: 'voice-join'
  clientId: string
}
interface VoiceLeaveMessage {
  type: 'voice-leave'
  clientId: string
}
interface VoiceOfferMessage {
  type: 'voice-offer'
  clientId: string
  to: string
  sdp: RTCSessionDescriptionInit
}
interface VoiceAnswerMessage {
  type: 'voice-answer'
  clientId: string
  to: string
  sdp: RTCSessionDescriptionInit
}
interface VoiceIceMessage {
  type: 'voice-ice'
  clientId: string
  to: string
  candidate: RTCIceCandidateInit
}

interface AudioHostStartMessage { type: 'audio-host-start'; clientId: string }
interface AudioHostStopMessage { type: 'audio-host-stop'; clientId: string }
interface AudioOffsetsMessage { type: 'audio-offsets'; clientId: string; offsets: Record<string, number> }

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

type IncomingMessage = StateUpdateMessage | SnapshotSyncMessage | LockMessage | DriftStartedMessage | DriftCancelledMessage | SnapshotLoadMessage | ThumbnailRequestMessage | ThumbnailResponseMessage | TrailMessage | SetUsernameMessage | ChatMessage | VoiceJoinMessage | VoiceLeaveMessage | VoiceOfferMessage | VoiceAnswerMessage | VoiceIceMessage | AudioHostStartMessage | AudioHostStopMessage | AudioOffsetsMessage | SyncRequestMessage | SyncStateMessage

type OutgoingMessage =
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
  | TrailMessage
  | ClientListMessage
  | ChatDeliveryMessage
  | SyncRequestMessage
  | SyncStateMessage

// Data structures matching the app's types
interface TransformData {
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
  locks: Record<string, string> // resourceId → clientId (for exclusive control)
  activeSnapshotId?: string | null
  activeSnapshotDuration?: number
  activeSnapshotLoadTime?: number
}

type Env = { Main: DurableObjectNamespace<TouchFractalParty> }

export class TouchFractalParty extends Server<Env> {
  // Ephemeral username map (not persisted — tied to connection lifecycle)
  usernames: Record<string, string> = {}

  // Ephemeral voice participant set (connection IDs of clients in voice chat)
  voiceParticipants: Set<string> = new Set()

  private getClientList(): Array<{ id: string; username?: string }> {
    return [...this.getConnections()].map(c => ({
      id: c.id,
      username: this.usernames[c.id] || undefined,
    }))
  }

  // In-memory room state
  state: RoomState = {
    controls: {},
    transforms: {},
    trackball: {
      env0: { rotation: { x: 0, y: 0, z: 0, w: 1 }, velocityX: 0, velocityY: 0 },
      env1: { rotation: { x: 0, y: 0, z: 0, w: 1 }, velocityX: 0, velocityY: 0 },
    },
    shapeKeys: {
      env0: {},
      env1: {},
    },
    snapshots: [],
    locks: {}, // resourceId → clientId for exclusive control
  }

  async onStart() {
    // Load persisted state from storage
    const stored = await this.ctx.storage.get<RoomState>('state')
    if (stored) {
      this.state = {
        ...stored,
        // Always start with empty locks — no connections exist at onStart
        locks: {},
      }
    }
  }

  async onConnect(connection: Connection) {
    // Clean up stale locks from connections that no longer exist
    const activeIds = new Set([...this.getConnections()].map(c => c.id))
    let staleLocks = false
    for (const [resourceId, owner] of Object.entries(this.state.locks)) {
      if (!activeIds.has(owner)) {
        delete this.state.locks[resourceId]
        staleLocks = true
      }
    }
    if (staleLocks) {
      this.broadcastLockState()
    }

    // Send full state to late-joiners
    const fullStateMsg: FullStateMessage = {
      type: 'full-state',
      clientId: 'server',
      timestamp: Date.now(),
      payload: this.state,
    }
    connection.send(JSON.stringify(fullStateMsg))

    // Notify all clients about new connection
    const joinedMsg: ClientJoinedMessage = {
      type: 'client-joined',
      clientId: connection.id,
      clientCount: [...this.getConnections()].length,
      clients: this.getClientList(),
    }
    this.broadcast(JSON.stringify(joinedMsg))
  }

  onClose(connection: Connection) {
    // Release all locks held by disconnected client
    let locksChanged = false
    for (const [resourceId, owner] of Object.entries(this.state.locks)) {
      if (owner === connection.id) {
        delete this.state.locks[resourceId]
        locksChanged = true
      }
    }
    if (locksChanged) {
      this.broadcastLockState()
    }

    // Clean up voice participant if they were in voice chat
    if (this.voiceParticipants.has(connection.id)) {
      this.voiceParticipants.delete(connection.id)
      this.broadcast(JSON.stringify({ type: 'voice-left', clientId: connection.id }), [connection.id])
    }

    // Clean up username
    delete this.usernames[connection.id]

    // Notify all clients about disconnection
    const leftMsg: ClientLeftMessage = {
      type: 'client-left',
      clientId: connection.id,
      clientCount: [...this.getConnections()].length,
      clients: this.getClientList(),
    }
    this.broadcast(JSON.stringify(leftMsg))
  }

  // Handle lock acquire/release
  private handleLock(msg: LockMessage, sender: Connection) {
    const { resourceId, action } = msg

    if (action === 'acquire') {
      // Grant if unlocked or already owned by requester
      const currentOwner = this.state.locks[resourceId]
      if (!currentOwner || currentOwner === sender.id) {
        this.state.locks[resourceId] = sender.id
        this.broadcastLockState()
      }
      // If locked by someone else, silently ignore (first-come-first-serve)
    } else if (action === 'release') {
      // Only release if owned by sender
      if (this.state.locks[resourceId] === sender.id) {
        delete this.state.locks[resourceId]
        this.broadcastLockState()
      }
    }
  }

  // Handle set-username: update map and broadcast updated client list
  private handleSetUsername(msg: SetUsernameMessage, sender: Connection) {
    if (msg.username) {
      this.usernames[sender.id] = msg.username
    } else {
      delete this.usernames[sender.id]
    }
    const listMsg: ClientListMessage = {
      type: 'client-list',
      clients: this.getClientList(),
    }
    this.broadcast(JSON.stringify(listMsg))
  }

  // Handle chat message: resolve sender name and deliver
  private handleChatMessage(msg: ChatMessage, sender: Connection) {
    const fromName = this.usernames[sender.id] || sender.id
    const delivery: ChatDeliveryMessage = {
      type: 'chat-delivery',
      from: fromName,
      fromId: sender.id,
      text: msg.text,
      isDirect: !!msg.toClientId,
      timestamp: Date.now(),
    }

    if (msg.toClientId) {
      // DM: send to recipient + echo to sender
      for (const conn of this.getConnections()) {
        if (conn.id === msg.toClientId) {
          conn.send(JSON.stringify(delivery))
          break
        }
      }
      // Echo to sender so they see their own DM in the log
      sender.send(JSON.stringify(delivery))
    } else {
      // Broadcast to all EXCEPT sender (sender adds own message locally)
      this.broadcast(JSON.stringify(delivery), [sender.id])
    }
  }

  // Route a message to a specific client by connection ID
  private routeToClient(to: string, msg: object) {
    for (const conn of this.getConnections()) {
      if (conn.id === to) {
        conn.send(JSON.stringify(msg))
        break
      }
    }
  }

  // Broadcast current lock state to all clients
  private broadcastLockState() {
    const msg: LockStateMessage = {
      type: 'lock-state',
      locks: this.state.locks,
    }
    this.broadcast(JSON.stringify(msg))
  }

  async onMessage(sender: Connection, message: string) {
    let parsed: IncomingMessage
    try {
      parsed = JSON.parse(message)
    } catch {
      console.error('Failed to parse message:', message)
      return
    }

    switch (parsed.type) {
      case 'state-update':
        this.handleStateUpdate(parsed, sender)
        break
      case 'snapshot-sync':
        await this.handleSnapshotSync(parsed, sender)
        break
      case 'lock':
        this.handleLock(parsed, sender)
        break
      case 'drift-started':
        // Broadcast drift to all other clients (transient, no state storage)
        this.broadcast(JSON.stringify(parsed), [sender.id])
        break
      case 'drift-cancelled':
        // Broadcast drift cancellation to all other clients
        this.broadcast(JSON.stringify(parsed), [sender.id])
        break
      case 'snapshot-load':
        await this.handleSnapshotLoad(parsed, sender)
        break
      case 'thumbnail-request':
      case 'thumbnail-response':
      case 'trail-down':
      case 'trail-move':
      case 'trail-up':
      case 'audio-host-start':
      case 'audio-host-stop':
      case 'audio-offsets':
        // Pure relay — broadcast to all other clients, no storage
        this.broadcast(JSON.stringify(parsed), [sender.id])
        break
      case 'set-username':
        this.handleSetUsername(parsed, sender)
        break
      case 'chat-message':
        this.handleChatMessage(parsed, sender)
        break
      case 'voice-join':
        this.voiceParticipants.add(sender.id)
        this.broadcast(JSON.stringify({ type: 'voice-joined', clientId: sender.id }), [sender.id])
        break
      case 'voice-leave':
        this.voiceParticipants.delete(sender.id)
        this.broadcast(JSON.stringify({ type: 'voice-left', clientId: sender.id }), [sender.id])
        break
      case 'voice-offer':
      case 'voice-answer':
      case 'voice-ice':
      case 'sync-state':
        this.routeToClient(parsed.to, parsed)
        break
      case 'sync-request':
        // Pure relay — the elected sync driver among existing clients responds
        // directly to the requester via sync-state.
        this.broadcast(JSON.stringify(parsed), [sender.id])
        break
      default:
        console.warn('Unknown message type:', (parsed as { type: string }).type)
    }
  }

  // Debounce timer for persisting room state to storage
  private persistTimer: ReturnType<typeof setTimeout> | null = null

  // Schedule a write of the full room state to durable storage. State (which can
  // include snapshot thumbnails, megabytes in size) arrives via trackball/transform
  // updates at up to 60Hz during drags — awaiting storage.put on every one of those
  // backs up message processing for the whole room, causing sync to lag and then
  // catch up in bursts. Coalesce into at most one write per second instead.
  private schedulePersist() {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.ctx.storage.put('state', this.state)
    }, 1000)
  }

  private handleStateUpdate(msg: StateUpdateMessage, sender: Connection) {
    const { payload } = msg

    // Broadcast to all other clients FIRST (low latency)
    this.broadcast(JSON.stringify(msg), [sender.id])

    // Merge state updates
    if (payload.controls) {
      this.state.controls = { ...this.state.controls, ...payload.controls }
    }
    if (payload.transforms) {
      this.state.transforms = { ...this.state.transforms, ...payload.transforms }
    }
    if (payload.trackball) {
      // Stamp with server-receipt time so late-joiners can compute how much
      // continuous drift has elapsed since this rotation was last seen live.
      const stamped: Record<string, TrackballState> = {}
      for (const [envId, tb] of Object.entries(payload.trackball)) {
        stamped[envId] = { ...tb, timestamp: Date.now() }
      }
      this.state.trackball = { ...this.state.trackball, ...stamped }
    }
    if (payload.shapeKeys) {
      this.state.shapeKeys = { ...this.state.shapeKeys, ...payload.shapeKeys }
    }

    this.schedulePersist()
  }

  private async handleSnapshotSync(msg: SnapshotSyncMessage, sender: Connection) {
    const { action, snapshot, snapshotId, fromIndex, toIndex } = msg

    switch (action) {
      case 'add':
        if (snapshot) {
          this.state.snapshots.push(snapshot)
        }
        break
      case 'update':
        if (snapshot) {
          const updateIdx = this.state.snapshots.findIndex(s => s.id === snapshot.id)
          if (updateIdx >= 0) {
            this.state.snapshots[updateIdx] = snapshot
          }
        }
        break
      case 'delete':
        if (snapshotId) {
          this.state.snapshots = this.state.snapshots.filter(s => s.id !== snapshotId)
        }
        break
      case 'reorder':
        if (fromIndex !== undefined && toIndex !== undefined) {
          const [removed] = this.state.snapshots.splice(fromIndex, 1)
          if (removed) {
            this.state.snapshots.splice(toIndex, 0, removed)
          }
        }
        break
    }

    // Broadcast to all other clients FIRST (low latency)
    this.broadcast(JSON.stringify(msg), [sender.id])

    // Persist to storage (after broadcast, so it doesn't block relay)
    await this.ctx.storage.put('state', this.state)
  }

  private async handleSnapshotLoad(msg: SnapshotLoadMessage, sender: Connection) {
    const { snapshot } = msg

    // Broadcast to all other clients FIRST (low latency)
    this.broadcast(JSON.stringify(msg), [sender.id])

    // Track the active snapshot so late-joiners can highlight it and resume any
    // still-running transition (duration/loadTime let them compute how much of
    // the transition remains).
    const loadTime = Date.now()
    this.state.activeSnapshotId = snapshot.id
    this.state.activeSnapshotDuration = msg.duration
    this.state.activeSnapshotLoadTime = loadTime

    // Extract state from snapshot so late-joiners get the latest values.
    // Stamp transforms/trackball with the load time so late-joiners can extrapolate
    // ambient rotation / quat drift that has progressed since this snapshot loaded,
    // rather than landing on the snapshot's original (pre-progression) values.
    if (snapshot.transforms) {
      const stampedTransforms: Record<string, TransformData> = {}
      for (const [id, t] of Object.entries(snapshot.transforms)) {
        stampedTransforms[id] = { ...t, timestamp: loadTime }
      }
      this.state.transforms = { ...this.state.transforms, ...stampedTransforms }
    }
    if (snapshot.guiControls) {
      // Never persist per-client username settings — each client manages these locally
      const { partyShareUsername, partyUsername, ...syncableControls } = snapshot.guiControls as any
      this.state.controls = { ...this.state.controls, ...syncableControls }
    }
    if (snapshot.shapeKeys) {
      this.state.shapeKeys = { ...this.state.shapeKeys, ...snapshot.shapeKeys }
    }
    // Always update both envelopes' trackball state on snapshot load — mirroring
    // handleLoadSnapshot client-side, which resets an envelope to identity rotation
    // when the snapshot doesn't carry trackball data for it. Without this, a snapshot
    // lacking trackball data would leave the server's stale pre-snapshot rotation in
    // place, and a late joiner would land on that stale rotation instead of the
    // identity reset every existing client just applied.
    const stampedTrackball: Record<string, TrackballState> = {}
    for (const envId of ['env0', 'env1']) {
      const tb = snapshot.trackball?.[envId] ?? { rotation: { x: 0, y: 0, z: 0, w: 1 }, velocityX: 0, velocityY: 0 }
      stampedTrackball[envId] = { ...tb, timestamp: loadTime }
    }
    this.state.trackball = { ...this.state.trackball, ...stampedTrackball }

    // Persist to storage (after broadcast, so it doesn't block relay)
    await this.ctx.storage.put('state', this.state)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return (
      (await routePartykitRequest(request, env)) ??
      new Response('Not Found', { status: 404 })
    )
  },
} satisfies ExportedHandler<Env>
