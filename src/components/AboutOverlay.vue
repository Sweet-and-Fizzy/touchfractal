<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted } from 'vue'

const props = defineProps<{
  modelValue: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
}>()

const hideOnLoad = ref(localStorage.getItem('hideAboutOnLoad') === 'true')

const close = () => {
  emit('update:modelValue', false)
}

const onOverlayClick = (e: MouseEvent) => {
  if (e.target === e.currentTarget) {
    close()
  }
}

const onKeyDown = (e: KeyboardEvent) => {
  if (e.key === 'Escape' && props.modelValue) {
    close()
  }
}

watch(hideOnLoad, val => {
  localStorage.setItem('hideAboutOnLoad', val ? 'true' : 'false')
})

onMounted(() => {
  window.addEventListener('keydown', onKeyDown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeyDown)
})
</script>

<template>
  <div v-if="modelValue" class="about-overlay" @click="onOverlayClick">
    <div class="about-content">
      <button class="about-close" @click="close">&times;</button>
      <h2>Touch Fractal</h2>
      <p>
        A visual feedback instrument for creating infinite recursive imagery
        through gesture-based transforms.
      </p>

      <h3>How to Use</h3>
      <p>
        Drag on the canvas to translate, rotate, and scale the feedback planes.
        Use the GUI controls to adjust visual parameters, switch between GLB
        models and flat planes, and fine-tune the feedback effects.
      </p>

      <h3>Interaction Modes</h3>
      <ul>
        <li>
          <strong>Affine</strong> - 2D gestures: drag to translate, two-finger
          rotate/scale
        </li>
        <li>
          <strong>Trackball</strong> - 3D rotation: drag to rotate planes in 3D
          space
        </li>
      </ul>

      <h3>Keyboard Shortcuts</h3>
      <ul>
        <li>
          <strong>T</strong> - Toggle between Affine and Trackball interaction
          modes
        </li>
        <li><strong>Tab</strong> - Switch active envelope (env0/env1)</li>
        <li><strong>S</strong> - Save snapshot</li>
        <li><strong>Option+S</strong> - Update selected snapshot</li>
        <li><strong>Space</strong> - Toggle borders</li>
        <li><strong>Shift+Space</strong> - Toggle all UI</li>
      </ul>
      <p>
        <br />
        If you'd like to make a donation to support my Touch Fractal app
        development,
        <a
          href="https://ko-fi.com/googolhz"
          target="_blank"
          rel="noopener noreferrer"
          style="color: cornflowerblue"
          >please click here</a
        >.
      </p>
      <label class="hide-on-load">
        <input type="checkbox" v-model="hideOnLoad" />
        Hide on page load
      </label>

      <div class="about-footer">
        Copyright &copy;2026 by Peter King. All rights reserved.
      </div>
    </div>
  </div>
</template>

<style scoped>
.about-overlay {
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background: rgba(0, 0, 0, 0.85);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100000;
}

.about-content {
  background: #1a1a1a;
  color: #fff;
  padding: 30px 40px;
  border-radius: 8px;
  max-width: 500px;
  max-height: 80vh;
  overflow-y: auto;
  position: relative;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}

h2 {
  margin-top: 0;
  font-size: 24px;
}

h3 {
  margin-top: 20px;
  margin-bottom: 10px;
  font-size: 16px;
  color: #aaa;
}

p {
  line-height: 1.5;
  color: #ccc;
}

ul {
  padding-left: 20px;
  line-height: 1.8;
  color: #ccc;
}

strong {
  color: #fff;
  background: #333;
  padding: 2px 6px;
  border-radius: 3px;
  font-family: monospace;
}

.about-close {
  position: absolute;
  top: 10px;
  right: 15px;
  background: none;
  border: none;
  color: #888;
  font-size: 28px;
  cursor: pointer;
  padding: 0;
  line-height: 1;
}

.about-close:hover {
  color: #fff;
}

.hide-on-load {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 20px;
  color: #888;
  font-size: 13px;
  cursor: pointer;
}

.hide-on-load input[type='checkbox'] {
  cursor: pointer;
}

.about-footer {
  margin-top: 30px;
  padding-top: 20px;
  border-top: 1px solid #333;
  text-align: center;
  color: #666;
  font-size: 12px;
}
</style>
