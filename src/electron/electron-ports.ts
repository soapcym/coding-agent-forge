export interface ElectronEventPort {
  preventDefault(): void;
}

export interface ElectronAppPort {
  requestSingleInstanceLock(): boolean;
  whenReady(): Promise<void>;
  getPath(name: "userData"): string;
  on(event: string, listener: (...args: unknown[]) => void): void;
  quit(): void;
  exit(code: number): void;
}

export interface ElectronDialogPort {
  showOpenDialog(options: {
    title: string;
    properties: readonly ["openDirectory", "dontAddToRecent"];
  }): Promise<{
    canceled: boolean;
    filePaths: string[];
  }>;
  showSaveDialog(options: {
    title: string;
    defaultPath: string;
    buttonLabel: string;
    filters: readonly [
      {
        name: string;
        extensions: readonly ["md"] | readonly ["json"];
      },
    ];
    properties: readonly [
      "showOverwriteConfirmation",
      "createDirectory",
      "dontAddToRecent",
    ];
  }): Promise<{
    canceled: boolean;
    filePath?: string;
  }>;
}

export interface ElectronIpcSenderPort {
  id: number;
}

export interface ElectronIpcMainPort {
  handle(
    channel: string,
    listener: (
      event: { sender: ElectronIpcSenderPort },
      value: unknown,
    ) => Promise<unknown>,
  ): void;
  removeHandler(channel: string): void;
}

export interface ElectronSessionPort {
  on(event: string, listener: (...args: unknown[]) => void): void;
  setPermissionRequestHandler(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (allowed: boolean) => void,
      details: unknown,
    ) => void,
  ): void;
  setPermissionCheckHandler(
    handler: (
      webContents: unknown,
      permission: string,
      requestingOrigin: string,
      details: unknown,
    ) => boolean,
  ): void;
}

export interface ElectronWebContentsPort {
  id: number;
  session: ElectronSessionPort;
  on(event: string, listener: (...args: unknown[]) => void): void;
  setWindowOpenHandler(
    handler: (details: unknown) => { action: "deny" },
  ): void;
}

export interface ElectronBrowserWindowPort {
  webContents: ElectronWebContentsPort;
  loadFile(path: string): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  once(event: string, listener: (...args: unknown[]) => void): void;
  show(): void;
  focus(): void;
  isDestroyed(): boolean;
}

export interface SecureBrowserWindowOptions {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  show: false;
  autoHideMenuBar: true;
  title: string;
  webPreferences: {
    preload: string;
    nodeIntegration: false;
    nodeIntegrationInWorker: false;
    nodeIntegrationInSubFrames: false;
    contextIsolation: true;
    sandbox: true;
    webSecurity: true;
    allowRunningInsecureContent: false;
    webviewTag: false;
    devTools: false;
    navigateOnDragDrop: false;
    plugins: false;
    safeDialogs: true;
    spellcheck: false;
    partition: "studyai-desktop-memory";
  };
}

export interface ElectronDesktopPorts {
  app: ElectronAppPort;
  dialog: ElectronDialogPort;
  ipcMain: ElectronIpcMainPort;
  createBrowserWindow(
    options: SecureBrowserWindowOptions,
  ): ElectronBrowserWindowPort;
}
