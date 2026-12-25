# ZH→TH SubStudio

**Live App:** [zh-th-substudio.mixxzzx2000.workers.dev](https://zh-th-substudio.mixxzzx2000.workers.dev)

A browser-based PWA for Chinese-to-Thai subtitle transcription, translation, editing, and lossless video clipping. Designed for smooth performance on iPadOS, mobile, and desktop browsers—with no Python installation and no video uploads to any cloud server.

## Features

- **Local Audio Extraction & Lossless Clipping:** Extracts audio ranges directly from MP4/M4V/MOV files (including 4 GB+ 64-bit `co64` files) via streaming byte-range reads, plus client-side lossless clipping powered by `ffmpeg.wasm`.
- **Multi-GB Offline Video Library (OPFS):** Streams large videos into the Origin Private File System (OPFS) using chunked Web Worker writes (`createSyncAccessHandle`) tailored for Safari iPadOS, complete with thumbnails, per-video playback resume, and storage inspection/recovery.
- **Per-Chunk Transcription & Auto-Resume:** Transcribes Chinese audio in chunks with automatic IndexedDB draft checkpoints, allowing you to resume interrupted jobs and seamlessly fall back across models or comma-separated keys on rate limits.
- **Context-Aware Thai Translation & Custom Glossary:** Translates subtitles in batches via OpenRouter with customizable tone presets, system prompts, and reusable character/term glossaries to keep names and pronouns consistent across episodes.
- **Built-In Cinema Player & Live Subtitle Tuner:** Custom touch-friendly player with fullscreen support, `±10s` seek, playback speed controls, real-time subtitle offset/size/background tuning, and `.srt` import/export (Thai, Chinese, or bilingual).
- **BYOK & Privacy-First:** Bring your own **Groq** (Whisper transcription) and **OpenRouter** (LLM translation) API keys. Keys, drafts, glossaries, and videos stay locally in your browser—only extracted audio chunks and subtitle text are sent to your chosen API providers.

## Tech Stack

- **Frontend:** React 18, TypeScript, Vite 5, Tailwind CSS, Lucide Icons
- **Media & Storage:** Custom streaming MP4 audio extractor, `@ffmpeg/ffmpeg` (`ffmpeg.wasm`), OPFS + Web Workers, IndexedDB, Screen Wake Lock API
- **AI Providers (BYOK):** Groq Audio API (`whisper-large-v3-turbo` / `whisper-large-v3`), OpenRouter Chat Completions API
- **Hosting:** Cloudflare Workers Static Assets (`wrangler.jsonc`)

## Getting Started

### Prerequisites

- Node.js 20+ (see `.nvmrc`)

### Local Development

```bash
git clone https://github.com/mixxzzx2000-sketch/zh-th-substudio.git
cd zh-th-substudio
npm install
npm run dev
```

Open the local URL printed by Vite, then open **Settings** in the app to enter your Groq and OpenRouter API keys.

### Production Build

```bash
npm run build
```

The static bundle is generated in `dist/`.

## Deployment

This project is pre-configured for **Cloudflare Workers Static Assets** via `wrangler.jsonc`:

```bash
npm run build
npx wrangler deploy
```

Because the output in `dist/` is a standard single-page application, it can also be deployed to any static host (Cloudflare Pages, Vercel, Netlify, etc.) with SPA fallback routing to `index.html`.

## License

This project is licensed under the [MIT License](LICENSE).
