// Functional-only mixer shell. Each track is a prompt -> generate loop with
// a client-side regeneration history: every generate call appends a new
// {buffer, metadata} entry instead of overwriting, and back/forward step
// through that history swapping which buffer is live. That's the "undo" --
// a generation log with a scrubber, not a true edit-log revert (there's no
// API concept of reverting a generation; each call is stateless).

import type { GenerationProvider, GenerationResult } from './audio/generation'

export interface MixerTrackCallbacks {
  onChange?: () => void
}

export class MixerTrack {
  readonly id: number
  private readonly ctx: AudioContext
  private readonly master: GainNode
  private readonly provider: GenerationProvider
  private readonly callbacks: MixerTrackCallbacks

  private history: GenerationResult[] = []
  private historyIndex = -1
  private source: AudioBufferSourceNode | null = null
  private readonly gainNode: GainNode
  private playing = false
  private muted = false
  private generating = false
  private lastPrompt = ''

  constructor(
    id: number,
    ctx: AudioContext,
    master: GainNode,
    provider: GenerationProvider,
    callbacks: MixerTrackCallbacks = {},
  ) {
    this.id = id
    this.ctx = ctx
    this.master = master
    this.provider = provider
    this.callbacks = callbacks
    this.gainNode = ctx.createGain()
    this.gainNode.gain.value = 0.8
    this.gainNode.connect(master)
  }

  isGenerating(): boolean {
    return this.generating
  }

  isPlaying(): boolean {
    return this.playing
  }

  isMuted(): boolean {
    return this.muted
  }

  getLastPrompt(): string {
    return this.lastPrompt
  }

  getHistory(): { index: number; length: number; entry: GenerationResult | null } {
    return {
      index: this.historyIndex,
      length: this.history.length,
      entry: this.historyIndex >= 0 ? (this.history[this.historyIndex] ?? null) : null,
    }
  }

  async generate(prompt: string): Promise<void> {
    this.generating = true
    this.lastPrompt = prompt
    this.callbacks.onChange?.()
    try {
      const result = await this.provider.generateTrack(prompt, { sampleRate: this.ctx.sampleRate })
      this.history.push(result)
      this.historyIndex = this.history.length - 1
      this.loadCurrentBuffer()
    } finally {
      this.generating = false
      this.callbacks.onChange?.()
    }
  }

  historyBack(): void {
    if (this.historyIndex <= 0) return
    this.historyIndex -= 1
    this.loadCurrentBuffer()
    this.callbacks.onChange?.()
  }

  historyForward(): void {
    if (this.historyIndex >= this.history.length - 1) return
    this.historyIndex += 1
    this.loadCurrentBuffer()
    this.callbacks.onChange?.()
  }

  private loadCurrentBuffer(): void {
    const wasPlaying = this.playing
    this.stopSource()
    if (wasPlaying) this.startSource()
  }

  play(): void {
    if (this.playing || this.historyIndex < 0) return
    this.startSource()
    this.playing = true
    this.callbacks.onChange?.()
  }

  pause(): void {
    if (!this.playing) return
    this.stopSource()
    this.playing = false
    this.callbacks.onChange?.()
  }

  private startSource(): void {
    const entry = this.history[this.historyIndex]
    if (!entry) return
    const source = this.ctx.createBufferSource()
    source.buffer = entry.buffer
    source.loop = true
    source.connect(this.gainNode)
    source.start(0)
    source.onended = () => {
      if (this.source === source) {
        this.source = null
      }
    }
    this.source = source
  }

  private stopSource(): void {
    if (!this.source) return
    try {
      this.source.stop()
    } catch {
      // already stopped
    }
    this.source.disconnect()
    this.source = null
  }

  setGain(value: number): void {
    this.gainNode.gain.setTargetAtTime(value, this.ctx.currentTime, 0.02)
  }

  toggleMute(): void {
    this.muted = !this.muted
    this.gainNode.gain.setTargetAtTime(
      this.muted ? 0 : this.currentGainTarget(),
      this.ctx.currentTime,
      0.02,
    )
    this.callbacks.onChange?.()
  }

  private currentGainTarget(): number {
    return this.gainNode.gain.value
  }

  dispose(): void {
    this.stopSource()
    this.gainNode.disconnect()
  }
}

export class Mixer {
  private readonly ctx: AudioContext
  private readonly master: GainNode
  private readonly provider: GenerationProvider
  private nextId = 1
  readonly tracks: MixerTrack[] = []

  constructor(ctx: AudioContext, master: GainNode, provider: GenerationProvider) {
    this.ctx = ctx
    this.master = master
    this.provider = provider
  }

  addTrack(callbacks: MixerTrackCallbacks = {}): MixerTrack {
    const track = new MixerTrack(this.nextId++, this.ctx, this.master, this.provider, callbacks)
    this.tracks.push(track)
    return track
  }

  removeTrack(track: MixerTrack): void {
    const index = this.tracks.indexOf(track)
    if (index === -1) return
    track.dispose()
    this.tracks.splice(index, 1)
  }

  playAll(): void {
    for (const track of this.tracks) track.play()
  }

  pauseAll(): void {
    for (const track of this.tracks) track.pause()
  }
}
