export async function fetchAppBuild(scope: string, signal: AbortSignal) {
  const response = await fetch(new URL("commonroom-build.json", scope), {
    cache: "no-cache",
    credentials: "omit",
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const value: unknown = await response.json();
  if (
    typeof value === "object" &&
    value !== null &&
    "build" in value &&
    typeof value.build === "string" &&
    /^[a-f0-9]{20}$/u.test(value.build)
  )
    return value.build;
  return undefined;
}
