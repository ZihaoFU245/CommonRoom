export class NetworkError extends Error {
  constructor(cause?: unknown) {
    super(
      typeof navigator !== "undefined" && navigator.onLine === false
        ? "You’re offline. Reconnect and try again."
        : "Disconnected from the server. Check your connection and try again.",
      { cause },
    );
    this.name = "NetworkError";
  }
}

export function isNetworkFailure(error: unknown): boolean {
  return (
    error instanceof NetworkError ||
    (error instanceof DOMException && error.name === "TimeoutError")
  );
}
