import React, { useRef, useState } from "react";

export interface VoiceDictationButtonProps {
  disabled?: boolean;
  onTranscribe: (input: {
    audioBase64: string;
    mimeType: string;
    filename: string;
  }) => Promise<{ text: string; nodeId: string; modelId: string }>;
  onTranscript: (text: string) => void;
  onError?: (message: string) => void;
}

async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof blob.arrayBuffer === "function") {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = res.indexOf(",");
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read recorded audio"));
    reader.readAsDataURL(blob);
  });
}

async function tryEncodeBlobAs16kMonoWav(
  blob: Blob
): Promise<{ blob: Blob; mimeType: string; filename: string }> {
  const AudioCtxCtor =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;
  if (!AudioCtxCtor || typeof blob.arrayBuffer !== "function") {
    const fallbackMime = blob.type || "audio/webm";
    return {
      blob,
      mimeType: fallbackMime,
      filename: fallbackMime.includes("wav") ? "dictation.wav" : "dictation.webm"
    };
  }

  let audioCtx: AudioContext | null = null;
  try {
    const arrayBuf = await blob.arrayBuffer();
    audioCtx = new AudioCtxCtor();
    const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
    const targetRate = 16000;
    const channelData = decoded.getChannelData(0);
    const ratio = decoded.sampleRate / targetRate;
    const outSamples = Math.max(1, Math.floor(channelData.length / ratio));
    const dataBytes = outSamples * 2;
    const wavBuf = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(wavBuf);

    const writeAscii = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + dataBytes, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, targetRate, true);
    view.setUint32(28, targetRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, "data");
    view.setUint32(40, dataBytes, true);

    for (let i = 0; i < outSamples; i++) {
      const srcIdx = Math.min(channelData.length - 1, Math.floor(i * ratio));
      const clamped = Math.max(-1, Math.min(1, channelData[srcIdx] ?? 0));
      const pcm16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
      view.setInt16(44 + i * 2, pcm16, true);
    }

    return {
      blob: new Blob([wavBuf], { type: "audio/wav" }),
      mimeType: "audio/wav",
      filename: "dictation.wav"
    };
  } catch {
    const fallbackMime = blob.type || "audio/webm";
    return {
      blob,
      mimeType: fallbackMime,
      filename: fallbackMime.includes("wav") ? "dictation.wav" : "dictation.webm"
    };
  } finally {
    if (audioCtx && typeof audioCtx.close === "function") {
      void audioCtx.close().catch(() => {});
    }
  }
}

export function VoiceDictationButton({
  disabled,
  onTranscribe,
  onTranscript,
  onError
}: VoiceDictationButtonProps) {
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  async function startRecording() {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      onError?.("Microphone recording is not available in this browser.");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const mimeType = recorder.mimeType || "audio/webm";
        const recordedBlob = new Blob(chunksRef.current, { type: mimeType });
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // ignore track stop error
          }
        }
        streamRef.current = null;
        recorderRef.current = null;
        setRecording(false);
        setTranscribing(true);

        void (async () => {
          try {
            const prepared = await tryEncodeBlobAs16kMonoWav(recordedBlob);
            const audioBase64 = await blobToBase64(prepared.blob);
            const res = await onTranscribe({
              audioBase64,
              mimeType: prepared.mimeType,
              filename: prepared.filename
            });
            if (res.text.trim()) {
              onTranscript(res.text.trim());
            }
          } catch (err) {
            onError?.(err instanceof Error ? err.message : String(err));
          } finally {
            setTranscribing(false);
          }
        })();
      };

      recorder.start();
      setRecording(true);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err));
      setRecording(false);
    }
  }

  function stopRecording() {
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      rec.stop();
    } else {
      setRecording(false);
    }
  }

  return (
    <button
      type="button"
      className={`btn ${recording ? "btn-primary" : "btn-secondary"}`}
      data-testid="voice-dictation-btn"
      aria-label={recording ? "Stop voice dictation" : "Dictate voice message"}
      aria-pressed={recording}
      disabled={disabled || transcribing}
      title={
        transcribing
          ? "Transcribing audio via STT Hardware Node…"
          : recording
            ? "Click to stop recording and transcribe"
            : "Voice dictation (STT)"
      }
      style={{
        height: 36,
        padding: "0 10px",
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        flexShrink: 0
      }}
      onClick={() => {
        if (recording) {
          stopRecording();
        } else {
          void startRecording();
        }
      }}
    >
      <span aria-hidden="true">{recording ? "⏹" : "🎤"}</span>
      <span style={{ fontSize: 12 }}>
        {transcribing ? "STT…" : recording ? "Stop" : "Mic"}
      </span>
    </button>
  );
}
