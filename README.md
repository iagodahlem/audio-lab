# audio-lab

Chat-driven multi-track audio experiments on Web Audio -- engine-sound rev ladder and a minimal generative mixer.

## What this is

A browser-based demo built around one specific idea: the ElevenLabs Sound Effects API has no continuous conditioning (no seed, no parametric control, every call is stateless), so there's no way to ask it for "engine at 4200 RPM." The rev ladder module works around that by generating a handful of discrete RPM bands once, then crossfading and pitch-bending between the two nearest bands in Web Audio as a slider moves, so the sweep sounds continuous even though the underlying samples are fixed. That's the headline feature.

Around it sits a minimal multi-track mixer shell: add a track, generate audio for it from a prompt, mix it against other tracks, and step back and forward through a regeneration history. This part is intentionally plain -- functional, not polished. It exists to host the rev ladder and prove basic generation-provider plumbing, not to compete with real multitrack audio tools.

## Status: mock synthesis, real provider planned

There is no ElevenLabs API key wired up yet. Every "generation" in this app is synthesized locally in the browser via offline Web Audio rendering (`OfflineAudioContext`) -- oscillator layers and filtered noise, seeded from a hash of the prompt text so different prompts audibly differ and the same prompt always renders the same way. It is not trying to sound like real music or real sound effects; it exists so the rest of the app (mixer, rev ladder, regeneration history) can be built and tested end to end without a paid API key.

The seam for swapping in real generation is `src/audio/generation.ts`. It exports a `GenerationProvider` interface:

```ts
interface GenerationProvider {
  generateTrack(prompt: string, opts?: GenerateTrackOptions): Promise<GenerationResult>
  generateSfx(
    prompt: string,
    durationSeconds: number,
    opts?: GenerateSfxOptions,
  ): Promise<GenerationResult>
}
```

`MockProvider` is the only implementation today. An `ElevenLabsProvider` implementing the same interface (Music API behind `generateTrack`, Sound Effects API behind `generateSfx`) can be dropped in without touching the mixer or rev ladder code, which only ever talk to the interface.

## Rev ladder implementation

- 6 bands by default, spanning 800-8000 RPM, evenly spaced.
- Each band is generated once via `generateSfx` with a `baseFrequency` derived from its RPM level (idle hums low, redline whines higher), rendered as a short seamless loop (equal-power fade at both buffer edges so `loop = true` doesn't click at the seam).
- Every band is loaded into its own looping `AudioBufferSourceNode` + `GainNode` and starts playing immediately at load time, at gain 0 except for the two bands nearest the current RPM.
- Moving the RPM slider recomputes, for the two adjacent bands straddling the live RPM: an equal-power crossfade (`cos`/`sin` of the position within the interval) for gain, and a `playbackRate` bend for each band toward the neighboring band's native RPM ratio, so pitch keeps climbing continuously through the crossfade instead of jumping when gain crosses over.
- "Blip throttle" drives a short animated RPM spike-decay (fast rise, slower decay back to rest) through the same `setRpm` path a manual drag would use.

## Running it

```sh
pnpm install
pnpm dev
```

Open the URL it prints. Click "Start audio + load bands" in the rev ladder panel (Web Audio requires a user gesture before it can play), then drag the RPM slider.

On iPhone/iPad, if the page shows `audio: running` and you still hear nothing, check the physical silent/ring switch -- it mutes Web Audio output in Safari and there's no way to code around it.

## Scripts

- `pnpm dev` - start the dev server
- `pnpm build` - build for production
- `pnpm preview` - preview the production build
- `pnpm typecheck` - run `tsc --noEmit`
- `pnpm lint` - run eslint

## Dev server hosts

If you need to reach the dev server (or the preview server) from a hostname other than localhost, for example through a tunnel, set `DEV_ALLOWED_HOSTS` in a `.env.local` file to a comma-separated list of hostnames. See `.env.example`.

## A note on QA

Audio can't be verified headlessly. Typecheck, lint, and build all run clean, and a headless browser load check confirms the page mounts with no console errors, but nobody has listened to this by ear yet. Treat the rev ladder crossfade math as unverified until someone drags the slider and confirms it actually sounds like an engine revving.
