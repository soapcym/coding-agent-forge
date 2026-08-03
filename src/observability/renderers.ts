import type { ObservationEvent } from "./contracts.js";

/** TUI-safe JSON projection; the source contract contains no free text. */
export function formatObservationEvent(event: ObservationEvent): string {
  return JSON.stringify(event);
}

/** GUI-safe structured clone. No Node/Electron capability crosses with data. */
export function projectGuiObservationEvent(
  event: ObservationEvent,
): ObservationEvent {
  return structuredClone(event);
}
