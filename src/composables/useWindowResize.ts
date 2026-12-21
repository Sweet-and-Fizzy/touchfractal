import { ref, onMounted, onUnmounted } from 'vue'

export type ResizeType = 'actual size' | '100% height' | '100% width'

export function useWindowResize() {
  const resizeType = ref<ResizeType>('actual size')
  const resizeFactor = ref(1)
  const xoff = ref(0)
  const yoff = ref(0)

  const handleResize = () => {
    // Read the intended canvas size from the CSS variable — always correct and set
    // reactively by Vue before handleResize runs, avoiding a race where canvas.width
    // is still 300 (the HTML default) if setupThree hasn't called renderer.setSize yet.
    const cssSize = parseInt(
      getComputedStyle(document.documentElement).getPropertyValue('--canvas-size'),
    )
    const baseSize = cssSize > 0 ? cssSize : 1024

    switch (resizeType.value) {
      case 'actual size':
        resizeFactor.value = 1
        break
      case '100% height':
        resizeFactor.value = window.innerHeight / baseSize
        break
      case '100% width':
        resizeFactor.value = window.innerWidth / baseSize
        break
    }

    xoff.value = (window.innerWidth - baseSize) * 0.5
    yoff.value = (window.innerHeight - baseSize) * 0.5

    console.log('Resized xoff, yoff:', xoff.value, yoff.value)
    console.log('Resize factor:', resizeFactor.value)

    // Apply scale transform to scaledContainer
    const scaledContainer = document.getElementById('scaledContainer')
    if (scaledContainer) {
      scaledContainer.style.transform = `scale(${resizeFactor.value})`

      // Trigger container offset update in gesture components after scale is applied
      // Use setTimeout to ensure DOM has updated before gesture components read the new scale
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('containerScaleChanged'))
      }, 10)
    }
  }

  onMounted(() => {
    window.addEventListener('resize', handleResize)
    // Initial resize after a short delay
    setTimeout(handleResize, 10)
  })

  onUnmounted(() => {
    window.removeEventListener('resize', handleResize)
  })

  return {
    resizeType,
    resizeFactor,
    xoff,
    yoff,
    handleResize
  }
}
