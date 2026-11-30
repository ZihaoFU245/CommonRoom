import {
  clientMetricClock,
  recordClientDuration,
  recordClientMetric,
} from "../api/clientMetrics.ts";
import { metric } from "../api/clientMetricSchema.ts";
import { MediaDownload } from "./MediaDownload.tsx";
import { useFileUrl } from "../hooks/useFileUrl.ts";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

export function Attachment({
  href,
  kind,
  children,
}: {
  href: string;
  kind: "audio" | "video";
  children: ComponentChildren;
}) {
  const [error, setError] = useState("");
  const [playback, setPlayback] = useState({
    version: 0,
    position: 0,
    resume: false,
  });
  const file = useFileUrl(href, { version: playback.version });
  const player = useRef<HTMLMediaElement | null>(null);
  const failures = useRef(0);
  const position = useRef(0);
  const playing = useRef(false);
  const playStarted = useRef<number>();
  useEffect(() => {
    if (playback.resume)
      player.current?.play().catch(() => {
        /* Native Play remains available. */
      });
  }, [playback, file.url]);
  function playbackError() {
    const element = player.current;
    if (!element) return;
    // Retry through the worker's authorized cache pipeline after a transient
    // failure. Never loop on unsupported codecs.
    if (element.error?.code !== 3 && failures.current < 1) {
      failures.current++;
      setPlayback({
        ...playback,
        version: playback.version + 1,
        position: position.current,
        resume: playing.current,
      });
    } else {
      recordClientMetric(metric.playbackFailed);
      playStarted.current = undefined;
      setError(
        "Playback failed or this codec is unsupported. Retry or download the file.",
      );
    }
  }
  function loaded() {
    const element = player.current;
    if (!element) return;
    if (playback.position > 0) element.currentTime = playback.position;
  }
  const mediaProps = {
    key: playback.version,
    ref: (element: HTMLMediaElement | null) => {
      player.current = element;
    },
    // The authenticated file endpoint supplies verified MIME and live access
    // checks. Native controls can wait for Play without a metadata request.
    src: file.url,
    ...(file.crossOrigin ? { crossOrigin: file.crossOrigin } : {}),
    controls: true,
    preload: "none" as const,
    onLoadedMetadata: loaded,
    onError: playbackError,
    onPlay: () => {
      playStarted.current ??= clientMetricClock();
      playing.current = true;
    },
    onTimeUpdate: () => {
      if (player.current) position.current = player.current.currentTime;
    },
    onSeeking: () => {
      if (player.current) position.current = player.current.currentTime;
    },
    onPlaying: () => {
      recordClientDuration(metric.mediaPlaybackReady, playStarted.current);
      playStarted.current = undefined;
      failures.current = 0;
      playing.current = true;
    },
    onPause: () => {
      if (!player.current?.error) {
        playStarted.current = undefined;
        playing.current = false;
      }
    },
  };
  return (
    <span class="attachment-viewer">
      {(error || file.error) && (
        <span class="attachment-actions">
          <button
            type="button"
            onClick={() => {
              setError("");
              failures.current = 0;
              setPlayback({
                version: playback.version + 1,
                position: position.current,
                resume: true,
              });
            }}
          >
            Retry
          </button>
        </span>
      )}
      {(error || file.error) && (
        <span role="status">{error || file.error}</span>
      )}
      {!file.url && !file.error && <span role="status">Loading file…</span>}
      {file.url &&
        (kind === "video" ? (
          <video {...mediaProps} playsInline />
        ) : (
          <audio {...mediaProps} />
        ))}
      <MediaDownload
        className="attachment-download"
        href={`${href}?download=true`}
      >
        {children}
      </MediaDownload>
    </span>
  );
}
