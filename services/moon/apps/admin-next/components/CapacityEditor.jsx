"use client";
import {useState} from "react";

export const machine = (id) => ({ai: "NA-West-1", "local-pc": "PAXTOPIA"})[id] || id;
export default function CapacityEditor({control, busy, apply}) {
  const [limits, set] = useState(control.workerLimits),
    [preview, review] = useState(null);
  const [downloads, change] = useState(control.downloadCapacity),
    [perType, type] = useState(control.downloadPerTypeLimit);
  const sum = Object.values(limits).reduce((a, b) => a + b, 0);
  const capacity = Math.min(sum, control.configuredCapacity);
  const choices = (value, max, update) => (
    <select
      value={value}
      onChange={(e) => {
        review(null);
        update(Number(e.target.value));
      }}
    >
      {Array.from({length: max}, (_, i) => (
        <option key={i}>{i + 1}</option>
      ))}
    </select>
  );
  return (
    <details className="ops-panel">
      <summary>Change capacity</summary>
      <div className="ops-stack">
        <h3>Conversions</h3>
        {Object.entries(limits).map(([id, n]) => (
          <label className="ops-row" key={id}>
            {machine(id)} {choices(n, control.configuredWorkerLimits[id], (v) => set({...limits, [id]: v}))}
          </label>
        ))}
        <button
          disabled={!!busy || control.guard?.active}
          className="admin-button"
          onClick={() => review({capacity, workerLimits: limits})}
        >
          Preview conversions
        </button>
        <h3>Download ceilings</h3>
        <label className="ops-row">Total {choices(downloads, 8, change)}</label>
        <label className="ops-row">Per type {choices(perType, 4, type)}</label>
        <button
          disabled={!!busy || control.guard?.active}
          className="admin-button"
          onClick={() =>
            review({
              capacity: control.capacity,
              workerLimits: control.workerLimits,
              downloadCapacity: downloads,
              downloadPerTypeLimit: perType,
            })
          }
        >
          Preview downloads
        </button>
        {preview && (
          <section aria-live="polite">
            <p>
              Conversions {control.capacity} → {preview.capacity} · Downloads {control.downloadCapacity} →{" "}
              {preview.downloadCapacity ?? control.downloadCapacity} · Per type {control.downloadPerTypeLimit} →{" "}
              {preview.downloadPerTypeLimit ?? control.downloadPerTypeLimit}
            </p>
            {Object.entries(preview.workerLimits).map(([id, n]) => (
              <p key={id}>
                {machine(id)} {control.workerLimits[id]} → {n}
              </p>
            ))}
            <p>Existing chapters will finish. Increased limits require 30 healthy minutes before validation.</p>
            <button
              className="admin-button solid"
              disabled={!!busy || control.guard?.active}
              onClick={() => apply(preview)}
            >
              Apply changes
            </button>{" "}
            <button className="admin-button" onClick={() => review(null)}>
              Cancel
            </button>
          </section>
        )}
      </div>
    </details>
  );
}
