/**
 * Voice notes: the formats WhatsApp takes, and how to know in advance whether
 * this browser can record one of them.
 *
 * Imported by BOTH the composer (browser) and the server action, so — exactly
 * like media-limits.ts — nothing server-only may be imported here: no env, no
 * db, no drizzle.
 *
 * Meta takes audio as Ogg (Opus only), MP4, AAC, MP3 or AMR. Two are recorded:
 *
 *   1. Ogg/Opus, where the browser can (Firefox): WhatsApp draws it as a voice
 *      note with a waveform.
 *   2. MP4 with AAC, which iPhones and iPads record (and recent Chrome):
 *      WhatsApp takes it as an ordinary audio message the customer can play.
 *
 * The codec is always named. A bare "audio/mp4" can hold Opus in some browsers,
 * and "audio/ogg" alone is Vorbis; WhatsApp refuses both.
 *
 * Docs: https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media
 */

/** What MediaRecorder is asked for, best first. */
export const VOICE_FORMATS = [
  { recorderMime: "audio/ogg;codecs=opus", uploadMime: "audio/ogg", fileName: "voice-note.ogg" },
  { recorderMime: "audio/mp4;codecs=mp4a.40.2", uploadMime: "audio/mp4", fileName: "voice-note.m4a" },
] as const;

export type VoiceFormat = (typeof VOICE_FORMATS)[number];

/** The format of a recording that arrived at the server, or null when WhatsApp would not take it. */
export function voiceFormatOf(type: string): VoiceFormat | null {
  const plain = type.split(";")[0].trim().toLowerCase();
  if (!plain) return VOICE_FORMATS[0];
  return VOICE_FORMATS.find((f) => f.uploadMime === plain) ?? null;
}

/** How the customer receives a recording of this format. */
export function voiceArrivesAs(uploadMime: VoiceFormat["uploadMime"]): string {
  return uploadMime === "audio/ogg"
    ? "The customer receives it as a voice note."
    : "The customer receives it as an audio message they can play.";
}

/** Meta's cap for an audio message. */
export const MAX_VOICE_BYTES = 16 * 1024 * 1024;

/**
 * Hard stop for one recording. Nothing to do with bytes — Opus at this bitrate
 * would need hours to approach 16 MB. It is there so a mic left open by a
 * distracted operator ends by itself instead of growing until the send fails.
 */
export const MAX_VOICE_SECONDS = 300;

export type VoiceSupport =
  | ({ ok: true } & VoiceFormat)
  | { ok: false; reason: string };

/**
 * What the composer shows before the browser has been asked.
 *
 * Client components are server-rendered first, and none of the APIs below exist
 * there, so the honest first answer is "not known yet" — not "unsupported".
 */
export const VOICE_SUPPORT_UNKNOWN: VoiceSupport = {
  ok: false,
  reason: "Checking whether a voice message can be recorded here…",
};

/** Can this browser record something WhatsApp takes? Browser-only. */
export function detectVoiceSupport(): VoiceSupport {
  if (typeof navigator !== "undefined" && typeof MediaRecorder !== "undefined" && !navigator.mediaDevices?.getUserMedia) {
    return { ok: false, reason: "The microphone is not available on this page. Type your message instead." };
  }
  const format =
    typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function"
      ? VOICE_FORMATS.find((f) => MediaRecorder.isTypeSupported(f.recorderMime))
      : undefined;
  if (!format) {
    return { ok: false, reason: "This phone or computer cannot record a voice message that WhatsApp accepts. Update it, or type your message." };
  }
  return { ok: true, ...format };
}

/**
 * getUserMedia's rejection, as a sentence an operator can act on.
 *
 * A denied microphone must never be a silent no-op: the browser's own prompt is
 * remembered per site, so once someone clicks Block the button simply stops
 * working forever with no explanation anywhere.
 */
export function micErrorMessage(e: unknown, inApp: boolean): string {
  const err = e as { name?: string; message?: string };
  // The app has no address bar: the switch is in the phone's own settings.
  if (inApp && (err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError")) {
    return "The microphone is switched off for this app. Open your phone's Settings, find Houzs Connect, allow the microphone, then try again.";
  }
  switch (err?.name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return "The browser blocked the microphone. Click the padlock in the address bar, set Microphone to Allow for this site, then try again — the browser remembers a Block, so it will not ask a second time on its own.";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "No microphone was found. Plug one in (or check the system sound settings) and try again.";
    case "NotReadableError":
    case "TrackStartError":
      return "The microphone is there but could not be opened — usually another app or tab already has it. Close whatever is using it and try again.";
    case "OverconstrainedError":
      return "No microphone on this machine matches what was asked for.";
    case "SecurityError":
      return "The browser refused microphone access for security reasons. This page has to be on https for the microphone to be offered.";
    case "AbortError":
      return "The browser gave up starting the microphone. Try again.";
    default:
      return `The microphone could not be started: ${err?.message ?? "no reason given"}.`;
  }
}

/** 7000 → "0:07", 64000 → "1:04". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export type VoiceCheck = { ok: true } | { ok: false; error: string };

/**
 * The server's own check on what arrived. The browser's checks are a courtesy —
 * anyone can POST a server action directly, and Meta answers a bad upload with
 * "(#100) Invalid parameter", which tells the operator nothing.
 */
export function checkVoiceNote(file: { type: string; size: number }): VoiceCheck {
  if (!file.size) {
    return {
      ok: false,
      error: "The recording is empty — nothing was captured from the microphone.",
    };
  }
  if (file.size > MAX_VOICE_BYTES) {
    return {
      ok: false,
      error: `That recording is ${(file.size / (1024 * 1024)).toFixed(1)} MB. WhatsApp caps audio at ${
        MAX_VOICE_BYTES / (1024 * 1024)
      } MB — record a shorter one.`,
    };
  }
  // Only the container is checked. Nothing on the server can look inside the
  // bytes; the codec is what the browser's recorder was held to.
  if (!voiceFormatOf(file.type)) {
    return { ok: false, error: `WhatsApp cannot take this kind of recording (“${file.type}”). Nothing was sent.` };
  }
  return { ok: true };
}
