/**
 * Voice notes as text: the owner's recording is downloaded from the adapter's
 * URL and sent to a speech-to-text API. The bridge types the transcript into
 * the agent instead of the file, which an agent cannot listen to.
 */
import { Effect } from "effect"
import type { Attachment } from "../protocol/Chat.ts"

export interface Transcriber {
  /** The recording's text; fails with a short reason fit to show the owner. */
  readonly transcribe: (recording: Attachment) => Effect.Effect<string, Error>
}

/** What the agent reads before a transcript. */
export const voicePrefix =
  "[Voice message, auto-transcribed: may contain transcription errors. If a word looks wrong, go with the most likely meaning, or ask if it matters.]"

/** The text typed into the agent for one transcript. */
export const voiceText = (transcript: string) => `${voicePrefix}\n${transcript}`

/** A transcript shown in the chat, its Markdown characters escaped so it reads as said. */
export const transcriptPost = (transcript: string) => `🎙 ${transcript.replace(/[\\`*_~|[\]]/g, "\\$&")}`

/** OpenAI's upload limit. */
export const maxBytes = 25 * 1024 * 1024
const timeoutMs = 60_000

/** A name with an extension the API knows the format by (Telegram's voice files have none, or `.oga`). */
const uploadName = (recording: Attachment) => {
  const type = recording.contentType ?? ""
  if (/\.(ogg|mp3|mp4|m4a|wav|webm|flac|mpeg|mpga)$/i.test(recording.name)) return recording.name
  const ext = type.includes("ogg") || /\.oga$/i.test(recording.name) ? "ogg" : type.includes("mp4") ? "mp4" : type.includes("mpeg") ? "mp3" : "ogg"
  return `${recording.name.replace(/\.oga$/i, "")}.${ext}`
}

/**
 * OpenAI's `POST /v1/audio/transcriptions`, the language left to the model
 * (the owner mixes languages). Without a key every call fails with a reason.
 */
export const openai = (options: {
  readonly apiKey: string | undefined
  readonly model?: string
  /** Tests point it elsewhere. */
  readonly endpoint?: string
}): Transcriber => {
  const model = options.model ?? "gpt-4o-transcribe"
  const endpoint = options.endpoint ?? "https://api.openai.com/v1/audio/transcriptions"
  const key = options.apiKey?.trim() ?? ""
  /** Never let the key reach a message. */
  const scrub = (text: string) =>
    (key === "" ? text : text.replaceAll(key, "<key>")).replace(/sk-[A-Za-z0-9_*-]{6,}/g, "<key>")
  return {
    transcribe: (recording) =>
      Effect.tryPromise({
        try: async (signal) => {
          if (key === "") throw new Error("no OPENAI_API_KEY in ~/.config/herdr-link/.env")
          if ((recording.size ?? 0) > maxBytes) throw new Error("the recording is over 25 MB")
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
          try {
            const download = await fetch(recording.url, { signal: timeout })
            if (!download.ok) throw new Error(`cannot download it (HTTP ${download.status})`)
            const bytes = new Uint8Array(await download.arrayBuffer())
            if (bytes.length > maxBytes) throw new Error("the recording is over 25 MB")
            const form = new FormData()
            form.append("file", new File([bytes], uploadName(recording), recording.contentType === undefined ? {} : { type: recording.contentType }))
            form.append("model", model)
            form.append("response_format", "json")
            const response = await fetch(endpoint, {
              method: "POST",
              headers: { authorization: `Bearer ${key}` },
              body: form,
              signal: timeout
            })
            const body = (await response.json().catch(() => ({}))) as { text?: string; error?: { message?: string } }
            if (!response.ok) {
              const why = body.error?.message?.split("\n")[0]?.slice(0, 160)
              throw new Error(`OpenAI answered ${response.status}${why === undefined || why === "" ? "" : `: ${why}`}`)
            }
            const text = (body.text ?? "").trim()
            if (text === "") throw new Error("no speech in it")
            return text
          } catch (error) {
            if (timeout.aborted && !signal.aborted) throw new Error("no answer in 60 s")
            throw error
          }
        },
        catch: (error) => {
          const message = error instanceof Error ? error.message : String(error)
          // fetch's own failures ("fetch failed") say little; the cause says more, never the URL.
          const cause = (error as { cause?: { code?: string } }).cause?.code
          return new Error(scrub(cause === undefined ? message : `network: ${cause}`))
        }
      })
  }
}
