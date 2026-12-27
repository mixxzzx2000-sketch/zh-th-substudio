# ZH→TH SubStudio

**Live App (Vercel):** [zh-th-substudio.vercel.app](https://zh-th-substudio.vercel.app)

**Existing Cloudflare App:** [zh-th-substudio.mixxzzx2000.workers.dev](https://zh-th-substudio.mixxzzx2000.workers.dev)

A browser-based PWA for Chinese-to-Thai subtitle transcription, translation, editing, and lossless video clipping. Designed for smooth performance on iPadOS, mobile, and desktop browsers—with no Python installation and no video uploads to any cloud server.

## Features

- **Local Audio Extraction & Lossless Clipping:** Extracts audio ranges directly from MP4/M4V/MOV files (including 4 GB+ 64-bit `co64` files) via streaming byte-range reads, plus client-side lossless clipping powered by `ffmpeg.wasm`.
- **Multi-GB Offline Video Library (OPFS):** Streams large videos into the Origin Private File System (OPFS) using chunked Web Worker writes (`createSyncAccessHandle`) tailored for Safari iPadOS, complete with thumbnails, per-video playback resume, and storage inspection/recovery.
- **Per-Chunk Transcription & Auto-Resume:** Transcribes Chinese audio in chunks with automatic IndexedDB draft checkpoints, allowing you to resume interrupted jobs and seamlessly fall back across models or comma-separated keys on rate limits.
- **Context-Aware Thai Translation & Custom Glossary:** Translates subtitles in batches via OpenRouter with customizable tone presets, system prompts, and reusable character/term glossaries to keep names and pronouns consistent across episodes.
- **Built-In Cinema Player & Live Subtitle Tuner:** Custom touch-friendly player with fullscreen support, `±10s` seek, playback speed controls, real-time subtitle offset/size/background tuning, and `.srt` import/export (Thai, Chinese, or bilingual).
- **BYOK & Privacy-First:** Bring your own **Groq** (Whisper transcription) and **OpenRouter** (LLM translation) API keys. Keys, local drafts, glossaries, and videos stay in your browser. Extracted audio and subtitle text are sent to your chosen AI providers for processing.
- **Optional Cloud Projects:** Sign in with your existing Supabase email/password to explicitly save, sync, or restore subtitle projects across devices. The cloud stores only project metadata, media name/size, trim ranges, display/export preferences, and subtitle cues. The video itself and API keys are not uploaded. Revision checks prevent one device from silently overwriting a newer cloud version.

## Tech Stack

- **Frontend:** React 18, TypeScript, Vite 5, Tailwind CSS, Lucide Icons
- **Media & Storage:** Custom streaming MP4 audio extractor, `@ffmpeg/ffmpeg` (`ffmpeg.wasm`), OPFS + Web Workers, IndexedDB, Screen Wake Lock API
- **AI Providers (BYOK):** Groq Audio API (`whisper-large-v3-turbo` / `whisper-large-v3`), OpenRouter Chat Completions API
- **Cloud projects:** Supabase Auth and Postgres with owner-only RLS
- **Hosting:** Vercel or Cloudflare Workers Static Assets (`wrangler.jsonc`)

## Getting Started

### Prerequisites

- Node.js 22+ (see `.nvmrc`)

### Local Development

```bash
git clone https://github.com/mixxzzx2000-sketch/zh-th-substudio.git
cd zh-th-substudio
npm ci
npm run dev
```

Open the local URL printed by Vite, then open **Settings** in the app to enter your Groq and OpenRouter API keys.

### Optional cloud projects

For a cloud-enabled local build, copy `.env.example` to `.env.local` and set the Supabase project URL and **publishable** key. Never use a service-role or secret key in Vite. The app expects the `public.substudio_projects` table with `id`, `owner_id`, `title`, `project_data`, `revision`, `created_at`, and `updated_at` columns, authenticated SELECT/INSERT/UPDATE grants, and owner-only RLS policies. The table is provisioned manually in the Supabase SQL Editor; the app never changes schema or deletes cloud projects.

Open the cloud button in the top bar, sign in, and save the active workspace. On a second device, sign in to the same account, open the saved project, and reselect the original video (matching file name and size) if playback is needed. Editing and SRT export work without the video. Sync is explicit rather than automatic. Local browser storage is origin-specific; the existing Cloudflare and Vercel sites do not share device-local video libraries or API-key settings.

### Production Build

```bash
npm run build
```

The static bundle is generated in `dist/`.

## Deployment

The Vercel project is linked to GitHub `main`, with the Vite framework, Node.js 22, `npm run build`, and `dist` output. Configure `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` in its own Environment Variables if enabling cloud projects. Without those variables, the local workspace remains usable.

This project is pre-configured for **Cloudflare Workers Static Assets** via `wrangler.jsonc`:

```bash
npm run build
npx wrangler deploy
```

Because the output in `dist/` is a standard single-page application, it can also be deployed to any static host (Cloudflare Pages, Vercel, Netlify, etc.) with SPA fallback routing to `index.html`.

## License

This project is licensed under the [MIT License](LICENSE).


### Shared video library (metadata only)

The installed PWA and Safari have separate local media storage. Sign in to the same Supabase account on each, open the video library and tap **เชื่อมคลัง** once per browser/app. Saved library names, thumbnails, subtitles and playback positions sync on save, foreground/focus, reconnect and every 20 seconds while visible. Cloud-only entries ask you to select the original file (exact name and byte size); SubStudio saves a local copy so later playback does not require another selection. This may use additional device storage. No video or API keys are uploaded. Existing media stays local. Conflicting edits are preserved until the user explicitly chooses a version. Archived entries are hidden from the shared library, but video copies on other devices are never deleted automatically.

The separately provisioned `public.substudio_library` table requires owner-scoped RLS and authenticated SELECT/INSERT/UPDATE grants. Metadata and playback updates are independent; subtitle changes use revision comparisons. The existing manual project cloud feature remains separate.
