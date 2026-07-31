/**
 * Offline build shim for the Electron runtime adapter.
 *
 * The repository intentionally does not fetch Electron. A real Electron
 * installation supplies these runtime values; all application code consumes
 * the narrower structural ports in electron-ports.ts.
 */
declare module "electron" {
  export const app: unknown;
  export const BrowserWindow: unknown;
  export const dialog: unknown;
  export const ipcMain: unknown;
}
