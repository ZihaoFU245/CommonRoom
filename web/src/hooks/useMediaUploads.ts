import {
  clientMetricClock,
  recordClientDuration,
  recordClientMetric,
  recordFirstClientDuration,
} from "../api/clientMetrics.ts";
import { metric, type ClientMetric } from "../api/clientMetricSchema.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "../api/client.ts";
import { filenameHint, uploadFile } from "../api/media.ts";
import type { CompletedMedia } from "../api/media.ts";
import { errorMessage } from "../api/protocol.ts";

export interface Attachment {
  media: CompletedMedia;
  preview: string | null;
}
export function useMediaUploads(
  conversationId: string | undefined,
  serverInstance?: string,
) {
  const [enabled, setEnabled] = useState(false);
  const [maxSize, setMaxSize] = useState(0);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retryFile, setRetryFile] = useState<File | null>(null);
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const currentAttachment = useRef<Attachment | null>(null);
  const controller = useRef<AbortController | null>(null);
  const allocated = useRef<string | null>(null);
  const previousInstance = useRef(serverInstance);
  useEffect(() => {
    if (!serverInstance) return;
    const previous = previousInstance.current;
    previousInstance.current = serverInstance;
    if (!previous || previous === serverInstance) return;
    if (currentAttachment.current || controller.current) {
      controller.current?.abort();
      controller.current = null;
      allocated.current = null;
      release();
      setBusy(false);
      setStatus("");
      setError("The server restarted. Attach the file again before sending.");
    }
  }, [serverInstance]);
  const currentConversation = useRef(conversationId);
  currentConversation.current = conversationId;
  function abandon(id: string | null) {
    if (id)
      api.abandonMedia(id).catch(() => {
        /* Durable cleanup handles offline removal. */
      });
  }
  function release() {
    const previous = currentAttachment.current;
    if (previous?.preview) URL.revokeObjectURL(previous.preview);
    currentAttachment.current = null;
    setAttachment(null);
  }
  useEffect(() => {
    const request = new AbortController();
    api
      .mediaConfig(request.signal)
      .then(
        (config) => {
          if (!request.signal.aborted) {
            setEnabled(config.enabled);
            setMaxSize(config.max_size);
          }
        },
        () => {
          /* Hide upload controls when configuration is unavailable. */
        },
      )
      .catch((error: unknown) => {
        console.error("Upload configuration update failed", error);
      });
    return () => request.abort();
  }, [serverInstance]);
  useLayoutEffect(() => {
    setStatus("");
    setError("");
    setBusy(false);
    setRetryFile(null);
    return () => {
      controller.current?.abort();
      controller.current = null;
      abandon(allocated.current);
      allocated.current = null;
      release();
    };
  }, [conversationId]);
  async function start(file: File) {
    if (controller.current || currentAttachment.current) return;
    if (!conversationId) {
      setError("Select a conversation before attaching files.");
      return;
    }
    if (!file.size || file.size > maxSize) {
      recordClientMetric(metric.uploadRejected);
      setError(`Choose a file between 1 byte and ${maxSize} bytes.`);
      return;
    }
    const active = new AbortController();
    controller.current = active;
    const valid = () =>
      !active.signal.aborted && currentConversation.current === conversationId;
    let uploadId: string | null = null;
    const uploadStarted = clientMetricClock();
    let stageStarted = uploadStarted;
    let failureMetric: ClientMetric = metric.uploadFailedPrepare;
    let completed = false;
    recordClientMetric(
      file.size <= 1024 * 1024
        ? metric.uploadSmall
        : file.size <= 10 * 1024 * 1024
          ? metric.uploadMedium
          : metric.uploadLarge,
    );
    function advance(done: ClientMetric, nextFailure: ClientMetric) {
      recordClientDuration(done, stageStarted);
      stageStarted = clientMetricClock();
      failureMetric = nextFailure;
    }
    setBusy(true);
    setError("");
    setRetryFile(null);
    setStatus("Preparing upload…");
    try {
      const prepared =
        conversationId === "@library"
          ? await import("../features/conversation/resizeLibraryImage.ts").then(
              ({ resizeLibraryImage }) =>
                resizeLibraryImage(file, active.signal),
            )
          : file;
      if (!valid()) return;
      if (!prepared.size || prepared.size > maxSize)
        throw new Error(`Choose a file between 1 byte and ${maxSize} bytes.`);
      advance(metric.uploadPrepare, metric.uploadFailedAllocate);
      const ticket = await api.allocateMedia(
        conversationId,
        prepared.name,
        prepared.size,
        active.signal,
        {
          filename: filenameHint(prepared.name),
          ...(prepared.type ? { "content-type": prepared.type } : {}),
          client: "commonroom-web",
        },
      );
      if (!valid()) {
        abandon(ticket.media_id);
        return;
      }
      advance(metric.uploadAllocate, metric.uploadFailedPut);
      uploadId = ticket.media_id;
      allocated.current = ticket.media_id;
      setStatus("Uploading 0%…");
      await uploadFile(ticket, prepared, active.signal, (percent) => {
        if (valid()) setStatus(`Uploading ${percent}%…`);
      });
      if (!valid()) return;
      advance(metric.uploadPut, metric.uploadFailedVerify);
      setStatus("Verifying upload…");
      const media = await api.completeMedia(ticket.media_id, active.signal);
      if (!valid()) return;
      recordClientDuration(metric.uploadVerify, stageStarted);
      const value = {
        media,
        // The server only serves chat attachments after a message references them.
        preview:
          media.content_type.startsWith("image/") &&
          media.content_type !== "image/svg+xml"
            ? URL.createObjectURL(prepared)
            : null,
      };
      currentAttachment.current = value;
      setAttachment(value);
      setStatus("Attachment ready.");
      completed = true;
      recordClientDuration(metric.uploadReady, uploadStarted);
      recordFirstClientDuration(metric.firstUpload, uploadStarted);
    } catch (failure) {
      if (valid()) {
        recordClientMetric(failureMetric);
        setError(errorMessage(failure));
        setRetryFile(file);
        setStatus("");
      }
      if (uploadId && allocated.current === uploadId) {
        abandon(uploadId);
        allocated.current = null;
      }
    } finally {
      if (!completed && !valid()) recordClientMetric(metric.uploadCancelled);
      if (controller.current === active) controller.current = null;
      if (valid()) setBusy(false);
    }
  }
  function cancel() {
    controller.current?.abort();
    controller.current = null;
    abandon(allocated.current);
    allocated.current = null;
    release();
    setBusy(false);
    setStatus("");
    setError("");
    setRetryFile(null);
  }
  function published(id: string) {
    if (currentAttachment.current?.media.media_id !== id) return;
    allocated.current = null;
    release();
    setStatus("");
  }
  function select(media: CompletedMedia) {
    if (controller.current || currentAttachment.current) return;
    allocated.current = null;
    const value = { media, preview: null };
    currentAttachment.current = value;
    setAttachment(value);
    setError("");
    setStatus("Attachment ready.");
  }
  return {
    enabled,
    maxSize,
    busy,
    status,
    error,
    attachment,
    start,
    cancel,
    published,
    select,
    retry: retryFile ? () => start(retryFile) : undefined,
  };
}
