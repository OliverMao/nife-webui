# nife-webui

Attaches a browser UI to a **running** nife CLI session. The terminal's conversation is the same
one the page shows — same messages, same streaming tokens, same approval dialogs — and every other
conversation the page opens runs as its own background session inside the same process, so moving
between them never stops a turn. Session files are read for the sidebar, search and the transcripts
the page is not attached to; a live conversation is fed by events, not by tailing its file.

## Build (maintainer only)

Users never build anything: `web/dist` is committed and shipped, so `nife install` + `/webui` is
all it takes. The Vue app has to be rebuilt only when you change something under `web/src`.

```bash
npm install
npm run build      # web/dist; also runs automatically on `npm pack` / publish via prepack
```

Dev server against a live bridge (HMR, proxies `/api`):

```bash
WEBUI_TARGET=http://127.0.0.1:PORT npm run dev
# open http://127.0.0.1:5173/?t=TOKEN  (PORT/TOKEN come from /webui)
```

## Layout

```
extensions/webui.ts   server: HTTP + SSE, ctx.ui interception, event forwarding
extensions/voice/voice-input.ts  voice input: Omni LLM audio transcription + SSE sessions
extensions/voice/tts.ts  text-to-speech proxy: POST /v1/audio/speech, reference upload + cloning
extensions/files/s3.ts   S3-protocol object store: uploads land here; models get base64 by default, URLs via the modelUrls switch
extensions/nife-image-gen.ts  the image_gen tool: generate / edit / reference pictures -> .gen/image
extensions/cache-policy.ts   temp policy: TMPDIR/TEMP/TMP -> ~/.nife/cache/tmp, start sweep, prompt line
extensions/cache/temporary.ts  shared cleanup for temporary uploads and SSH credentials
web/src/App.vue       transcript, composer, dialog modal
web/src/conversations.js  per-conversation drafts and task queues
web/src/MessageItem.vue  one transcript row; BlockItem.vue one content block
web/src/MessageEdit.vue  a prompt's bubble, replaced by its inline editor
web/src/LiveMessage.vue  the streaming turn: `Working` row (LiveThinking.vue) + answer
web/src/transcript.js  collapses thinking/tool runs into one row
web/src/voice.js     microphone capture (AudioWorklet), PCM16 resample, voice upload + SSE client
web/src/images.js     pasted image -> canvas resize -> inline base64 (S3 upload + URL/key reference only with the modelUrls switch)
web/src/image-viewer.js  one full-size overlay for every picture in the transcript
web/src/paste.js      text-paste markers + image mime/size rules
web/src/files.js      dropped-file marker lines, names, sizes, type icons
web/src/inline.js     Chat attachments: text/PDF extraction, size caps
web/src/pdf.js        lazy pdf.js text extraction for Chat
web/src/FileIcon.vue  one stroked 16px glyph per file category
web/src/style.css     all styling
web/dist/             built output, served by the extension
```

## Install

```bash
nife install https://github.com/OliverMao/nife-webui   # persistent, writes ~/.nife/agent/settings.json
nife install https://github.com/OliverMao/nife-webui@v0.0.1  # pinned to a tag; update by pinning a newer tag
nife update --extensions                                # unpinned installs track main
nife install -l https://github.com/OliverMao/nife-webui # project-local, writes .nife/settings.json
nife -e https://github.com/OliverMao/nife-webui         # this run only, nothing persisted
nife install /absolute/path/to/nife-webui              # local checkout
```

Then just run `nife`. The extension starts the bridge on launch and opens the printed URL in your
default browser, so the web UI is there without typing anything. nife clones the repo and runs
`npm install --omit=dev --legacy-peer-deps`, so the only thing it resolves is the manifest: there
are no runtime dependencies, and `web/dist` ships prebuilt. Nothing is compiled on install.

The extension is plain `node:http` + SSE; the UI is prebuilt into `web/dist`.

## Use

In the CLI session:

```
/webui                 -> webui: http://127.0.0.1:54321/   (clean URL once a password is set)
/webui off                stop the bridge and free the port
/webui auto on|off        autostart + auto-open on the next launch (default on)
/webui auto               print the current setting
/webui pass <password>    set the access password (asks on the first start if unset)
/webui pass off           remove it again; the link falls back to a ?t= token
/webui pass               print whether a password is set
```

### Access password (访问密码)

The first interactive start asks for an access password once (empty skips; `/webui pass` sets one
any time). With a password the page URL carries no credential at all, so it can be shared as-is:
an unauthenticated visitor meets a one-field login page, and logging in once remembers the browser
for a year (HttpOnly cookie). Every nife window on the machine shares that one login: sessions
live in a single file all bridges read and merge into (a login in one window never retires the
sessions another recorded), and the cookie rides along to every port of the host - so logging in
once carries to the other windows, and a login page that notices the session became live elsewhere
walks itself into the app instead of asking for the password a second time. Any call that meets a
retired session (401 - logged out elsewhere, password changed, expired) is handed back to the login
page. **设置 → 通用 → 退出登录** ends the current browser's session for good - other logged-in
browsers stay logged in. Wrong passwords are rate-limited (5 tries, then a minute of waiting).
Without a password the old behaviour stays: the printed link carries a random `?t=` token.
Changing or removing the password restarts the bridge and retires every logged-in browser at once.

Several windows are usually open at once, so the tab is named after what makes it different:
`<machine> · <project>`. The machine half is `WSL:<distro>` inside WSL, `Windows`, `macOS`,
`ssh:<host>` for a process reached over ssh, and the hostname otherwise - the kind first, because a
WSL distro and the Windows host of the same laptop often share one hostname. Each machine also gets
its own favicon colour (a hash of that label), so truncated tabs still differ at a glance, and the
project half follows the conversation the tab is switched to.

On launch the bridge starts by itself and the URL is opened once per process; the tab survives
`/reload`, `/new`, `/resume` and `/fork`, since the bridge keeps its port, token and session
binding. Autostart is skipped for headless runs (`nife --print`, subagents) and can be turned off
three ways: `/webui auto off` (persisted in `~/.nife/agent/webui.json`, honors
`NIFE_CODING_AGENT_DIR`), `NIFE_WEBUI=0` for a single launch, or `/webui off` for the current one.

The bridge listens on a fixed high port (54321 by default; `NIFE_WEBUI_PORT` pins another) and
walks upward while it is taken, so the URL stays the same across restarts and overlapping sessions
land on stable neighbours. Each running CLI process still gets its own port (and its own `?t=`
token when no password is set), so several sessions can be open in several tabs at once.

## Private conversations (隐私对话)

Use the privacy switch in the Work or Chat toolbar to open a private conversation in the current
local project. A Work private conversation uses the usual tools and model; a Chat one keeps
chat's no-tools rules. The session manager keeps its transcript in memory, creates no session
JSONL and skips automatic title generation. Recents and search exclude it. Its row in Running
stays available even between turns. New local Work or Chat conversations created from this view
inherit the private setting. Turn the switch off and confirm to discard the current conversation.
Other connected tabs receive a close event.

A private transcript cannot be restored once the bridge discards its session, including idle
eviction, or when nife exits. The switch controls local session storage only. Model providers
can receive prompts, uploads can create temporary files and tools can still change files or
contact external services.

Agent and device conversations are always recorded, and the bridge rejects a `private`
request for them instead of quietly saving it. A bridge started before this feature existed
answers `/api/new` without the private flag; the page then says so instead of pretending.

## Voice input (Omni LLM)

The microphone button in the composer footer records until clicked again, or
until `Esc` / `取消`. Audio is captured as mono 16 kHz PCM16, streamed to the bridge while
speaking, and transcribed by the **Omni LLM** configured in the `voiceInput` section of
`models.json`. Interim `partial` text replaces itself in place and `final` utterances are committed with
CJK-aware spacing. Sending while listening keeps whatever text is visible and stops the microphone
first. The endpoint is self-contained: the record carries its own URL, API key and model id, and is
deliberately not tied to the provider catalog — editing catalog models never touches (or is
touched by) the ASR configuration.

The settings → 语音 page edits that `voiceInput` section (`{ url, apiKey, model, language }`): the
ASR/Omni endpoint address, its API key, the model id to send, and the transcription language. The
hub sync can carry the section too. Env overrides: `NIFE_WEBUI_VOICE_URL`, `NIFE_WEBUI_VOICE_KEY`
(or `NIFE_WEBUI_VOICE_API_KEY`), `NIFE_WEBUI_VOICE_MODEL`, `NIFE_WEBUI_VOICE_LANGUAGE`.

Transcription calls the configured endpoint's OpenAI-compatible `POST {url}/v1/chat/completions` with
the utterance as a WAV audio part. The audio rides as inline base64 by default: it tries
`input_audio` (`{ data, format: "wav" }`) first and falls back to `audio_url`
(`data:audio/wav;base64,...`) when the server rejects that field shape. With the S3 store's
`modelUrls` switch on (and an upstream configured) the WAV is uploaded there first and its public
URL rides as `audio_url` instead; the model is prompted as an ASR engine to auto-detect the spoken
language and return only a faithful, verbatim transcript. The browser
side keeps the streaming session
shape: `POST /api/voice/start` opens a PCM session, `POST /api/voice/audio` feeds chunks,
`GET /api/voice/events` streams `ready`/`partial`/`final`/`error`/`done`, `POST /api/voice/stop`
flushes the final transcript and `POST /api/voice/cancel` drops it; `POST /api/voice/test` sends a
second of silence to verify the model answers, and `POST /api/voice/transcribe` transcribes one
uploaded WAV — the 文字转语音 settings page uses it to auto-fill a cloning reference's text. That
call always sends the clip as inline base64 (never a staged S3 URL) and auto-detects the language,
so a reference clip in any language transcribes faithfully into its own language.

**Text-to-speech** works the same way (the `tts` section of that same `models.json`, written directly
or pulled by the **同步** page; the legacy `~/.nife/webui/tts.json` is adopted into it on first use):
the endpoint is the standard OpenAI-compatible `POST /v1/audio/speech` (`{model,input,voice,response_format,speed}` → audio
bytes), proxied by the bridge at `POST /api/tts` so the key never reaches the page. A base URL (`http://host:8081`, `http://host:8081/v1`, or
`https://api.openai.com/v1`) or the full `/v1/audio/speech` URL both work; it is also what recent
llama.cpp TTS models expose. Env overrides: `NIFE_WEBUI_TTS_URL`, `NIFE_WEBUI_TTS_KEY` (or
`NIFE_WEBUI_TTS_API_KEY`), `NIFE_WEBUI_TTS_MODEL`, `NIFE_WEBUI_TTS_VOICE`, `NIFE_WEBUI_TTS_FORMAT`,
`NIFE_WEBUI_TTS_SPEED`, `NIFE_WEBUI_TTS_MAX_NEW_TOKENS`.
`maxNewTokens` maps to the speech request's `max_new_tokens` (0 omits it and leaves the server
default). Drama 3 generates about 21.5 frames/s: the default 2048 is roughly 95 seconds of audio;
raise it for longer clips. For very long text enable `stream` — Drama 3 chunks long text
automatically and streams it chunk by chunk (the bridge reassembles the PCM into a WAV).

**Voice cloning** (`referenceAudio` + `referenceText` in the `tts` section) is driven by
`referenceMode`, which picks how the reference reaches the server. The settings page no longer
exposes these fields — `auto` covers the common case, and power users edit models.json directly:

- `auto` (default) — an `http(s)` locator goes out as `url` (the TTS server downloads it itself);
  a **local** locator with an active upstream S3 store is pushed there automatically first (the
  upload is fingerprint-cached under `tts-ref/` and the URL carries a `?v=` tag against CDN
  staleness), so the request rides as `url` too — the bridge composes the whole thing and nobody
  wires URLs by hand; TTS voice delivery is always URL-based when an upstream exists and the
  `modelUrls` switch does not gate it. Without an upstream, probe `GET /v1/audio/voices` once per
  origin: a vLLM-Omni answer selects the `voice` flow, anything else keeps the legacy `input-id`
  flow.
- `url` — the reference is already a URL the TTS server can fetch (e.g. one from the bridge's S3
  file store, below): it rides as `ref_audio` unchanged, plus `ref_text`. Requires an `http(s)`
  `referenceAudio`; nothing is downloaded or uploaded through the bridge.
- `voice` — vLLM-Omni (Fish Audio Drama 3, Fish Speech S2 Pro, …): the reference is uploaded once
  to `POST /v1/audio/voices` (multipart `audio_sample`/`name`/`consent`/`ref_text`, ≤10 MB) and its
  name is cached; synthesis sends `voice: <name>` + `ref_text`. Voices persist server-side across
  restarts (`SPEAKER_SAMPLES_DIR`, default `~/.cache/vllm-omni/speakers`). Editing the local
  reference file in place invalidates the cached name (mtime + size fingerprint) and re-uploads.
- `inline` — the reference bytes ride with every request as a `data:` URL in `ref_audio` (+
  `ref_text`); nothing is uploaded ahead of time.
- `input-id` — the legacy Unsloth / Qwen3-TTS style: upload once to `POST /api/inference/audio/inputs`,
  cache the `input_id`, synthesis adds `reference: {input_id}`, `reference_text`,
  `audio_options: {x_vector_only_mode}`.

Env override: `NIFE_WEBUI_TTS_REFERENCE_MODE`. A vLLM-Omni server also accepts `ref_audio` as an
`http(s)` URL, a base64 `data:` URL, or a `file://` path (the server needs
`--allowed-local-media-path` for the last one); the bridge's `url` and `inline` modes cover the
first two. For Drama 3 set `model` to the served name (`fishaudio/drama-3`, or leave it empty),
and `format` to `wav` (44.1 kHz mono output; `aac` is not a server format). Multi-speaker scenes
use the plain-text speaker tags `<|speaker:0|>` … `<|speaker:15|>` (one text may carry up to 16
speakers); event tags (`[sighs]`, `[laughs]`, …) are also plain `input` text and pass through the
bridge unchanged.

**Settings UI**: the 设置 → **文字转语音** tab is the voice counterpart of **图像生成** — it edits
model / format / speed / max_new_tokens / stream (saved into the `tts` section of models.json; the
endpoint and key still arrive via the **同步** page). The speaker is deliberately not a settings
field: the Agent picks it per request with the `tts` tool's `voice` parameter, and the stored
`voice` / `referenceMode` / `referenceAudio` values simply round-trip as fallbacks. The **音色** list is the single place voices are managed:
click a row to select it (随机音色 or any library voice — a radio dot marks the selection; while
no voice is explicitly picked, the（默认）voice lights up as the one synthesis uses) and each row
carries inline 编辑 / 删除 — the voice marked（默认）is the stable anchor: it shows no buttons at
all (add a new voice instead). **添加音色…** takes a picked audio file, decodes/resamples it to 16 kHz WAV and
transcribes it through `POST /api/voice/transcribe` — the Omni model gets the audio as base64 with
an ASR prompt that auto-detects the language and asks for a faithful, verbatim transcript — so the
reference text fills itself. Confirming name + text uploads the **original** audio file to the S3
upstream (when one is configured), writes its S3 URL plus the ASR text into the `ttsVoices`
section of models.json, and refreshes the model config so the running agent reads the new voice.
编辑 changes the name/text and can swap the audio —
`x-voice-id` (multipart) or `id` (JSON) replaces the voice in place. There is deliberately no
second "custom reference" path: one audio file means one library voice. Below the form, the
**试听播放** section takes any text, synthesizes it through `POST /api/tts` and plays the clip
directly in the browser, so the configured voice can be heard without leaving the settings. The
preview uses the saved settings — save first after changing them.

**Voice library (音色列表)**: TTS keeps a curated list of cloning voices in the `ttsVoices` section
of models.json (`extensions/voice/voices.ts`) — each voice is a name, a reference locator
(`refAudio`, an http(s) URL or a local path) and its transcript (`refText`), and one is the default.
The settings tab's 音色 list picks the active voice, or **随机音色（不指定）** for a random
speaker: synthesis then omits `voice` plus `ref_audio`/`ref_text`/`reference` so the TTS server
(Drama 3 without a reference) picks a fresh voice itself. Otherwise synthesis resolves the reference
as *explicit `referenceAudio` in the tts config → the active voice → the default voice → no
reference*, so a voice is always available without filling reference fields by hand. The agent
`tts` tool accepts `voice: "random"` (or `随机`) for the same per-call override, any library voice
name, a reference locator, or omits it to follow the saved selection. Managing the library is an
API (the bridge is authenticated like every `/api` route):

```
GET    /api/tts/voices            list (active / random / defaultId / resolvedId / voices)
POST   /api/tts/voices            add/edit — multipart/octet-stream uploads the audio (to the S3
                                  upstream when one is configured, else a persistent local path
                                  under ~/.nife/webui/tts-voices); JSON {name,refAudio,refText,
                                  isDefault} registers an existing locator. Headers x-file-name /
                                  x-voice-name / x-ref-text / x-voice-default / x-voice-active for
                                  the upload form. An existing id (JSON `id` or the `x-voice-id`
                                  header) replaces that voice in place instead of adding one.
                                  Voice writes persist models.json and refresh the model config.
POST   /api/tts/voices/select     {active?, random?, default?} — pick the voice / random mode / default ("" = follow default)
DELETE /api/tts/voices?id=<id>    remove a voice
```

Voice audio uploaded while an S3 upstream is configured becomes a public URL the TTS server
downloads directly (url mode) — voice delivery is always URL-based when an upstream exists, and the
`modelUrls` switch does not gate it; without an upstream the audio stays on a local path the bridge
reads. Uploaded voice audio is kept outside the TTL-pruned S3 store, so library voices are not swept.

## S3 file store

The object store is **always on** (`extensions/files/s3.ts`); there is no user-facing enable switch
and legacy `enabled: false` records are ignored. Media handed to inference services — images in
prompts and provider payloads, voice-input (ASR) audio — travels as **inline base64 by default**,
because many inference endpoints cannot fetch an external URL. The opt-in `modelUrls` switch
(Settings → 文件存储, `s3.modelUrls` in `webui.json`, default off) flips that: pasted/dropped
images are then resized in the browser, uploaded as bytes to `POST /api/upload`, and the prompt
carries only the returned key/url; a `before_provider_request` hook rewrites
OpenAI/Anthropic/Mistral image payloads to the upstream URL before the model request leaves the
bridge (Google inlineData and Bedrock bytes stay inline); voice-input WAVs ride as upstream URLs
too. Without the switch — or without a valid upstream S3 (or when an upload to it fails) — that
media falls back to inline base64; the built-in local URL is never handed to the model because
remote providers cannot fetch `127.0.0.1`. **TTS voices are the exception**: voice-library and
reference audio always ride as upstream URLs when an upstream exists, switch or no switch.

```
PUT    /{bucket}            CreateBucket          DELETE /{bucket}/{key}   DeleteObject
HEAD   /{bucket}            HeadBucket            GET    /{bucket}         ListObjectsV2 (XML)
PUT    /{bucket}/{key}      PutObject (streamed)  GET    /{bucket}/{key}   GetObject (public, Range)
POST   /{bucket}?uploads    501 (no multipart)    HEAD   /{bucket}/{key}   HeadObject (public)
```

The settings live in the `s3` record of `webui.json` (AccessKey/SecretKey, retention days,
per-object MB cap) and are edited on the 文件存储 settings page; starting without a key pair mints
and persists one. Env overrides stay per-call: `NIFE_WEBUI_S3_ACCESS_KEY` /
`NIFE_WEBUI_S3_SECRET_KEY` (the pair wins over the stored one), `NIFE_WEBUI_S3_TTL_DAYS`
(default 7, `0` disables the start sweep), `NIFE_WEBUI_S3_MAX_MB` (default 256).

**Upstream S3** (optional): point the store at your own S3 service (rustfs/MinIO/…) and uploads are
pushed there with a signed PUT (path-style, SigV4) instead of staying local-only. The page then gets
the upstream's public URL — `公网 Base URL` + `/` + key (defaults to
`endpoint/bucket`) — which any machine can download, no tunnel involved. TTS voice references always
use those URLs when an upstream exists; handing model-bound images/ASR audio URLs is what the
`modelUrls` switch above is for. The local copy still lands
in the `uploads` bucket (the agent reads drops by path), and a remote hiccup falls back to the
bridge's own URL. Configure it on the 文件存储 page (上游 S3 section) or in `webui.json`:

```json
"s3": {
  "upstream": {
    "endpoint": "https://s3.example.com", "bucket": "files", "region": "us-east-1",
    "accessKey": "…", "secretKey": "…"
  }
}
```

The upstream keys sign every PUT/DELETE the bridge sends; they live in `webui.json` (keep the file
private — `chmod 600`). When a CDN/WAF sits in front of the upstream, overwriting the *same* key can
briefly serve stale edge-cached bytes; the bridge generates a random key per upload, so this rarely
matters — bypass with a `?v=<timestamp>` query or hit the origin endpoint when it does.

Objects live under `~/.nife/webui/s3/<bucket>/<key>` with a `.meta` sidecar (ETag, size, content
type). `pruneS3Store()` at bridge start deletes objects older than the TTL and buckets left empty.

**Auth**: object reads (`GET`/`HEAD /{bucket}/{key}`) are deliberately public — that is what lets a
model fetch the bare URL — so keys are generated or chosen to be unguessable, and the bridge itself
stays on 127.0.0.1 unless a tunnel is published. Everything that writes (and listing) requires
AWS SigV4 or a presigned URL, or falls back to the bridge's own token/login session. The page only
ever learns whether a secret exists (`hasSecret`), never its value; `GET/POST /api/s3/config`
(authenticated) read and save the settings.

```bash
# standard S3 tooling speaks to it directly (keys from the settings page)
aws --endpoint-url http://127.0.0.1:8787 s3 mb s3://voices
aws --endpoint-url http://127.0.0.1:8787 s3 cp ref.wav s3://voices/ref.wav
# the URL a model (e.g. vLLM-Omni ref_audio) fetches:
# http://127.0.0.1:8787/voices/ref.wav   (the published tunnel URL when one exists)

# or with the bridge token, no signing needed
curl -X PUT --data-binary @ref.wav "http://127.0.0.1:8787/voices/ref.wav?t=<token>"
```

When a tunnel publishes the bridge port, the settings page and object URLs use it, so a model on
another machine can download too. Page drops always land in the `uploads` bucket (created on
first use); other buckets are made with an S3 client (`PUT /<bucket>`).

## Interactive agent mode

`Nife Agent` is the third workspace in the mode selector (sessions live in `~/.nife/webui/agent`).
Start a call by tapping the orb or 开始对话. Agent shares navigation, search and the sidebar
with Work and Chat. 对话记录 opens the regular transcript. The keyboard button opens the same
view and focuses the composer. During a call, the controls stay above the composer. Use the
waveform in the header to return to the orb.

- **Conversation by default.** Ordinary questions like “怎么跑测试？” have no tools available,
  even with full approval permissions. A direct action such as “帮我跑测试” enables the
  session’s tools for that turn, subject to the usual approval settings. The keyboard shows
  仅对话 or 可用工具 while you type. The same rules apply to speech. The decision uses the
  first line of the current request and recognizes common Chinese and English phrases.
  For ambiguous requests, start with “只聊天，…” or “请使用工具，…” to make your intent clear.
  Work and Chat keep their own tool policies.
- **Voice input.** Transcription uses the Omni endpoint configured in the `voiceInput` section of
  `models.json` (synced via the **同步** page or edited in settings); TTS synthesis is optional.
  A pause in speech and recognition updates sends the phrase after 1.5 seconds by default.
  Adjust the delay in Agent voice, or tap 立即发送 to send early. Tap 修改 to pause the
  microphone and edit the phrase, or 重说 to discard it and listen again. Corrections stay
  separate from drafts and attachments. Incomplete text remains editable if recognition fails.
- **Automatic interruption.** During a reply, the browser monitors the microphone locally,
  retaining about one second of recent audio. It checks for voiced speech and compares
  it with playback audio when available. For a candidate it sends buffered and live audio
  to the configured recognition service. Playback continues until recognition finds speech
  that differs from recent read-aloud text. This reduces noise and echo triggers, but cannot
  identify speakers or reliably exclude other voices and recordings. Disable 语音打断 for
  manual takeover only. Tap the orb or 我来说 to take over without waiting for detection.
- **Call controls.** Muting releases the microphone. Opening settings during a call pauses
  capture and preserves any pending phrase for review. 跳过朗读 skips the remaining audio.
  Interrupting with “停止朗读” or “别读了” also skips playback locally. Escape closes
  open panels first, then ends the call. Ending a call or interrupting playback leaves
  running work intact. Follow-ups queue behind it. Use 停止任务 to cancel the work.

## Devices over ssh

A conversation can run on another machine without installing anything on it. The device only needs
`sh` and `base64` (busybox is enough: routers, NAS boxes, embedded Linux); nife stays on this
machine, and so do the transcripts.

`+ New Work` asks where it runs first: the picker opens with two tabs, `本机` and `SSH 设备`. The
second one lists the devices, has `添加 SSH 设备` / edit, and after a device is picked the same
folder browser walks *its* filesystem - `in this directory` then starts a conversation whose tools
run there.

- **No helper installation.** A POSIX helper is passed as an argument to
  `ssh host sh -c 'eval "$(...)"'`, so it lives only in that process's memory, and the frames that
  follow travel on the same stdin. No node, no download, no cleanup, no root.
- **One connection per device.** Concurrent callers share the initial handshake. Each command
  carries a request ID so the helper can route replies and output on a single connection.
  Requests are `EXEC` / `READ` / `WRITE` / `STAT` / `LIST` with base64 payloads, so a path with
  spaces or a file with a NUL never has to survive shell quoting.
- **The tools are nife's tools.** `bash`, `read`, `write`, `edit`, `ls` and `find` are the built-in
  definitions with their operations pointed at the device, so the model sees the same schemas and
  the same prompt snippets. `grep` is rewritten rather than reused - the built-in one spawns
  ripgrep on *this* machine whatever the operations say - and it runs `rg` when the device has it,
  `grep -r` when it does not, keeping the built-in output shapes (`path:line: text`, `path-line-
  text` for context lines).
- **The stop button stops something.** `EXEC` runs the command in its own session on the device and
  streams its output, so the frame loop is still listening: aborting a turn sends `KILL`, which
  takes the process group down. Without that the model loop would stop while the device kept
  building.
- **The model is told what it is on.** The first connection probes the device (`uname`, os-release,
  `systemctl`/`uci`/`apk`/`sudo`, user, root) and appends that to the system prompt, so a router is
  not treated like a Debian box.

In the sidebar a device is one group, not one group per directory: `router` with every conversation
that ran on it, each row tagged with the directory it ran in (`work`, `etc`, `root`). Three rows per
router would turn Recents into a filesystem listing. Devices and local projects share one list,
sorted by recency - a device just carries the terminal glyph (and its rows the directory tag).

Pinned conversations are not folded into their groups: they sit in a `置顶` block at the top that
never collapses, so "the four I use" are always one click away. Every row there carries the project
(or the device directory) it belongs to, because no group header says it any more. A conversation is listed once - the
group it came from shows it only after it is unpinned, and a group that held nothing but pins
disappears instead of lingering as "0 / No sessions".

A device conversation records the device in its session header (`webui.device`) and keeps the real
remote path as its `cwd`, so the tab reads `ssh:router · etc`, and
re-opening the conversation after a reload still runs on the device. The temporary-project filter
applies only to local conversations. It never interprets a device path as a local directory.

The connection has a life of its own. It opens on the first tool call (or a `测试连接`), is shared by
every conversation on that device, and is closed the moment the last of them is closed; one that no
conversation is attached to any more is swept after 10 minutes. Nothing stays connected just because
it was used once.

The device list is this extension's own: `~/.nife/agent/webui-hosts.json`, edited in the page and
read from nowhere else - a conversation on another machine is a first-class thing here, not a side
effect of whatever happens to be in `~/.ssh/config`:

```json
{ "hosts": [{ "alias": "router", "host": "192.168.1.1", "user": "root", "port": 22,
              "identity": "~/.ssh/id_ed25519", "proxyJump": "bastion" }] }
```

`添加 SSH 设备` / edit in the picker's SSH tab writes it: name, host, user, port, key, password,
jump host, with `测试连接` running a probe and reporting the OS, the user and how many usual
commands exist. The name *is* the identity - it is what the sidebar groups by and what `ssh:<name>`
means in the tab title and the session header. The row keeps the result (`已连接 · 482ms`, or `连接失败` with the reason in the
tooltip).

Authentication is a key when there is one and a password when there is not. Keys need nothing:
`BatchMode=yes` is set so a missing key fails fast instead of waiting on a prompt nobody can answer.
A password has to reach `ssh` without a terminal, so the form's password field is turned into an
`SSH_ASKPASS` script plus a `0600` file in a private directory under `~/.nife/cache/tmp/` for the
life of the connection (removed on close, and dirs a dead process left behind are swept the next
time a password is used), with
`NumberOfPasswordPrompts=1` so a wrong password fails once instead of looping.

That password is stored **in clear** in `webui-hosts.json`, which is written `0600` - there is no
keychain that works the same on Windows, WSL and a server, and pretending otherwise would only
sound safer. A key is the better answer, and the form says so; `清除密码` removes a stored one
without touching the rest of the entry.

Host keys are remembered in `~/.nife/agent/ssh_known_hosts` with `accept-new`, so a device works the
first time it is added while a key that later changes is still refused; the user's own
`~/.ssh/known_hosts` is never touched.

### On Windows

The bridge runs on Windows too, and the device side is unchanged - it is still just `sh` over ssh.
What differs is everything around the local `ssh.exe`:

- The client is `%SystemRoot%\System32\OpenSSH\ssh.exe`, which is not always on `PATH`; it is looked
  up there before falling back to `ssh`, and `NIFE_SSH_PATH` overrides both.
- The helper travels as one argv element (`sh -c '<script>'`) with no double quotes in it, because
  Windows hands that element through libuv's quoting on the way to `ssh.exe`.
- Remote paths stay POSIX. Node on Windows resolves `/etc/nginx` to `C:\etc\nginx` before a tool
  sees it, so every path is normalized back (`C:\etc\nginx` -> `/etc/nginx`) before it is sent.
- `UserKnownHostsFile` is quoted when the profile path contains a space.

Passwords work here too, which is worth stating because the mechanism looks like it should not:
`ssh` asks for a password through the program named by `SSH_ASKPASS`, and Windows' `ssh.exe` starts
that with its own `posix_spawnp` - which does run a `.cmd`. Tested against Windows OpenSSH 9.5p1
with `SSH_ASKPASS_REQUIRE=force`, a `.cmd` under a path containing spaces, and the password in a
separate `0600` file (the shape this extension writes). No askpass `.exe` is needed, and the
official Win32-OpenSSH release does not ship one either.

## Public URL (nifetun)

With the [nifetun](https://github.com/OliverMao/nife-tunnel) extension installed (`/tunnel` in the
session, `tunnel_up` in the tool list), the `tunnel` pill in the sidebar footer - right after the
working directory - opens a menu in the same style as the model selector:

```
⛓ Nife Web                        publish     <- the page itself; no port is ever named
SERVER
  4599 · node                  open    ×       <- what the session is serving right now
  5173 · node                           +
CUSTOM PORT
  4711                         open    ×
  [ port ]                                    <- type a port nobody detected
```

- `Nife Web` publishes this page (`POST /api/tunnel` `{"action":"up"}`), turns the pill into a
  spinner while it waits, and reloads at `https://<domain>/t/<id>/?t=<token>` once the URL is there.
  While the approval mail is out the spinner stays and the page follows the URL by itself; the verb
  reads `publish`, `open`, `disconnect` or `waiting…` so the row never needs a second control.
- viewed publicly, `disconnect` asks for the teardown **from here** (`keepalive`, so the request
  survives the navigation) and then goes back to the local URL with `&tunnel=off`, where the local
  page repeats the request in case the first one never made it out of the tunnel it was killing.
- `Server` is the detection described below; `Custom Port` keeps the ports the reader typed in, and
  the page's own port is in neither list. Publishing one of them never disturbs the page: nifetun
  appends the port to the running client's config file (hot reload on the same connections) instead
  of restarting it, which would drop the page's tunnel - and every other tunnel - for a moment.
- the pill itself carries the state: link icon and green when this page is public, amber pulse while
  the approval is pending, `×` once the page is being viewed through the tunnel.
- quitting nife takes the servers it started with it (`session_shutdown` with reason `quit`, plus a
  synchronous `process.on("exit")`: the descendants of the CLI get `SIGTERM`, deepest first). A
  reload or a session switch keeps them, because the process and its tunnels are still there. The
  tree walk lives here because detection does; nifetun handles the tunnels themselves.
- nothing is published at startup any more: the bridge never opens a public URL on its own.

The terminal still narrates it: `webui: publishing 127.0.0.1:<port> through nifetun…` when the page
asks, then either `webui public: <url>` or `webui: waiting for tunnel approval` (nifetun answers as
soon as its client reports the pending enrollment, not after its 15s URL wait).

**Other services.** Ports that the session itself started - anything listening under this CLI's
process tree, e.g. a dev server the agent ran with `bash` - show up as dashed `+:3000` chips in the
same footer. Clicking one publishes **that port only** (`{"action":"up","port":3000}`), so the page
and its token stay local; the chip turns into a link to the public URL, with a `×` on hover to stop
publishing it. The terminal says `webui public: 127.0.0.1:3000 -> https://…` for each one, and a new
port is announced once (`nife started node on 127.0.0.1:3000 — publish it from the sidebar`).
Detection is restricted to descendants of the CLI process, on every platform: `/proc` (socket inodes
plus `/proc/<pid>/fd`) on Linux, `lsof` + `ps` on macOS, `netstat -ano` + `Get-CimInstance
Win32_Process` on Windows. Only loopback or any-address listeners count, because that is what
`127.0.0.1:<port>` can reach. The scan runs in the background and is cached for 3s - the Windows pair
of commands takes about a second, so `/api/state` serves the last list and a changed list is pushed
as `{type:"services"}`; it is refreshed right after a tool finishes (a server needs a moment to bind,
so 700ms later) and the page ignores ports that were already there for the first 3s.
- The page works under a path prefix: requests are built from `location.pathname`, not the origin,
  so `/api/state`, `/api/events` (SSE) and uploads all go through `/t/<id>/`. `web/dist` uses
  relative asset URLs (`base: "./"`), so nothing depends on the edge rewriting `index.html`.
- The bridge also strips `/t/<id>` itself, from `X-Forwarded-Prefix` when the edge sends it and from
  the path when it does not: an edge built before that header existed (or with `strip_prefix` off)
  forwards `/t/<id>/api/...` untouched, and a doubled prefix still lands on the right route. A 404
  from the bridge names the path it could not route (`not found: /t/<id>/...`), which is how that
  case is told apart from the edge's own "no such tunnel" page.
- `Origin` on POSTs is accepted when it matches the request's own `Host`, which is how the public
  URL gets through while another site still cannot drive the session.
- The tunnel client is a separate process owned by `/tunnel`, and it can die on its own. The bridge
  keeps a 20s heartbeat: a client that vanished is reported (`webui: tunnel dropped, republishing…`),
  the dead link is dropped from the page, and `up` is asked again - up to five times, and the chip
  disappears once nifetun stops answering. Without that, a dead client left every request (page and
  API alike) on the edge's 404 while the bridge kept serving fine on 127.0.0.1.
- `down` removes only this port from the tunnel: another port served by the same client keeps its
  tunnel (the client is restarted with what is left), so disconnecting the page never kills someone
  else's tunnel. `/webui off` still leaves the tunnel alone (`/tunnel down` stops it), and the client
  process outlives nife anyway.
- No nifetun, no public URL: everything else is unchanged and the bridge stays on `127.0.0.1`.

From the browser:

- `Nife Work` and `Nife Chat` are separate workspaces with separate session histories. New
  sessions live in a global web-ui store (`~/.nife/webui/work` and `~/.nife/webui/chat`), not in
  the directory nife was started from; each header records the project `cwd`, and opening it makes
  nife rebuild the runtime (and its tools) for that directory. Every nife project directory and
  every old `webui-chat/` directory is discovered, but only session headers are read during
  discovery. Transcript bodies wait until the project is expanded. Local sessions whose project
  or session file lies under a system temporary directory or contains a `tmp` or `temp` path
  component are hidden from the sidebar and search. Discovery leaves their JSONL files intact
  because another process may still be writing them.
- `New Work` / `New Chat` starts the empty session immediately in the last directory used and puts
  the project chip in the composer, because the directory is part of the prompt. Clicking it opens
  a picker that works without knowing any paths: the folders of the current project with a
  breadcrumb (and an up button) to walk anywhere, plus shortcuts for the home directory,
  `~/.nife/project` and the current project. Typing filters known projects and history and also
  accepts any path (`~` expanded); a name that matches a known project opens it, anything else
  becomes a new directory on the server. The picker is backed by `GET /api/dirs`, which lists one
  level of subdirectories without leaving the server. Picking another directory moves the
  still-empty session there, the last choice is remembered in `localStorage`, and once the first
  message is sent the chip disappears: nife fixes a session's `cwd` at that point
- left sidebar lists sessions for the current workspace across **all projects**, click to switch. A
  project header's three-dot menu creates a new conversation under that device/directory or deletes
  the project's conversations; the directory and its files stay.
- the extension checks for updates at startup by comparing its local commit with the remote's
  `main` branch. If the remote has a newer commit, the About page shows the update link and the
  page shows a toast. Clicking the link runs `nife install <repo>` and tells the user to restart.
  Rows are grouped under foldable project headers; the active/most recent project is expanded and
  marked with a dot, other groups follow by latest activity and are collapsed. The first group's
  rows load immediately; expanding any other group fetches just that project's sessions, so a large
  old session tree does not delay the first paint. Every running turn is also copied into a
  **Running** section above Recents, whatever project or device owns it, so switching back never
  means opening a folded group first. When the turn settles, its copy stays as a finished row with
  a green dot and a completion toast for five minutes (or until the next click on that row), so the
  reader can find what completed; the original rows stay where they were.
- **background sessions**: opening a conversation attaches it, it does not replace the terminal's
  runtime. The terminal's own session runs in place; every other conversation the page opens gets
  its own in-process `AgentSession` (`POST /api/attach`), so switching the page away from a running
  turn keeps it running instead of answering `stop the current turn first`. With **Command
  explanations** enabled in Settings, every background runtime is also told to write a short
  sentence before each tool call, so the page shows what a command is about to do instead of only
  its output. It is off by default. Two different limits:
  at most 12 session files are open at once (a parsed transcript, cheap) and at most 5 of them hold
  a *runtime* (a whole agent with tools, a model and an event stream). Reading a conversation needs
  only the parse, so opening one - clicking a row, switching Work/Chat - never waits for a
  background turn to finish; when all five runtimes are busy the transcript still opens in full,
  the composer says so and refuses the send until one ends. A runtime is recycled automatically:
  the oldest idle one first, never the one on screen, and the session file stays open so the next
  prompt rebuilds it. A run that
  started there keeps going while the page reads something else, and every per-session endpoint
  takes a `sid` so a turn is never confused with the conversation next to it. Rows show a blue
  spinner while a turn runs and a green dot when it finished unattended, with a toast naming the
  conversation; opening the row clears the dot. The row state comes from the event stream: a list
  response that was computed before the last status event is not allowed to overwrite it (a turn
  that ended while the request was in flight kept its spinner until a page refresh), a pinned row is
  patched in its own copy of the list, and a reconnected stream re-reads the list instead of waiting
  for a refresh. A running conversation can still be aborted, or
  deleted (which stops it first). Idle runtimes are rebuilt from the session file on the next visit,
  and the page remembers which conversation it was on across reloads. A trash button on each
  project header deletes that workspace's conversations after one confirmation; the project
  directory and its files are left untouched, and the header disappears with its last conversation
  instead of lingering as an empty group. A project only appears once it has a saved conversation:
  an empty New Work / New Chat is not a row, so there is no group to leave behind either. The
  footer always shows the active project. Search scans every conversation in the current workspace,
  again across projects, and its results carry a project label
- **approval**: the shield chip in the composer footer offers `完全权限` (default), `替我审批`,
  and `严格审批` in an upward popover. In `替我审批`, delete/edit/long-sleep shell commands and
  write/edit/subagent calls are sent to a separate one-shot model review that answers `ALLOW` or
  `DENY`. The review uses the same model and registry as the session being approved, with a budget
  large enough for reasoning models to finish the one-line verdict; a failed review falls back to
  the user. `严格审批` asks for every tool call. Changing the mode applies to the next tool call,
  even while a turn is running, and the choice is stored with the page settings.
- **usage stats**: the composer shows context, cache hit rate and cost; hovering it reveals
  messages, tools, `in`/`out` tokens, cache reads and the full price.
- the mode selector switches workspace but keeps the current project directory, and always lands
  on a new empty conversation in the target workspace - the one exception is the live terminal
  session, which keeps anchoring its own workspace when you switch back to it. A remembered
  conversation that is still empty is reused instead of duplicated, so moving between workspaces
  back and forth does not pile up files. Each workspace has its own Recents, pins and search.
  Within a tab, each conversation has its own draft, paste markers, attachments and queue.
  Switching back restores them. Choosing a different local directory for an empty conversation
  moves its draft once within the same privacy mode. The terminal keeps its current session.
- Chat workspace sessions always declare no tools and use nife's chat system prompt. The workspace
  is derived from the session file location, so `/new`, `/resume` and `/fork` stay inside it.
  Dropped images attach as image content for vision models; text, code, CSV, Markdown, JSON and
  selectable PDF text are read in the browser and carried inside the prompt, so Chat needs no tool
  to read them. Binary/Office files still need Work. The terminal's own `/resume` selector keeps
  nife's project-local behavior; the page is the cross-project switcher
- hovering a session reveals a `⋯` menu with `重命名`, `置顶`, `多选` and `删除`. Rename edits the
  row in place (Enter commits, Escape cancels) and prefers the stored `session_info` name over the
  first prompt. Pinned rows sort above the rest **within their project group** and keep a pin mark;
  the pin list is stored on the bridge in `~/.nife/webui/pins.json`, with `localStorage` only as a
  fallback, so pins survive WebUI restarts and its new random port. Existing browser-local pins are
  imported into the shared store on the first load.
- after a new conversation's first turn settles, the bridge asks the current model for a short
  title (a separate request, never part of the transcript) and writes the same `session_info` entry
  a manual rename writes. The sidebar updates through `sessions_changed`. A manual name always
  wins; if the title request fails, the first-prompt fallback stays in place
- the sidebar header keeps the existing `Nife` wordmark, with the mode selector right beside it and
  the search/panel buttons on the right. Search opens an animated centred palette and scans the
  user/assistant text of every conversation in this workspace and all its projects: results group
  matching snippets under their session title and highlight the query. Clicking a snippet switches
  to that session (and its project) and
  jumps to the matching message. Ctrl/Cmd+K opens search, the arrow keys move between results,
  Enter opens the selection and Escape closes the palette.
- entering `多选` from a row's `⋯` menu turns rows into circular
  checkboxes, the header counts the selection, and the footer offers `置顶` plus `删除`. Bulk pin
  toggles all checked rows; bulk delete asks once in the same centred modal. The active session can
  be deleted too: the bridge first switches to a fresh session in the same project, so the page
  lands on that workspace's New Work / New Chat screen. Deletion uses the `trash` CLI when it is
  installed and falls back to `unlink`, mirroring
  the TUI selector, and every open tab refreshes via the `sessions_changed` event
- sending while a turn is running **queues** the task instead of interrupting it: a strip 20px
  narrower than the composer sits flush on its top edge, listing FIFO items with a text preview, a
  `2 images · 1 file` counter, click-to-edit back into the composer and `×` to drop. Limits are 20
  items / 40MB of queued images. Exactly one item is sent per finished turn (driven by
  `agent_settled`, plus `compaction_end` because compaction is not an agent turn), and the queue
  pauses - with a `Resume` button - on `/new`, `/resume`, and on any aborted turn: the bridge
  forwards `aborted` from `agent_settled`, so Escape in the terminal pauses the page's queue too,
  and Stop sets the flag before it even asks the bridge, closing the race where the settle event
  would drain the queue first. Pausing stops the *automatic* continuation only: sending while the
  session is idle and the queue is paused runs that message immediately and resumes the queue, so
  the parked items follow that turn. `Resume` continues without a new message, `Clear` drops them; failures stay at the head with a
  `Retry` action. During a running turn, mobile users can queue a draft beside the Stop button.
- The terminal reserves its own session path and creates the file on the first persisted prompt.
  Switching workspaces can reattach to that path without creating it. A matching empty header
  written prematurely by an older WebUI can be reopened through the CLI on the first send.
  Background sessions created by the page use their own files.
- a worker runtime is only counted while its AgentSession is still live; a disposed session is
  probed, closed for real and frees its slot instead of filling the pool with ghosts. Background
  runtime errors are forwarded as `worker_error` events, and a restored transcript without a model
  gets its last `model_change` model back before the first prompt.
- Copy and edit controls stay visible under each user prompt. Press ↑ in an empty composer
  to edit the latest prompt. The inline editor keeps attachments and accepts pastes and drops.
  Opening it during generation leaves the current answer running. Escape or 取消 closes it.
  While an edit is open, queued follow-ups wait. 停止并重新发送 stops the active answer, waits
  for the runtime to become idle, and then runs the replacement ahead of the queue.
- Both terminal and background conversations emit a temporary `promptKey` with a user
  `message_end`. Editing can start immediately. The bridge sends a matching `entry_id` once
  the prompt is persisted. The page waits for that ID before submitting. `POST /api/tree`
  checks the session and prompt before interrupting or moving the branch. The original branch
  remains in the session history.
- every answer carries two icons in its own bottom margin, right where the text ends (the DeepSeek
  row): **copy** takes the answer's text alone - never the reasoning, the tool output or the
  Markdown source of a code block - and **retry** regenerates that turn. Retry is offered only on
  the newest answer, because it rewrites the conversation from there: `POST /api/retry` moves the
  leaf to the parent of the prompt behind that answer (`ctx.navigateTree`, as `/tree` does) and
  sends that prompt again exactly as it was recorded - same text, same images, same `[attached]`
  markers - so the branch keeps one prompt and gets a fresh answer instead of a duplicate turn. A
  failed turn has nothing to copy but is exactly what retry is for, so it keeps the strip whenever
  it is the newest answer. The composer refuses to send while a turn streams or an upload runs, and
  retry does the same (`stop the current turn first`)
- the answer text is the only thing shown outside a collapsed run: thinking and tool calls always
  sit inside a closed `Worked · 3 tools · 1 thought` row, whether they arrived as separate
  process-only messages (`isProcessItem` in `web/src/transcript.js`) or as adjacent blocks inside a
  message that also carries text. A single step folds the same way (`Worked · 1 thought`), so the
  transcript reads as answers only, with the working out one click away. The turn that is still
  streaming reuses that row: the trailing run turns `Working` and the incoming reasoning grows at the
  end of its body (`web/src/LiveMessage.vue`, `web/src/LiveThinking.vue`), with the answer below the
  fold, so committing the turn only swaps the live body for its block and does not move the page.
  Inside the row, tool steps stay flat one-liners (`Ran npm test`), expand for arguments and output,
  failed rows are marked in amber. A tool that hands pictures back - an MCP image generator, or
  `read` on an image file - shows them as a thumbnail strip under its output
  (`web/src/BlockItem.vue`); one click opens the full picture in the shared overlay
  (`web/src/image-viewer.js`), the same one prompt attachments use, and a click or Escape closes
  it. An answer block that carries an image of its own opens the same overlay. A row whose tool
  results carry pictures shows them below the row as well (`promotedImages` in `web/src/App.vue`;
  slimmed tool results keep their image blocks): a generated image is the answer, and the answer is
  visible without unfolding anything. Before any of that arrives there is a gap - the prompt is
  uploaded, the agent starts, the model prefills (vLLM pads, a provider queues the request) - which
  used to look like the page had ignored the send: `waitingForModel` holds a `Working` line in the
  exact spot the run's summary will occupy (same margin, padding, type and spinner, with a spacer
  where the chevron goes), and it disappears the moment the answer text, its reasoning or the
  trailing run's `Working` label takes over
- the panel button collapses the sidebar (remembered in `localStorage`). When collapsed, the
  panel/search/new-chat tools move into a rounded pill at the left of the topbar; the brand area is
  unchanged. Under 820px the sidebar becomes an overlay, where a dimmed backdrop covers the page:
  tapping it, switching sessions, or Escape closes the overlay, and resizing back to a wide window
  clears the open state. Search from the compact pill expands the sidebar first, so the same filter
  input is used in both states
- model chip in the composer lists available/scoped models with a filter, `setModel` runs in the CLI
  session so the terminal switches too; models without credentials are reported, not switched
- one **Settings** dialog holds the page's preferences. Open it from the gear in the sidebar footer,
  the gear in the topbar, the gear beside the composer stats, `Ctrl/Cmd+,`, or `Manage models` in the
  model menu. The left rail includes `General`, `Chat`, `Shortcuts` (快捷键), `Voice`, `About`, and the `Workspace` tabs
  `Models`, `Sync` (同步) and `Devices`. Search indexes setting names, model names, provider ids and
  device names, and clicking a result switches tab and flashes the row. On narrow windows the rail
  becomes a horizontal tab row and the dialog goes full-screen.
- **General** stores appearance in `localStorage` (`nife-webui.settings.v1`): theme (`Dark`, `Light`,
  `System`), accent colour, density (`Comfortable`/`Compact`) and a reduce-motion switch. The light palette is a full token remap, not an inverted page: the sidebar, composer,
  menus, transcript, code blocks and model manager all read the same `--surface`/`--text` variables.
  **Chat** changes the send shortcut (`Enter` or `Ctrl/Cmd+Enter`), whether usage stats are always
  shown, shown when the turn settles, or hidden, whether a live reply auto-scrolls, whether
  background runs explain each tool call before executing it (off by default), and a **Codemode**
  switch that appears only when the tool is registered. The switch adds `codemode` to the active
  tools of the terminal session and of every background runtime; the choice is kept for the rest of
  the nife process, so a conversation started while it was on comes up with the same tools, while
  `settings.json` stays the terminal's own source of truth across restarts. **Shortcuts** lists the global
  keyboard shortcuts and their key caps, and its switch turns all of them off together: `Shift+Tab` cycles
  the thinking level, `Ctrl/Cmd+L` cycles the models the current session can use, and `Ctrl/Cmd+M` toggles
  Work and Chat (landing on a new empty conversation). They stand down while a dialog, the settings card,
  the image viewer or the search palette is open, and never fire during IME composition. The page also
  lists the existing ones (`Ctrl/Cmd+K` search, `Ctrl/Cmd+,` settings, send, `Esc`). **About**
  shows the extension version, machine identity and the agent/models/session paths from the snapshot.
- the **Models** tab is the editor for `~/.nife/agent/models.json` (the path sits under the title and
  in the search index). A provider rail on the left, alphabetical with row counts, filters the
  catalog on the right, and the catalog is grouped by provider: each group opens with a two-line
  header (provider id, its endpoint, an `Edit` link into the provider form) followed by its models -
  name, `current`/`override`/`no key` state, id, limits, resolved endpoint and how many advanced
  blocks it sets. Rows show their edit/delete actions on hover or keyboard focus; the current row is
  a quiet accent wash with a 2px left bar. `Add model` writes a new row (an existing provider, or a
  brand-new one with its base URL, API and optional key), `Add provider` creates a provider entry on
  its own (no model required), the pencil opens the row's form, the bin deletes it (also removing an
  `modelOverrides` entry and the empty scaffolding, since an empty `models: []` would fail the whole
  file). The form footer says `Saved` / `Unsaved changes` / `Not saved yet`, disables `Save` when an
  existing entry is pristine, and asks before discarding a dirty form.
- the **Devices** tab lists the same SSH hosts as the New Work picker (name, `user@host:port`, last
  probe, `未测试`/`已连接`/`连接失败`), with add, edit, test and remove. The form is the picker's
  device form without the directory browser: name, host, user, port, identity file, password (stored
  separately, never read back), proxy jump, then `Test` and `Save`.
- Every field models.json accepts is editable: identity and endpoint, capabilities (reasoning,
  text/image input, context window, max output), pricing (four rates plus the `tiers` table), and an
  `Advanced` block with `thinkingLevelMap`, image/request limits, `promptCache`, `headers`,
  `compat`, `samplingParams` and `samplingParamsByThinkingLevel` (the last three as JSON, checked
  before saving). Editing a provider opens the shared entry: name, `baseUrl`, `api`, `oauth`,
  `authHeader`, `headers`, `compat` and the key (shown as `stored`, replaced only when typed,
  `Remove the stored key` clears it). A provider registered by an extension has no entry to edit and
  stays read-only; a `modelOverrides` row has no endpoint of its own, so its form points at the
  provider.
- Writes go through `GET/POST /api/models`, `/api/models/update`, `/api/models/provider` and
  `/api/models/delete`, which write the file atomically, re-compose the catalog, and roll back with
  the compose error when the change would not load (a pre-existing broken provider in the same file
  never blocks another row); a models.json that does not parse is read-only (409) and left untouched.
  Keys and the fields the form does not touch are preserved.
- `Compact context` sits in its own divided `Tools` section at the bottom of the model menu (below
  the Reasoning slider, with the current context percentage) and summarizes the context: `POST /api/compact` calls `ctx.compact()` and waits for the
  summarization call to finish, so the row shows `Compacting…` and reports the failure text when
  it fails. It is disabled while a turn streams (compaction aborts it).
  `session_before_compact` / `session_compact` / `session_compact_failed` are forwarded as
  `compaction_start` / `compaction_end`, so threshold and overflow compaction refresh the
  transcript and the context ring without a click
- `Proxy` in the menu's `Network` section switches the running session between "through the proxy"
  and "direct": nife builds its HTTP agent once at startup (`EnvHttpProxyAgent` in
  `core/http-dispatcher.ts`), so the address is fixed, but undici re-reads `NO_PROXY` on every
  request, so the bridge sets `no_proxy` and `NO_PROXY` to `*` for direct mode and restores the
  exact previous values (deleting them when they were unset) on the way back. Child processes
  inherit the same environment, so `bash` commands follow the same choice. A session started
  without `HTTP_PROXY`/`HTTPS_PROXY` shows `not set`: nothing to switch, and a plugin cannot add one
  either, because undici is bundled into nife's CLI build (`dist/bundle/chunks/*` holds its own
  copy), so `setGlobalDispatcher` from a plugin would touch a different module instance.
  undici keeps two agents - `http_proxy` for http targets and `https_proxy` for https targets, where
  https falls back to the http value but not the other way round - so the line under the switch
  shows both resolved addresses (`http + https host` when they match, `http direct · https host`
  when only one is set). The switch itself stays single: the bypass list matches hosts, and undici
  has no per-scheme bypass, so one row toggles both
- reasoning slider lives inside the model menu above the model list
  (visuals follow [dsh-codex-effort-slider](https://github.com/Microqian2th/dsh-codex-effort-slider)):
  blue -> violet -> deep violet fill, white knob, level ticks, and from one third upward an energy
  layer with sweep light and stardust; the level switches the moment the pointer passes a third of
  a step and needs two thirds back, so the knob does not chatter
- the transcript sticks to the newest line: a `ResizeObserver` on the scroll box and its content
  re-scrolls whenever streamed markdown, a collapsing row, an image or a growing textarea changes
  the height. Scrolling wins over incoming content: a `scroll` that moves the viewport up (wheel,
  drag, touch, keyboard) clears the follow flag immediately, `wheel` with `deltaY < 0` clears it even
  before the scroll lands, and it only comes back within 64px of the bottom. While detached, a
  `Latest` pill floats above the composer and jumps back down on click. Your own prompt, session
  load and session switch always re-stick, and a new user message - typed here, sent from the
  terminal, or drained from the queue - forces the view down, so a queued task starting is never
  missed
- thinking is collapsed by default, live and committed: the streaming block is a closed `Thinking`
  summary with a spinner, and opening it shows the same 132px viewport that eases to the newest
  line with a bottom fade
- the slider only offers levels the current model supports, and the label is grey for `off`,
  violet at higher efforts; `prefers-reduced-motion` disables the sweep and stardust
- the level label in the composer chip has a fixed `7ch` box (`minimal` is the widest), so dragging
  the slider cannot resize the chip - and with it the menu anchored to the chip's right edge
- Enter sends, Shift+Enter adds a line, the round button stops a run mid-flight
- composer follows the DSH/Codex pattern: one large rounded box with the controls on a row inside
  it; the dim stats line (`msgs · tools · context x/y (z%) · in/out · cache · cost`) sits inside
  that row right behind the model selector and hides under 900px. Stats come from `/api/state`
  (`usage` from `ctx.getContextUsage()`, totals summed from message usage including `cost.total`)
  and are pushed again as a `stats` event after every `turn_end`, so a long tool loop moves the
  numbers step by step instead of freezing until the agent settles; neither path touches scroll
- context usage is the composer outline: a 2px rounded-rect stroke drawn with `pathLength="100"`,
  so `stroke-dasharray="<pct> 100"` fills exactly that share of the perimeter (a conic sweep would
  drift with the box aspect ratio). It starts at the top-left corner and runs clockwise.
- pasting more than 10 lines or 1000 chars collapses into a `[paste #1 +48 lines]` marker in the
  textarea and is expanded again on send, same thresholds and wording as the TUI editor
- pasting or dropping an image attaches it to the message instead: png/jpeg/webp/gif plus bmp
  (converted to png, since no provider takes `image/bmp`), up to 4 per message, shown as removable
  thumbnails above the textarea and sent as `ImageContent` blocks through `sendUserMessage`.
  Anything over 2000px or 4.5MB of base64 is redrawn on a canvas first, which is nife's own
  clipboard-image cap (below the providers' 5MB per-image limit); animated GIFs are passed through
  unresized and rejected when too big. Images are refused with a notice when the current model's
  `input` does not include `image`. A picture that already fits (a clipboard screenshot) is passed
  through untouched - only a size probe plus a `FileReader` - while a full-resolution file dragged
  from disk has to be decoded, downscaled and re-encoded; that second pass now aims at the byte
  budget in one shot (the overshoot says how much smaller it has to be) instead of shrinking 25% per
  attempt and encoding up to six times. The thumbnail is a **placeholder that exists before the work**:
  `previewImage()` hands back a blob URL straight away (no decode, the chip is on screen at once),
  the picture is dimmed with a spinner while `prepareImage` runs, and the data URL replaces the blob
  when it is done (`?debug=1` on the page logs the milliseconds each attachment spent decoding and
  re-encoding, which is how to tell that time apart from the browser's own drag handover) - resizing a 2000px PNG used to mean seconds of nothing after a drop. The encode
  itself goes through `canvas.toBlob` instead of `toDataURL` so the resize does not block the main
  thread and the spinner keeps turning. Until the swap happens the send button is disabled
  (`Preparing the attachments…`), and `Cancel`/`×` drops the placeholder too
- files can be dropped anywhere on the page: the composer outline turns into the drop target, and
  dropped images land in the same thumbnail row as pasted ones. In Work, any other file is uploaded
  to `~/.nife/cache/tmp/<pid>-<token>/` (`POST /api/upload`, 25MB cap) under a **generated** name,
  `<16 hex><sanitized extension>`; the uploaded name is only a label and never picks a path, a
  length or a collision. The endpoint returns `{ path, name }`, and the chip shows the name with a
  type icon (`web/src/files.js`: pdf, image, doc, sheet, slides, archive, code, text, audio,
  video, generic, each with its own accent colour). In Chat, text-like files are read with
  `TextDecoder` and selectable PDF text with lazy-loaded `pdfjs-dist`, then inlined into the prompt
  (150k characters per file, 300k per message, 2MB raw text / 25MB PDF); binary and Office formats
  are refused with a notice to use Work. A drag can also carry *no bytes* at all - a
  picture dragged out of the transcript, or a link dragged from another page. Our own pictures are
  `data:`/`blob:` URLs, so that case is fetched back into a File and attached like any other image
  (`attachLink`), and a remote link is refused with `that drag carried a link, not a file — paste
  the image instead` instead of silently doing nothing (left alone, the browser would navigate to
  it). A dragged file the browser could not type - no `type`, no telling extension - is recognised
  by its header (`sniffImageType`) so it can never fall through to the generic uploader.
  The chip appears from the first byte; while the
  upload runs it shows `Uploading…` and then a percentage plus a progress bar (`XMLHttpRequest`
  rather than `fetch`, because only XHR reports upload progress), and the send button stays disabled
  until the path is back.
  The textarea is untouched: on send the files are appended to the prompt as one
  `[attached] {"name":"<label>","path":"<file>"}` line each, which is what a terminal drop means
  for nife: the agent reads `path` with its own tools. Both the composer chips and the transcript
  hide the temp path (the message row shows the label; hover for the path).
  Files live under `~/.nife/cache/tmp/`, are deleted when the nife process exits, and dirs a
  crashed run abandoned are swept on the next start (a live pid keeps its own files)
- running subagents show as pills in the top bar (`explorer`, `explorer ×3`) while the `subagent`
  tool call is in flight, and as `Delegated explorer · task` rows in the transcript
- multi-agent on/off is still `/subagent` (or ctrl+y) in the terminal: the extension API exposes
  tools but not the `multiAgentEnabled` setting, so the web UI reports state instead of faking a toggle
- session switching survives autostart: `switchSession`/`newSession` exist only on the command
  context, which the runtime hands to command handlers, so the bridge dispatches a `webui-session`
  command through `sendUserMessage("/webui-session ...", { expandPromptTemplates: true })`. That
  command shows up in the terminal's command list; switching while a turn streams is refused with
  a notice instead of being queued mid-turn
- `/tree` is deliberately not exposed

## Rendering

Assistant output is rendered as markdown by `web/src/markdown.js`: ~250 lines, one dependency,
escapes everything before applying a fixed set of transforms (headings, lists, quotes, fences,
tables with column alignment, inline code, bold/italic/strike, http(s) links). Raw HTML from the model is always escaped, so
`v-html` is safe. Code blocks carry a language label and a copy button.

Math is the one thing that is not hand-written: KaTeX renders it, in all four spellings a model might
use (`$…$` and `\(…\)` inline, `$$…$$` and `\[…\]` as their own block, one line or several).
`$` only becomes math when it looks like a formula - no space just inside the delimiters and no digit
right after the closing one - so "$5 for this and $12 for that" stays a sentence, and a formula inside
backticks stays code. Bad TeX degrades to red text in place rather than blanking the message, the
rendered markup is cached by source, and the browser loads KaTeX and its stylesheet on the first
formula. Text remains readable while the module downloads. The build ships only woff2 fonts.

Two KaTeX details cost an afternoon and are easy to reintroduce: it uses the class `text` for the
contents of `\text{}`, which collides with the transcript's `.text { white-space: pre-wrap }` and
made every Chinese character inside `\text{}` break onto its own line; and its CJK runs carry the
class `cjk_fallback`, which its own stylesheet never styles, so those runs need a font-family from
`style.css` or they are drawn with the wrong advances.

Streaming is batched so a token never invalidates the transcript:

- deltas accumulate and flush once per animation frame
- committed messages are plain objects in a `shallowRef`, invalidated only at message boundaries
- each message is a `MessageItem` child with stable props, so Vue skips it when text streams
- the live message is a `LiveMessage` child that owns its own throttled (120ms) markdown render,
  so the parent component does not re-render at all while tokens arrive
- tool calls are paired with their results once per message boundary via a `WeakMap` cache for
  rendered markdown, not per token

### Long names

A project or session name wider than the sidebar is not lost: the row's content is one strip
(`.session-scroll`) inside a clip, and while the pointer is on the row the strip slides left to its
end at ~150px/s and stays there; leaving returns it to the start in 0.22s. `--shift` is measured on
hover, so rows that fit never move, and there is no motion under `prefers-reduced-motion`. At rest the clip fades its last 14px, which says "there is
more" without an ellipsis cutting a glyph in half.

## Remote config sync (nife-modelhub)

The **同步** settings tab pulls one `models.json` from a
[nife-modelhub](https://github.com/OliverMao/nife-modelhub) hub with one account and
password. The hub file carries every config in one place: `providers` plus the optional
top-level sections `imageGen`, `voiceInput`, `tts` and `ttsVoices`. Fill in the hub address,
account and password once and press **同步全部**: the form saves what was typed, then the file
is downloaded and written back — `providers` becomes the local catalog, and the optional
`imageGen` / `voiceInput` / `tts` sections all ride along in that same local `models.json`
(nife ignores unknown top-level sections; the legacy standalone files — `image-gen.json`
in the agent directory, `tts.json` under `~/.nife/webui` — are adopted into
it on first use and removed). The hub's `ttsVoices` voice library is **merged** into the local
one: hub-only voices are added, voices matching by id (or by name when ids differ) take the hub
metadata while keeping the local id, local-only voices stay, and the local active/random
selection is preserved unless the library was empty. Absent sections
are left untouched, one failing section does not block the others, and only a 401
aborts the sync so the page can ask for credentials again). Once configured the fields
collapse to a one-line summary with a 修改 link and a one-line last-sync record, and
stay collapsed across reloads; they reopen by themselves only when the login is
rejected (401) or the server cannot be reached. The hub address, account and password
live on the bridge in `~/.nife/webui/modelhub.json` (0600) — the page never sees the
password back, exactly like the voice-input/TTS settings; env vars `NIFE_WEBUI_MODELHUB_URL`,
`NIFE_WEBUI_MODELHUB_USER` and `NIFE_WEBUI_MODELHUB_PASSWORD` override the saved file
field by field. Each sync backs up the current local file to `<name>.bak-<timestamp>`
(newest five kept); the catalog goes through the same `saveCatalog` validation/rollback
as a manual edit, and the other sections are re-validated on write — a broken local
file or a section that cannot be loaded is refused and the local file is left alone.
The hub itself is a separate, dependency-free Node service (Basic auth or login token,
scrypt password hashes, versioned history).

## Image generation (nife-image-gen)

`extensions/nife-image-gen.ts` is a second extension shipped in the same package: it is discovered
like `webui.ts` (a direct `.ts` file under `extensions/`), so terminal sessions, the page's host
conversation and background conversations all get the `image_gen` tool. Chat sessions declare no
tools and device sessions keep their tool whitelist, so neither sees it.

One call, one result. The model passes a `prompt` (plus optional `endpoint`, `apiKey`, `model` and
`size`); the tool calls an OpenAI-compatible `POST {endpoint}/images/generations` with a Bearer key,
asking for inline base64 (`response_format: "b64_json"`) by default: a backend behind a proxy often
answers with a download URL whose host the proxy never exposes - the API path works while the link
404s - so the picture carried inside the JSON is the reliable shape. A provider that rejects the
field gets one retry without it (4xx only; a 5xx is never retried, a slow generation is not
doubled), and a `url` response is still downloaded as a fallback. The tool sniffs the real image
type from the bytes and saves the picture to `.gen/image/<timestamp>-<slug>.<ext>` under the
session's project directory. Nothing about the call is streamed or narrated in between: the result
is the image block plus one line with the saved path. The transcript shows the picture inside the
tool output and promotes it below the `Worked` row, so it is visible without unfolding anything -
the click-to-zoom overlay is the same one prompt attachments use. The
request is capped at 300s and tied to the turn's abort signal.

Input pictures extend the same call: `images` (file paths or `data:` URLs, at most 10) plus a
`mode` - `edit` (修改) follows the prompt as an instruction over the picture, `reference` (参考)
draws a new one from it. The OpenAI-compatible generations endpoint carries no picture at all, so
conditioned calls go to the backend's native surface instead: `{root}/api/inference/images/generate`
with `init_image`, `reference_images` and `workflow` - the root being the configured endpoint minus
`/v1`, as Unsloth Studio serves it - with the saved `size` applied as `width`/`height`; a backend
without that route (404/405) falls back to the OpenAI-standard `POST /images/edits`. Pictures pasted
into the chat never reach a tool as bytes, so the extension also hooks `before_agent_start`: every
attachment of a prompt is banked under `~/.nife/cache/image-inbox/` - outside every project, and
anything older than a week is swept on the next write - and a hidden note - a `display: false`
custom message, invisible in the transcript but
riding along to the model - lists the paths and how to use them, so "edit the picture I just
pasted" works end to end. Text-to-image is unchanged.

Unsloth Studio persists every picture its API renders in a gallery - even when the response
carried the bytes inline - so the library would slowly fill with pictures nife generated. Every
finished generation therefore deletes the records it created right away: the native surface names
them in its response and they go by id, the OpenAI-shaped generations response names none and they
are found by prompt and creation time in `GET {root}/api/inference/images/gallery`, then removed
with `DELETE .../gallery/{image_id}`. Cleanup runs on its own 30s timeout, never fails the turn,
and is silent on success (`galleryPruned` in the result details); a record the backend refuses to
delete - or none found where one was expected - is reported in the result text instead of hidden.

The endpoint, key, model and default size are configured in one place: the `imageGen` section of
`~/.nife/agent/models.json`, pulled by the **同步** page (or written directly to that section; a
legacy standalone `image-gen.json` is adopted into it on first use and removed). The size
is `1024x1024`, `auto` or blank (the provider decides); the next tool call reads the new defaults.

The terminal and local Work sessions share that `models.json` in the Nife agent directory, so the
key sits inside it in plain text. Keep the file private.
Explicit tool parameters remain supported and update the corresponding saved defaults.

## Cache and temporary files (cache-policy)

Everything temporary nife generates lives under `~/.nife/cache`: pasted pictures in
`cache/image-inbox/`, drop uploads and ssh askpass scripts in `cache/tmp/`. `cache-policy.ts`
makes that the rule rather than the exception - when the extension loads it points `TMPDIR`,
`TEMP` and `TMP` at `cache/tmp/`, so `os.tmpdir()` and every child process nife spawns follow
from then on - and puts one line in every turn's system prompt: scratch (test scripts, probes,
intermediate data) is created under that directory and deleted when done, because the redirect
cannot catch a hard-coded `/tmp/...`. Session startup schedules a shared asynchronous sweep.
Only upload and askpass directory names in the extension's own formats count as PID-owned.
Dead processes lose their directories, while live or inaccessible ones keep them. Other entries
under the dedicated temporary cache are eligible for cleanup after a day.

## UI

Layout follows the Codex app: session sidebar, single transcript column capped at 760px, sticky
composer at the bottom, one-line tool rows instead of raw JSON dumps. All styling lives in
`web/src/style.css`; nothing in the extension cares about presentation.

The bridge survives `/new`, `/resume` and `/fork`: port, token and open tabs stay valid, and the
page reloads the transcript of the newly active session. That is why the bridge lives on
`globalThis` instead of module scope — the extension factory runs again for every session.

## How it works

- `extensions/webui.ts` starts a `node:http` server on `127.0.0.1` when `/webui` runs.
- Events come from the extension API: `message_start`, `message_update` (deltas only),
  `message_end`, `agent_start`, `agent_settled`, `session_info_changed`, `tool_execution_*`.
- The page subscribes before fetching state. SSE IDs and the snapshot cursor let it skip messages
  already present in the response. Text deltas omit the provider's growing partial message.
  Metadata refreshes omit the transcript page and live text. The latest abort ID lets a queue
  recognize a terminal stop that happened while the browser was disconnected.
- Initial transcript: `ctx.sessionManager.getBranch()` projected through
  `sessionEntryToContextMessages()`, i.e. the whole active branch. Compaction only removes messages
  from the model's context - the reader can still scroll through them - so a `compaction` entry
  becomes a `compactionMarker` row in the place where the rewrite happened
  (`Context compacted · 300.2k tokens`, summary expandable). The rail therefore starts on the first
  prompt of the session, not on the newest summary.
- Sending: `pi.sendUserMessage()`. While the session is busy the endpoint answers `409 busy` and
  the page keeps the item in its own strip - nothing is delivered as `steer`, so nife's mid-turn
  queue never holds anything the browser is still showing as pending.
- Drops: `POST /api/upload` writes the bytes under `~/.nife/cache/tmp/` and returns the path, which the page
  inserts as text. The same token and `Origin` checks guard it, and cleanup is described above.
- Dialogs: all extensions in a session share one mutable `ctx.ui` object, so the bridge wraps
  `confirm` / `select` / `input` / `editor`. With no browser attached, calls fall through to the
  terminal dialog unchanged. The page queues simultaneous requests, restores them after a short
  disconnect and dismisses answered requests in every tab. Supported dialogs honor abort signals
  and timeouts. If all browsers stay disconnected for ten seconds, terminal prompts fall back
  to the CLI and unanswered background approvals are declined.
- Extensions are reloaded on `/new`, `/resume`, `/fork`; the bridge rebinds on `session_start`
  and is *not* torn down on `session_shutdown`, so the URL keeps working across switches.
- Publishing asks nifetun over nife's event bus (`nifetun:request` / `nifetun:reply`) instead of
  guessing its state file: `{kind: "up", tunnels: ["127.0.0.1:<port>"]}` comes back with the entry
  list, and the entry whose local end is this port is the URL. `up` appends to the tunnels that are
  already running, so starting the web UI never drops a tunnel someone else is using.
- Session control (`switchSession`, `newSession`) needs a command-capable context. `/webui`
  captures one, and every replacement passes a fresh `withSession` context, so the next switch
  works without re-running `/webui`.

No build step for the extension itself: plain `node:http` + SSE, no runtime dependencies.

## Security

- Binds `127.0.0.1` only.
- API calls require the per-bridge token. The HTML shell and API responses use `no-store`.
  Fingerprinted static assets can be cached across reloads.
- `Origin` is checked on requests that carry it, so another page cannot POST to the port.
- Uploaded bytes always land under a generated name inside `~/.nife/cache/tmp/<pid>-<token>/`: the
  request's file name is reduced to a label (directory parts dropped, `<>:"|?*` and control
  characters replaced, 80 chars max) and only a `[a-z0-9]` extension is carried over, so a header
  cannot choose a directory, overwrite another drop, or smuggle a name into a shell command.
- `GET /api/groups` discovers every project from session headers across the global web-ui stores
  and every nife project directory, and returns only `{ path, name, count, modified, current }`
  metadata. The header index is cached for 4s; transcript bodies are not opened.
- `GET /api/sessions?cwd=<project>` parses full sessions for **one** expanded project only and
  returns its rows. Per-project result sets are cached for 2.5s. New first prompts, rename, title
  and delete invalidate both caches, so sidebar event bursts do not rescan the tree.
- `POST /api/delete` accepts `path` or a `paths` array; every target must be a session path the
  bridge lists for one of the two workspaces, so the endpoint cannot be pointed at an arbitrary
  file. The active session is allowed while idle: the runtime moves to a fresh session in the same
  project and workspace before any file is removed, and a batch is validated before the first
  unlink.
- `POST /api/rename` takes `path` and `name`; the target must be a session from either workspace.
  The active session goes through `api.setSessionName`, an inactive one through
  `SessionManager.open(path).appendSessionInfo(name)`, so the name the list shows is the same
  `session_info` entry the terminal writes.
- `POST /api/new` takes `{"cwd":"<project>","mode":"work"|"chat"}` (mode optional). It creates the
  directory when needed, writes a header-only session into the global work/chat store with that
  `cwd`, and switches the runtime to it, so the first prompt is already a project session. The
  body is limited to 16KB and `~`/relative paths are resolved server-side.
- `GET /api/projects` returns `{ default, projects: [{ path, name, kind }] }`: the default
  `~/.nife/project`, its child directories, the current project and projects that already have
  history. It is the picker's data source, not a filesystem-control endpoint.
- `POST /api/mode` takes `{"mode":"work"|"chat"}` and switches workspaces while staying in the
  current project directory: it remembers the current session, resumes a session for that `cwd` in
  the target workspace, or creates a header-only one. `state.mode` is derived from the active
  session file (`webui/work`, `webui/chat`, or a legacy `webui-chat/`). `before_agent_start` keeps
  Chat sessions tool-free and supplies the chat prompt. Because the extension API has no
  `setChatMode`, the workspace uses those public hooks instead.
- `GET /api/search?q=` scans the current workspace's sessions across all projects, opens only the
  sessions that can hit, and returns up to 40 groups with up to 6 snippets each. A snippet carries
  its `entryId`, so the page can reveal that message after switching sessions. Ripgrep streams the
  raw JSONL for candidate paths, so no workspace-sized text index is held in memory; parsed prose
  rows are cached on disk under `~/.nife/webui/search-cache`, validated by path, mtime and size.
  A parsed session serves later queries without reopening the source file, and an aborted query
  stops scanning. The other workspace is not searched until the selector switches to it.
- There is no login: the URL carries the token, so treat a published URL as a credential. The port
  itself still binds `127.0.0.1`; the only public path is the nifetun tunnel (`/tunnel down` closes
  it). For anything else use an SSH tunnel or Tailscale rather than a reverse proxy.

## Long sessions

The transcript is windowed, not fully mounted: only the newest 60 rows are in the DOM, and the
height of everything above them is carried by a spacer, so the browser lays out a page, not a
session. Scrolling up renders 24 older rows at a time and gives their real height back to the
spacer, which is why nothing shifts under the cursor. Two things that were easy to get wrong:

- trimming only happens for rows that are already out of sight (`firstVisible()` bounds it), and the
  spacer grows by exactly the height that left the flow, measured before the update;
- jumping into old history parks the window around the target (`runEnd`), otherwise a jump to task 3
  of a 2000-row session would mount every row below it.

The spacer is an estimate per row, so a row has to stay around one screen tall: an open `Worked`
run can hold dozens of tool steps, and one that grows for pages makes every jump land at the wrong
offset. Its body therefore scrolls inside itself (`max-height: 60vh`, see `.process-body` in
`web/src/style.css`) - the summary stays put and the window keeps measuring rows it can anticipate.

Nothing inside the transcript draws a scrollbar (`.transcript *`), which an open run would otherwise
show several of: the row body, each tool output and the reasoning are all scroll areas. The wheel
goes to whatever is under the pointer and chains outward at the end of each area (`wheelTarget` in
`App.vue`), so the row body, one output inside it and the page behave like one scroller, and an
upward wheel inside an inner area no longer detaches the view from the newest message.

A row the reader expanded while the turn was streaming stays expanded when the message commits
(`claimLiveRow` in `App.vue`). The live body and the committed body are different elements, so
without that hand-over the body collapsed in the same frame the message landed and the page jumped
by its whole height. The live block is also only mounted once it has something to draw: an empty one
still carries its margins, which made the page blink at the start of every turn.

The history is paged as well as windowed: `/api/state` ships a tail slice of the context (at most
60 messages, ~400 KB, always starting on a user message so a tool call never loses its result),
together with `messageCount` and `loadedFrom`. Scrolling to the oldest loaded row asks
`/api/messages?before=<loadedFrom>` for the previous page, and the rows it brings in land above the
window, so nothing on screen moves. A megabyte of JSON used to be serialized, shipped and parsed
before the page could paint anything; now a page load costs the same whether the session has 30
messages or 3000. `/api/state?meta=1` returns the same header fields with an empty `messages` array,
which is what the event-driven refresh uses.

A "Worked" row is closed by default, so its contents are not in that page either: a thought arrives
as a bare marker, a tool call keeps its name and a truncated copy of its arguments (the label under
the row), a tool result keeps only its error flag, and the message carries `trimmed: true`. Opening
the row asks `GET /api/steps?from=<index>&to=<index>` for the real messages of that run - extended
forward while tool results still belong to it - and merges them back by absolute index, so the row
keeps its key, its open state and its place in the scroll. While that request is in flight the body
says `loading N steps`; a failure says so and retries on click. On a session with a megabyte of tool
output this is the difference between a 3 KB first page and an 800 KB one.

The scrollbar is hidden and replaced by a rail on the right with one dot per user prompt, since a
thumb over thousands of pixels was never precise. The rail is built from `state.tasks` - a message
index plus a label per prompt, no content - so it lists tasks whose messages are not loaded yet;
clicking such a dot pulls the pages it needs and only then scrolls. Message indices are absolute, so
they stay valid when a page is prepended (row indices do not, and the window shifts those). The rail
is a window of its own: a long session has hundreds of prompts, so the dots scroll inside
`max-height: min(60vh, 520px)` and two arrow buttons page it, with the active dot scrolled into view
as you read. Dots stay round - the task being read is marked by accent colour and a larger dot, never
by growing into a bar - and while the view follows the newest message that mark sits on the last
task, so opening the page shows the current prompt rather than something from the middle. The rail hides on narrow screens.

## Known limits

- The web UI's global sessions are not in nife's per-project `/resume` selector; open them from
  the page. The terminal keeps nife's project-local behavior.
- The new-session picker uses server-side paths and creates a missing directory recursively; a typo
  therefore creates an empty project directory instead of failing.
- Pasting both text and an image (rich content from an office app) attaches the image only; plain
  text paste is unaffected.
- Work files travel as `[attached] <path>` lines, so the terminal still shows them even though the
  web UI hides them behind chips: nife has no file content block to carry them any other way. Chat
  files are inlined as an `[attached-inline]` block instead, so they are part of the message and do
  not depend on a live temp path - the terminal transcript therefore shows the file text too.
- The rail marks user prompts only: a jump lands on what you asked, not on a particular answer, and
  it carries the newest 300 prompts (older ones fall out of `state.tasks`). A window parked inside
  the history shows an approximate scroll height until those rows are rendered again.
- Unsent drafts, attachment lists and queues live in tab memory. Refreshing or closing the tab
  discards them. Only the currently viewed conversation sends queued tasks automatically.
- Work files are temporary: the path in the prompt only resolves while that nife process is
  alive, so a session resumed later sees a dead path. Chat's inlined text is part of the message
  and survives.
- A PDF dropped in Work reaches the model as a path, and nife's `read` treats it as UTF-8 text.
  Chat extracts selectable text with `pdfjs-dist`; a scanned/image-only PDF has no text layer and
  still needs Work (or converting its pages to images).
- `ctx.ui.custom()`, `setWidget`, `setFooter`, `setEditorComponent` receive TUI render functions
  and cannot render in a browser. Extensions that draw their own TUI screens (plan mode style)
  stay terminal-only.
- Slash commands are not sent as commands: `/model`, `/tree`, `/settings`, `/compact`, `/export`,
  `/hotkeys` and friends are handled by interactive-mode, which an extension cannot call, and the
  page sends text literally. Model, thinking level, compaction, new and resume have their own
  controls; the `Nife Chat` workspace uses the active-tool and system-prompt hooks, and typing
  `/chat` alone in the composer switches workspace instead of sending it. Terminal `/chat` still
  toggles nife's in-session flag; it does not move the web selector between workspaces.
- Markdown supports fenced code and optional math rendering. Nested lists and reference links
  have limited support.
- One bridge per CLI process; no landing page listing sessions across directories.
- A device session has no `subagent` tool: a subagent would run on this machine with local tools.
- `grep` on a device ignores `.gitignore` unless the device has `rg`; the built-in one always
  respects it, this one only when ripgrep is there to read it.
- A device form covers host/user/port/key/password/jump host; anything else (extra `-o` options) is
  still edited in `webui-hosts.json` by hand.
- A stored password is plain text in that file (mode `0600`). Keys avoid the question entirely.
- Concurrent commands on a device share the same filesystem. Changes to the same file still
  require coordination.
- `/webui off` is the only way to close the port; quitting the CLI closes it with the process.
- A published URL needs a nifetun whose extension answers the event bus (the current `main`); an
  older install simply gets no public URL. Reloading the page keeps the token in the address bar,
  but opening the bare `/t/<id>/` URL without `?t=` answers `401 bad token`.
- SSE through a CDN is only as live as the CDN: a proxy that buffers responses turns the stream
  into a slow poll. The tunnel itself forwards bytes as they arrive.

## Dev check

Use a modern Node.js release with TypeScript transformation and `node:module.registerHooks`
(tested on Node 25.1). Run `npm test` for unit and loopback HTTP/SSE checks. The integration
suite uses a temporary data directory and stubs browser launches and child processes.
Set `NIFE_WEBUI_TEST_ENTRY` to the absolute path of a compatible installed
`nife-coding-agent/dist/index.js` to run against that CLI without the older dependency shim.

`tsconfig.check.json` expects a sibling `../nife` source checkout. With its TypeScript tools
installed, run `../nife/node_modules/.bin/tsgo -p tsconfig.check.json`. For a different layout,
use a local configuration pointing at your CLI types and Node type roots.

## Next steps if you keep going

1. Landing page: write `{port, token, pid, sessionId, cwd}` to `~/.nife/webui/instances/` and
   serve an index from a separate small daemon.
2. Tool cards from `tool_execution_start/update` for live progress instead of waiting for the
   final `toolResult` message.
3. Markdown + diff rendering for `edit` / `write` results.
4. Tool cards from `tool_execution_update` for live progress.
