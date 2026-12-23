import { useEffect, useState, type FormEvent } from "react";
import AdminDialog from "../AdminDialog";
import { apiFetch } from "../api/client";
import { readJson, type AdminChild } from "../api/definitions";
import "./BrainBuddyPilot.css";

const profiles = "/api/v1/admin/brain-buddy/profiles";
type Profile = { id: number; display_name: string };
type Device = { id: number; name: string; paired_at: string };
type PairingCode = { code: string; expires_in: number };

function PilotControls({ children, initialChildId, manage = false, onBusyChange }: {
  children: Profile[];
  initialChildId?: number;
  manage?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [enabled, setEnabled] = useState<number[] | null>(null);
  const [selectedId, setSelectedId] = useState(initialChildId);
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [code, setCode] = useState<PairingCode | null>(null);
  const [expired, setExpired] = useState(false);
  const [copyMessage, setCopyMessage] = useState("");
  const [optIn, setOptIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [profileAttempt, setProfileAttempt] = useState(0);
  const [deviceAttempt, setDeviceAttempt] = useState(0);
  const child = children.find((entry) => entry.id === selectedId) ?? children[0];
  const childId = child?.id;
  const path = profiles + "/" + childId;
  const isEnabled = childId !== undefined && (enabled?.includes(childId) ?? false);

  useEffect(() => {
    if (!children.length) return;
    const controller = new AbortController();
    apiFetch(profiles, { signal: controller.signal })
      .then((response) => readJson<{ enabled_child_ids: number[] }>(response))
      .then((result) => {
        if (!controller.signal.aborted) setEnabled(result.enabled_child_ids);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Couldn’t load the pilot settings.");
      });
    return () => controller.abort();
  }, [children.length, profileAttempt]);

  useEffect(() => {
    if (!manage || !isEnabled) return;
    const controller = new AbortController();
    apiFetch(path + "/devices", { signal: controller.signal })
      .then((response) => readJson<{ devices: Device[] }>(response))
      .then((result) => {
        if (!controller.signal.aborted) setDevices(result.devices);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Couldn’t load paired devices.");
      });
    return () => controller.abort();
  }, [manage, path, isEnabled, deviceAttempt]);

  useEffect(() => {
    if (!code) return;
    const timer = window.setTimeout(() => {
      setCode(null);
      setCopyMessage("");
      setExpired(true);
    }, code.expires_in * 1000);
    return () => window.clearTimeout(timer);
  }, [code]);

  async function run(operation: () => Promise<void>, message: string) {
    if (busy) return;
    setBusy(true);
    onBusyChange?.(true);
    setError("");
    try {
      await operation();
    } catch {
      setError(message);
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  async function setParticipation(include: boolean) {
    if (!child) return;
    clearCode();
    await readJson(await apiFetch(path, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: include }),
    }));
    setEnabled((current) => {
      const others = (current ?? []).filter((id) => id !== child.id);
      return include ? [...others, child.id] : others;
    });
    setDevices(null);
  }

  function clearCode() {
    setCode(null);
    setExpired(false);
    setCopyMessage("");
  }

  function createCode(event: FormEvent) {
    event.preventDefault();
    if (!child || enabled === null || (!isEnabled && !optIn)) return;
    clearCode();
    void run(async () => {
      if (!isEnabled) await setParticipation(true);
      const result = await readJson<PairingCode>(await apiFetch(path + "/code", { method: "POST" }));
      setCode(result);
    }, "Couldn’t create a pairing code. Try again.");
  }

  async function copyCode(result: PairingCode) {
    try {
      await navigator.clipboard.writeText(result.code);
      setCopyMessage("Code copied.");
    } catch {
      setCopyMessage("Select the code to copy it manually.");
    }
  }

  function refreshDevices() {
    setDevices(null);
    setError("");
    setDeviceAttempt((current) => current + 1);
  }

  if (!child) return <p>Add an active child profile first.</p>;

  return (
    <div className="buddy-pilot-card">
      <form className="buddy-pilot-fields" onSubmit={createCode}>
        <label>Child
          <select value={child.id} disabled={busy || enabled === null} onChange={(event) => {
            setSelectedId(Number(event.target.value));
            setDevices(null);
            setOptIn(false);
            clearCode();
            setError("");
          }}>
            {children.map((entry) => (
              <option key={entry.id} value={entry.id}>{entry.display_name}</option>
            ))}
          </select>
        </label>
        {enabled === null ? (
          error ? <button className="admin-secondary" type="button" onClick={() => {
            setError("");
            setProfileAttempt((current) => current + 1);
          }}>Try again</button> : <p role="status">Loading pilot settings…</p>
        ) : (
          <>
            {manage || !isEnabled ? (
              <label className="buddy-pilot-toggle">
                <input type="checkbox" checked={manage ? isEnabled : optIn} disabled={busy}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    if (manage) {
                      void run(() => setParticipation(checked), "Couldn’t update pilot participation. Try again.");
                    } else {
                      setOptIn(checked);
                    }
                  }}
                />
                Include this child in the pilot
              </label>
            ) : null}
            {isEnabled || !manage ? (
              <button className="admin-primary" type="submit" disabled={busy || (!isEnabled && !optIn)}>
                {busy ? "Working…" : code ? "Create a new code" : "Create pairing code"}
              </button>
            ) : null}
          </>
        )}
      </form>
      {error ? <p role="alert" className="buddy-pilot-error">{error}</p> : null}
      {code ? (
        <section className="buddy-code" aria-label="Pairing code">
          <div role="status">
            <p>Enter this code in Brain Buddy. It works once and expires in {Math.ceil(code.expires_in / 60)} minutes.</p>
            <code>{code.code}</code>
          </div>
          <button className="admin-secondary" type="button" onClick={() => void copyCode(code)}>Copy code</button>
          <span role="status">{copyMessage}</span>
        </section>
      ) : expired ? <p role="status">This code expired. Create a new one to pair the device.</p> : null}
      {manage && isEnabled ? (
        <section className="buddy-pilot-device-list" aria-label="Paired devices">
          <div className="buddy-pilot-devices">
            <h4>Paired devices</h4>
            <button className="admin-secondary" type="button" disabled={busy} onClick={refreshDevices}>Refresh devices</button>
          </div>
          {devices === null ? (!error ? <p role="status">Loading paired devices…</p> : null)
            : devices.length ? (
              <ul>{devices.map((device) => (
                <li key={device.id}>
                  <span>{device.name}</span>
                  <button className="admin-secondary" type="button" disabled={busy}
                    aria-label={"Remove " + device.name}
                    onClick={() => void run(async () => {
                      const response = await apiFetch(path + "/devices/" + device.id, { method: "DELETE" });
                      if (!response.ok) throw new Error("Couldn’t remove this device");
                      setDevices((current) => current?.filter((entry) => entry.id !== device.id) ?? null);
                      setDeviceAttempt((current) => current + 1);
                    }, "Couldn’t remove this device. Try again.")}>Remove</button>
                </li>
              ))}</ul>
            ) : <p>No devices paired yet.</p>}
        </section>
      ) : null}
    </div>
  );
}

export function PairDeviceDialog({ children, initialChildId, onClose }: {
  children: Profile[];
  initialChildId: number;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <AdminDialog title="Pair a device" busy={busy} onClose={onClose}>
      <p>Open Brain Buddy on the child’s iPhone or iPad.</p>
      <PilotControls children={children} initialChildId={initialChildId} onBusyChange={setBusy} />
    </AdminDialog>
  );
}

export function BrainBuddyPilot({ children }: { children: AdminChild[] }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="buddy-pilot" aria-labelledby="buddy-pilot-title">
      <div className="settings-section-head">
        <h3 id="buddy-pilot-title" className="settings-section-label">Profiles &amp; devices</h3>
        <button className="settings-action" type="button" aria-expanded={open}
          onClick={() => setOpen(!open)}>{open ? "Close" : "Manage devices"}</button>
      </div>
      {open ? <div className="settings-card">
        <PilotControls children={children.filter((child) => child.is_active)} manage />
      </div> : null}
    </section>
  );
}
