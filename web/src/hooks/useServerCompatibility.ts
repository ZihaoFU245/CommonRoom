import { useEffect, useState } from "preact/hooks";
import { api, ApiError } from "../api/client.ts";
import { serverBaseUrl } from "../api/server.ts";

const releaseVersion =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

function serverReleaseIsOlder(server: string, browser: string) {
  const running = releaseVersion.exec(server);
  const loaded = releaseVersion.exec(browser);
  if (!running || !loaded) return false;
  for (const index of [1, 2, 3]) {
    const difference = Number(running[index]) - Number(loaded[index]);
    if (difference) return difference < 0;
  }
  const serverPre = running[4]?.split(".");
  const browserPre = loaded[4]?.split(".");
  if (!serverPre || !browserPre) return Boolean(serverPre && !browserPre);
  for (const [index, remote] of serverPre.entries()) {
    const local = browserPre[index];
    if (local === undefined) return false;
    if (remote === local) continue;
    const remoteNumber = /^\d+$/u.test(remote);
    const localNumber = /^\d+$/u.test(local);
    if (remoteNumber && localNumber) return Number(remote) < Number(local);
    if (remoteNumber !== localNumber) return remoteNumber;
    return remote < local;
  }
  return serverPre.length < browserPre.length;
}

export function useServerCompatibility() {
  const server = serverBaseUrl();
  const remote = new URL(server).origin !== new URL(document.baseURI).origin;
  const [checked, setChecked] = useState<{
    server: string;
    warning?: string;
  }>();
  useEffect(() => {
    if (!remote) return;
    const controller = new AbortController();
    const browserVersion = import.meta.env.CHAT_VERSION;
    let checking = false;
    async function check() {
      if (checking || navigator.onLine === false) return;
      checking = true;
      try {
        const { server_version: version } = await api.version(
          controller.signal,
        );
        if (!controller.signal.aborted)
          setChecked({
            server,
            ...(serverReleaseIsOlder(version, browserVersion) && {
              warning: `This server runs CommonRoom ${version}. This web app is ${browserVersion}, so some features may be incompatible. Contact the server administrator about updating the server.`,
            }),
          });
      } catch (error) {
        if (controller.signal.aborted) return;
        const unavailable = error instanceof ApiError && error.status === 404;
        setChecked((previous) =>
          unavailable
            ? {
                server,
                warning:
                  "This server does not report its CommonRoom version. Some web app features may be incompatible.",
              }
            : previous?.server === server
              ? previous
              : { server },
        );
      } finally {
        checking = false;
      }
    }
    const refresh = () => {
      check().catch(() => {});
    };
    const timer = window.setInterval(refresh, 10 * 60_000);
    refresh();
    window.addEventListener("online", refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("online", refresh);
    };
  }, [remote, server]);
  return {
    waiting: remote && checked?.server !== server,
    warning: remote && checked?.server === server ? checked.warning : undefined,
  };
}
