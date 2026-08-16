import './style.css'
import { MockProvider } from './audio/generation'
import { RevLadder } from './revladder'
import { Mixer, type MixerTrack } from './mixer'

const app = document.querySelector<HTMLDivElement>('#app')
if (!app) throw new Error('missing #app root')

app.innerHTML = `
  <header>
    <h1>audio lab</h1>
    <p>Mock synthesis for now -- see README. Generation is local Web Audio rendering, no API calls yet.</p>
  </header>

  <section class="panel" id="revladder-panel">
    <h2>Engine rev ladder</h2>
    <p class="hint">
      Sample-bank crossfade, not live API conditioning: 6 bands generated once at fixed RPM
      levels, then blended and pitch-bent client-side as you move the slider.
    </p>
    <div class="row">
      <button id="rev-start" class="primary" type="button">Start audio + load bands</button>
      <span id="rev-status" class="track-status">not loaded</span>
    </div>
    <div class="row">
      <input id="rev-slider" type="range" min="800" max="8000" step="10" value="800" disabled />
      <span id="rev-rpm" class="rpm-readout">800 rpm</span>
    </div>
    <div class="row">
      <button id="rev-blip" type="button" disabled>Blip throttle</button>
    </div>
  </section>

  <section class="panel" id="mixer-panel">
    <h2>Mixer</h2>
    <p class="hint">Functional shell: add a track, generate (mock), mix, step through regeneration history.</p>
    <div class="row">
      <button id="mixer-add" class="primary" type="button">Add track</button>
      <button id="mixer-play-all" type="button">Play all</button>
      <button id="mixer-pause-all" type="button">Pause all</button>
    </div>
    <div id="mixer-tracks"></div>
  </section>

  <footer>
    Generation provider: mock (local synthesis). Swap in a real ElevenLabs-backed provider by
    implementing the same interface in src/audio/generation.ts.
  </footer>
`

const provider = new MockProvider()
const audioContext = new AudioContext()
const masterGain = audioContext.createGain()
masterGain.gain.value = 0.9
masterGain.connect(audioContext.destination)

const revLadderBus = audioContext.createGain()
revLadderBus.gain.value = 0.8
revLadderBus.connect(masterGain)

const revLadder = new RevLadder({
  audioContext,
  outputNode: revLadderBus,
  provider,
})

// -- Rev ladder wiring --------------------------------------------------

const revStartButton = document.querySelector<HTMLButtonElement>('#rev-start')
const revStatus = document.querySelector<HTMLSpanElement>('#rev-status')
const revSlider = document.querySelector<HTMLInputElement>('#rev-slider')
const revRpmReadout = document.querySelector<HTMLSpanElement>('#rev-rpm')
const revBlipButton = document.querySelector<HTMLButtonElement>('#rev-blip')

function formatRpm(rpm: number): string {
  return `${Math.round(rpm)} rpm`
}

revStartButton?.addEventListener('click', () => {
  void (async () => {
    if (!revStartButton) return
    revStartButton.disabled = true
    if (audioContext.state === 'suspended') await audioContext.resume()
    if (revStatus) revStatus.textContent = 'generating bands...'
    await revLadder.load((done, total) => {
      if (revStatus) revStatus.textContent = `generating bands... (${done}/${total})`
    })
    if (revStatus) revStatus.textContent = 'loaded, 6 bands'
    if (revSlider) revSlider.disabled = false
    if (revBlipButton) revBlipButton.disabled = false
    revStartButton.remove()
  })()
})

revSlider?.addEventListener('input', () => {
  if (!revSlider) return
  const value = Number(revSlider.value)
  revLadder.setRpm(value)
  if (revRpmReadout) revRpmReadout.textContent = formatRpm(value)
})

revBlipButton?.addEventListener('click', () => {
  revLadder.blipThrottle((rpm) => {
    if (revSlider) revSlider.value = String(Math.round(rpm))
    if (revRpmReadout) revRpmReadout.textContent = formatRpm(rpm)
  })
})

// -- Mixer wiring ---------------------------------------------------------

const mixer = new Mixer(audioContext, masterGain, provider)
const tracksContainer = document.querySelector<HTMLDivElement>('#mixer-tracks')

function renderTrackRow(track: MixerTrack): HTMLElement {
  const row = document.createElement('div')
  row.className = 'track'

  const generateRow = document.createElement('div')
  generateRow.className = 'row'

  const promptInput = document.createElement('input')
  promptInput.type = 'text'
  promptInput.placeholder = 'describe this track, e.g. "warm analog pad"'

  const generateButton = document.createElement('button')
  generateButton.type = 'button'
  generateButton.className = 'primary'
  generateButton.textContent = 'Generate'

  const removeButton = document.createElement('button')
  removeButton.type = 'button'
  removeButton.textContent = 'Remove'

  generateRow.append(promptInput, generateButton, removeButton)

  const controlsRow = document.createElement('div')
  controlsRow.className = 'row'

  const playButton = document.createElement('button')
  playButton.type = 'button'

  const muteButton = document.createElement('button')
  muteButton.type = 'button'

  const gainSlider = document.createElement('input')
  gainSlider.type = 'range'
  gainSlider.min = '0'
  gainSlider.max = '1'
  gainSlider.step = '0.01'
  gainSlider.value = '0.8'

  const historyBack = document.createElement('button')
  historyBack.type = 'button'
  historyBack.textContent = '<'

  const historyLabel = document.createElement('span')
  historyLabel.className = 'history-label'

  const historyForward = document.createElement('button')
  historyForward.type = 'button'
  historyForward.textContent = '>'

  controlsRow.append(playButton, muteButton, gainSlider, historyBack, historyLabel, historyForward)

  const statusLine = document.createElement('div')
  statusLine.className = 'track-status'

  row.append(generateRow, controlsRow, statusLine)

  function refresh(): void {
    const history = track.getHistory()
    const hasAudio = history.entry !== null

    generateButton.disabled = track.isGenerating()
    generateButton.textContent = track.isGenerating() ? 'Generating...' : 'Generate'

    playButton.disabled = !hasAudio
    playButton.textContent = track.isPlaying() ? 'Pause' : 'Play'

    muteButton.textContent = track.isMuted() ? 'Unmute' : 'Mute'

    historyBack.disabled = history.index <= 0
    historyForward.disabled = history.index >= history.length - 1
    historyLabel.textContent =
      history.length === 0 ? 'no takes yet' : `take ${history.index + 1}/${history.length}`

    statusLine.textContent = track.isGenerating()
      ? `generating "${track.getLastPrompt()}"...`
      : hasAudio
        ? `last prompt: "${history.entry?.metadata.prompt}"`
        : 'no audio yet -- generate a take'
  }

  generateButton.addEventListener('click', () => {
    const prompt = promptInput.value.trim() || 'untitled track'
    void (async () => {
      if (audioContext.state === 'suspended') await audioContext.resume()
      await track.generate(prompt)
    })()
  })

  removeButton.addEventListener('click', () => {
    mixer.removeTrack(track)
    row.remove()
  })

  playButton.addEventListener('click', () => {
    void (async () => {
      if (audioContext.state === 'suspended') await audioContext.resume()
      if (track.isPlaying()) {
        track.pause()
      } else {
        track.play()
      }
      refresh()
    })()
  })

  muteButton.addEventListener('click', () => {
    track.toggleMute()
  })

  gainSlider.addEventListener('input', () => {
    track.setGain(Number(gainSlider.value))
  })

  historyBack.addEventListener('click', () => {
    track.historyBack()
  })

  historyForward.addEventListener('click', () => {
    track.historyForward()
  })

  refresh()
  return row
}

document.querySelector<HTMLButtonElement>('#mixer-add')?.addEventListener('click', () => {
  let row: HTMLElement
  const track = mixer.addTrack({
    onChange: () => {
      const refreshed = renderTrackRow(track)
      row.replaceWith(refreshed)
      row = refreshed
    },
  })
  row = renderTrackRow(track)
  tracksContainer?.appendChild(row)
})

document.querySelector<HTMLButtonElement>('#mixer-play-all')?.addEventListener('click', () => {
  void (async () => {
    if (audioContext.state === 'suspended') await audioContext.resume()
    mixer.playAll()
  })()
})

document.querySelector<HTMLButtonElement>('#mixer-pause-all')?.addEventListener('click', () => {
  mixer.pauseAll()
})
