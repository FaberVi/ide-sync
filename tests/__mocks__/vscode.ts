export class TreeItem {
  label: string;
  description?: string;
  collapsibleState?: number;
  command?: { command: string; title: string };
  iconPath?: unknown;
  tooltip?: unknown;
  contextValue?: string;
  constructor(label: string, collapsibleState?: number) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2,
}

export class ThemeIcon {
  constructor(public id: string, public color?: unknown) {}
}

export class ThemeColor {
  constructor(public id: string) {}
}

export class MarkdownString {
  value = "";
  appendMarkdown(val: string): this {
    this.value += val;
    return this;
  }
}

export class EventEmitter<T> {
  private listeners: Array<(e: T) => void> = [];
  event: (listener: (e: T) => void) => { dispose: () => void } = (listener) => {
    this.listeners.push(listener);
    return { dispose: () => {} };
  };
  fire(data: T): void {
    for (const l of this.listeners) l(data);
  }
  dispose(): void {}
}

let mockWorkspaceFolders: Array<{ uri: { fsPath: string } }> = [];

export function __setWorkspaceFolders(
  folders: Array<{ uri: { fsPath: string } }>
): void {
  mockWorkspaceFolders = folders;
}

export class RelativePattern {
  constructor(
    public base: { fsPath?: string },
    public pattern: string
  ) {}
}

export class Disposable {
  constructor(private callOnDispose?: () => void) {}
  dispose(): void {
    this.callOnDispose?.();
  }
}

export class CancellationTokenSource {
  token = {
    isCancellationRequested: false,
    onCancellationRequested: (_listener: () => void) => ({ dispose: () => {} }),
  };
  cancel(): void {
    this.token.isCancellationRequested = true;
  }
  dispose(): void {}
}

export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3,
}

const mockGlobalConfig: Record<string, unknown> = {};

export function __setMockGlobalConfig(values: Record<string, unknown>): void {
  Object.assign(mockGlobalConfig, values);
}

export function __clearMockGlobalConfigKeys(...keys: string[]): void {
  for (const key of keys) {
    delete mockGlobalConfig[key];
  }
}

const mockConfigDefaults: Record<string, unknown> = {
  enabledPaths: [
    "settings.json",
    "keybindings.json",
    "snippets/**",
    "extensions.json",
    "vsix/**",
    "hooks.json",
    "hooks/**",
    "agents/**/*.md",
    "skills/**",
  ],
  excludeGlobs: [],
  excludeJsonKeys: ["python.defaultInterpreterPath"],
  maxFileSizeKB: 512,
  syncProfileName: "default",
  "schedule.enabled": false,
  "schedule.interval": 30,
  "schedule.intervalUnit": "minutes",
  "schedule.intervalMin": 30,
  "destination.repo": "",
  "destination.branch": "main",
  "destination.path": "ide-sync",
  "mcp.syncEnabled": true,
};

const mockIdeConfig: Record<string, unknown> = {};

function configStore(section?: string): Record<string, unknown> {
  return section === "ideSync" ? mockIdeConfig : mockGlobalConfig;
}

export function __setMockIdeConfig(values: Record<string, unknown>): void {
  for (const key of Object.keys(mockIdeConfig)) {
    delete mockIdeConfig[key];
  }
  Object.assign(mockIdeConfig, values);
}

export const workspace = {
  get workspaceFolders() {
    return mockWorkspaceFolders.length ? mockWorkspaceFolders : undefined;
  },
  createFileSystemWatcher: (
    _pattern: unknown,
    _ignoreCreate?: boolean,
    _ignoreChange?: boolean,
    _ignoreDelete?: boolean
  ) => ({
    onDidCreate: (_cb: () => void) => ({ dispose: () => {} }),
    onDidChange: (_cb: () => void) => ({ dispose: () => {} }),
    onDidDelete: (_cb: () => void) => ({ dispose: () => {} }),
    dispose: () => {},
  }),
  onDidChangeWorkspaceFolders: (_cb: () => void) => ({ dispose: () => {} }),
  registerTextDocumentContentProvider: () => ({ dispose: () => {} }),
  getConfiguration: (section?: string) => {
    const store = configStore(section);
    return {
    get: <T>(key: string, defaultValue?: T): T | undefined => {
      if (Object.prototype.hasOwnProperty.call(store, key)) {
        return store[key] as T;
      }
      return (mockConfigDefaults[key] as T) ?? defaultValue;
    },
    update: async (key: string, value: unknown) => {
      store[key] = value;
    },
    inspect: (key: string) => {
      const inspected: {
        defaultValue?: unknown;
        globalValue?: unknown;
      } = {};
      if (Object.prototype.hasOwnProperty.call(mockConfigDefaults, key)) {
        inspected.defaultValue = mockConfigDefaults[key];
      }
      if (Object.prototype.hasOwnProperty.call(store, key)) {
        inspected.globalValue = store[key];
      }
      return inspected;
    },
    has: () => true,
    };
  },
  onDidChangeConfiguration: () => ({ dispose: () => {} }),
  openTextDocument: async (_options: unknown) => ({ uri: { fsPath: "/mock-repair.md" } }),
  fs: {
    readFile: async () => {
      throw new Error("ENOENT");
    },
    delete: async () => {},
  },
};

export enum ProgressLocation {
  Notification = 15,
}

let mockActiveTabInput: unknown;

export function __setActiveTabInput(input: unknown): void {
  mockActiveTabInput = input;
}

let mockShowErrorMessageResult: string | undefined;
let mockShowWarningMessageResult: string | undefined;
let mockShowInformationMessageResult: string | undefined;
let mockShowInputBoxResult: string | undefined;
let clipboardWriteTextImpl: (text: string) => Promise<void> = async () => {};
export const __infoMessageCalls: string[] = [];
export const __warningMessageCalls: string[] = [];
export const __errorMessageCalls: string[] = [];
export const __inputBoxCalls: Array<Record<string, unknown>> = [];

export function __setShowErrorMessageResult(result: string | undefined): void {
  mockShowErrorMessageResult = result;
}

export function __setShowWarningMessageResult(result: string | undefined): void {
  mockShowWarningMessageResult = result;
}

export function __setShowInformationMessageResult(result: string | undefined): void {
  mockShowInformationMessageResult = result;
}

export function __setShowInputBoxResult(result: string | undefined): void {
  mockShowInputBoxResult = result;
}

export function __setClipboardWriteTextImpl(
  impl: (text: string) => Promise<void>
): void {
  clipboardWriteTextImpl = impl;
}

export function __resetMessageMocks(): void {
  mockShowErrorMessageResult = undefined;
  mockShowWarningMessageResult = undefined;
  mockShowInformationMessageResult = undefined;
  mockShowInputBoxResult = undefined;
  clipboardWriteTextImpl = async () => {};
  __infoMessageCalls.length = 0;
  __warningMessageCalls.length = 0;
  __errorMessageCalls.length = 0;
  __inputBoxCalls.length = 0;
}

export const env = {
  appName: "Cursor",
  language: "en",
  clipboard: {
    writeText: async (text: string) => clipboardWriteTextImpl(text),
  },
};

export function __setAppName(name: string): void {
  env.appName = name;
}

export enum ViewColumn {
  Active = -1,
  Beside = -2,
  One = 1,
}

export const window = {
  createOutputChannel: (_name: string) => ({
    appendLine: (_msg: string) => {},
    show: () => {},
    dispose: () => {},
  }),
  showInformationMessage: async (msg: string, ..._items: string[]) => {
    __infoMessageCalls.push(msg);
    return mockShowInformationMessageResult;
  },
  showWarningMessage: async (msg: string, ..._items: unknown[]) => {
    __warningMessageCalls.push(msg);
    return mockShowWarningMessageResult;
  },
  showErrorMessage: async (msg: string, ..._items: unknown[]) => {
    __errorMessageCalls.push(msg);
    return mockShowErrorMessageResult;
  },
  showInputBox: async (options?: Record<string, unknown>) => {
    __inputBoxCalls.push(options ?? {});
    return mockShowInputBoxResult;
  },
  showTextDocument: async () => ({}),
  createTerminal: () => ({
    show: () => {},
    sendText: () => {},
    dispose: () => {},
  }),
  showQuickPick: async <T>(items: T[]) => items[0],
  showSaveDialog: async () => undefined,
  withProgress: async <T>(
    _options: unknown,
    task: (progress: { report: (_value: unknown) => void }) => PromiseLike<T> | T
  ) => task({ report: () => {} }),
  createWebviewPanel: (
    _viewType: string,
    _title: string,
    _showOptions: unknown,
    _options?: unknown
  ) => ({
    webview: {
      html: "",
      cspSource: "https://mock",
      asWebviewUri: (uri: { fsPath: string }) => uri,
      onDidReceiveMessage: () => ({ dispose: () => {} }),
      postMessage: async () => true,
    },
    reveal: () => {},
    dispose: () => {},
    onDidDispose: () => ({ dispose: () => {} }),
  }),
  tabGroups: {
    activeTabGroup: {
      get activeTab() {
        return mockActiveTabInput === undefined
          ? undefined
          : { input: mockActiveTabInput };
      },
    },
  },
};

let registeredCommands = new Set<string>();
let executeCommandImpl: (
  command: string,
  ...args: unknown[]
) => Promise<unknown> = async () => undefined;

export function __resetVscodeCommandsMock(): void {
  registeredCommands = new Set();
  executeCommandImpl = async () => undefined;
  mockWorkspaceFolders = [];
  __resetMessageMocks();
}

export function __setRegisteredCommands(commandIds: string[]): void {
  registeredCommands = new Set(commandIds);
}

export function __setExecuteCommandImpl(
  impl: (command: string, ...args: unknown[]) => Promise<unknown>
): void {
  executeCommandImpl = impl;
}

export const commands = {
  executeCommand: async (command: string, ...args: unknown[]) =>
    executeCommandImpl(command, ...args),
  getCommands: async (_filter?: boolean) => Array.from(registeredCommands),
  registerCommand: (_command: string, _callback: (...args: unknown[]) => unknown) => ({
    dispose: () => {},
  }),
};

export const extensions = {
  all: [] as Array<{
    id: string;
    packageJSON?: {
      version?: string;
      isBuiltin?: boolean;
      isUserBuiltin?: boolean;
    };
  }>,
};

export function __setExtensionsAll(
  items: Array<{
    id: string;
    packageJSON?: {
      version?: string;
      isBuiltin?: boolean;
      isUserBuiltin?: boolean;
    };
  }>
): void {
  extensions.all = items;
}

export function __resetExtensionsAll(): void {
  extensions.all = [];
}

export enum ExtensionKind {
  UI = 1,
  Workspace = 2,
}

export const Uri = {
  file: (p: string) => ({ fsPath: p, scheme: "file", path: p }),
  parse: (value: string) => ({ fsPath: value, scheme: "file", path: value }),
  from: (parts: { scheme: string; path: string; query?: string }) => ({
    fsPath: parts.path,
    scheme: parts.scheme,
    path: parts.path,
    query: parts.query ?? "",
  }),
  joinPath: (base: { fsPath: string }, ...segments: string[]) => {
    const fsPath = [base.fsPath, ...segments].join("/");
    return { fsPath, scheme: "file", path: fsPath };
  },
};

