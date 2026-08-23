// Generation provider seam.
//
// Everything in this app currently runs on MockProvider, which synthesizes
// audio locally via offline Web Audio rendering -- no network call, no API
// key. A real ElevenLabsProvider (Music API for generateTrack, Sound
// Effects API for generateSfx) implements the same GenerationProvider
// interface and can be dropped in behind this file without touching the
// mixer or rev ladder, which only ever talk to the interface.

export interface TrackMetadata {
  prompt: string
  seed: number
  generatedAt: number
  durationSeconds: number
}

export interface GenerationResult {
  buffer: AudioBuffer
  metadata: TrackMetadata
}

export interface GenerateTrackOptions {
  durationSeconds?: number
  /**
   * Sample rate to render at. Callers should pass the live AudioContext's
   * `sampleRate` so the OfflineAudioContext used for rendering matches it
   * exactly -- iOS Safari is picky about buffers whose sample rate differs
   * from the destination context's, so rendering at a mismatched rate (the
   * previous hardcoded 44100) risked silent or distorted playback on
   * devices whose native rate is something else (commonly 48000).
   * Defaults to 44100 for standalone/non-live-context use.
   */
  sampleRate?: number
}

export interface GenerateSfxOptions {
  /**
   * When provided, generateSfx renders a band-limited sawtooth+noise
   * engine-ish tone centered on this frequency instead of the generic
   * prompt-driven synth. This is what the rev ladder uses for each band.
   */
  baseFrequency?: number
  /** See GenerateTrackOptions.sampleRate. */
  sampleRate?: number
}

export interface GenerationProvider {
  generateTrack(prompt: string, opts?: GenerateTrackOptions): Promise<GenerationResult>
  generateSfx(
    prompt: string,
    durationSeconds: number,
    opts?: GenerateSfxOptions,
  ): Promise<GenerationResult>
}

const DEFAULT_SAMPLE_RATE = 44100

/** djb2-ish string hash -> unsigned 32-bit int, used to seed the PRNG per prompt. */
function hashString(str: string): number {
  let hash = 2166136261
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** mulberry32: small, fast, deterministic PRNG from a 32-bit seed. */
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WAVEFORMS: OscillatorType[] = ['sine', 'triangle', 'sawtooth', 'square']

function renderNoiseBuffer(
  ctx: OfflineAudioContext,
  seconds: number,
  rand: () => number,
): AudioBuffer {
  // Use the offline context's own sample rate (not a module-level
  // constant) so this buffer's length always matches whatever rate the
  // caller rendered ctx at.
  const length = Math.max(1, Math.floor(seconds * ctx.sampleRate))
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate)
  const data = buffer.getChannelData(0)
  for (let i = 0; i < length; i++) {
    data[i] = rand() * 2 - 1
  }
  return buffer
}

function applyGainEnvelope(
  gain: GainNode,
  ctx: OfflineAudioContext,
  duration: number,
  peak: number,
): void {
  const attack = Math.min(0.08, duration * 0.15)
  const release = Math.min(0.25, duration * 0.3)
  gain.gain.setValueAtTime(0, ctx.currentTime)
  gain.gain.linearRampToValueAtTime(peak, ctx.currentTime + attack)
  gain.gain.setValueAtTime(peak, Math.max(ctx.currentTime + attack, duration - release))
  gain.gain.linearRampToValueAtTime(0, duration)
}

/**
 * Renders a short, prompt-varying "music-ish" clip: 2-4 detuned oscillator
 * layers plus a filtered noise bed, all seeded from a hash of the prompt so
 * different prompts audibly differ (different pitches, waveforms, layer
 * counts) while the same prompt always renders the same way.
 */
async function synthesizeTrack(
  prompt: string,
  durationSeconds: number,
  sampleRate: number,
): Promise<AudioBuffer> {
  const seed = hashString(prompt)
  const rand = mulberry32(seed)
  const length = Math.max(1, Math.floor(durationSeconds * sampleRate))
  const ctx = new OfflineAudioContext(2, length, sampleRate)

  const master = ctx.createGain()
  master.gain.value = 0.5
  master.connect(ctx.destination)

  const layerCount = 2 + Math.floor(rand() * 3) // 2-4 layers
  const rootFreq = 80 + rand() * 240 // 80-320 Hz root
  const scale = [1, 1.25, 1.5, 1.6667, 2, 2.5] // simple just-ish intervals for layer harmonics

  for (let i = 0; i < layerCount; i++) {
    const osc = ctx.createOscillator()
    osc.type = WAVEFORMS[Math.floor(rand() * WAVEFORMS.length)] ?? 'sine'
    const degree = scale[Math.floor(rand() * scale.length)] ?? 1
    osc.frequency.value = rootFreq * degree * (i === 0 ? 1 : 1 + (rand() - 0.5) * 0.01)

    const layerGain = ctx.createGain()
    const peak = (0.5 / layerCount) * (0.6 + rand() * 0.4)
    applyGainEnvelope(layerGain, ctx, durationSeconds, peak)

    // Slow amplitude wobble so a held layer has some movement instead of a flat drone.
    const lfo = ctx.createOscillator()
    lfo.frequency.value = 0.5 + rand() * 2
    const lfoGain = ctx.createGain()
    lfoGain.gain.value = peak * 0.15
    lfo.connect(lfoGain)
    lfoGain.connect(layerGain.gain)
    lfo.start(0)

    osc.connect(layerGain)
    layerGain.connect(master)
    osc.start(0)
    osc.stop(durationSeconds)
    lfo.stop(durationSeconds)
  }

  // Filtered noise bed for texture; amount varies per prompt.
  const noiseAmount = rand() * 0.3
  if (noiseAmount > 0.02) {
    const noise = ctx.createBufferSource()
    noise.buffer = renderNoiseBuffer(ctx, durationSeconds, rand)
    const filter = ctx.createBiquadFilter()
    filter.type = 'bandpass'
    filter.frequency.value = rootFreq * 2 + rand() * 2000
    filter.Q.value = 0.7
    const noiseGain = ctx.createGain()
    applyGainEnvelope(noiseGain, ctx, durationSeconds, noiseAmount)
    noise.connect(filter)
    filter.connect(noiseGain)
    noiseGain.connect(master)
    noise.start(0)
  }

  return ctx.startRendering()
}

/**
 * Renders an engine-ish tone: a detuned sawtooth pair plus a filtered noise
 * layer, band-limited around baseFrequency. This is the synthesis path the
 * rev ladder uses for every band -- one call per band at a rising
 * baseFrequency, each rendered as a seamless loop (equal-power fade at both
 * ends so the loop point doesn't click).
 */
async function synthesizeEngineTone(
  baseFrequency: number,
  durationSeconds: number,
  rand: () => number,
  sampleRate: number,
): Promise<AudioBuffer> {
  const length = Math.max(1, Math.floor(durationSeconds * sampleRate))
  const ctx = new OfflineAudioContext(1, length, sampleRate)

  const master = ctx.createGain()
  master.gain.value = 0.6
  master.connect(ctx.destination)

  const lowpass = ctx.createBiquadFilter()
  lowpass.type = 'lowpass'
  lowpass.frequency.value = Math.min(12000, baseFrequency * 6 + 400)
  lowpass.Q.value = 0.5
  lowpass.connect(master)

  const saw1 = ctx.createOscillator()
  saw1.type = 'sawtooth'
  saw1.frequency.value = baseFrequency
  const saw2 = ctx.createOscillator()
  saw2.type = 'sawtooth'
  saw2.frequency.value = baseFrequency * 1.005 // slight detune for a thicker, less pure tone
  const sawGain = ctx.createGain()
  sawGain.gain.value = 0.7
  saw1.connect(sawGain)
  saw2.connect(sawGain)
  sawGain.connect(lowpass)
  saw1.start(0)
  saw2.start(0)
  saw1.stop(durationSeconds)
  saw2.stop(durationSeconds)

  const noise = ctx.createBufferSource()
  noise.buffer = renderNoiseBuffer(ctx, durationSeconds, rand)
  noise.loop = false
  const noiseFilter = ctx.createBiquadFilter()
  noiseFilter.type = 'highpass'
  noiseFilter.frequency.value = baseFrequency * 2
  const noiseGain = ctx.createGain()
  noiseGain.gain.value = 0.15
  noise.connect(noiseFilter)
  noiseFilter.connect(noiseGain)
  noiseGain.connect(lowpass)
  noise.start(0)

  // Equal-power fade in/out at the buffer edges so looping this buffer
  // (AudioBufferSourceNode.loop = true) doesn't produce an audible click
  // at the seam.
  const fade = Math.min(0.05, durationSeconds * 0.1)
  master.gain.setValueAtTime(0, 0)
  master.gain.linearRampToValueAtTime(0.6, fade)
  master.gain.setValueAtTime(0.6, Math.max(fade, durationSeconds - fade))
  master.gain.linearRampToValueAtTime(0, durationSeconds)

  return ctx.startRendering()
}

/**
 * Renders a short generic SFX burst (filtered noise transient) for prompts
 * that don't specify a base frequency -- i.e. anything that isn't a rev
 * ladder band.
 */
async function synthesizeGenericSfx(
  prompt: string,
  durationSeconds: number,
  sampleRate: number,
): Promise<AudioBuffer> {
  const seed = hashString(prompt)
  const rand = mulberry32(seed)
  const length = Math.max(1, Math.floor(durationSeconds * sampleRate))
  const ctx = new OfflineAudioContext(1, length, sampleRate)

  const master = ctx.createGain()
  master.connect(ctx.destination)
  applyGainEnvelope(master, ctx, durationSeconds, 0.6)

  const noise = ctx.createBufferSource()
  noise.buffer = renderNoiseBuffer(ctx, durationSeconds, rand)
  const filter = ctx.createBiquadFilter()
  filter.type = 'bandpass'
  filter.frequency.value = 200 + rand() * 4000
  filter.Q.value = 0.5 + rand()
  noise.connect(filter)
  filter.connect(master)
  noise.start(0)

  const tone = ctx.createOscillator()
  tone.type = WAVEFORMS[Math.floor(rand() * WAVEFORMS.length)] ?? 'sine'
  tone.frequency.value = 100 + rand() * 800
  const toneGain = ctx.createGain()
  toneGain.gain.value = 0.2
  tone.connect(toneGain)
  toneGain.connect(master)
  tone.start(0)
  tone.stop(durationSeconds)

  return ctx.startRendering()
}

export class MockProvider implements GenerationProvider {
  async generateTrack(prompt: string, opts: GenerateTrackOptions = {}): Promise<GenerationResult> {
    const durationSeconds = opts.durationSeconds ?? 4
    const sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE
    const buffer = await synthesizeTrack(prompt, durationSeconds, sampleRate)
    return {
      buffer,
      metadata: {
        prompt,
        seed: hashString(prompt),
        generatedAt: Date.now(),
        durationSeconds,
      },
    }
  }

  async generateSfx(
    prompt: string,
    durationSeconds: number,
    opts: GenerateSfxOptions = {},
  ): Promise<GenerationResult> {
    const seed = hashString(prompt)
    const rand = mulberry32(seed)
    const sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE
    const buffer =
      opts.baseFrequency !== undefined
        ? await synthesizeEngineTone(opts.baseFrequency, durationSeconds, rand, sampleRate)
        : await synthesizeGenericSfx(prompt, durationSeconds, sampleRate)
    return {
      buffer,
      metadata: {
        prompt,
        seed,
        generatedAt: Date.now(),
        durationSeconds,
      },
    }
  }
}
