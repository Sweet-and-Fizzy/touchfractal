import { ref, triggerRef, onUnmounted } from 'vue'

// Safari AudioContext workarounds included

export interface CameraDevice {
  deviceId: string
  label: string
}

export interface AudioInputDevice {
  deviceId: string
  label: string
}

export function useMediaStream() {
  const stream = ref<MediaStream | null>(null)
  const videoElement = ref<HTMLVideoElement | null>(null)
  const audioContext = ref<AudioContext | null>(null)
  const audioSource = ref<MediaStreamAudioSourceNode | null>(null)
  const analyser = ref<AnalyserNode | null>(null)
  const dataArray = ref<Float32Array | null>(null)
  const error = ref<Error | null>(null)
  const availableCameras = ref<CameraDevice[]>([])
  const currentCameraId = ref<string>('')
  const availableAudioInputs = ref<AudioInputDevice[]>([])
  const currentAudioInputId = ref<string>('')

  // Safari AudioContext keep-alive interval
  // Runs every 100ms to catch suspensions that happen between animation frames
  let keepAliveInterval: number | null = null

  const startKeepAlive = () => {
    if (keepAliveInterval) return
    keepAliveInterval = window.setInterval(() => {
      if (audioContext.value && audioContext.value.state === 'suspended') {
        audioContext.value.resume().catch(err => {
          console.error('❌ Keep-alive failed to resume AudioContext:', err)
        })
      }
    }, 100)
  }

  const stopKeepAlive = () => {
    if (keepAliveInterval) {
      clearInterval(keepAliveInterval)
      keepAliveInterval = null
    }
  }

  const enumerateCameras = async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      const videoDevices = devices.filter(device => device.kind === 'videoinput')

      availableCameras.value = videoDevices.map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || `Camera ${index + 1}`
      }))

      console.log('Available cameras:', availableCameras.value)
      return availableCameras.value
    } catch (err) {
      console.error('Error enumerating cameras:', err)
      return []
    }
  }

  const enumerateAudioInputs = async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      const audioDevices = devices.filter(device => device.kind === 'audioinput')

      availableAudioInputs.value = audioDevices.map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || `Microphone ${index + 1}`
      }))

      console.log('Available audio inputs:', availableAudioInputs.value)
      return availableAudioInputs.value
    } catch (err) {
      console.error('Error enumerating audio inputs:', err)
      return []
    }
  }

  // Create AudioContext + analyser and connect the given stream.
  // Must be called from within a user gesture to satisfy browser autoplay policy.
  const connectAudioToStream = (mediaStream: MediaStream) => {
    let ctx = audioContext.value
    if (!ctx) {
      ctx = new (window.AudioContext || (window as any).webkitAudioContext)({ latencyHint: 'interactive' })
      audioContext.value = ctx
      console.log('AudioContext created (user gesture), state:', ctx.state)
    }

    // Disconnect old source before reconnecting
    if (audioSource.value) {
      try { audioSource.value.disconnect() } catch {}
      audioSource.value = null
    }

    const source = ctx.createMediaStreamSource(mediaStream)
    audioSource.value = source

    let analyserNode = analyser.value
    if (!analyserNode) {
      analyserNode = ctx.createAnalyser()
      analyserNode.smoothingTimeConstant = 0.3
      analyserNode.fftSize = 2048
      analyser.value = analyserNode
    }

    source.connect(analyserNode)

    if (!dataArray.value) {
      dataArray.value = new Float32Array(analyserNode.fftSize)
    }

    console.log('Audio analyser connected:', { fftSize: analyserNode.fftSize, contextState: ctx.state })
    startKeepAlive()
  }

  const initMedia = async (videoDeviceId?: string, audioDeviceId?: string) => {
    try {
      // Audio constraints
      const audioConstraints: MediaTrackConstraints | boolean = audioDeviceId
        ? { deviceId: { exact: audioDeviceId } }
        : true

      let mediaStream: MediaStream

      // Request video only if a specific video device was requested
      if (videoDeviceId) {
        try {
          const videoConstraints: MediaTrackConstraints = {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            deviceId: { exact: videoDeviceId }
          }

          mediaStream = await navigator.mediaDevices.getUserMedia({
            video: videoConstraints,
            audio: audioConstraints
          })
          console.log('Got video + audio stream')
        } catch (videoErr) {
          // Video failed, try audio-only
          console.warn('Video capture failed, falling back to audio-only:', videoErr)
          mediaStream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: audioConstraints
          })
          console.log('Got audio-only stream (video fallback)')
        }
      } else {
        // No video requested - just get audio (cleaner for Safari)
        mediaStream = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: audioConstraints
        })
        console.log('Got audio-only stream')
      }

      stream.value = mediaStream

      // Store the current camera device ID and monitor track
      const videoTrack = mediaStream.getVideoTracks()[0]
      if (videoTrack) {
        const settings = videoTrack.getSettings()
        currentCameraId.value = settings.deviceId || ''
        console.log('Video track ready:', videoTrack.label, 'state:', videoTrack.readyState)
        videoTrack.onended = () => console.warn('Video track ended')
        videoTrack.onmute = () => console.warn('Video track muted')
      }

      // Store the current audio input device ID and monitor track
      const audioTrack = mediaStream.getAudioTracks()[0]
      if (audioTrack) {
        const settings = audioTrack.getSettings()
        currentAudioInputId.value = settings.deviceId || ''
        console.log('Audio track ready:', audioTrack.label, 'state:', audioTrack.readyState)

        // Log when audio track ends (Safari sometimes kills tracks)
        audioTrack.onended = () => {
          console.warn('Audio track ended', {
            readyState: audioTrack.readyState,
            enabled: audioTrack.enabled,
            muted: audioTrack.muted,
            label: audioTrack.label,
          })
        }
        audioTrack.onmute = () => console.warn('Audio track muted')

        // Check track state periodically for Safari debugging
        const checkInterval = setInterval(() => {
          if (audioTrack.readyState === 'ended') {
            console.warn('Audio track state check: ended')
            clearInterval(checkInterval)
          }
        }, 1000)
      } else {
        console.error('No audio track in stream!')
      }

      // AudioContext is NOT created here — it requires a user gesture (autoplay policy).
      // ensureAudioContextRunning() handles deferred creation on first user interaction.

      return true
    } catch (err) {
      error.value = err as Error
      console.error('Error accessing media devices:', err)
      return false
    }
  }

  const stopMedia = () => {
    stopKeepAlive()
    if (stream.value) {
      stream.value.getTracks().forEach(track => track.stop())
      stream.value = null
    }
    if (audioContext.value) {
      audioContext.value.close()
      audioContext.value = null
    }
  }

  onUnmounted(() => {
    stopKeepAlive()
    stopMedia()
  })

  let lastLoggedState = ''
  let suspendCount = 0

  const ensureAudioContextRunning = async () => {
    // If AudioContext doesn't exist yet but we have a stream, create it now.
    // This must be called from a user gesture (click/touchstart) to satisfy autoplay policy.
    if (!audioContext.value) {
      if (stream.value) {
        connectAudioToStream(stream.value)
      }
      // If no stream yet, nothing to do — stay silent until stream + gesture both exist
      return
    }

    const currentState = audioContext.value.state

    // Log state changes
    if (currentState !== lastLoggedState) {
      console.log(`🎵 AudioContext state changed: ${lastLoggedState} → ${currentState}`)
      lastLoggedState = currentState
    }

    if (currentState === 'suspended') {
      suspendCount++
      try {
        await audioContext.value.resume()
        console.log(`🎵 AudioContext SUSPENDED (count: ${suspendCount}), resumed successfully`)
      } catch (err) {
        console.error('❌ Failed to resume AudioContext:', err)
      }
    } else if (currentState === 'closed') {
      console.error('❌ AudioContext is CLOSED - this should not happen')
    }
  }

  const switchCamera = async (deviceId: string) => {
    if (!deviceId || deviceId === currentCameraId.value) {
      return
    }

    console.log('Switching camera to:', deviceId)

    try {
      // Try to get new stream first before stopping the old one
      const audioConstraints: MediaTrackConstraints | boolean = currentAudioInputId.value
        ? { deviceId: { exact: currentAudioInputId.value } }
        : true

      const newStream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          deviceId: { exact: deviceId }
        },
        audio: audioConstraints
      })

      // Success - now stop old stream
      if (stream.value) {
        stream.value.getTracks().forEach(track => track.stop())
      }

      // Disconnect old audio source
      if (audioSource.value) {
        audioSource.value.disconnect()
        audioSource.value = null
      }

      stream.value = newStream

      // Update current IDs
      const videoTrack = newStream.getVideoTracks()[0]
      if (videoTrack) {
        currentCameraId.value = videoTrack.getSettings().deviceId || ''
      }
      const audioTrack = newStream.getAudioTracks()[0]
      if (audioTrack) {
        currentAudioInputId.value = audioTrack.getSettings().deviceId || ''
      }

      // Reconnect audio to analyser
      if (audioContext.value && analyser.value) {
        const source = audioContext.value.createMediaStreamSource(newStream)
        audioSource.value = source
        source.connect(analyser.value)
      }

      console.log('Camera switched successfully to:', deviceId)
    } catch (err) {
      console.error('Failed to switch camera:', err)
      // Keep using the existing stream
    }
  }

  // Enable/disable audio tracks (uses enabled flag, doesn't release hardware)
  const enableAudio = () => {
    if (stream.value) {
      stream.value.getAudioTracks().forEach(track => {
        track.enabled = true
        console.log('Audio track enabled')
      })
    }
  }

  const disableAudio = () => {
    if (stream.value) {
      stream.value.getAudioTracks().forEach(track => {
        track.enabled = false
        console.log('Audio track disabled')
      })
    }
  }

  // Enable video - need to request new stream since track was stopped
  const enableVideo = async () => {
    if (!currentCameraId.value) {
      // Auto-select first camera if available
      if (availableCameras.value.length > 0) {
        currentCameraId.value = availableCameras.value[0].deviceId
      } else {
        console.log('No camera ID set and no cameras available')
        return
      }
    }

    // Check if we already have an active video track
    if (stream.value) {
      const existingVideoTrack = stream.value.getVideoTracks()[0]
      if (existingVideoTrack && existingVideoTrack.readyState === 'live') {
        existingVideoTrack.enabled = true
        // Still trigger ref in case video element needs to pick up the re-enabled track
        triggerRef(stream)
        console.log('Video track re-enabled')
        return
      }
    }

    // Need to get a new video track
    try {
      const newVideoStream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          deviceId: { exact: currentCameraId.value }
        },
        audio: false // Don't request audio again
      })

      const newVideoTrack = newVideoStream.getVideoTracks()[0]
      if (newVideoTrack && stream.value) {
        // Add the new video track to our existing stream
        stream.value.addTrack(newVideoTrack)
        // Force Vue watchers to re-fire (addTrack mutates in place, ref doesn't change)
        triggerRef(stream)
        console.log('New video track added to stream')
      }

      // Re-enumerate cameras now that we have video permission (labels may be available now)
      await enumerateCameras()
    } catch (err) {
      console.error('Failed to enable video:', err)
    }
  }

  // Disable video - actually stop the track to release camera hardware
  const disableVideo = () => {
    if (stream.value) {
      stream.value.getVideoTracks().forEach(track => {
        track.stop() // This releases the camera hardware
        stream.value?.removeTrack(track)
        console.log('Video track stopped and removed')
      })
    }
  }

  const switchAudioInput = async (deviceId: string) => {
    if (!deviceId || deviceId === currentAudioInputId.value) {
      return
    }

    console.log('Switching audio input to:', deviceId)

    try {
      // Only request video if a camera track is currently active
      const hasActiveVideo = stream.value ? stream.value.getVideoTracks().some(t => t.readyState === 'live') : false
      const videoConstraints: MediaTrackConstraints | false = hasActiveVideo
        ? {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            ...(currentCameraId.value ? { deviceId: { exact: currentCameraId.value } } : {}),
          }
        : false

      const newStream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: { deviceId: { exact: deviceId } }
      })

      // Success - now stop old stream
      if (stream.value) {
        stream.value.getTracks().forEach(track => track.stop())
      }

      // Disconnect old audio source
      if (audioSource.value) {
        audioSource.value.disconnect()
        audioSource.value = null
      }

      stream.value = newStream

      // Update current IDs
      const videoTrack = newStream.getVideoTracks()[0]
      if (videoTrack) {
        currentCameraId.value = videoTrack.getSettings().deviceId || ''
      }
      const audioTrack = newStream.getAudioTracks()[0]
      if (audioTrack) {
        currentAudioInputId.value = audioTrack.getSettings().deviceId || ''
      }

      // Reconnect audio to analyser
      if (audioContext.value && analyser.value) {
        const source = audioContext.value.createMediaStreamSource(newStream)
        audioSource.value = source
        source.connect(analyser.value)
      }

      console.log('Audio input switched successfully to:', deviceId)
    } catch (err) {
      console.error('Failed to switch audio input:', err)
      // Keep using the existing stream
    }
  }

  return {
    stream,
    videoElement,
    audioContext,
    audioSource,
    analyser,
    dataArray,
    error,
    availableCameras,
    currentCameraId,
    availableAudioInputs,
    currentAudioInputId,
    initMedia,
    stopMedia,
    ensureAudioContextRunning,
    enumerateCameras,
    enumerateAudioInputs,
    switchCamera,
    switchAudioInput,
    enableAudio,
    disableAudio,
    enableVideo,
    disableVideo
  }
}
