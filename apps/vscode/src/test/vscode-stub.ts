export interface Disposable {
  dispose(): void;
}

export interface InputBoxOptionsLike {
  title?: string;
  prompt?: string;
  value?: string;
  password?: boolean;
  placeHolder?: string;
  ignoreFocusOut?: boolean;
  validateInput?: (value: string) => string | undefined;
}

export interface WebviewMessage {
  type?: string;
  decision?: string;
}

export interface MockWebviewPanel {
  viewType: string;
  title: string;
  webview: {
    html: string;
    onDidReceiveMessage(
      handler: (message: WebviewMessage) => Promise<void> | void,
    ): Disposable;
    postMessage(message: unknown): Promise<boolean>;
  };
  handler?: (message: WebviewMessage) => Promise<void> | void;
  onDispose?: () => void;
  reveal(): void;
  onDidDispose(listener: () => void): Disposable;
  dispose(): void;
}

export interface MockStatusBarItem {
  text: string;
  tooltip: string;
  command: string;
  show(): void;
  dispose(): void;
}

export interface MockTreeProvider {
  getChildren(element?: unknown): unknown[];
}

function disposable(): Disposable {
  return { dispose() {} };
}

export const mockState = {
  disposables: [] as Disposable[],
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  treeProviders: new Map<string, MockTreeProvider>(),
  panels: [] as MockWebviewPanel[],
  outputLines: [] as string[],
  infos: [] as string[],
  errors: [] as string[],
  configValues: {
    apiUrl: 'http://localhost:8787',
    projectId: '',
    decidedBy: '',
    refreshIntervalMs: 60000,
  } as Record<string, unknown>,
  secrets: new Map<string, string>(),
  onInputBox: (_options: InputBoxOptionsLike): string | undefined => {
    throw new Error('unexpected showInputBox call');
  },
  onQuickPick: undefined as ((items: unknown[]) => unknown) | undefined,
  statusBar: {
    text: '',
    tooltip: '',
    command: '',
    show() {},
    dispose() {},
  } as MockStatusBarItem,
};

export function resetVscodeMock(): void {
  mockState.disposables.length = 0;
  mockState.commands.clear();
  mockState.treeProviders.clear();
  mockState.panels.length = 0;
  mockState.outputLines.length = 0;
  mockState.infos.length = 0;
  mockState.errors.length = 0;
  mockState.configValues = {
    apiUrl: 'http://localhost:8787',
    projectId: '',
    decidedBy: '',
    refreshIntervalMs: 60000,
  };
  mockState.secrets.clear();
  mockState.onInputBox = () => {
    throw new Error('unexpected showInputBox call');
  };
  mockState.onQuickPick = undefined;
  mockState.statusBar = {
    text: '',
    tooltip: '',
    command: '',
    show() {},
    dispose() {},
  };
}

export function createMockExtensionContext() {
  return {
    subscriptions: [] as Disposable[],
    secrets: {
      get: async (key: string) => mockState.secrets.get(key),
      store: async (key: string, value: string) => {
        mockState.secrets.set(key, value);
      },
      delete: async (key: string) => {
        mockState.secrets.delete(key);
      },
    },
  };
}

export async function runCommand(
  name: string,
  ...args: unknown[]
): Promise<unknown> {
  const handler = mockState.commands.get(name);
  if (!handler) throw new Error(`command not registered: ${name}`);
  return await handler(...args);
}

export class EventEmitter<T = unknown> {
  private readonly listeners = new Set<(value: T) => void>();
  readonly event = (listener: (value: T) => void): Disposable => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value?: T): void {
    for (const listener of this.listeners) listener(value as T);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export class TreeItem {
  id?: string;
  description?: string;
  tooltip?: unknown;
  iconPath?: unknown;
  command?: unknown;
  contextValue?: string;

  constructor(
    public label: unknown,
    public collapsibleState: unknown,
  ) {}
}

export class ThemeIcon {
  constructor(public id: string) {}
}

export const TreeItemCollapsibleState = { None: 0 };
export const StatusBarAlignment = { Left: 1 };
export const ViewColumn = { One: 1 };
export const ConfigurationTarget = { Workspace: 2, Global: 1 };

export const commands = {
  registerCommand(
    name: string,
    handler: (...args: unknown[]) => unknown,
  ): Disposable {
    mockState.commands.set(name, handler);
    return disposable();
  },
  async executeCommand(name: string, ...args: unknown[]): Promise<unknown> {
    return await runCommand(name, ...args);
  },
};

export const workspace = {
  workspaceFolders: [] as unknown[],
  getConfiguration(_section?: string) {
    return {
      get<T>(key: string): T | undefined {
        return mockState.configValues[key] as T | undefined;
      },
      async update(key: string, value: unknown): Promise<void> {
        mockState.configValues[key] = value;
      },
    };
  },
  onDidChangeConfiguration(_listener: unknown): Disposable {
    return disposable();
  },
};

export const window = {
  createOutputChannel(_name: string) {
    return {
      clear() {
        mockState.outputLines.length = 0;
      },
      appendLine(line: string) {
        mockState.outputLines.push(line);
      },
      show() {},
      dispose() {},
    };
  },
  createStatusBarItem() {
    return mockState.statusBar;
  },
  registerTreeDataProvider(id: string, provider: MockTreeProvider) {
    mockState.treeProviders.set(id, provider);
    return disposable();
  },
  createWebviewPanel(viewType: string, title: string): MockWebviewPanel {
    const panel: MockWebviewPanel = {
      viewType,
      title,
      webview: {
        html: '',
        onDidReceiveMessage(handler) {
          panel.handler = handler;
          return disposable();
        },
        async postMessage() {
          return true;
        },
      },
      reveal() {},
      onDidDispose(listener: () => void) {
        panel.onDispose = listener;
        return disposable();
      },
      dispose() {
        panel.onDispose?.();
      },
    };
    mockState.panels.push(panel);
    return panel;
  },
  async showInputBox(options: InputBoxOptionsLike = {}) {
    return mockState.onInputBox(options);
  },
  async showQuickPick(items: unknown[]) {
    return mockState.onQuickPick ? mockState.onQuickPick(items) : items[0];
  },
  async showInformationMessage(message: string) {
    mockState.infos.push(message);
    return undefined;
  },
  async showErrorMessage(message: string) {
    mockState.errors.push(message);
    return undefined;
  },
};

export const extensions = {
  getExtension(_id: string) {
    return undefined;
  },
};
