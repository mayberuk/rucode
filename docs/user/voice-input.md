# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Dictation can also use [one key on its own](./keybindings.md#one-key-for-dictation), such as right Option on a Mac. Desktop browser annotations record inside RuCode, outside the page you are annotating. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

On web and desktop, a chat keeps a recording that failed to transcribe while you dictate in another chat. The error comes back when that dictation ends, or when you press the microphone in the first chat, so you can retry it. Closing or reloading RuCode, changing **Transcribe with**, or losing the connection to the environment that transcribes deletes the recording.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription. If the chosen environment goes offline, voice input waits for it and keeps it selected. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs. OpenRouter requests zero data retention; if no endpoint qualifies, dictation fails. With ElevenLabs, filler removal also drops false starts.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Live text

On web and desktop, ElevenLabs and local models that support streaming show your words in the chat composer as you speak. Gray words can still change. When you stop, the finished transcript replaces the live text; until then your draft is unchanged.

- With ElevenLabs, the first words take a second or two to appear. Audio goes to ElevenLabs while you record, so cancelling keeps the text out of your draft but doesn’t unsend the audio.
- If the live connection to ElevenLabs drops, the recording continues and is transcribed when you stop.
- To transcribe only after you stop, turn off **Settings → Voice → Advanced → Streaming transcription**.
- Comment and annotation editors show the transcript only after you stop.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary.

For **Use existing**, enter the path on the environment that transcribes. RuCode verifies the file matches a model in its list and uses it in place. Removing the model from RuCode leaves that file on disk.

**Unload now** in **Advanced → Recognition** (on mobile, **Settings → Voice → Advanced → Model memory**) frees the loaded model from memory while the engine is idle. The model stays downloaded and selected. Hovering over or focusing the microphone, or returning to a mobile composer, can load it again before you record. Choose **Immediately** to skip automatic preloading.

To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.
