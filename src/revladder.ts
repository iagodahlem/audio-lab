// The rev ladder: a workaround for the fact that the Sound Effects API has
// no continuous conditioning (verified: text, duration_seconds, loop,
// prompt_influence, model_id -- no seed, no parametric/continuous control,
// each call fully stateless). You cannot ask the API for "engine at 4200
// RPM." What you can do is ask it for a handful of discrete, labeled
// bands -- idle, mid, redline, etc. -- and do the continuous part yourself
// in Web Audio: crossfade the two nearest bands and nudge playbackRate so
// pitch keeps climbing between them instead of stepping. That's this file.
//
// Band N sits at rpmLevels[N] and is authored (by the generation provider)
// to sound correct there at playbackRate = 1. As the slider moves through
// the interval between two adjacent bands, both play simultaneously:
// an equal-power crossfade blends their gain, and each band's playbackRate
// is bent by the ratio of the live RPM to that band's own native RPM, so
// the pitch of both layers slides toward the same point instead of
// jumping at the crossfade boundary.

import type { GenerationProvider } from './audio/generation'

export interface RevLadderOptions {
  audioContext: AudioContext
  outputNode: AudioNode
  provider: GenerationProvider
  bandCount?: number
  minRpm?: number
  maxRpm?: number
  /** Seconds of audio to synthesize per band; longer = fewer audible loop seams. */
  bandDurationSeconds?: number
}

interface Band {
  rpm: number
  source: AudioBufferSourceNode
  gain: GainNode
}

const DEFAULT_BAND_COUNT = 6
const DEFAULT_MIN_RPM = 800
const DEFAULT_MAX_RPM = 8000
const DEFAULT_BAND_DURATION = 2.5

// How far a band's playbackRate is allowed to drift before it's audibly
// "off" -- bounds the pitch bend at the edges of its interval.
const MAX_PLAYBACK_RATE = 1.6
const MIN_PLAYBACK_RATE = 1 / MAX_PLAYBACK_RATE

// Time constant for smoothing gain/rate changes as the slider moves, to
// avoid zipper noise from discontinuous AudioParam jumps on fast drags.
const SMOOTH_TIME_CONSTANT = 0.03

function mapRpmToFrequency(rpm: number, minRpm: number, maxRpm: number): number {
  // Idle hums low, redline whines high. Linear map is enough for a
  // sample-bank demo; a real engine curve isn't the point here.
  const t = (rpm - minRpm) / (maxRpm - minRpm)
  return 55 + t * 420 // ~55Hz idle floor -> ~475Hz redline
}

export class RevLadder {
  private readonly ctx: AudioContext
  private readonly output: AudioNode
  private readonly provider: GenerationProvider
  private readonly bandCount: number
  private readonly minRpm: number
  private readonly maxRpm: number
  private readonly bandDurationSeconds: number

  private bands: Band[] = []
  private rpm: number
  private loaded = false
  private blipHandle: number | null = null

  constructor(opts: RevLadderOptions) {
    this.ctx = opts.audioContext
    this.output = opts.outputNode
    this.provider = opts.provider
    this.bandCount = opts.bandCount ?? DEFAULT_BAND_COUNT
    this.minRpm = opts.minRpm ?? DEFAULT_MIN_RPM
    this.maxRpm = opts.maxRpm ?? DEFAULT_MAX_RPM
    this.bandDurationSeconds = opts.bandDurationSeconds ?? DEFAULT_BAND_DURATION
    this.rpm = this.minRpm
  }

  isLoaded(): boolean {
    return this.loaded
  }

  getRpm(): number {
    return this.rpm
  }

  getRange(): { min: number; max: number } {
    return { min: this.minRpm, max: this.maxRpm }
  }

  /** Generates one clip per band via the provider and wires up looping sources + gains. */
  async load(onProgress?: (done: number, total: number) => void): Promise<void> {
    if (this.loaded) return

    const rpmLevels: number[] = []
    for (let i = 0; i < this.bandCount; i++) {
      const t = this.bandCount === 1 ? 0 : i / (this.bandCount - 1)
      rpmLevels.push(Math.round(this.minRpm + t * (this.maxRpm - this.minRpm)))
    }

    const bands: Band[] = []
    for (let i = 0; i < rpmLevels.length; i++) {
      const rpm = rpmLevels[i]
      if (rpm === undefined) continue
      const baseFrequency = mapRpmToFrequency(rpm, this.minRpm, this.maxRpm)
      const { buffer } = await this.provider.generateSfx(
        `engine rev band ${i} at ${rpm} rpm`,
        this.bandDurationSeconds,
        { baseFrequency, sampleRate: this.ctx.sampleRate },
      )

      const source = this.ctx.createBufferSource()
      source.buffer = buffer
      source.loop = true
      const gain = this.ctx.createGain()
      gain.gain.value = 0
      source.connect(gain)
      gain.connect(this.output)
      source.start(0)

      bands.push({ rpm, source, gain })
      onProgress?.(i + 1, rpmLevels.length)
    }

    this.bands = bands
    this.loaded = true
    this.applyRpm(this.rpm)
  }

  /** Sets the live RPM and updates the crossfade + pitch of the two active bands. */
  setRpm(rpm: number): void {
    this.rpm = Math.min(this.maxRpm, Math.max(this.minRpm, rpm))
    if (this.loaded) this.applyRpm(this.rpm)
  }

  private applyRpm(rpm: number): void {
    const n = this.bands.length
    if (n === 0) return
    if (n === 1) {
      const band = this.bands[0]
      if (band) this.rampGain(band.gain, 1)
      return
    }

    const t = (rpm - this.minRpm) / (this.maxRpm - this.minRpm)
    const bandPosition = t * (n - 1)
    const lo = Math.min(n - 2, Math.max(0, Math.floor(bandPosition)))
    const hi = lo + 1
    const localT = Math.min(1, Math.max(0, bandPosition - lo))

    // Equal-power crossfade: preserves perceived loudness across the fade
    // instead of a linear fade's dip in the middle.
    const gainLo = Math.cos(localT * (Math.PI / 2))
    const gainHi = Math.sin(localT * (Math.PI / 2))

    for (let i = 0; i < n; i++) {
      const band = this.bands[i]
      if (!band) continue
      if (i === lo || i === hi) {
        const gainValue = i === lo ? gainLo : gainHi
        this.rampGain(band.gain, gainValue)
        // Bend this band's pitch toward the live RPM: at its own native
        // RPM the ratio is 1 (no shift); as the slider moves toward the
        // neighboring band, the ratio slides toward that neighbor's
        // native RPM, so pitch climbs continuously across the crossfade
        // instead of stepping when gain crosses over.
        const rate = clampRate(rpm / band.rpm)
        this.rampRate(band.source, rate)
      } else {
        this.rampGain(band.gain, 0)
      }
    }
  }

  private rampGain(gain: GainNode, value: number): void {
    gain.gain.setTargetAtTime(value, this.ctx.currentTime, SMOOTH_TIME_CONSTANT)
  }

  private rampRate(source: AudioBufferSourceNode, value: number): void {
    source.playbackRate.setTargetAtTime(value, this.ctx.currentTime, SMOOTH_TIME_CONSTANT)
  }

  /**
   * Quick RPM spike-decay envelope, like blipping the throttle: rises fast,
   * decays back to wherever the slider currently sits. Runs as a short
   * animation loop driving setRpm, so it reuses the same crossfade path a
   * manual slider drag would.
   */
  blipThrottle(onTick?: (rpm: number) => void): void {
    if (!this.loaded) return
    if (this.blipHandle !== null) {
      cancelAnimationFrame(this.blipHandle)
      this.blipHandle = null
    }

    const restRpm = this.rpm
    const peakRpm = Math.min(this.maxRpm, restRpm + (this.maxRpm - this.minRpm) * 0.4)
    const riseMs = 140
    const decayMs = 550
    const totalMs = riseMs + decayMs
    const start = performance.now()

    const step = (now: number) => {
      const elapsed = now - start
      let value: number
      if (elapsed <= riseMs) {
        const t = elapsed / riseMs
        value = restRpm + (peakRpm - restRpm) * easeOutQuad(t)
      } else if (elapsed <= totalMs) {
        const t = (elapsed - riseMs) / decayMs
        value = peakRpm - (peakRpm - restRpm) * easeInQuad(t)
      } else {
        this.setRpm(restRpm)
        onTick?.(restRpm)
        this.blipHandle = null
        return
      }
      this.setRpm(value)
      onTick?.(value)
      this.blipHandle = requestAnimationFrame(step)
    }

    this.blipHandle = requestAnimationFrame(step)
  }

  dispose(): void {
    if (this.blipHandle !== null) {
      cancelAnimationFrame(this.blipHandle)
      this.blipHandle = null
    }
    for (const band of this.bands) {
      try {
        band.source.stop()
      } catch {
        // already stopped
      }
      band.source.disconnect()
      band.gain.disconnect()
    }
    this.bands = []
    this.loaded = false
  }
}

function clampRate(rate: number): number {
  return Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rate))
}

function easeOutQuad(t: number): number {
  return 1 - (1 - t) * (1 - t)
}

function easeInQuad(t: number): number {
  return t * t
}
