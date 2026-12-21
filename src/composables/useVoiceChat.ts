import { ref, onUnmounted } from 'vue'
export interface VoicePeer {
  speaking: boolean
}

const STUN_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
}

export function useVoiceChat(
  getSocket: () => { send: (data: string) => void } | null,
  getClientId: () => string,
) {
  const isActive = ref(false)
  const isMuted = ref(false)
  const voicePeers = ref<Map<string, VoicePeer>>(new Map())

  // localStream holds cloned audio tracks owned by this module (safe to stop/mute independently)
  let localStream: MediaStream | null = null
  const peerConnections = new Map<string, RTCPeerConnection>()
  const audioElements = new Map<string, HTMLAudioElement>()
  const peerStreams = ref<Map<string, MediaStream>>(new Map())
  // Buffer ICE candidates that arrive before remote description is set
  const pendingCandidates = new Map<string, RTCIceCandidateInit[]>()

  const send = (msg: object) => {
    getSocket()?.send(JSON.stringify(msg))
  }

  // Clone audio tracks from an external stream so we can mute independently of local analysis
  const cloneAudioStream = (source: MediaStream | null): MediaStream | null => {
    if (!source) return null
    const tracks = source.getAudioTracks()
    if (tracks.length === 0) return null
    return new MediaStream(tracks.map(t => t.clone()))
  }

  const closePeer = (peerId: string) => {
    peerConnections.get(peerId)?.close()
    peerConnections.delete(peerId)
    pendingCandidates.delete(peerId)
    const audioEl = audioElements.get(peerId)
    if (audioEl) {
      audioEl.srcObject = null
      audioEl.remove()
      audioElements.delete(peerId)
    }
    const newMap = new Map(voicePeers.value)
    newMap.delete(peerId)
    voicePeers.value = newMap
    const newStreams = new Map(peerStreams.value)
    newStreams.delete(peerId)
    peerStreams.value = newStreams
  }

  const createPeerConnection = (peerId: string): RTCPeerConnection => {
    // Close any existing connection to this peer before creating a new one
    if (peerConnections.has(peerId)) closePeer(peerId)

    const pc = new RTCPeerConnection(STUN_CONFIG)
    peerConnections.set(peerId, pc)

    // Add cloned local audio tracks (null = receive-only)
    if (localStream) {
      localStream.getAudioTracks().forEach(track => pc.addTrack(track, localStream!))
    }

    // Trickle ICE — send candidates as they arrive
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        send({
          type: 'voice-ice',
          clientId: getClientId(),
          to: peerId,
          candidate: event.candidate.toJSON(),
        })
      }
    }

    // Attach remote audio stream to an <audio> element
    pc.ontrack = (event) => {
      let audioEl = audioElements.get(peerId)
      if (!audioEl) {
        audioEl = document.createElement('audio')
        audioEl.autoplay = true
        document.body.appendChild(audioEl)
        audioElements.set(peerId, audioEl)
      }
      if (event.streams[0]) {
        audioEl.srcObject = event.streams[0]
        const newStreams = new Map(peerStreams.value)
        newStreams.set(peerId, event.streams[0])
        peerStreams.value = newStreams
      }
    }

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        closePeer(peerId)
      }
    }

    return pc
  }

  const flushPendingCandidates = async (peerId: string, pc: RTCPeerConnection) => {
    const buffered = pendingCandidates.get(peerId) ?? []
    pendingCandidates.delete(peerId)
    for (const candidate of buffered) {
      try { await pc.addIceCandidate(candidate) } catch { /* stale candidate */ }
    }
  }

  // Join voice: stream=null joins receive-only (no mic sent to peers)
  const join = (stream: MediaStream | null = null) => {
    if (isActive.value) return
    localStream = cloneAudioStream(stream)
    isActive.value = true
    isMuted.value = false
    send({ type: 'voice-join', clientId: getClientId() })
  }

  // Update the local audio source mid-session (e.g. AV source changed or mic toggled)
  // Pass null to switch to receive-only.
  const setLocalStream = (stream: MediaStream | null) => {
    // Stop and discard old cloned tracks
    localStream?.getTracks().forEach(t => t.stop())
    localStream = cloneAudioStream(stream)

    const muteState = isMuted.value
    if (localStream && muteState) {
      localStream.getAudioTracks().forEach(t => { t.enabled = false })
    }

    // Replace audio sender in every active peer connection
    for (const pc of peerConnections.values()) {
      const audioSender = pc.getSenders().find(s => s.track?.kind === 'audio')
      const newTrack = localStream?.getAudioTracks()[0] ?? null
      if (audioSender) {
        audioSender.replaceTrack(newTrack)
      } else if (newTrack) {
        pc.addTrack(newTrack, localStream!)
      }
    }
  }

  const leave = () => {
    if (!isActive.value) return
    send({ type: 'voice-leave', clientId: getClientId() })
    for (const peerId of [...peerConnections.keys()]) closePeer(peerId)
    // Stop cloned tracks (safe — we own them)
    localStream?.getTracks().forEach(t => t.stop())
    localStream = null
    isActive.value = false
    isMuted.value = false
    voicePeers.value = new Map()
  }

  const toggleMute = () => {
    if (!localStream) {
      // Receive-only mode — toggle isMuted for UI but no tracks to enable/disable
      isMuted.value = !isMuted.value
      return
    }
    const track = localStream.getAudioTracks()[0]
    if (!track) return
    track.enabled = !track.enabled
    isMuted.value = !track.enabled
  }

  // Call this from App.vue's message handler for voice-* messages
  const handleMessage = async (msg: Record<string, unknown>) => {
    switch (msg.type) {
      case 'voice-joined': {
        // Another peer joined voice — we initiate an offer to them
        if (!isActive.value) return
        const peerId = msg.clientId as string
        const newMap = new Map(voicePeers.value)
        newMap.set(peerId, { speaking: false })
        voicePeers.value = newMap
        const pc = createPeerConnection(peerId)
        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)
        send({ type: 'voice-offer', clientId: getClientId(), to: peerId, sdp: pc.localDescription })
        break
      }

      case 'voice-left': {
        closePeer(msg.clientId as string)
        break
      }

      case 'voice-offer': {
        if (!isActive.value) return
        const peerId = msg.clientId as string
        const newMap = new Map(voicePeers.value)
        newMap.set(peerId, { speaking: false })
        voicePeers.value = newMap
        const pc = createPeerConnection(peerId)
        await pc.setRemoteDescription(msg.sdp as RTCSessionDescriptionInit)
        await flushPendingCandidates(peerId, pc)
        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        send({ type: 'voice-answer', clientId: getClientId(), to: peerId, sdp: pc.localDescription })
        break
      }

      case 'voice-answer': {
        const peerId = msg.clientId as string
        const pc = peerConnections.get(peerId)
        if (!pc) return
        await pc.setRemoteDescription(msg.sdp as RTCSessionDescriptionInit)
        await flushPendingCandidates(peerId, pc)
        break
      }

      case 'voice-ice': {
        const peerId = msg.clientId as string
        const pc = peerConnections.get(peerId)
        const candidate = msg.candidate as RTCIceCandidateInit
        if (!pc || !pc.remoteDescription) {
          // Buffer until remote description is set
          if (!pendingCandidates.has(peerId)) pendingCandidates.set(peerId, [])
          pendingCandidates.get(peerId)!.push(candidate)
        } else {
          try { await pc.addIceCandidate(candidate) } catch { /* stale */ }
        }
        break
      }
    }
  }

  onUnmounted(() => {
    leave()
  })

  return {
    isActive,
    isMuted,
    voicePeers,
    peerStreams,
    join,
    leave,
    setLocalStream,
    toggleMute,
    handleMessage,
  }
}
