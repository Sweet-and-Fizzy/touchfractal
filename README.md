# Affine Gesture - Vue + TresJS Edition

A real-time interactive visual feedback application built with Vue 3, TresJS (Three.js for Vue), and postprocessing effects. This is a modern recreation of the original Ember 2 + Three.js application.

## Features

- **Live Webcam Feed**: Real-time video capture rendered with Three.js
- **Audio Visualization**: Live audio waveform visualization from microphone input
- **Gesture Controls**: Mouse and touch gestures for affine transformations (rotate, scale, translate)
- **Feedback Loop**: Visual feedback effects creating psychedelic patterns
- **Postprocessing**: Real-time brightness, contrast, hue, and saturation adjustments
- **DAT.GUI Controls**: Interactive parameter controls for fine-tuning visuals

## Tech Stack

- **Vue 3**: Modern reactive framework
- **TypeScript**: Type-safe development
- **TresJS**: Vue renderer for Three.js
- **Three.js**: 3D graphics rendering
- **postprocessing**: Advanced visual effects (pmndrs/postprocessing)
- **DAT.GUI**: Real-time parameter controls
- **Vite**: Fast build tooling

## Getting Started

### Prerequisites

- Node.js 20+
- npm
- Webcam and microphone access

### Installation

```bash
npm install
```

### Development

```bash
npm run dev
```

Open [http://localhost:5173](http://localhost:5173) in your browser.

**Note**: You'll need to grant webcam and microphone permissions when prompted.

### Build

```bash
npm run build
```

## Controls

### Mouse/Touch Gestures

- **Click & Drag**: Rotate and translate the visual layer
- **Mouse Wheel**: Scale the visual layer
- **Double Click**: Reset active layer

### DAT.GUI Panel

The GUI panel on the right side provides real-time controls for:

#### Wave
- **wavey**: Vertical position of audio waveform
- **wavez**: Depth position of waveform
- **waveopacity**: Transparency of waveform
- **amplify**: Audio amplitude multiplier
- **hueshift**: Color rotation speed

#### Layers
- **seed opacity**: Video layer transparency
- **seed brightness**: Video layer brightness
- **seed contrast**: Video layer contrast
- **feedback opacity**: Feedback layer transparency

#### Feedback
- **brightness**: Feedback brightness adjustment
- **contrast**: Feedback contrast adjustment
- **hue**: Color hue rotation
- **saturation**: Color saturation level

#### Camera
- **camera Z**: Camera distance (zoom)

## How It Works

1. **Video Capture**: Captures live webcam feed using `getUserMedia` API
2. **Audio Analysis**: Uses Web Audio API to analyze microphone input in real-time
3. **Three.js Rendering**:
   - Video is rendered as a texture on a Three.js plane
   - Audio waveform is drawn as a 3D line
   - Previous frames are rendered to a feedback buffer
4. **Feedback Loop**: Each frame renders the previous frame with slight modifications, creating the feedback effect
5. **Gesture Transformations**: Mouse/touch input applies affine transforms to the visual layers
6. **Postprocessing**: Effects are applied via the postprocessing library

## Architecture

```
src/
├── components/
│   └── AffineScene.vue       # Main Three.js scene component
├── composables/
│   ├── useMediaStream.ts      # Webcam/audio capture logic
│   ├── useAffineGesture.ts    # Gesture handling logic
│   └── useGUI.ts              # DAT.GUI setup and controls
├── App.vue                    # Root component
└── main.ts                    # App entry point
```

## Differences from Original

- **Framework**: Vue 3 instead of Ember 2
- **Build Tool**: Vite instead of Ember CLI
- **Three.js Integration**: TresJS declarative components instead of imperative Three.js
- **TypeScript**: Full type safety throughout
- **Postprocessing**: Using pmndrs/postprocessing library (newer version)
- **Composables**: Modern Vue composition API instead of Ember services

## Browser Compatibility

- Chrome/Edge 90+ (recommended)
- Firefox 88+
- Safari 14+

Requires WebGL and getUserMedia support.

## License

MIT

## Credits

Original Ember application concept and implementation.
Recreated with modern Vue 3 and TresJS.
