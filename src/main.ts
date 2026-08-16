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
    <p class="hint">
      <span id="audio-status" class="audio-status">audio: not started</span>
      -- tap "Start audio + load bands" or "Add track" below to start it (Web Audio needs a tap on
      iOS/Safari). If this shows "running" and you still hear nothing on iPhone, check the physical
      silent/ring switch -- it mutes Web Audio in Safari and there's no way to code around it.
    </p>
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

// -- Shared audio graph, created lazily on the first user gesture ----------
//
// iOS Safari only unlocks Web Audio when AudioContext.resume() (and an
// actual buffer-source start()) happens synchronously inside a direct
// user-gesture event handler -- the click/touchend callback itself, not a
// promise continuation after an `await`. The previous version created the
// AudioContext at module load (before any gesture existed) and called
// resume() after an `await` in some paths; on desktop Chrome/Firefox that's
// forgiving enough to still work, but on iOS Safari the context is left
// permanently suspended and nothing ever plays.
//
// Fix: nothing audio-related is created until the first click, and every
// handler that could be that first click calls unlockAudio() synchronously,
// before doing anything async.

interface AudioGraph {
  context: AudioContext
  masterGain: GainNode
  revLadderBus: GainNode
  revLadder: RevLadder
  mixer: Mixer
}

let graph: AudioGraph | null = null

const audioStatus = document.querySelector<HTMLSpanElement>('#audio-status')

function updateAudioStatus(ctx: AudioContext): void {
  if (audioStatus) audioStatus.textContent = `audio: ${ctx.state}`
}

/** Creates the shared AudioContext + node graph on first call; returns the cached one after. */
function ensureAudioGraph(): AudioGraph {
  if (graph) return graph

  const context = new AudioContext()
  context.onstatechange = () => updateAudioStatus(context)

  const masterGain = context.createGain()
  masterGain.gain.value = 0.9
  masterGain.connect(context.destination)

  const revLadderBus = context.createGain()
  revLadderBus.gain.value = 0.8
  revLadderBus.connect(masterGain)

  const revLadder = new RevLadder({
    audioContext: context,
    outputNode: revLadderBus,
    provider,
  })

  const mixer = new Mixer(context, masterGain, provider)

  graph = { context, masterGain, revLadderBus, revLadder, mixer }
  updateAudioStatus(context)
  return graph
}

/**
 * Must be called synchronously at the very top of a user-gesture event
 * handler, before any `await`. Resumes the context if it's suspended and
 * plays a silent 1-sample buffer in the same synchronous call stack.
 *
 * The silent buffer matters on top of resume(): on iOS Safari, resume()
 * can resolve and report the context as "running" without actually
 * routing audio to the speaker until a buffer source has been started
 * inside the gesture. Playing one here, synchronously, is what actually
 * unlocks output.
 *
 * Returns the resume() promise (already-resolved if the context was
 * already running) so callers can await it before doing anything that
 * depends on the context actually being live.
 */
function unlockAudio(ctx: AudioContext): Promise<void> {
  const resumePromise = ctx.state === 'suspended' ? ctx.resume() : Promise.resolve()

  const unlockBuffer = ctx.createBuffer(1, 1, ctx.sampleRate)
  const unlockSource = ctx.createBufferSource()
  unlockSource.buffer = unlockBuffer
  unlockSource.connect(ctx.destination)
  unlockSource.onended = () => unlockSource.disconnect()
  unlockSource.start(0)

  return resumePromise
}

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
  if (!revStartButton) return

  // Synchronous, still inside the click's call stack: create the shared
  // context if needed and unlock it before anything async happens.
  const { context, revLadder } = ensureAudioGraph()
  const resumePromise = unlockAudio(context)

  revStartButton.disabled = true
  void (async () => {
    await resumePromise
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
  if (!revSlider || !graph) return
  const value = Number(revSlider.value)
  graph.revLadder.setRpm(value)
  if (revRpmReadout) revRpmReadout.textContent = formatRpm(value)
})

revBlipButton?.addEventListener('click', () => {
  if (!graph) return
  graph.revLadder.blipThrottle((rpm) => {
    if (revSlider) revSlider.value = String(Math.round(rpm))
    if (revRpmReadout) revRpmReadout.textContent = formatRpm(rpm)
  })
})

// -- Mixer wiring ---------------------------------------------------------

const tracksContainer = document.querySelector<HTMLDivElement>('#mixer-tracks')

function renderTrackRow(track: MixerTrack, mixer: Mixer): HTMLElement {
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
    const { context } = ensureAudioGraph()
    const resumePromise = unlockAudio(context)
    void (async () => {
      await resumePromise
      await track.generate(prompt)
    })()
  })

  removeButton.addEventListener('click', () => {
    mixer.removeTrack(track)
    row.remove()
  })

  playButton.addEventListener('click', () => {
    const { context } = ensureAudioGraph()
    const resumePromise = unlockAudio(context)
    void (async () => {
      await resumePromise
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
  const { context, mixer } = ensureAudioGraph()
  void unlockAudio(context)

  let row: HTMLElement
  const track = mixer.addTrack({
    onChange: () => {
      const refreshed = renderTrackRow(track, mixer)
      row.replaceWith(refreshed)
      row = refreshed
    },
  })
  row = renderTrackRow(track, mixer)
  tracksContainer?.appendChild(row)
})

document.querySelector<HTMLButtonElement>('#mixer-play-all')?.addEventListener('click', () => {
  const { context, mixer } = ensureAudioGraph()
  const resumePromise = unlockAudio(context)
  void (async () => {
    await resumePromise
    mixer.playAll()
  })()
})

document.querySelector<HTMLButtonElement>('#mixer-pause-all')?.addEventListener('click', () => {
  graph?.mixer.pauseAll()
})
