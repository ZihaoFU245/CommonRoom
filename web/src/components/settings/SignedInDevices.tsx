import { useEffect, useRef, useState } from "preact/hooks";
import { api, type SignedInDevice } from "../../api/client.ts";
import { errorMessage } from "../../api/protocol.ts";
import { focusControl } from "../../features/preferences/inputFocus.ts";

const activeDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function SignedInDevices({ account }: { account: string }) {
  const [devices, setDevices] = useState<SignedInDevice[]>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<SignedInDevice>();
  const [saving, setSaving] = useState(false);
  const [revokeError, setRevokeError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    api.signedInDevices(controller.signal).then(
      (result) => {
        if (result.account_id === account && !controller.signal.aborted) {
          setDevices(result.devices);
          setError("");
        }
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      },
    );
    return () => controller.abort();
  }, [account, attempt]);

  useEffect(() => {
    if (selected && !dialog.current?.open) dialog.current?.showModal();
  }, [selected]);

  function revoke() {
    if (!selected || saving) return;
    setSaving(true);
    setRevokeError("");
    api.revokeDevice(account, selected.id).then(
      () => {
        dialog.current?.close();
        focusControl(heading.current);
        setDevices((previous) =>
          previous?.filter((device) => device.id !== selected.id),
        );
        setSelected(undefined);
        setAttempt((value) => value + 1);
        setSaving(false);
      },
      (cause: unknown) => {
        setRevokeError(errorMessage(cause));
        setSaving(false);
      },
    );
  }

  return (
    <section
      class="signed-in-devices"
      aria-labelledby="signed-in-devices-title"
    >
      <h3
        class="security-settings-heading"
        ref={heading}
        id="signed-in-devices-title"
        tabIndex={-1}
      >
        Signed-in devices
      </h3>
      {error ? (
        <div class="security-settings-rows">
          <div class="signed-in-device-row">
            <span class="account-error" role="alert">
              {error}
            </span>
            <button
              type="button"
              class="account-setting-action"
              onClick={() => {
                setError("");
                setAttempt((value) => value + 1);
              }}
            >
              Retry
            </button>
          </div>
        </div>
      ) : !devices ? (
        <p class="security-settings-feedback account-summary" role="status">
          Loading…
        </p>
      ) : (
        <ul class="security-settings-rows signed-in-device-list">
          {devices.map((device) => (
            <li class="signed-in-device-row" key={device.id}>
              <span class="profile-toggle-copy">
                <strong>{device.label}</strong>
                {device.current ? (
                  <span>This device</span>
                ) : (
                  device.last_active_at !== null && (
                    <span>
                      Last active{" "}
                      {activeDate.format(device.last_active_at * 1000)}
                    </span>
                  )
                )}
              </span>
              {!device.current && (
                <button
                  type="button"
                  class="account-setting-action signed-in-device-sign-out"
                  aria-label={`Sign out ${device.label}`}
                  onClick={() => {
                    setRevokeError("");
                    setSelected(device);
                  }}
                >
                  Sign out
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {selected && (
        <dialog
          ref={dialog}
          class="delete-confirmation device-revoke-dialog"
          aria-labelledby="device-revoke-title"
          aria-describedby="device-revoke-detail"
          onCancel={(event) => {
            if (saving) event.preventDefault();
          }}
          onClose={() => setSelected(undefined)}
        >
          <h2 id="device-revoke-title">Sign out {selected.label}?</h2>
          <p id="device-revoke-detail">
            Notifications will stop on this device.
          </p>
          {revokeError && (
            <p class="account-error" role="alert">
              {revokeError}
            </p>
          )}
          <div class="delete-confirmation-actions">
            <button
              type="button"
              autoFocus
              disabled={saving}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button
              type="button"
              class="confirm-delete"
              disabled={saving}
              onClick={revoke}
            >
              {saving ? "Signing out…" : "Sign out"}
            </button>
          </div>
        </dialog>
      )}
    </section>
  );
}
