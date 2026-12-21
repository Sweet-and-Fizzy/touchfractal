export function useAutoIris() {
  let enabled = false
  let targetLuminance = 0.5
  let currentGamma = 1.0

  const LERP_SPEED = 0.03      // how fast gamma adjusts per frame
  const RECOVERY_SPEED = 0.05  // how fast gamma returns to 1.0 when disabled
  const GAMMA_MIN = 0.1
  const GAMMA_MAX = 3.0

  function analyzeFrame(luminance: Float32Array | null, gridSize: number) {
    if (!enabled) {
      // Lerp back to neutral gamma
      currentGamma += (1.0 - currentGamma) * RECOVERY_SPEED
      return
    }

    if (!luminance || gridSize === 0) return

    // Compute average luminance from the grid
    const numCells = gridSize * gridSize
    let sum = 0
    for (let i = 0; i < numCells; i++) {
      sum += luminance[i]
    }
    const avgLuma = sum / numCells

    // Determine desired gamma direction:
    // If scene is too bright (avgLuma > target), we want gamma < 1 to darken
    // If scene is too dark (avgLuma < target), we want gamma > 1 to brighten
    // Target gamma: targetLuminance / avgLuma (clamped)
    if (avgLuma > 0.001) {
      const desiredGamma = targetLuminance / avgLuma
      const clampedTarget = Math.max(GAMMA_MIN, Math.min(GAMMA_MAX, desiredGamma))
      currentGamma += (clampedTarget - currentGamma) * LERP_SPEED
    }

    // Clamp final value
    currentGamma = Math.max(GAMMA_MIN, Math.min(GAMMA_MAX, currentGamma))
  }

  function getGamma(): number {
    return currentGamma
  }

  function setEnabled(value: boolean) {
    enabled = value
  }

  function setTargetLuminance(value: number) {
    targetLuminance = value
  }

  function dispose() {
    enabled = false
    targetLuminance = 0.5
    currentGamma = 1.0
  }

  return { analyzeFrame, getGamma, setEnabled, setTargetLuminance, dispose }
}
