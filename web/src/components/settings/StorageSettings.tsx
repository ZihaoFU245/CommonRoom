import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "preact/hooks";
import {
  cacheActivity,
  clearOfflineMessages,
  deviceStorage,
  offlineMessageBytes,
  saveDeviceStorage,
  type DeviceStorageSettings,
} from "../../api/offlineAccount.ts";
import { MediaCache } from "../../features/conversation/mediaCache.ts";
import { focusControl } from "../../features/preferences/inputFocus.ts";
import { PickerIcon } from "../PickerIcon.tsx";
import { focusSettingsControl, ScopePicker } from "./ScopePicker.tsx";

const budgets = [64, 128, 256, 512, 1024, 2048];

function storageScope() {
  return new URL("./", document.baseURI).href;
}

async function storageStats() {
  const [media, messages, activity, estimate] = await Promise.all([
    new MediaCache(caches, undefined, storageScope()).usageBytes(),
    offlineMessageBytes(),
    cacheActivity(storageScope()),
    navigator.storage?.estimate().catch(() => undefined),
  ]);
  if (messages === undefined)
    throw new Error("Could not read the message cache.");
  return {
    bytes: media + messages,
    activity,
    quota: estimate?.quota,
  };
}

function size(bytes: number) {
  if (bytes < 1024) return `${bytes.toLocaleString()} B`;
  const mib = bytes >= 1024 * 1024;
  return `${(bytes / (mib ? 1024 * 1024 : 1024)).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${mib ? "MiB" : "KiB"}`;
}

function rate(hits: number, misses: number) {
  const total = hits + misses;
  return total
    ? `${((100 * hits) / total).toFixed(0)}% (${hits.toLocaleString()} of ${total.toLocaleString()})`
    : "No requests yet";
}

export function StorageSettings() {
  const [stats, setStats] =
    useState<Awaited<ReturnType<typeof storageStats>>>();
  const [settings, setSettings] = useState<DeviceStorageSettings>();
  const [draftLimit, setDraftLimit] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [limitError, setLimitError] = useState("");
  const [loadError, setLoadError] = useState(false);
  const [purging, setPurging] = useState(false);
  const [purgeError, setPurgeError] = useState(false);
  const [confirmation, setConfirmation] = useState(false);
  const confirmDialog = useRef<HTMLDialogElement>(null);
  const confirmTitle = useId();
  const confirmDescription = useId();
  const limitPickerId = useId();
  const limitLabelId = useId();
  const editButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const editingLimit = draftLimit !== undefined;
  const limitChanged = editingLimit && draftLimit !== settings?.cacheMiB;
  const supported = Boolean(globalThis.caches && globalThis.indexedDB);

  useEffect(() => {
    if (!supported) return;
    let active = true;
    deviceStorage(storageScope()).then(
      (saved) => {
        if (active) setSettings(saved);
      },
      () => {
        if (active) setLoadError(true);
      },
    );
    storageStats().then(
      (value) => {
        if (active) setStats(value);
      },
      () => {
        if (active) setLoadError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [supported]);

  useLayoutEffect(() => {
    if (editingLimit) {
      focusControl(document.getElementById(limitPickerId), {
        preventScroll: true,
      });
    } else if (restoreFocus.current) {
      focusControl(editButton.current, { preventScroll: true });
      restoreFocus.current = false;
    }
  }, [editingLimit, limitPickerId]);

  useEffect(() => {
    if (confirmation) confirmDialog.current?.showModal();
  }, [confirmation]);

  function closeEditor() {
    restoreFocus.current = true;
    setDraftLimit(undefined);
    setLimitError("");
  }

  async function saveLimit(cacheMiB: number) {
    setSaving(true);
    setLimitError("");
    try {
      const updated = { cacheMiB };
      if (!(await saveDeviceStorage(storageScope(), updated)))
        throw new Error("Could not save the cache limit.");
      setSettings(updated);
      closeEditor();
      try {
        navigator.serviceWorker?.controller?.postMessage({
          kind: "commonroom-storage:changed",
        });
      } catch {
        // The next worker reads the saved limit on startup.
      }
    } catch {
      setLimitError("Could not save the cache limit.");
    } finally {
      setSaving(false);
    }
  }

  async function purgeCache() {
    setPurging(true);
    setPurgeError(false);
    const [media, messages] = await Promise.allSettled([
      new MediaCache(caches, undefined, storageScope()).purge(),
      clearOfflineMessages(),
    ]);
    if (
      media.status === "rejected" ||
      messages.status === "rejected" ||
      !messages.value
    )
      setPurgeError(true);
    await storageStats().then(setStats, () => setLoadError(true));
    setPurging(false);
  }

  if (!supported)
    return <p>Persistent storage is unavailable in this browser.</p>;
  if (!settings)
    return (
      <p role={loadError ? "alert" : "status"}>
        {loadError
          ? "Could not read device storage."
          : "Reading device storage…"}
      </p>
    );

  const limits = budgets.includes(settings.cacheMiB)
    ? budgets
    : [...budgets, settings.cacheMiB].sort((a, b) => a - b);
  return (
    <div class="security-settings">
      <section aria-labelledby="device-cache-title">
        <h3 class="security-settings-heading" id="device-cache-title">
          Cache
        </h3>
        <div class="security-settings-rows">
          <div class="storage-settings-row">
            <div class="profile-toggle-copy">
              <strong>Usage</strong>
              <span role="status" data-storage-usage>
                {stats ? size(stats.bytes) : "—"}
              </span>
              {purgeError && (
                <span class="account-error" role="alert">
                  Could not purge all cached data.
                </span>
              )}
            </div>
            <button
              type="button"
              class="account-setting-action storage-purge-button"
              aria-label="Purge cache"
              disabled={purging || !stats?.bytes}
              onClick={() => setConfirmation(true)}
            >
              Purge
            </button>
          </div>
          <form
            class="storage-settings-row"
            aria-labelledby={limitLabelId}
            onSubmit={(event) => {
              event.preventDefault();
              if (!saving && limitChanged)
                saveLimit(draftLimit).catch(() => {});
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !editingLimit || saving) return;
              event.preventDefault();
              event.stopPropagation();
              closeEditor();
            }}
          >
            <div class="profile-toggle-copy">
              <span class="storage-settings-label" id={limitLabelId}>
                Cache limit
              </span>
              {stats?.quota !== undefined &&
                stats.quota < settings.cacheMiB * 1024 * 1024 && (
                  <span>Browser limit {size(stats.quota)}</span>
                )}
              {limitError && (
                <span class="account-error" role="alert">
                  {limitError}
                </span>
              )}
            </div>
            <div class="storage-settings-controls">
              <span class="storage-settings-value">
                {settings.cacheMiB} MiB
              </span>
              <div class="storage-limit-editor">
                {editingLimit && (
                  <ScopePicker
                    id={limitPickerId}
                    label="Cache limit"
                    labelId={limitLabelId}
                    scopes={limits.map((limit) => ({
                      id: String(limit),
                      label: `${limit} MiB`,
                    }))}
                    selected={{
                      id: String(draftLimit),
                      label: `${draftLimit} MiB`,
                    }}
                    saving={saving}
                    onChoose={(id) => {
                      setLimitError("");
                      setDraftLimit(Number(id));
                    }}
                  />
                )}
                <button
                  ref={editButton}
                  type={limitChanged ? "submit" : "button"}
                  class={`conversation-appearance-action${limitChanged ? "" : " conversation-pen"}`}
                  aria-label={
                    limitChanged ? "Save cache limit" : "Edit cache limit"
                  }
                  aria-expanded={limitChanged ? undefined : editingLimit}
                  aria-controls={
                    editingLimit && !limitChanged ? limitPickerId : undefined
                  }
                  disabled={saving}
                  onMouseDown={focusSettingsControl}
                  onClick={
                    limitChanged
                      ? undefined
                      : () => {
                          if (editingLimit) closeEditor();
                          else setDraftLimit(settings.cacheMiB);
                        }
                  }
                >
                  {limitChanged && <PickerIcon name="check" />}
                </button>
              </div>
            </div>
          </form>
        </div>
        {loadError && (
          <p class="security-settings-feedback" role="alert">
            Could not read storage usage.
          </p>
        )}
      </section>
      <section aria-labelledby="cache-activity-title">
        <h3 class="security-settings-heading" id="cache-activity-title">
          Cache activity
        </h3>
        <dl class="security-settings-rows storage-settings-metrics">
          <div class="storage-settings-row">
            <dt>Fast-start hit rate</dt>
            <dd class="storage-settings-value">
              {stats
                ? rate(
                    stats.activity?.shellHits ?? 0,
                    stats.activity?.shellMisses ?? 0,
                  )
                : "—"}
            </dd>
          </div>
          <div class="storage-settings-row">
            <dt>Media hit rate</dt>
            <dd class="storage-settings-value">
              {stats
                ? rate(
                    stats.activity?.mediaHits ?? 0,
                    stats.activity?.mediaMisses ?? 0,
                  )
                : "—"}
            </dd>
          </div>
          <div class="storage-settings-row">
            <dt>Media authorization refreshes</dt>
            <dd class="storage-settings-value">
              {stats
                ? (stats.activity?.mediaAuthRefreshes ?? 0).toLocaleString()
                : "—"}
            </dd>
          </div>
        </dl>
      </section>
      {confirmation && (
        <dialog
          ref={confirmDialog}
          class="delete-confirmation storage-purge-dialog"
          aria-labelledby={confirmTitle}
          aria-describedby={confirmDescription}
          onClose={(event) => {
            const confirmed = event.currentTarget.returnValue === "purge";
            event.currentTarget.returnValue = "";
            setConfirmation(false);
            if (confirmed) purgeCache().catch(() => {});
          }}
        >
          <h2 id={confirmTitle}>Purge cache?</h2>
          <p id={confirmDescription}>
            Downloaded media and offline messages will be removed from this
            device.
          </p>
          <form method="dialog" class="delete-confirmation-actions">
            <button type="submit" value="cancel" autoFocus>
              Cancel
            </button>
            <button type="submit" value="purge" class="confirm-delete">
              Purge
            </button>
          </form>
        </dialog>
      )}
    </div>
  );
}
