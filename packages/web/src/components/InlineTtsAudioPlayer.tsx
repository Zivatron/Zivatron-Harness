import React from "react";
import type { AudioClipAttachmentInfo } from "../acp-client.ts";

export interface InlineTtsAudioPlayerProps {
  clips: AudioClipAttachmentInfo[];
  httpBaseUrl: string;
  token: string;
  autoPlayAudio: boolean;
}

export function InlineTtsAudioPlayer({
  clips,
  httpBaseUrl,
  token,
  autoPlayAudio
}: InlineTtsAudioPlayerProps) {
  if (clips.length === 0) return null;

  return (
    <div
      data-testid="inline-tts-audio-player"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        marginTop: 8,
        padding: "8px 10px",
        borderRadius: 8,
        background: "rgba(15, 23, 42, 0.58)",
        border: "1px solid var(--border-subtle)"
      }}
    >
      {clips.map((clip) => {
        const cleanBase = httpBaseUrl.replace(/\/+$/, "");
        const relativePath =
          clip.url ?? `/audio/${encodeURIComponent(clip.fileName ?? clip.filename)}`;
        const clipUrl = `${cleanBase}${relativePath}?token=${encodeURIComponent(token)}`;
        return (
          <div key={clip.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8
              }}
            >
              <span className="mono-meta" style={{ color: "var(--accent-light)" }}>
                🔊 Spoken Audio ({clip.nodeId} · {clip.modelId})
              </span>
              {autoPlayAudio && <span className="mono-meta">Auto-play ON</span>}
            </div>
            <audio
              controls
              autoPlay={autoPlayAudio}
              src={clipUrl}
              data-testid="inline-tts-audio-element"
              style={{ width: "100%", height: 32 }}
            />
            {clip.text && (
              <div className="mono-meta" style={{ fontSize: 11.5 }}>
                “{clip.text}”
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
