import type { SpeechStreamText } from "@t3tools/contracts/speech";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";

export const ElevenLabsLiveUrl = Context.Reference<string>("t3/speech/ElevenLabsLiveUrl", {
  defaultValue: () => "wss://api.elevenlabs.io/v1/speech-to-text/realtime",
});

const PCM16_BYTES_PER_SECOND = 32_000;
// ElevenLabs commits by itself after about 36 seconds, possibly mid-word and at a moment we cannot
// tell from our own commit. Committing first, in a pause when there is one, keeps both known.
const COMMIT_IN_PAUSE_BYTES = 20 * PCM16_BYTES_PER_SECOND;
const COMMIT_ANYWAY_BYTES = 30 * PCM16_BYTES_PER_SECOND;
const PAUSE_PEAK = 400;

const SPACELESS =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}\\u3000-\\u303f\\uff00-\\uffef]";
const ENDS_SPACELESS = new RegExp(`${SPACELESS}$`, "u");
const STARTS_SPACELESS = new RegExp(`^${SPACELESS}`, "u");

const joinSegments = (left: string, right: string) =>
  left && right && !(ENDS_SPACELESS.test(left) && STARTS_SPACELESS.test(right))
    ? `${left} ${right}`
    : left + right;

export class ElevenLabsLiveError extends Schema.TaggedError<ElevenLabsLiveError>()(
  "ElevenLabsLiveError",
  { type: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return `ElevenLabs live transcription failed: ${this.type}`;
  }
}

const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      message_type: Schema.String,
      text: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);

const encodeAudio = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      message_type: Schema.Literal("input_audio_chunk"),
      audio_base_64: Schema.String,
      commit: Schema.Boolean,
      sample_rate: Schema.Literal(16_000),
    }),
  ),
);

const isPause = (pcm: Uint8Array) => {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let offset = 0; offset + 1 < pcm.byteLength; offset += 2) {
    if (Math.abs(view.getInt16(offset, true)) > PAUSE_PEAK) return false;
  }
  return true;
};

/** Transcribes 16 kHz mono PCM16 while it is recorded. The connection lives as long as the scope. */
export const openElevenLabsLive = Effect.fn("ElevenLabsLive.open")(function* (input: {
  readonly key: string;
  readonly language: string;
  readonly keyterms: ReadonlyArray<string>;
  readonly removeFillers: boolean;
}) {
  const url = new URL(yield* ElevenLabsLiveUrl);
  url.searchParams.set("model_id", "scribe_v3_live");
  url.searchParams.set("audio_format", "pcm_16000");
  url.searchParams.set("commit_strategy", "manual");
  url.searchParams.set("no_verbatim", String(input.removeFillers));
  if (input.language !== "auto") url.searchParams.set("language_code", input.language);
  for (const term of input.keyterms) url.searchParams.append("keyterms", term);
  const socket = yield* Socket.makeWebSocket(url.toString(), {
    openTimeout: "10 seconds",
    headers: { "xi-api-key": input.key },
  }).pipe(Effect.provide(upstreamWebSocketConstructor));
  const failed = (type: string) => (cause: unknown) => new ElevenLabsLiveError({ type, cause });
  const { pull } = yield* socket.reader.pipe(Effect.mapError(failed("connect")));
  const writer = yield* socket.writer;

  const finished = yield* Deferred.make<string, ElevenLabsLiveError>();
  let error: ElevenLabsLiveError | undefined;
  let text: SpeechStreamText = { committed: "", tentative: "" };
  let revision = 0;
  let uncommittedBytes = 0;
  let pendingCommits = 0;
  let finishing = false;

  const settle = Effect.suspend(() =>
    finishing && pendingCommits <= 0 ? Deferred.succeed(finished, text.committed) : Effect.void,
  );
  const receive = Effect.fnUntraced(
    /* Runs for every frame of a live transcript; the open span covers the connection. */
    function* (frame: string | Uint8Array) {
      const message = yield* decodeMessage(
        typeof frame === "string" ? frame : new TextDecoder().decode(frame),
      ).pipe(Effect.mapError(failed("invalid-message")));
      if (message.error !== undefined)
        return yield* new ElevenLabsLiveError({ type: message.message_type });
      if (message.message_type === "partial_transcript") {
        text = { ...text, tentative: message.text ?? "" };
        revision += 1;
      } else if (message.message_type === "committed_transcript") {
        text = {
          committed: joinSegments(text.committed, (message.text ?? "").trim()),
          tentative: "",
        };
        revision += 1;
        pendingCommits -= 1;
        yield* settle;
      }
    },
  );
  yield* Effect.forever(
    pull.pipe(
      Effect.mapError(failed("closed")),
      Effect.flatMap((frames) => Effect.forEach(frames, receive, { discard: true })),
    ),
  ).pipe(
    Effect.catch((cause) => {
      error = cause;
      return Deferred.fail(finished, cause);
    }),
    Effect.forkScoped,
  );

  const send = (pcm: Uint8Array, commit: boolean) =>
    Effect.suspend(() => {
      if (error) return Effect.fail(error);
      uncommittedBytes = commit ? 0 : uncommittedBytes + pcm.byteLength;
      if (commit) pendingCommits += 1;
      return writer
        .write(
          encodeAudio({
            message_type: "input_audio_chunk",
            audio_base_64: Base64.encode(pcm),
            commit,
            sample_rate: 16_000,
          }),
        )
        .pipe(Effect.mapError(failed("send")));
    });

  return {
    feed: Effect.fnUntraced(
      /* Called several times a second while recording. */
      function* (pcm: Uint8Array) {
        for (let offset = 0; offset < pcm.byteLength; offset += PCM16_BYTES_PER_SECOND) {
          const chunk = pcm.subarray(offset, offset + PCM16_BYTES_PER_SECOND);
          const length = uncommittedBytes + chunk.byteLength;
          yield* send(
            chunk,
            length >= COMMIT_ANYWAY_BYTES || (length >= COMMIT_IN_PAUSE_BYTES && isPause(chunk)),
          );
        }
        return { revision, text };
      },
    ),
    finish: Effect.suspend(() => {
      finishing = true;
      return uncommittedBytes > 0 ? send(new Uint8Array(), true) : settle;
    }).pipe(Effect.andThen(Deferred.await(finished)), Effect.withSpan("ElevenLabsLive.finish")),
  };
});
