export function notificationsMuted(
  muted: string | undefined,
  legacy: string | undefined,
  until: string | undefined,
  now = Date.now(),
) {
  return (
    (muted ? muted === "true" : legacy === "false") ||
    Number(until) * 1000 > now
  );
}
