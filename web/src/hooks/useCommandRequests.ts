import type { RefObject } from "preact";
import { useRef, useState } from "preact/hooks";
import { sendFrame } from "../api/client.ts";
import { createRequestLifecycle } from "../features/conversation/requestLifecycle.ts";

export function useCommandRequests(socket: RefObject<WebSocket | null>) {
  const [pending, setPending] = useState(false);
  const lifecycleRef = useRef<ReturnType<typeof createRequestLifecycle> | null>(
    null,
  );
  if (!lifecycleRef.current)
    lifecycleRef.current = createRequestLifecycle((frame) => {
      const connection = socket.current;
      if (connection?.readyState !== WebSocket.OPEN)
        throw new Error("Disconnected. Wait for the connection to recover.");
      sendFrame(connection, frame);
    }, setPending);
  const lifecycle = lifecycleRef.current;
  return { lifecycle, pending };
}
