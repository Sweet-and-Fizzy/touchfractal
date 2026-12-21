import { ref, onUnmounted } from 'vue'

export interface BeatDetectorOptions {
  // Frequency range for beat detection (bass frequencies work best)
  lowFreq?: number
  highFreq?: number
  // Sensitivity threshold (higher = less sensitive)
  threshold?: number
  // Minimum time between beats in ms (prevents double triggers)
  minBeatInterval?: number
  // Number of samples to average for energy baseline
  averageWindow?: number
}

export function useBeatDetector(
  analyser: () => AnalyserNode | null,
  options: BeatDetectorOptions = {}
) {
  const {
    lowFreq = 20,
    highFreq = 200,
    threshold: initialThreshold = 1.3,
    minBeatInterval = 200,
    averageWindow = 30,
  } = options

  const threshold = ref(initialThreshold)

  // State
  const isRunning = ref(false)
  const bpm = ref(0)
  const currentBeat = ref(0)
  const beatsPerAdvance = ref(4) // Default: advance every 4 beats
  const beatSyncEnabled = ref(false)

  // Internal tracking
  let animationId: number | null = null
  let frequencyData: Uint8Array | null = null
  let energyHistory: number[] = []
  let beatTimes: number[] = []
  let lastBeatTime = 0

  // Callbacks
  let onBeatCallback: ((beatNumber: number) => void) | null = null
  let onAdvanceCallback: (() => void) | null = null

  // Calculate frequency bin indices for the target range
  const getFrequencyBins = (analyserNode: AnalyserNode) => {
    const sampleRate = analyserNode.context.sampleRate
    const fftSize = analyserNode.fftSize
    const binWidth = sampleRate / fftSize

    const lowBin = Math.floor(lowFreq / binWidth)
    const highBin = Math.ceil(highFreq / binWidth)

    return { lowBin, highBin }
  }

  // Calculate energy in frequency range
  const calculateEnergy = (analyserNode: AnalyserNode): number => {
    if (!frequencyData) {
      frequencyData = new Uint8Array(analyserNode.frequencyBinCount)
    }

    analyserNode.getByteFrequencyData(frequencyData)

    const { lowBin, highBin } = getFrequencyBins(analyserNode)

    let energy = 0
    const binCount = Math.min(highBin, frequencyData.length) - lowBin

    for (let i = lowBin; i < Math.min(highBin, frequencyData.length); i++) {
      energy += frequencyData[i] * frequencyData[i]
    }

    return binCount > 0 ? Math.sqrt(energy / binCount) : 0
  }

  // Calculate average energy from history
  const getAverageEnergy = (): number => {
    if (energyHistory.length === 0) return 0
    return energyHistory.reduce((sum, e) => sum + e, 0) / energyHistory.length
  }

  // Estimate BPM from beat times
  const estimateBPM = () => {
    if (beatTimes.length < 4) return 0

    // Calculate intervals between recent beats
    const intervals: number[] = []
    for (let i = 1; i < beatTimes.length; i++) {
      intervals.push(beatTimes[i] - beatTimes[i - 1])
    }

    // Average interval
    const avgInterval = intervals.reduce((sum, i) => sum + i, 0) / intervals.length

    // Convert to BPM
    if (avgInterval > 0) {
      return Math.round(60000 / avgInterval)
    }
    return 0
  }

  // Main detection loop
  const detectBeat = () => {
    const analyserNode = analyser()
    if (!analyserNode || !isRunning.value) {
      animationId = null
      return
    }

    const now = performance.now()
    const energy = calculateEnergy(analyserNode)
    const avgEnergy = getAverageEnergy()

    // Add to energy history
    energyHistory.push(energy)
    if (energyHistory.length > averageWindow) {
      energyHistory.shift()
    }

    // Check for beat (energy spike above threshold * average)
    const timeSinceLastBeat = now - lastBeatTime
    const isBeat = energy > avgEnergy * threshold.value &&
                   timeSinceLastBeat > minBeatInterval &&
                   avgEnergy > 5 // Minimum energy threshold to avoid silence triggers

    if (isBeat) {
      lastBeatTime = now
      currentBeat.value++

      // Track beat times for BPM calculation
      beatTimes.push(now)
      if (beatTimes.length > 16) {
        beatTimes.shift()
      }

      // Update BPM estimate
      bpm.value = estimateBPM()

      // Fire beat callback
      if (onBeatCallback) {
        onBeatCallback(currentBeat.value)
      }

      // Check if we should advance (every N beats)
      if (beatSyncEnabled.value &&
          beatsPerAdvance.value > 0 &&
          currentBeat.value % beatsPerAdvance.value === 0) {
        if (onAdvanceCallback) {
          onAdvanceCallback()
        }
      }
    }

    animationId = requestAnimationFrame(detectBeat)
  }

  // Start detection
  const start = () => {
    if (isRunning.value) return

    isRunning.value = true
    energyHistory = []
    beatTimes = []
    lastBeatTime = 0
    currentBeat.value = 0

    detectBeat()
    console.log('Beat detector started')
  }

  // Stop detection
  const stop = () => {
    isRunning.value = false
    if (animationId !== null) {
      cancelAnimationFrame(animationId)
      animationId = null
    }
    console.log('Beat detector stopped')
  }

  // Reset beat counter
  const resetBeatCount = () => {
    currentBeat.value = 0
  }

  // Set callbacks
  const onBeat = (callback: (beatNumber: number) => void) => {
    onBeatCallback = callback
  }

  const onAdvance = (callback: () => void) => {
    onAdvanceCallback = callback
  }

  // Tap tempo - two taps within 20s sets BPM and starts manual beat generation
  // After 20s of inactivity, resets to standby
  let tapTimes: number[] = []
  let tapResetTimer: ReturnType<typeof setTimeout> | null = null

  const resetTapTempo = () => {
    tapTimes = []
    if (tapResetTimer) {
      clearTimeout(tapResetTimer)
      tapResetTimer = null
    }
    stopManualBPM()
  }

  const tapTempo = () => {
    const now = performance.now()

    // Clear old taps (if more than 20 seconds since last tap)
    if (tapTimes.length > 0 && now - tapTimes[tapTimes.length - 1] > 20000) {
      tapTimes = []
    }

    tapTimes.push(now)

    // Flash indicator on every tap
    fireBeat()

    // Keep last 8 taps
    if (tapTimes.length > 8) {
      tapTimes.shift()
    }

    // Calculate BPM from taps and start manual beat generation
    if (tapTimes.length >= 2) {
      const intervals: number[] = []
      for (let i = 1; i < tapTimes.length; i++) {
        intervals.push(tapTimes[i] - tapTimes[i - 1])
      }
      const avgInterval = intervals.reduce((sum, i) => sum + i, 0) / intervals.length
      if (avgInterval > 0) {
        bpm.value = Math.round(60000 / avgInterval)
        startManualBPM()
      }
    }

    // Reset after 20s of inactivity
    if (tapResetTimer) clearTimeout(tapResetTimer)
    tapResetTimer = setTimeout(() => {
      resetTapTempo()
      bpm.value = 0
    }, 20000)
  }

  // Fire a single beat: flash indicator, increment counter, check advance
  const fireBeat = () => {
    currentBeat.value++

    if (onBeatCallback) {
      onBeatCallback(currentBeat.value)
    }

    if (beatSyncEnabled.value &&
        beatsPerAdvance.value > 0 &&
        currentBeat.value % beatsPerAdvance.value === 0) {
      if (onAdvanceCallback) {
        onAdvanceCallback()
      }
    }
  }

  // Manual BPM mode - use tap tempo BPM to generate beats
  let manualBeatInterval: number | null = null
  const startManualBPM = () => {
    if (bpm.value <= 0) return

    stopManualBPM()

    const intervalMs = 60000 / bpm.value
    manualBeatInterval = window.setInterval(fireBeat, intervalMs)
  }

  const stopManualBPM = () => {
    if (manualBeatInterval !== null) {
      clearInterval(manualBeatInterval)
      manualBeatInterval = null
    }
  }

  onUnmounted(() => {
    stop()
    resetTapTempo()
  })

  return {
    // State
    isRunning,
    bpm,
    currentBeat,
    beatsPerAdvance,
    beatSyncEnabled,
    threshold,

    // Methods
    start,
    stop,
    resetBeatCount,
    onBeat,
    onAdvance,
    tapTempo,
    startManualBPM,
    stopManualBPM,
  }
}
