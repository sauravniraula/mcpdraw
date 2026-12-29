import type { CloudUser, CloudWorkspace, LiveRoom, Role, SyncStatus } from './cloud'

/** The product name. Everything the interface says about the app uses it. */
export const APP_NAME = 'Whitepaper'

export type DocKind = 'markdown' | 'html' | 'canvas'
export type ExportFormat = 'pdf' | 'png' | 'svg' | 'html'

export interface OpenedFile {
  path: string
  name: string
  kind: DocKind
  content: string
  /** Fingerprint of the file on disk, sent back with `save` so nobody else's change is overwritten unasked. */
  version?: string
}

export interface RenderRequest {
  html: string
  /** CSS pixel size of the page. Height is measured from the content when omitted. */
  width: number
  height?: number
  /** `paged` prints on A4; otherwise the PDF is a single page of width x height. */
  paged?: boolean
  scale?: number
  transparent?: boolean
  /** File whose folder relative assets resolve against. */
  basePath?: string | null
  /** The workspace of the document, when it has no file that says so. */
  space?: string
}

export type MenuCommand =
  | 'new-canvas' | 'new-markdown' | 'new-html' | 'open' | 'save' | 'save-as' | 'auto-save' | 'close-tab'
  | 'export-pdf' | 'export-png' | 'export-svg' | 'export-html' | 'undo' | 'redo'
  | 'theme-system' | 'theme-light' | 'theme-dark'
  | 'toggle-sidebar' | 'toggle-layers' | 'toggle-properties' | 'new-workspace' | 'mcp-settings'

export interface RecentFile {
  path: string; name: string; kind: DocKind
  /** The folder as a person would write it, such as ~/Documents/Launch. */
  folder: string
  /** When it was last opened or saved, in milliseconds since 1970. */
  opened: number
}

export interface Workspace {
  path: string
  name: string
  /** Whether it is the app's own folder and not one the person chose. */
  isDefault: boolean
}
/** `moved` is where the library was, when its files moved along to the new place. */
export interface LibraryChange { moved: string | null; library: Workspace }
export interface Entry { path: string; name: string; kind: 'folder' | DocKind | 'other' }

/** A workspace of the desktop app: the library itself, a folder in it or, for a local one, anywhere else, or one in the cloud that has no folder here. */
export interface SpaceInfo {
  /** `mine` for the library itself, which is always there and first. Stays when a local one becomes one of the cloud, or the other way round. */
  id: string
  name: string
  kind: 'local' | 'cloud'
  /** Null while it has none on this computer, or while the library can't be found. */
  folder: string | null
  /** Its id in the cloud. */
  cloud: string | null
  role: Role | null
  /** In the cloud and not on this computer. */
  away: boolean
  /** Kept here for an account that is not signed in, so it is not synced. */
  out: boolean
  /** The folder was moved away or deleted, or its disk is not connected. */
  gone: boolean
  /** Where the folder of a local one is, or was last. Null for the library. */
  place: string | null
  /** The person chose that folder, outside the library. */
  outside: boolean
  state: 'busy' | 'offline' | 'look' | 'error' | null
  /** Files that were changed in two places. */
  copies: number
  /** The first download or upload. */
  moving: { what: 'down' | 'up'; done: number; of: number } | null
}
/** What an upload would take. `large` and `documents` are over the limits of the cloud, 95 MB and 25 MB, and stay here. */
export interface SpaceSize { files: number; bytes: number; large: number; documents: number }

export interface McpTool { name: string; description: string; inputSchema: object; readOnly?: boolean }
export interface McpCall { id: number; name: string; args: Record<string, unknown> }
export interface McpStatus {
  enabled: boolean
  alwaysOn: boolean
  url: string
  /** Why the server is not running although it is enabled. */
  error?: string
  clients: { id: string; name: string; lastUsed: number | null }[]
}
export interface McpApprovalRequest {
  id: number
  client: string
  redirect: string
  /** The site that vouches for the client; null when it only described itself. */
  site: string | null
  /** When the request stops being valid, in milliseconds since 1970. */
  expires: number
}

export interface AddedFont {
  family: string
  source: 'file' | 'google'
  /** One file for each weight and slant. A variable font covers a range of weights. */
  faces: { file: string; from: number; to: number; italic: boolean }[]
  /** On the web, the workspace that has it. */
  space?: string
}
export interface GoogleFont { family: string; category: string }

/** `space` is the id of a workspace. Only the web has several at once, and there it says for which one something is done; left out, it is the chosen one. */
export interface Api {
  openDialog(): Promise<OpenedFile[]>
  /** Reads a file the user dropped on the window. */
  openDropped(file: File): Promise<OpenedFile | null>
  /**
   * A document without a path goes into `folder`, or else the library, unless `choose` asks for a place.
   * `version` is what the document was opened from, `taken` the files open in other tabs, which may not be saved over.
   * `quiet` never shows a dialog: it fails where a person would have to decide, such as when another program changed the file.
   */
  save(args: { path: string | null; name: string; kind: DocKind; content: string; version?: string; taken?: string[]; folder?: string; choose: boolean; quiet?: boolean; space?: string }): Promise<{ path: string; name: string; version?: string } | null>
  /** Registers HTML for an isolated preview and returns its URL. */
  setPreview(id: string, html: string, basePath: string | null, space?: string): Promise<string>
  dropPreview(id: string): void
  /** Converts the app's own SVG without a browser. */
  svgToPng(svg: string, scale?: number, space?: string): Promise<Uint8Array>
  svgToPdf(svg: string, space?: string): Promise<Uint8Array>
  /** A4 pages from one tall SVG. `breaks` are the y offsets where a page may end; each page takes as much as fits. */
  svgToPdfPages(svg: string, breaks: number[], space?: string): Promise<Uint8Array>
  /** Renders arbitrary HTML in a hidden, isolated web view. */
  renderPng(req: RenderRequest): Promise<Uint8Array>
  renderPdf(req: RenderRequest): Promise<Uint8Array>
  openExternal(url: string): void
  /** Matches the window frame, native dialogs and the View menu to the interface. */
  setTheme(theme: 'system' | 'light' | 'dark'): void
  /** Shows in the File menu whether auto save is on. */
  setAutoSave(on: boolean): void
  saveExport(args: { name: string; format: ExportFormat; data: Uint8Array | string }): Promise<string | null>
  confirmClose(name: string): Promise<'save' | 'discard' | 'cancel'>
  setDirty(dirty: boolean): void
  finishClose(proceed: boolean): void
  /** Closes the window as its red button does. */
  closeWindow(): void
  ready(): Promise<OpenedFile[]>
  onCommand(cb: (cmd: MenuCommand) => void): () => void
  onOpenFile(cb: (file: OpenedFile) => void): () => void
  onCloseRequest(cb: () => void): () => void
  /** Installed families by name, and the fonts added to the app. */
  fontList(): Promise<{ system: string[]; added: AddedFont[] }>
  /** The bytes of a face of an added font. */
  fontFile(file: string): Promise<Uint8Array>
  /** Asks for font files and returns the families that were added. */
  fontImport(space?: string): Promise<string[]>
  fontRemove(family: string, space?: string): Promise<void>
  /** Families of Google Fonts, most used first. */
  fontCatalog(): Promise<GoogleFont[]>
  /** Downloads a family from Google Fonts and returns its exact name. */
  fontGoogle(family: string, space?: string): Promise<string>
  /** Newest first, without files that no longer exist. */
  recentFiles(): Promise<RecentFile[]>
  /** Puts an open document at the top and returns the new list. */
  noteRecent(path: string): Promise<RecentFile[]>
  /** Opens a file of that list. Null when it could not be read, which the user has been told. */
  openRecent(path: string): Promise<OpenedFile | null>
  /** Shows the main window and brings it to the front. */
  showWindow(): Promise<void>

  /** Opens the one folder documents are kept in. The calls below only work inside it. */
  library(): Promise<Workspace>
  /** Asks for another folder, or goes back to the app's own, and asks whether to move the files. Null when cancelled. */
  libraryChange(toDefault: boolean): Promise<LibraryChange | null>
  /** Direct children only, in no particular order. */
  listDir(path: string): Promise<Entry[]>
  createEntry(parent: string, name: string, folder: boolean): Promise<Entry>
  /** Makes a document with content. A name that is taken gets a number. */
  createDocument(parent: string, name: string, kind: DocKind, content: string): Promise<Entry>
  renameEntry(path: string, name: string): Promise<Entry>
  moveEntry(path: string, newParent: string): Promise<Entry>
  /** Moves to the system trash without asking. */
  trashEntry(path: string): Promise<void>
  confirmTrash(name: string, unsaved: boolean): Promise<boolean>
  openPath(path: string): Promise<OpenedFile>
  revealEntry(path: string): Promise<void>
  /** Replays a file of the folder as an ordinary drop at a point in the window. */
  dropEntry(path: string, x: number, y: number): Promise<void>
  /** Folders whose contents changed, among those listed so far. */
  onWorkspaceChange(cb: (dirs: string[]) => void): () => void

  /** Tells the MCP server which tools the page offers. Subscribe with `onMcpCall` first. */
  mcpRegister(tools: McpTool[]): Promise<void>
  onMcpCall(cb: (call: McpCall) => void): () => void
  /** Answers a call. The result is JSON, or `{ image }` with a base64 PNG. */
  mcpReply(reply: { id: number; result?: unknown; error?: string }): Promise<void>
  mcpStatus(): Promise<McpStatus>
  mcpSetEnabled(on: boolean): Promise<McpStatus>
  mcpSetAlwaysOn(on: boolean): Promise<McpStatus>
  mcpSetPort(port: number): Promise<McpStatus>
  mcpDisconnect(id: string): Promise<McpStatus>
  onMcpStatus(cb: (status: McpStatus) => void): () => void
  /** Also reports requests that arrived before the page was ready, so the same one can come twice. */
  onMcpApproval(cb: (request: McpApprovalRequest) => void): () => void
  /** Rejects when the request has expired. */
  mcpApprovalReply(reply: { id: number; allow: boolean }): Promise<void>
  /** These take any full path and work only while an MCP call is running. On the web they take paths of the workspace. */
  mcpOpenPath(path: string): Promise<OpenedFile>
  /** Changes the folder of the library without asking. Null is the app's own folder. */
  mcpSetLibrary(path: string | null, moveFiles: boolean): Promise<LibraryChange>
  /** Adds a font file. */
  mcpAddFont(path: string): Promise<string[]>
  /** Images only. */
  mcpReadFile(path: string): Promise<Uint8Array>
  mcpWritePath(path: string, data: Uint8Array | string, overwrite: boolean): Promise<{ path: string; name: string; version?: string }>
  /** Moves the folder of a workspace to the trash without asking. Only while an MCP call is running, and not on the web. */
  mcpRemoveWorkspace(id: string): Promise<void>

  /** Absent in the desktop app. */
  web?: {
    user: CloudUser
    /** A workspace of the person, and what its paths start with. Null for one they are not in. */
    at(space: string): { workspace: CloudWorkspace; root: string } | null
    /** How to join the room of a document. Null when it has none, such as a file that is no longer there. */
    live(path: string): Promise<LiveRoom | null>
  }
  /** Sync with the cloud. Absent on the web, where everything already is there. */
  sync?: {
    status(): Promise<SyncStatus>
    /** Opens the browser. `onStatus` tells how it goes on. */
    signIn(): Promise<SyncStatus>
    cancelSignIn(): Promise<SyncStatus>
    /** Files stay on this computer. */
    signOut(): Promise<SyncStatus>
    /** Keeps a workspace in a new folder of the library, or stops doing so, and its folder becomes a local workspace. */
    setWorkspace(id: string, on: boolean): Promise<SyncStatus>
    now(): Promise<SyncStatus>
    onStatus(cb: (status: SyncStatus) => void): () => void
  }
  /** The workspaces on this computer. Absent on the web, where the account has them. Those of the cloud need `sync`. */
  spaces?: {
    list(): Promise<SpaceInfo[]>
    onList(cb: (list: SpaceInfo[]) => void): () => void
    /** Makes a local one and returns its id. Without a name it is “New workspace”, or that with a number. */
    create(name?: string): Promise<string>
    /** Of the cloud, only an owner can, and it is renamed for everyone. */
    rename(id: string, name: string): Promise<void>
    /**
     * Asks for another folder for a local one, unless it goes back to one in the library, and whether its files go along.
     * Null when nothing changed. `moved` is whether what was in the old folder is in the new one.
     */
    changeFolder(id: string, toDefault: boolean): Promise<{ moved: boolean } | null>
    measure(id: string): Promise<SpaceSize>
    /** Makes a local one a workspace of the cloud and uploads it. The files of the library itself move into a folder of their own, which `moved` tells. */
    makeCloud(id: string): Promise<{ id: string; moved: { from: string; to: string }[] }>
    createCloud(name: string): Promise<string>
    /** Takes the id in the cloud and returns the one it has with a folder. */
    download(id: string): Promise<string>
    /** How many changes have not reached the cloud. */
    unsent(id: string): Promise<number>
    /** Stops syncing. The folder becomes a local workspace. */
    keepLocal(id: string): Promise<void>
    /** Asks, and moves the folder to the trash. One of the cloud stays there. False when cancelled. */
    remove(id: string, unsaved: boolean): Promise<boolean>
    /** Opens one of the cloud in the browser. Takes the id it has there. */
    browse(id: string): Promise<void>
  }
}

export function kindFromName(name: string): DocKind | null {
  const ext = name.toLowerCase().split('.').pop()
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (ext === 'board') return 'canvas'
  return null
}
