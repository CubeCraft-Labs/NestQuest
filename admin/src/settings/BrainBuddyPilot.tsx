import { useEffect, useState } from "react";
import { apiFetch } from "../api/client";
import { readJson, type AdminChild } from "../api/definitions";
import "./BrainBuddyPilot.css";

const profiles = "/api/v1/admin/brain-buddy/profiles";
type Device = { id: number; name: string; paired_at: string };
type PairingCode = { code: string; expires_in: number };

export function BrainBuddyPilot({ children }: { children: AdminChild[] }) {
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState<number[] | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [code, setCode] = useState<PairingCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = children.filter((child) => child.is_active);
  const child = active.find((entry) => entry.id === selectedId) ?? active[0];
  const childId = child?.id;
  const path = profiles + "/" + childId;
  const isEnabled = childId !== undefined && (enabled?.includes(childId) ?? false);

  async function loadProfiles() {
    const result = await readJson<{ enabled_child_ids: number[] }>(await apiFetch(profiles));
    setEnabled(result.enabled_child_ids);
  }

  async function loadDevices(target: string, signal?: AbortSignal) {
    const result = await readJson<{ devices: Device[] }>(
      await apiFetch(target + "/devices", { signal }),
    );
    if (!signal?.aborted) setDevices(result.devices);
  }

  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch {
      setError("Couldn’t save or load the Brain Buddy settings. Try again.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!open || !isEnabled) return;
    const controller = new AbortController();
    void loadDevices(path, controller.signal).catch(() => {
      if (!controller.signal.aborted) setError("Couldn’t load paired devices.");
    });
    return () => controller.abort();
  }, [open, path, isEnabled]);

  useEffect(() => {
    if (!code) return;
    const timer = window.setTimeout(() => setCode(null), code.expires_in * 1000);
    return () => window.clearTimeout(timer);
  }, [code]);

  return (
    <section className="buddy-pilot" aria-labelledby="buddy-pilot-title">
      <div className="settings-section-head">
        <h3 id="buddy-pilot-title" className="settings-section-label">Brain Buddy</h3>
        <button className="settings-action" type="button" aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            setCode(null);
            if (!open) void run(loadProfiles);
          }}
        >{open ? "Close" : "Manage pilot"}</button>
      </div>
      {open ? (
        <div className="settings-card buddy-pilot-card">
          {error ? <p role="alert">{error}</p> : null}
          {!child ? <p>Add an active child profile first.</p> : (
            <>
              <label>Child profile
                <select value={child.id} disabled={busy} onChange={(event) => {
                  setSelectedId(Number(event.target.value));
                  setDevices([]);
                  setCode(null);
                  setError("");
                }}>
                  {active.map((entry) => (
                    <option key={entry.id} value={entry.id}>{entry.display_name}</option>
                  ))}
                </select>
              </label>
              {enabled === null ? (
                <button className="settings-action" type="button" disabled={busy}
                  onClick={() => void run(loadProfiles)}>
                  {busy ? "Loading…" : "Load pilot settings"}
                </button>
              ) : (
                <>
                  <label className="buddy-pilot-toggle">
                    <input type="checkbox" checked={isEnabled} disabled={busy}
                      onChange={(event) => {
                        const enable = event.currentTarget.checked;
                        void run(async () => {
                          await readJson(await apiFetch(path, {
                            method: "PUT",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ enabled: enable }),
                          }));
                          setEnabled((current) => enable
                            ? [...(current ?? []), child.id]
                            : (current ?? []).filter((id) => id !== child.id));
                          setCode(null);
                          setDevices([]);
                        });
                      }}
                    />
                    Include this child in the pilot
                  </label>
                  {isEnabled ? (
                    <>
                      <button className="settings-action" type="button" disabled={busy}
                        onClick={() => void run(async () => {
                          const result = await readJson<PairingCode>(
                            await apiFetch(path + "/code", { method: "POST" }),
                          );
                          setCode(result);
                        })}
                      >Create pairing code</button>
                      {code ? (
                        <div role="status">
                          <p>Enter this code in the Brain Buddy app. It works once and expires in {Math.floor(code.expires_in / 60)} minutes.</p>
                          <code>{code.code}</code>
                        </div>
                      ) : null}
                      <div className="buddy-pilot-devices">
                        <h4>Paired devices</h4>
                        <button className="settings-action" type="button" disabled={busy}
                          onClick={() => void run(() => loadDevices(path))}
                        >Refresh devices</button>
                      </div>
                      {devices.length ? <ul>{devices.map((device) => (
                        <li key={device.id}>
                          <span>{device.name}</span>
                          <button className="settings-action" type="button" disabled={busy}
                            aria-label={"Remove " + device.name}
                            onClick={() => void run(async () => {
                              const response = await apiFetch(path + "/devices/" + device.id, {
                                method: "DELETE",
                              });
                              if (!response.ok) throw new Error("Couldn’t remove this device");
                              await loadDevices(path);
                            })}>Remove</button>
                        </li>
                      ))}</ul> : <p>No devices paired yet.</p>}
                    </>
                  ) : null}
                </>
              )}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
