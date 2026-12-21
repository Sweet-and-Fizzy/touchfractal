import { ref, reactive, computed } from 'vue'

export interface Transform {
  id: string
  translateX: number
  translateY: number
  rotate: number
  scale: number
  scaleX: number
  scaleY: number
  origin: { x: number; y: number }
}

export function useAffineGesture() {
  const transforms = reactive<Map<string, Transform>>(new Map())
  const activeTransformId = ref<string | null>(null)

  // Gesture state
  const mouseIsDown = ref(false)
  const ongoingTouches = ref<Array<any>>([])
  const gestureState = reactive({
    initialRotation: 0,
    vAngle: 0,
    vDist: 0,
    mouseLastX: 0,
    mouseLastY: 0,
    deltaA: 0,
    deltaX: 0,
    deltaY: 0,
    midTouch: { x: 0, y: 0 },
    coast: true,
    coasting: false,
    decelerateA: 0.99,
    decelerateB: 0.95
  })

  const createTransform = (id: string, width: number, height: number): Transform => {
    const origin = { x: width / 2, y: height / 2 }
    const transform: Transform = {
      id,
      translateX: 0,
      translateY: 0,
      rotate: 0,
      scale: 1,
      scaleX: 1,
      scaleY: 1,
      origin
    }
    transforms.set(id, transform)
    return transform
  }

  const getTransform = (id: string): Transform | undefined => {
    return transforms.get(id)
  }

  const resetTransform = (id: string) => {
    const transform = transforms.get(id)
    if (transform) {
      transform.translateX = 0
      transform.translateY = 0
      transform.rotate = 0
      transform.scale = 1
      transform.scaleX = 1
      transform.scaleY = 1
    }
  }

  const start1Gesture = (ev: { x: number; y: number }, transformId: string) => {
    const transform = transforms.get(transformId)
    if (!transform) return

    activeTransformId.value = transformId

    const orig = transform.origin
    const origX = orig.x + transform.translateX
    const origY = orig.y + transform.translateY

    const vectX = ev.x - origX
    const vectY = ev.y - origY
    const rAngle = Math.atan2(vectY, vectX)

    gestureState.initialRotation = transform.rotate
    gestureState.vAngle = rAngle * (180 / Math.PI)
    gestureState.vDist = Math.sqrt(vectX * vectX + vectY * vectY)
    gestureState.mouseLastX = ev.x
    gestureState.mouseLastY = ev.y
    gestureState.deltaA = 0
    gestureState.deltaX = 0
    gestureState.deltaY = 0
  }

  const move1Gesture = (ev: { x: number; y: number }) => {
    const transformId = activeTransformId.value
    if (!transformId) return

    const transform = transforms.get(transformId)
    if (!transform) return

    const orig = transform.origin
    const origX = orig.x + transform.translateX
    const origY = orig.y + transform.translateY

    const vectX = ev.x - origX
    const vectY = ev.y - origY
    const rAngle = Math.atan2(vectY, vectX)

    const angle = rAngle * (180 / Math.PI)
    const deltaA = angle - gestureState.vAngle
    const dist = Math.sqrt(vectX * vectX + vectY * vectY)
    const deltaD = dist - gestureState.vDist
    const deltaX = Math.cos(rAngle) * deltaD
    const deltaY = Math.sin(rAngle) * deltaD

    transform.rotate += deltaA
    gestureState.vAngle = angle
    transform.translateX += deltaX
    transform.translateY += deltaY
    gestureState.mouseLastX = ev.x
    gestureState.mouseLastY = ev.y
    gestureState.deltaA = deltaA
    gestureState.deltaX = deltaX
    gestureState.deltaY = deltaY
  }

  const end1Gesture = () => {
    if (gestureState.coast) {
      startCoasting()
    }
    activeTransformId.value = null
  }

  const start2Gesture = (ev: TouchEvent) => {
    if (ev.touches.length < 2) return

    const transformId = activeTransformId.value
    if (!transformId) return

    const transform = transforms.get(transformId)
    if (!transform) return

    const orig = transform.origin
    const origX = orig.x + transform.translateX
    const origY = orig.y + transform.translateY

    const midTouch = {
      x: (ev.touches[0].clientX + ev.touches[1].clientX) / 2,
      y: (ev.touches[0].clientY + ev.touches[1].clientY) / 2
    }

    const vectX = midTouch.x - origX
    const vectY = midTouch.y - origY
    const rAngle = Math.atan2(vectY, vectX)
    const vAngle = rAngle * (180 / Math.PI)

    gestureState.initialRotation = transform.rotate
    gestureState.midTouch = midTouch
    gestureState.vAngle = vAngle
    gestureState.vDist = Math.sqrt(vectX * vectX + vectY * vectY)
    gestureState.mouseLastX = vectX
    gestureState.mouseLastY = vectY
  }

  const move2Gesture = (ev: TouchEvent) => {
    if (ev.touches.length < 2) return

    const transformId = activeTransformId.value
    if (!transformId) return

    const transform = transforms.get(transformId)
    if (!transform) return

    const orig = transform.origin
    const origX = orig.x + transform.translateX
    const origY = orig.y + transform.translateY

    const midTouch = {
      x: (ev.touches[0].clientX + ev.touches[1].clientX) / 2,
      y: (ev.touches[0].clientY + ev.touches[1].clientY) / 2
    }

    const vectX = midTouch.x - origX
    const vectY = midTouch.y - origY
    const rAngle = Math.atan2(vectY, vectX)
    const vAngle = rAngle * (180 / Math.PI)

    const deltaA = vAngle - gestureState.vAngle
    const dist = Math.sqrt(vectX * vectX + vectY * vectY)
    const deltaD = dist - gestureState.vDist
    const deltaX = Math.cos(rAngle) * deltaD
    const deltaY = Math.sin(rAngle) * deltaD

    transform.translateX += deltaX
    transform.translateY += deltaY
    gestureState.midTouch = midTouch
    gestureState.vAngle = vAngle
    gestureState.vDist = dist
    gestureState.mouseLastX = vectX
    gestureState.mouseLastY = vectY
    transform.rotate += deltaA
    gestureState.deltaA = deltaA
    gestureState.deltaX = deltaX
    gestureState.deltaY = deltaY
  }

  const end2Gesture = () => {
    if (gestureState.coast) {
      startCoasting()
    }
    activeTransformId.value = null
  }

  const startCoasting = () => {
    gestureState.coasting = true
    coastFrame()
  }

  const coastFrame = () => {
    if (!gestureState.coasting) return

    const transformId = activeTransformId.value
    if (!transformId) {
      gestureState.coasting = false
      return
    }

    const transform = transforms.get(transformId)
    if (!transform) {
      gestureState.coasting = false
      return
    }

    const deltaA = gestureState.deltaA * gestureState.decelerateA
    const deltaX = gestureState.deltaX * gestureState.decelerateB
    const deltaY = gestureState.deltaY * gestureState.decelerateB

    transform.rotate += deltaA
    transform.translateX += deltaX
    transform.translateY += deltaY

    gestureState.deltaA = deltaA
    gestureState.deltaX = deltaX
    gestureState.deltaY = deltaY

    if (Math.abs(deltaA) > 0.02 || Math.abs(deltaX) + Math.abs(deltaY) > 0.3) {
      requestAnimationFrame(coastFrame)
    } else {
      gestureState.coasting = false
    }
  }

  const handleWheel = (ev: WheelEvent, transformId: string) => {
    ev.preventDefault()
    const transform = transforms.get(transformId)
    if (!transform) return

    const delta = (ev as any).wheelDelta || -ev.deltaY
    const scaleDelta = delta * 0.0001
    transform.scale = Math.max(0.1, transform.scale + scaleDelta)
  }

  return {
    transforms,
    activeTransformId,
    mouseIsDown,
    gestureState,
    createTransform,
    getTransform,
    resetTransform,
    start1Gesture,
    move1Gesture,
    end1Gesture,
    start2Gesture,
    move2Gesture,
    end2Gesture,
    handleWheel
  }
}
