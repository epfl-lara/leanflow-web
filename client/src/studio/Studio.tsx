import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react'
import {
  api,
  ApiError,
  bindSessionUser,
  errorText,
  post,
  pretty,
  SESSION_EXPIRED_EVENT,
  SESSION_RESTORED_EVENT,
  type Account,
  type FileEntry,
  type MoveEntryResult,
  type GitInfo,
  type Project,
  type Preset,
  type PaperLink,
  type Session,
  type ModelAccess,
  type TrashItem,
  type TrashDeleteResult,
} from './api'
import {
  AssistantPanel,
  type ChatDraftRequest,
  type SetupHelpRequest,
} from './AssistantPanel'
import { TerminalPanel } from './TerminalPanel'
import { TerminalRecoveries } from './TerminalRecoveries'
import { Dialog } from './Dialog'
import { DraftDownloads } from './DraftDownloads'
import { DraftNavigationDialog } from './DraftNavigationDialog'
import { CheckControls } from './CheckControls'
import { TrashDialog } from './TrashDialog'
import { Icon } from './Icons'
import { ToolbarAction } from './ToolbarAction'
import { WorkspaceStatusBar } from './WorkspaceStatusBar'
import { recordFailure } from './failureLog'
import { LazyLeanWorkspace as LeanWorkspace } from './LazyLeanWorkspace'
import type { WorkspaceFileListing } from './leanFileRevisions'
import { FileTabs } from './FileTabs'
import { WorkspaceBuffers, type WorkspaceScope } from './workspaceBuffers'
import { useAutosave } from './useAutosave'
import { PdfFileViewer } from './PdfFileViewer'
import { PaperPdfDialog, type PaperPdf } from './PaperPdfDialog'
import { PaperLinksPanel } from './PaperLinksPanel'
import { usePaperLinks } from './usePaperLinks'
import { ImageFileViewer } from './ImageFileViewer'
import { HtmlFileViewer } from './HtmlFileViewer'
import { MarkdownFilePreview } from './MarkdownFilePreview'
import { TexPanel } from './TexPanel'
import { texLanguage } from './texBuilds'
import { isMarkdownPath } from './fileReading'
import { PROJECT_CONFIGURATION_FILES } from '../../../shared/project-configuration.mjs'
import { PAPER_LINKS_FILE } from '../../../shared/paper-links.mjs'
import { isTexFile } from '../../../shared/tex.mjs'
import {
  isPdfFile,
  isImageFile,
  isSvgFile,
  isHtmlFile,
  isBinaryAssetFile,
} from '../../../shared/file-previews.mjs'
import { ProofOutline } from './ProofOutline'
import { ProjectModal } from './ProjectModal'
import { ProjectFileRecovery } from './ProjectFileRecovery'
import { LegacyRecoveryNotice } from './LegacyRecoveryNotice'
import { StorageStatus } from './StorageStatus'
import { ImportedProjectSetup } from './ImportedProjectSetup'
import { RepositoryCredentialsDialog } from './RepositoryCredentialsDialog'
import type { RepositoryCredentials } from './RepositoryCredentialsFields'
import { ProjectSetupDetails, ProjectSetupPanel } from './ProjectSetupDetails'
import { UploadModal, type UploadFile } from './UploadFiles'
import { SingleFileActions } from './SingleFileActions'
import { WorkspaceList } from './WorkspaceList'
import { RenameWorkspaceDialog } from './RenameWorkspaceDialog'
import { ProjectSharingDialog } from './ProjectSharingDialog'
import { ProjectParticipantsDialog } from './ProjectParticipantsDialog'
import { useProjectCollaboration } from './useProjectCollaboration'
import { usePlaygroundPreparation } from './usePlaygroundPreparation'
import { playgroundDownloadName } from './playgroundNames'
import { downloadProject, downloadWorkspaceFile } from './downloads'
import { saveAs } from 'file-saver'
import { SearchPanel } from './SearchPanel'
import { BooksPanel } from './BooksPanel'
import { LibrarySourceDialog, type SourceRequest } from './LibrarySourceDialog'
import { SettingsModal } from './SettingsModal'
import { Brand } from './Brand'
import { AccountSetup } from './AccountSetup'
import { setRunEventTransport } from './runEventTransport'
import { FileBrowser } from './FileBrowser'
import { CreateEntryDialog, type EntryKind } from './CreateEntryDialog'
import { DetachedDraftNotice } from './DetachedDraftNotice'
import {
  reconcileMissingBuffers,
  refreshChangedBuffers,
} from './workspaceFiles'
import { MoveEntryDialog } from './MoveEntryDialog'
import {
  moveRequestCurrent,
  PLAYGROUND_MOVE_REASON,
  type MoveRequest,
} from './moveEntryPaths'
import {
  FILES_MOVED_EVENT,
  parentFolders,
  remapMovedPath,
  type FilesMovedDetail,
  type PathMove,
} from './projectPaths'
import { moveStoredDrafts } from './chatDrafts'
import { GitModal } from './GitModal'
import { GitConnectionsDialog } from './GitConnectionsDialog'
import { ResizeHandle } from './ResizeHandle'
import { SessionRecovery } from './SessionRecovery'
import { LoginScreen } from './LoginScreen'
import { useSessionActivity } from './useSessionActivity'
import type {
  EditorProofState,
  ProofEditorRequest,
  ProofFocusRequest,
  ProofTarget,
} from './proofTarget'
import {
  DEFAULT_LAYOUT,
  clamp,
  useElementSize,
  useMediaQuery,
  useStoredSize,
} from './layout'
import {
  readStoredValue,
  removeStoredValue,
  writeStoredValue,
} from './safeStorage'
import { useModelDiscoveryRecovery } from './useModelDiscoveryRecovery'
import './studio.css'
import './single-file.css'
import './file-reading.css'
import './chat-content.css'

interface DeleteTarget {
  chatId?: string
  projectId: string
  name: string
  path?: string
  kind: 'project' | 'file' | 'folder' | 'chat'
}

interface Job {
  checkMethod?: 'lake-check' | 'lake-build' | 'lean-file'
  checkScope?: 'file' | 'project'
  file?: string
  id: string
  projectId: string
  createdAt: string
  status: string
  log?: string
  result?: {
    checkedSnapshot?: string
    hasWarnings?: boolean
    sourceChanged?: boolean
    timedOut?: boolean
    truncated?: boolean
    [key: string]: unknown
  }
  error?: string
  [key: string]: unknown
}
const terminalJob = (job: Job) =>
  ['completed', 'failed', 'cancelled', 'interrupted', 'error'].includes(
    job.status,
  )

function checkOutcome(job: Job) {
  if (job.status === 'failed' || job.status === 'error')
    return { label: 'Failed', tone: 'danger', icon: 'close' } as const
  if (job.status !== 'completed')
    return { label: job.status, tone: '', icon: null } as const
  if (job.result?.hasWarnings === true)
    return {
      label:
        job.checkMethod === 'lake-check' && job.checkScope !== 'file'
          ? 'Verified with warnings'
          : 'Compiled with warnings',
      tone: 'warning',
      icon: 'warning',
    } as const
  if (
    job.checkScope === 'file' &&
    job.result?.hasWarnings === false &&
    !job.result.truncated
  )
    return { label: 'Passed', tone: 'success', icon: 'check' } as const
  return {
    label: 'Completed',
    tone: job.checkScope === 'file' ? '' : 'success',
    icon: null,
  } as const
}

const INVITATION_STORAGE_KEY = 'lemex-project-invitation'
const emptyFiles: FileEntry[] = []

// Removes one invitation from the address fragment. Other fragment parameters
// and a different invitation stay exactly as they were.
function clearInvitationFromAddress(token: string) {
  const fragment = window.location.hash.slice(1)
  const kept = fragment
    .split('&')
    .filter((part) => new URLSearchParams(part).get('share') !== token)
    .join('&')
  if (kept === fragment) return
  const url = new URL(window.location.href)
  url.hash = kept ? `#${kept}` : ''
  window.history.replaceState(null, '', url)
}

function pendingProjectInvitation() {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('share')
  if (!token) return readStoredValue('session', INVITATION_STORAGE_KEY)
  // Until this tab's storage holds the token, the address is the only copy a
  // reload before sign-in can recover, so it stays there when saving fails.
  if (
    writeStoredValue('session', INVITATION_STORAGE_KEY, token) &&
    readStoredValue('session', INVITATION_STORAGE_KEY) === token
  ) {
    clearInvitationFromAddress(token)
  } else {
    // The newer link still replaces any invitation saved before it.
    removeStoredValue('session', INVITATION_STORAGE_KEY)
  }
  return token
}

// Forgets an invitation that was joined or dismissed, and only that one: a
// newer link may already be waiting in the address or in storage.
function forgetProjectInvitation(token: string) {
  if (readStoredValue('session', INVITATION_STORAGE_KEY) === token)
    removeStoredValue('session', INVITATION_STORAGE_KEY)
  clearInvitationFromAddress(token)
}

export function Studio() {
  const [studioElement, setStudioElement] = useState<HTMLDivElement | null>(
    null,
  )
  const [navigationElement, setNavigationElement] =
    useState<HTMLDivElement | null>(null)
  const [sourceSectionsElement, setSourceSectionsElement] =
    useState<HTMLDivElement | null>(null)
  const [headerElement, setHeaderElement] = useState<HTMLElement | null>(null)
  const studioSize = useElementSize(studioElement)
  const navigationSize = useElementSize(navigationElement)
  const sourceSectionsSize = useElementSize(sourceSectionsElement)
  const headerSize = useElementSize(headerElement)
  const mobileLayout = useMediaQuery('(max-width: 720px)')
  const overlayTools = useMediaQuery('(max-width: 1000px)')
  const [sidebarSize, setSidebarSize] = useStoredSize(
    'lemex-layout-sidebar',
    DEFAULT_LAYOUT.sidebar,
    180,
    480,
  )
  const [assistantSize, setAssistantSize] = useStoredSize(
    'lemex-layout-assistant',
    DEFAULT_LAYOUT.assistant,
    280,
    Number.POSITIVE_INFINITY,
  )
  const [goalsSize, setGoalsSize] = useStoredSize(
    'lemex-layout-goals',
    DEFAULT_LAYOUT.goals,
    20,
    65,
  )
  const [filesSize, setFilesSize] = useStoredSize(
    'lemex-layout-files',
    DEFAULT_LAYOUT.files,
    20,
    85,
  )
  const [fileTreeSize, setFileTreeSize] = useStoredSize(
    'lemex-layout-file-tree',
    45,
    20,
    80,
  )
  const [session, setSession] = useState<Session | null>(null)
  useModelDiscoveryRecovery(session, setSession)
  const [authRequired, setAuthRequired] = useState(false)
  const { pause: pauseSessionActivity, resume: resumeSessionActivity } =
    useSessionActivity(session?.user.id, authRequired)
  const [loggingOut, setLoggingOut] = useState(false)
  const logoutPending = useRef(false)
  const [startupError, setStartupError] = useState('')
  const [sessionRefreshing, setSessionRefreshing] = useState(false)
  const sessionRequest = useRef(0)
  const profileRevision = useRef(0)
  const [invitationToken, setInvitationToken] = useState(
    pendingProjectInvitation,
  )
  useEffect(() => {
    const changed = () => {
      const token = pendingProjectInvitation()
      if (token) setInvitationToken(token)
    }
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [])
  const [invitationIssue, setInvitationIssue] = useState('')
  const [invitationAttempt, setInvitationAttempt] = useState(0)
  const [projects, setProjects] = useState<Project[]>([])
  const [projectListLoading, setProjectListLoading] = useState(true)
  const [projectListError, setProjectListError] = useState('')
  const [projectListAttempt, setProjectListAttempt] = useState(0)
  const [projectId, setSelectedProjectId] = useState<string | null>(null)
  const [fileListing, setFileListing] = useState<WorkspaceFileListing | null>(
    null,
  )
  const files = fileListing?.files ?? emptyFiles
  const [folders, setFolders] = useState<string[]>([])
  const [foldersAvailable, setFoldersAvailable] = useState<boolean | null>(null)
  const [createdFolder, setCreatedFolder] = useState<string | null>(null)
  const [bufferStore] = useState(() => new WorkspaceBuffers())
  const {
    scope,
    file,
    buffers,
    openPaths,
    previewPath,
    recentPreviewPaths,
    discardVersion,
    saveVersion,
    savedPaths,
    removeVersion,
    removedPaths,
  } = useSyncExternalStore(bufferStore.subscribe, bufferStore.getSnapshot)
  const setFile = bufferStore.setFile
  const retainedPaths = useMemo(
    () => [...openPaths, ...recentPreviewPaths],
    [openPaths, recentPreviewPaths],
  )
  const [markdownPreview, setMarkdownPreview] = useState(false)
  const [markupPreview, setMarkupPreview] = useState(true)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [texWorkspaceElement, setTexWorkspaceElement] =
    useState<HTMLDivElement | null>(null)
  const texWorkspaceSize = useElementSize(texWorkspaceElement)
  const texNarrowViewport = useMediaQuery('(max-width: 900px)')
  const texStacked = texNarrowViewport || texWorkspaceSize.width < 650
  const [texSourceSize, setTexSourceSize] = useStoredSize(
    'lemex-layout-tex-source',
    50,
    20,
    80,
  )
  const [proofFocus, setProofFocus] = useState<ProofFocusRequest | null>(null)
  const [editorProof, setEditorProof] = useState<EditorProofState | null>(null)
  const [focusEditorRequest, setFocusEditorRequest] =
    useState<ProofEditorRequest | null>(null)
  const [revealProof, setRevealProof] = useState<{
    id: number
    target: Pick<ProofTarget, 'path' | 'startLine' | 'endLine' | 'name'>
  } | null>(null)
  const [revealPosition, setRevealPosition] = useState<{
    id: number
    path: string
    line: number
    column: number
  } | null>(null)
  const setupEditor = useRef<HTMLTextAreaElement>(null)
  const [paperLinksOpen, setPaperLinksOpen] = useState(false)
  const [paperPdf, setPaperPdf] = useState<
    (PaperPdf & { scope: WorkspaceScope; userId: string }) | null
  >(null)
  const [paperPage, setPaperPage] = useState<{
    id: number
    path: string
    page: number
  } | null>(null)
  const proofRequestId = useRef(0)
  const [git, setGit] = useState<GitInfo | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reloadBusy, setReloadBusy] = useState(false)
  const [reloadTarget, setReloadTarget] = useState<string | null>(null)
  const [agentPendingFile, setAgentPendingFile] = useState<string | null>(null)
  const [recoveryTarget, setRecoveryTarget] = useState<{
    path: string
    scope: WorkspaceScope
    userId: string
  } | null>(null)
  const [projectModal, setProjectModal] = useState<{ preset?: string } | null>(
    null,
  )
  const [uploadProjectId, setUploadProjectId] = useState<string | null>(null)
  const [repositoryAccessId, setRepositoryAccessId] = useState<string | null>(
    null,
  )
  const [renameTarget, setRenameTarget] = useState<Project | null>(null)
  const [sharingTarget, setSharingTarget] = useState<Project | null>(null)
  const [creatingSingleFile, setCreatingSingleFile] = useState(false)
  const [creatingPlaygroundSource, setCreatingPlaygroundSource] = useState<
    'blank' | 'upload'
  >('blank')
  const [convertingSingleFile, setConvertingSingleFile] = useState(false)
  const [stoppingSetup, setStoppingSetup] = useState(false)
  const [setupDetails, setSetupDetails] = useState(false)
  const [settingsModal, setSettingsModal] = useState<
    'account' | 'provider' | null
  >(null)
  const [gitConnectionsOpen, setGitConnectionsOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [lastTrash, setLastTrash] = useState<TrashItem | null>(null)
  const [trashOpen, setTrashOpen] = useState(false)
  const [trashItems, setTrashItems] = useState<TrashItem[]>([])
  const [trashError, setTrashError] = useState('')
  const [restoring, setRestoring] = useState<string | null>(null)
  const [gitOpen, setGitOpen] = useState<'changes' | 'publish' | null>(null)
  const [newEntryKind, setNewEntryKind] = useState<EntryKind | null>(null)
  // Bound to the project and account that opened it, so a menu action can never
  // be applied to a same-named path after switching projects or accounts.
  const [moveTarget, setMoveTarget] = useState<MoveRequest | null>(null)
  // Moves this tab started; its own broadcast then needs no "moved" notice.
  const ownMoves = useRef(new Set<string>())
  const [saving, setSaving] = useState(false)
  const [opening, setOpening] = useState(false)
  const [librarySource, setLibrarySource] = useState<SourceRequest | null>(null)
  const [fileFilter, setFileFilter] = useState('')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [toolsOpen, setToolsOpen] = useState(() => window.innerWidth > 1000)
  const [editorHidden, setEditorHidden] = useState(false)
  const [booksOpen, setBooksOpen] = useState(false)
  const [booksMounted, setBooksMounted] = useState(false)
  const [chatDraftRequest, setChatDraftRequest] =
    useState<ChatDraftRequest | null>(null)
  const chatDraftRequestId = useRef(0)
  const [setupHelpRequest, setSetupHelpRequest] =
    useState<SetupHelpRequest | null>(null)
  const setupHelpRequestId = useRef(0)
  const [bookPageRequest, setBookPageRequest] = useState<{
    id: number
    url: string
  } | null>(null)
  const bookPageRequestId = useRef(0)
  const closeBooks = useCallback(() => setBooksOpen(false), [])
  const [showInfoview, setShowInfoview] = useState(true)
  const [terminalActive, setTerminalActive] = useState(false)
  const [startingTerminal, setStartingTerminal] = useState(false)
  const terminalStartRequest = useRef<WorkspaceScope | null>(null)
  const [terminalRecoveryVersion, setTerminalRecoveryVersion] = useState(0)
  const [terminalProjectId, setTerminalProjectId] = useState<string | null>(
    null,
  )
  const terminalOpening = useRef<{
    projectId: string
    openingId: string
  } | null>(null)
  const [leanState, setLeanState] = useState('')
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = readStoredValue('local', 'lemex-theme')
    return saved === 'light' || saved === 'dark'
      ? saved
      : matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light'
  })
  const [pendingAction, setPendingAction] = useState<
    (() => Promise<void>) | null
  >(null)
  const [navigationError, setNavigationError] = useState('')
  const [navigationTarget, setNavigationTarget] = useState('')
  const [navigationClosePath, setNavigationClosePath] = useState<string | null>(
    null,
  )
  const workspaceInUse = useRef(false)
  const [job, setJob] = useState<Job | null>(null)
  const [jobOpen, setJobOpen] = useState(false)
  const [startingCheck, setStartingCheck] = useState(false)
  const [stoppingCheck, setStoppingCheck] = useState(false)
  workspaceInUse.current = !!(
    uploadProjectId ||
    projectModal ||
    newEntryKind ||
    recoveryTarget ||
    moveTarget ||
    pendingAction ||
    reloadTarget ||
    terminalProjectId ||
    startingTerminal ||
    gitOpen ||
    deleteTarget ||
    renameTarget ||
    sharingTarget ||
    repositoryAccessId ||
    trashOpen ||
    settingsModal ||
    gitConnectionsOpen ||
    setupDetails ||
    booksOpen ||
    opening ||
    startingCheck ||
    (job && !terminalJob(job))
  )
  const checkRequest = useRef(false)
  const fileRef = useRef(file)
  const filesRef = useRef(files)
  const projectIdRef = useRef(projectId)
  const projectsRequest = useRef(0)
  const setupLogRef = useRef<{
    owner: string
    project: Pick<
      Project,
      'id' | 'status' | 'setupStartedAt' | 'setupEventAfter' | 'log'
    >
  } | null>(null)
  const openRequest = useRef(0)
  const pendingSidebarOpen = useRef<{
    scope: WorkspaceScope
    path: string
    preview: boolean
  } | null>(null)
  const [sidebarOpeningPath, setSidebarOpeningPath] = useState<{
    scope: WorkspaceScope
    path: string
  } | null>(null)
  const pendingFileOpen = useRef<{
    request: number
    scope: WorkspaceScope
    path: string
    line?: number
    column?: number
    reload: boolean
    preview: boolean
    recheck?: (path: string) => void
  } | null>(null)
  const pendingReload = useRef<{
    scope: WorkspaceScope
    path: string
  } | null>(null)
  const filesRequest = useRef(0)
  const pendingListingChanges = useRef<Set<string> | null>(new Set())
  const dependencyListing = useRef<{
    scope: WorkspaceScope
    files: FileEntry[]
  } | null>(null)
  const navigationRequest = useRef(0)
  const generation = useRef(0)
  const savePromise = useRef<{
    scope: WorkspaceScope
    promise: Promise<void>
  } | null>(null)
  fileRef.current = file
  filesRef.current = files
  projectIdRef.current = projectId
  const project = projects.find((item) => item.id === projectId)
  const lastTrashProject = projects.find(
    (item) => item.id === lastTrash?.projectId,
  )
  const canRestoreLastTrash =
    lastTrash?.kind === 'chat' ||
    lastTrash?.kind === 'project' ||
    (!!lastTrashProject &&
      (!lastTrashProject.accessRole || lastTrashProject.accessRole === 'admin'))
  useEffect(() => {
    if (sharingTarget && !projects.some((item) => item.id === sharingTarget.id))
      setSharingTarget(null)
  }, [projects, sharingTarget])
  const projectAdmin = !project?.accessRole || project.accessRole === 'admin'
  const projectCanEdit = !!project && project.accessRole !== 'viewer'
  const projectAccessRef = useRef(project?.accessRole)
  projectAccessRef.current = project?.accessRole
  useEffect(() => {
    bufferStore.permissions(!projectCanEdit)
  }, [bufferStore, buffers, scope, projectCanEdit])
  const terminalOpen =
    !!project && projectCanEdit && terminalProjectId === project.id
  const projectKindRef = useRef(project?.kind)
  projectKindRef.current = project?.kind
  const singleFileMode = project?.kind === 'single-file'
  const checkAvailable =
    projectCanEdit &&
    project?.status === 'ready' &&
    !project.needsPreparation &&
    !!file?.path.endsWith('.lean') &&
    !file.unavailable
  const activeCheck = job && !terminalJob(job) ? job : null
  const outcome = job && checkOutcome(job)
  const earlierFileResult =
    job?.checkScope === 'file' &&
    (job.status === 'completed' || job.status === 'failed') &&
    typeof job.result?.checkedSnapshot === 'string' &&
    !!job.result.checkedSnapshot &&
    job.result.sourceChanged === true
  const gitProjectAvailable =
    projectCanEdit &&
    !singleFileMode &&
    (project.status === 'ready' ||
      project.status === 'needs-setup' ||
      (project.status === 'error' && project.needsPreparation === true))
  const singleFileView =
    singleFileMode &&
    !files.some(
      (entry) =>
        !entry.readOnly &&
        entry.path !== 'Main.lean' &&
        entry.path !== '.gitignore' &&
        !PROJECT_CONFIGURATION_FILES.includes(entry.path),
    )
  const playgroundPreparation = usePlaygroundPreparation(
    session?.templates.find((preset) => preset.id === 'mathlib'),
    session?.user.id,
  )
  const mathlibAvailable = playgroundPreparation.state === 'ready'
  const workspaceEditable =
    !project?.fileRecoveryRequired &&
    (project?.status === 'ready' ||
      (project?.status === 'error' &&
        (singleFileMode || project.needsPreparation === true)))
  const assistantProjectAvailable =
    !!project &&
    (project.status === 'ready' ||
      project.status === 'needs-setup' ||
      project.status === 'preparing' ||
      (project.status === 'error' && project.needsPreparation === true))
  const canAskSetup =
    projectCanEdit &&
    assistantProjectAvailable &&
    project.status !== 'preparing'
  const currentEditorProof =
    !file?.unavailable && editorProof?.path === file?.path ? editorProof : null
  const sidebarMaximum = Math.min(
    480,
    studioSize.width - 360 - (toolsOpen && !overlayTools ? 280 : 0),
  )
  const sidebarWidth = clamp(sidebarSize, 180, sidebarMaximum)
  const assistantMaximum = overlayTools
    ? studioSize.width - 40
    : studioSize.width - sidebarWidth - 280
  const assistantWidth = clamp(assistantSize, 280, assistantMaximum)
  const filesMinimum = Math.min(
    65,
    Math.max(20, (110 / navigationSize.height) * 100),
  )
  const filesMaximum = Math.max(
    filesMinimum,
    Math.min(85, 100 - (90 / navigationSize.height) * 100),
  )
  const filesPercent = clamp(filesSize, filesMinimum, filesMaximum)
  const fileTreeMinimum = Math.min(
    60,
    Math.max(20, (80 / sourceSectionsSize.height) * 100),
  )
  const fileTreeMaximum = Math.max(
    fileTreeMinimum,
    Math.min(80, 100 - (100 / sourceSectionsSize.height) * 100),
  )
  const fileTreePercent = clamp(fileTreeSize, fileTreeMinimum, fileTreeMaximum)
  const dirtyFiles = bufferStore.drafts()
  const saveableFiles = bufferStore.dirty()
  const detachedFiles = [...buffers.values()].filter((file) => file.unavailable)
  const readOnlyDrafts = dirtyFiles.some((file) => file.readOnly)
  const dirtyKey = dirtyFiles
    .map((file) => file.path)
    .sort()
    .join('\0')
  const dirtyPaths = useMemo(
    () => new Set(dirtyKey.split('\0').filter(Boolean)),
    [dirtyKey],
  )
  const dirty = dirtyFiles.length > 0
  const pdfPreview = file?.preview === 'pdf'
  const binaryPreview = pdfPreview || file?.preview === 'image'
  const imagePreview =
    file?.preview === 'image' || (isSvgFile(file?.path) && markupPreview)
  const showingMarkup = markupPreview || file?.preview === 'html'
  const htmlPreview = isHtmlFile(file?.path) && showingMarkup
  const texFiles = useMemo(
    () =>
      files
        .filter((entry) => !entry.readOnly && isTexFile(entry.path))
        .map((entry) => entry.path),
    [files],
  )
  const texVisible = !!texLanguage(file?.path) && texFiles.length > 0
  const hasTexSources = useMemo(
    () => files.some(({ path }) => isTexFile(path)),
    [files],
  )
  const hasPaperFiles = useMemo(
    () => hasTexSources || files.some(({ path }) => isPdfFile(path)),
    [files, hasTexSources],
  )
  const paperLinkPath =
    !singleFileMode &&
    file &&
    !file.unavailable &&
    !file.path.startsWith('.lake/') &&
    (pdfPreview ||
      isTexFile(file.path) ||
      (hasPaperFiles && file.path.endsWith('.lean')))
      ? file.path
      : null
  const hasPaperLinks = files.some(({ path }) => path === PAPER_LINKS_FILE)
  const savedTex = isTexFile(file?.path) ? file?.savedContent : undefined
  const hasLeanReference = useMemo(
    () => !!savedTex && /^[\t ]*% Lean: /m.test(savedTex),
    [savedTex],
  )
  const {
    result: paperLinkResult,
    previousLinks: previousPaperLinks,
    refresh: refreshPaperLinks,
    revision: paperLinkRevision,
  } = usePaperLinks({
    accountId: session?.user.id,
    projectId,
    path:
      paperLinksOpen ||
      hasPaperLinks ||
      hasLeanReference ||
      (hasTexSources && paperLinkPath?.endsWith('.lean'))
        ? paperLinkPath
        : null,
    files,
    buffers,
  })
  useEffect(() => {
    const editor = setupEditor.current
    if (
      !editor ||
      !revealPosition ||
      revealPosition.path !== file?.path ||
      !isTexFile(file.path)
    )
      return
    const lines = editor.value.split('\n')
    const index = Math.min(revealPosition.line, lines.length) - 1
    const offset =
      lines
        .slice(0, index)
        .reduce((length, line) => length + line.length + 1, 0) +
      Math.min(revealPosition.column - 1, lines[index].length)
    editor.focus()
    editor.setSelectionRange(offset, offset)
    const style = getComputedStyle(editor)
    const rowHeight =
      parseFloat(style.lineHeight) || 1.2 * parseFloat(style.fontSize)
    editor.scrollTop = Math.max(0, index * rowHeight - editor.clientHeight / 3)
  }, [revealPosition, file?.path])
  const validatedPaperLinks = useMemo(
    () =>
      paperLinkResult && 'links' in paperLinkResult
        ? paperLinkResult.links.filter(({ status }) => status === 'current')
        : [],
    [paperLinkResult],
  )
  const currentPaperLinks = useMemo(() => {
    const blocked = ({ source, target }: PaperLink) =>
      dirtyPaths.has(source.path) || dirtyPaths.has(target.path)
    return validatedPaperLinks.some(blocked)
      ? validatedPaperLinks.filter((link) => !blocked(link))
      : validatedPaperLinks
  }, [validatedPaperLinks, dirtyPaths])
  const readingFile =
    binaryPreview ||
    imagePreview ||
    htmlPreview ||
    (isMarkdownPath(file?.path) && markdownPreview)
  const assistantFiles = useMemo(
    () =>
      files.filter(
        (entry) =>
          (isPdfFile(entry.path) ||
            isImageFile(entry.path) ||
            !isBinaryAssetFile(entry.path)) &&
          (!singleFileMode || entry.path === 'Main.lean'),
      ),
    [files, singleFileMode],
  )

  useEffect(() => {
    setMarkdownPreview(false)
    setMarkupPreview(true)
  }, [projectId, file?.path])

  const setProjectId = useCallback(
    (id: string | null) => {
      if (bufferStore.getSnapshot().scope.projectId === id) return
      // Clear the whole workspace in the selection event, before a new project
      // can mount editors or start requests with the previous project's files.
      setSelectedProjectId(id)
      projectIdRef.current = id
      fileRef.current = null
      filesRef.current = []
      pendingListingChanges.current = new Set()
      dependencyListing.current = null
      ++openRequest.current
      pendingFileOpen.current = null
      pendingReload.current = null
      savePromise.current = null
      setFileListing(null)
      setFolders([])
      setFoldersAvailable(null)
      setCreatedFolder(null)
      setNewEntryKind(null)
      setMoveTarget(null)
      setUploadProjectId(null)
      setLibrarySource(null)
      setProofFocus(null)
      setChatDraftRequest(null)
      setSetupHelpRequest(null)
      setEditorProof(null)
      setFocusEditorRequest(null)
      setRevealProof(null)
      setRevealPosition(null)
      setPaperLinksOpen(false)
      setPaperPage(null)
      setGit(null)
      setGitOpen(null)
      setTerminalProjectId(null)
      terminalStartRequest.current = null
      setStartingTerminal(false)
      terminalOpening.current = null
      setTerminalActive(false)
      setJob(null)
      setFileFilter('')
      setLeanState('')
      setOpening(false)
      setSaving(false)
      setReloadTarget(null)
      setReloadBusy(false)
      setAgentPendingFile(null)
      setRecoveryTarget(null)
      setPendingAction(null)
      setNavigationError('')
      setNavigationTarget('')
      setError('')
      setNotice('')
      bufferStore.selectProject(id)
    },
    [bufferStore],
  )

  const requireScope = useCallback(
    (expected: WorkspaceScope) => {
      if (!bufferStore.isCurrent(expected))
        throw new Error(
          'The workspace changed. Try again in the selected workspace.',
        )
    },
    [bufferStore],
  )

  const acceptEditorProof = useCallback(
    (state: EditorProofState | null) => {
      if (bufferStore.isCurrent(scope)) setEditorProof(state)
    },
    [bufferStore, scope],
  )

  const acceptProfile = useCallback((user: Account) => {
    profileRevision.current++
    setSession((current) =>
      current?.user.id === user.id ? { ...current, user } : current,
    )
  }, [])

  const logout = useCallback(async () => {
    if (logoutPending.current) return
    logoutPending.current = true
    setLoggingOut(true)
    try {
      await pauseSessionActivity()
      await post('/api/logout')
      bindSessionUser(null)
      sessionRequest.current++
      setSessionRefreshing(false)
      setSession(null)
      setAuthRequired(true)
      setProjects([])
      setProjectListLoading(true)
      setProjectListError('')
      setProjectId(null)
      setFile(null)
    } catch (error) {
      resumeSessionActivity()
      throw error
    } finally {
      logoutPending.current = false
      setLoggingOut(false)
    }
  }, [pauseSessionActivity, resumeSessionActivity, setProjectId, setFile])

  const loadSession = useCallback(async () => {
    const request = ++sessionRequest.current
    const profileAtStart = profileRevision.current
    setSessionRefreshing(true)
    setStartupError('')
    try {
      const value = await api<Session>('/api/session')
      if (request !== sessionRequest.current) return
      bindSessionUser(value.user.id)
      setRunEventTransport(value.eventTransport)
      setSession((current) =>
        profileAtStart !== profileRevision.current &&
        current?.user.id === value.user.id
          ? { ...value, user: current.user }
          : value,
      )
      setAuthRequired(false)
    } catch (error) {
      if (request !== sessionRequest.current) return
      if (error instanceof ApiError && error.status === 401)
        setAuthRequired(true)
      else setStartupError(errorText(error))
    } finally {
      if (request === sessionRequest.current) setSessionRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void loadSession()
  }, [loadSession])
  const preparingTemplates = session?.templates.some(
    (p) =>
      p.preparationState === 'queued' || p.preparationState === 'preparing',
  )
  const account = session?.user
  const sessionUser = account?.id
  const acceptModels = useCallback(
    (access: ModelAccess) => {
      setSession((current) =>
        current && current.user.id === sessionUser
          ? {
              ...current,
              ...access,
              lemex: {
                ...current.lemex,
                modelError: null,
                modelErrorRetryable: false,
              },
            }
          : current,
      )
    },
    [sessionUser],
  )
  useEffect(() => {
    if (!sessionUser || authRequired || (!projectModal && !preparingTemplates))
      return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const templates = await api<Preset[]>('/api/templates')
        if (!disposed)
          setSession((current) =>
            current?.user.id === sessionUser
              ? { ...current, templates }
              : current,
          )
      } catch {
        /* Keep existing choices during a temporary connection failure. */
      }
      if (!disposed) timer = setTimeout(() => void refresh(), 5000)
    }
    void refresh()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [sessionUser, authRequired, projectModal, preparingTemplates])
  useEffect(() => {
    const expired = () => setAuthRequired(true)
    const restored = () => {
      setAuthRequired(false)
      setError('')
      setDeleteError('')
      setTrashError('')
    }
    window.addEventListener(SESSION_EXPIRED_EVENT, expired)
    window.addEventListener(SESSION_RESTORED_EVENT, restored)
    return () => {
      window.removeEventListener(SESSION_EXPIRED_EVENT, expired)
      window.removeEventListener(SESSION_RESTORED_EVENT, restored)
    }
  }, [])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    writeStoredValue('local', 'lemex-theme', theme)
  }, [theme])

  const loadProjects = useCallback(async () => {
    const request = ++projectsRequest.current
    const value = await api<Project[]>('/api/projects')
    if (request !== projectsRequest.current) return value
    const selected = value.findIndex((item) => item.id === projectIdRef.current)
    if (selected >= 0) {
      const metadata = value[selected]
      const cached = setupLogRef.current
      // A completed attempt's output is immutable. Keep fresh list metadata
      // while avoiding another large log request when other projects prepare.
      if (
        metadata.status !== 'preparing' &&
        cached &&
        cached.owner === sessionUser &&
        cached.project.id === metadata.id &&
        cached.project.status === metadata.status &&
        cached.project.setupStartedAt === metadata.setupStartedAt &&
        cached.project.setupEventAfter === metadata.setupEventAfter
      ) {
        value[selected] = { ...metadata, log: cached.project.log }
      } else {
        try {
          const detail = await api<Project>(
            `/api/projects/${encodeURIComponent(metadata.id)}`,
          )
          if (request !== projectsRequest.current) return value
          value[selected] = detail
          setupLogRef.current =
            detail.status !== 'preparing' && sessionUser
              ? { owner: sessionUser, project: detail }
              : null
        } catch (error) {
          if (request !== projectsRequest.current) return value
          if (!(error instanceof ApiError && error.status === 404)) throw error
          // Access can end between the list and detail requests.
          value.splice(selected, 1)
          setupLogRef.current = null
        }
      }
    }
    setProjects(value)
    return value
  }, [sessionUser])

  useEffect(() => {
    if (!account || invitationToken) return
    const request = ++projectsRequest.current
    let cancelled = false
    setProjectListLoading(true)
    setProjectListError('')
    void api<Project[]>('/api/projects')
      .then((value) => {
        if (cancelled || request !== projectsRequest.current) return
        setProjects(value)
        // Refreshing the account must keep the current visit, including drafts
        // retained after project access ends. Explicit navigation owns leaving it.
        if (bufferStore.getSnapshot().scope.projectId) return
        const savedId = readStoredValue('local', 'lemex-project')
        setProjectId(
          value.some((item) => item.id === savedId)
            ? savedId
            : value[0]?.id || null,
        )
      })
      .catch((error) => {
        if (!cancelled && request === projectsRequest.current)
          setProjectListError(errorText(error))
      })
      .finally(() => {
        if (!cancelled) setProjectListLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [account, setProjectId, invitationToken, bufferStore, projectListAttempt])

  const preparing = projects.some((item) => item.status === 'preparing')
  const preparingProjects = useRef(new Set<string>())
  useEffect(() => {
    const previous = preparingProjects.current
    const current = new Set<string>()
    if (sessionUser) {
      for (const item of projects) {
        if (item.status === 'preparing') current.add(item.id)
        if (
          item.status === 'error' &&
          previous.has(item.id) &&
          !item.error?.startsWith('Project setup stopped.') &&
          !item.error?.startsWith(
            'Project import stopped before cloning finished.',
          )
        ) {
          recordFailure({
            action: 'Project setup',
            code: item.repositoryAuthenticationRequired
              ? 'Repository access required'
              : 'Setup failed',
            message: item.repositoryAuthenticationRequired
              ? 'Check the saved Git connection or update access before retrying setup.'
              : 'Open Project setup to review the failed step, then retry setup.',
          })
        }
      }
    }
    preparingProjects.current = current
  }, [projects, sessionUser])
  useEffect(() => {
    setSetupDetails(false)
    if (projectId)
      void loadProjects().catch((error) => setError(errorText(error)))
  }, [projectId, loadProjects])
  useEffect(() => {
    if (!sessionUser || !preparing) return
    let polling = false
    const timer = setInterval(async () => {
      if (polling) return
      polling = true
      try {
        await loadProjects()
      } catch (error) {
        setError(errorText(error))
      } finally {
        polling = false
      }
    }, 3000)
    return () => clearInterval(timer)
  }, [sessionUser, preparing, loadProjects])

  const loadFiles = useCallback(
    async (
      id: string,
      onFiles?: (entries: FileEntry[]) => void,
      projectFilesOnly = false,
      reportedChanges?: WorkspaceFileListing['reportedChanges'],
    ) => {
      const expected = bufferStore.getSnapshot().scope
      const request = ++filesRequest.current
      const base = `/api/projects/${encodeURIComponent(id)}`
      // A manual refresh can supersede a collaboration scan. Carry its
      // evidence through failures and races until a listing is installed.
      if (expected.projectId === id) {
        if (reportedChanges === null) pendingListingChanges.current = null
        else if (reportedChanges && pendingListingChanges.current) {
          for (const path of reportedChanges)
            pendingListingChanges.current.add(path)
          if (pendingListingChanges.current.size > 128)
            pendingListingChanges.current = null
        }
      }
      const previous = dependencyListing.current
      const dependencies =
        projectFilesOnly &&
        previous?.scope === expected &&
        expected.projectId === id
          ? previous.files
          : null
      // A source-only refresh cannot replace a full refresh in progress.
      if (!dependencies && expected.projectId === id)
        dependencyListing.current = null
      const current = () =>
        request === filesRequest.current &&
        bufferStore.isCurrent(expected) &&
        expected.projectId === id
      const [value, directories] = await Promise.all([
        api<FileEntry[] | { files: FileEntry[] }>(
          `${base}/files`,
          dependencies
            ? { headers: { 'X-LeanFlow-File-Listing': 'project' } }
            : {},
        ).then((listing) => {
          // An older server can still return the full array.
          const full = Array.isArray(listing)
          const entries = full
            ? listing
            : [...listing.files, ...(dependencies ?? [])]
          // Folder discovery can retry independently while the tree and
          // editor already have the file list they need.
          if (current()) {
            if (full)
              dependencyListing.current = entries.every((file) => file.revision)
                ? {
                    scope: expected,
                    files: entries.filter((file) =>
                      file.path.startsWith('.lake/'),
                    ),
                  }
                : null
            else if (listing.files.some((file) => !file.revision))
              dependencyListing.current = null
            const changes = pendingListingChanges.current
            pendingListingChanges.current = new Set()
            setFileListing({
              files: entries,
              reportedChanges: changes && [...changes],
            })
          } else if (
            onFiles &&
            bufferStore.isCurrent(expected) &&
            expected.projectId === id
          )
            // The startup callback below can open a file while a newer scan
            // is in flight. Establish the same baseline that supplied it.
            setFileListing((latest) => latest ?? { files: entries })
          onFiles?.(entries)
          return entries
        }),
        api<string[]>(`${base}/folders`).catch(() => null),
      ])
      if (current()) {
        setFoldersAvailable(directories !== null)
        // A server being updated or an unavailable folder listing must not hide files.
        const parents = new Set<string>()
        if (!directories) {
          for (const file of value) {
            if (file.readOnly || file.path.startsWith('.lake/')) continue
            for (const folder of parentFolders(file.path)) parents.add(folder)
          }
        }
        setFolders(directories ?? [...parents].sort())
      }
      return value
    },
    [bufferStore],
  )

  const loadGit = useCallback(
    async (id: string) => {
      const expected = bufferStore.getSnapshot().scope
      if (expected.projectId !== id) return
      if (
        projectIdRef.current === id &&
        projectKindRef.current === 'single-file'
      )
        return
      try {
        const value = await api<GitInfo>(
          `/api/projects/${encodeURIComponent(id)}/git`,
        )
        if (bufferStore.isCurrent(expected)) setGit(value)
      } catch {
        if (bufferStore.isCurrent(expected)) setGit(null)
      }
    },
    [bufferStore],
  )
  useEffect(() => {
    if (gitProjectAvailable && project) void loadGit(project.id)
  }, [project?.id, gitProjectAvailable, loadGit])
  const acceptGit = useCallback(
    (value: GitInfo) => {
      if (bufferStore.isCurrent(scope)) setGit(value)
    },
    [bufferStore, scope],
  )

  const openFile = useCallback(
    async (
      id: string,
      path: string,
      line?: number,
      column?: number,
      {
        reload = false,
        preview = true,
        editHtml = false,
      }: { reload?: boolean; preview?: boolean; editHtml?: boolean } = {},
    ) => {
      const expected = bufferStore.getSnapshot().scope
      if (expected.projectId !== id) return
      const request = ++openRequest.current
      pendingFileOpen.current = null
      const previewRequested = () =>
        pendingFileOpen.current?.request === request
          ? pendingFileOpen.current.preview
          : preview
      const revealCurrent = () => {
        if (!previewRequested()) bufferStore.keepOpen(path)
        if (line)
          setRevealPosition({
            id: ++proofRequestId.current,
            path,
            line,
            column: column || 1,
          })
        setSidebarOpen(false)
      }
      // Diagnostic links navigate within the current editor. Reopening it
      // would discard undo/cursor state and could
      // overwrite keystrokes made while a redundant source request was pending.
      if (
        !reload &&
        bufferStore.getSnapshot().file?.path === path &&
        !bufferStore.getSnapshot().file?.unavailable
      ) {
        setOpening(false)
        setError('')
        revealCurrent()
        return
      }
      setOpening(true)
      pendingFileOpen.current = {
        request,
        scope: expected,
        path,
        line,
        column,
        reload,
        preview,
      }
      setError('')
      try {
        const pdf = isPdfFile(path)
        const binary = isBinaryAssetFile(path)
        const cached = bufferStore.getSnapshot().buffers.get(path)
        // Open large static documents without fetching the entire editor source.
        const html =
          isHtmlFile(path) &&
          !editHtml &&
          !line &&
          (!cached || cached.preview === 'html')
        let value =
          cached &&
          (cached.content !== cached.savedContent || bufferStore.isSaving(path))
            ? cached
            : binary || html
              ? { content: '', hash: '', readOnly: binary }
              : await api<{
                  content: string
                  hash: string
                  readOnly?: boolean
                }>(
                  `/api/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
                )
        if (request !== openRequest.current || !bufferStore.isCurrent(expected))
          return
        const latest = bufferStore.getSnapshot().buffers.get(path)
        // A refresh may race a local edit or save. Prefer the current buffer
        // over the response, including its conflict hash and undo history.
        if (latest && latest !== cached) {
          if (bufferStore.getSnapshot().file?.path === path) {
            revealCurrent()
            return
          }
          value = latest
        }
        if (
          latest &&
          !latest.unavailable &&
          bufferStore.getSnapshot().file?.path === path &&
          value.content === latest.content &&
          value.hash === latest.hash &&
          !binary &&
          !html
        ) {
          revealCurrent()
          return
        }
        bufferStore.openFile(
          {
            path,
            content: value.content,
            savedContent:
              latest && value === latest ? latest.savedContent : value.content,
            hash: value.hash,
            unavailable:
              latest && value === latest ? latest.unavailable : undefined,
            generation: ++generation.current,
            readOnly:
              projectAccessRef.current === 'viewer' ||
              value.readOnly ||
              path.startsWith('.lake/packages/') ||
              filesRef.current.find((item) => item.path === path)?.readOnly,
            line,
            column,
            preview: pdf ? 'pdf' : binary ? 'image' : html ? 'html' : undefined,
          },
          { preview: previewRequested() },
        )
        writeStoredValue('local', `lemex-file-${id}`, path)
        setSidebarOpen(false)
      } catch (error) {
        if (request === openRequest.current) setError(errorText(error))
      } finally {
        if (pendingFileOpen.current?.request === request) {
          const { recheck } = pendingFileOpen.current
          pendingFileOpen.current = null
          recheck?.(path)
        }
        if (request === openRequest.current) setOpening(false)
      }
    },
    [bufferStore],
  )

  useEffect(() => {
    if (!projectId) return
    writeStoredValue('local', 'lemex-project', projectId)
    if (!workspaceEditable) return
    const expected = scope
    let cancelled = false
    void loadFiles(projectId, (value) => {
      if (cancelled || !bufferStore.isCurrent(expected)) return
      const savedPath = readStoredValue('local', `lemex-file-${projectId}`)
      const first =
        value.find((item) => item.path === savedPath) ||
        value.find((item) => item.path === 'Main.lean') ||
        value.find((item) => item.path.endsWith('.lean')) ||
        value[0]
      if (first && (project?.status === 'ready' || !fileRef.current)) {
        const currentPath = value.find(
          (entry) => entry.path === fileRef.current?.path,
        )?.path
        void openFile(
          projectId,
          currentPath || first.path,
          undefined,
          undefined,
          {
            reload: !!currentPath,
          },
        )
      }
    }).catch((error) => {
      if (!cancelled) setError(errorText(error))
    })
    return () => {
      cancelled = true
    }
  }, [
    projectId,
    scope,
    bufferStore,
    project?.status,
    workspaceEditable,
    loadFiles,
    loadGit,
    openFile,
    setFile,
  ])

  async function downloadFile(item: Project, path: string) {
    try {
      const snapshot = bufferStore.getSnapshot()
      const buffer =
        snapshot.scope.projectId === item.id
          ? snapshot.buffers.get(path)
          : undefined
      const filename =
        item.kind === 'single-file' && path === 'Main.lean'
          ? playgroundDownloadName(item.name)
          : path.split('/').at(-1) || 'download'
      if (buffer && buffer.content !== buffer.savedContent) {
        saveAs(
          new Blob([buffer.content], { type: 'text/plain;charset=utf-8' }),
          filename,
        )
      } else {
        await downloadWorkspaceFile(item.id, path, filename)
      }
    } catch (error) {
      setError(errorText(error))
    }
  }

  async function downloadArchive(item: Project) {
    try {
      await downloadProject(item.id, item.name)
    } catch (error) {
      setError(errorText(error))
    }
  }

  async function downloadWorkspace(item: Project) {
    return item.kind === 'single-file'
      ? downloadFile(item, 'Main.lean')
      : downloadArchive(item)
  }

  // Runs for this tab's own move (HTTP receipt) and for a collaborator's (live
  // broadcast). Re-keying is idempotent, so a duplicate announcement is a no-op.
  const handleFilesMoved = useCallback(
    ({ from, to }: PathMove) => {
      const id = bufferStore.getSnapshot().scope.projectId
      const userId = session?.user.id
      if (!id || !userId) return
      moveStoredDrafts(userId, id, from, to)
      window.dispatchEvent(
        new CustomEvent<FilesMovedDetail>(FILES_MOVED_EVENT, {
          detail: { projectId: id, from, to },
        }),
      )
      const rekey = (path: string) => remapMovedPath(path, from, to) ?? path
      const reloading = pendingReload.current
      if (reloading && bufferStore.isCurrent(reloading.scope))
        reloading.path = rekey(reloading.path)
      setReloadTarget((current) => (current ? rekey(current) : null))
      setProofFocus((current) =>
        current?.projectId === id
          ? {
              ...current,
              target: { ...current.target, path: rekey(current.target.path) },
            }
          : current,
      )
      setRevealProof((current) =>
        current
          ? {
              ...current,
              target: { ...current.target, path: rekey(current.target.path) },
            }
          : current,
      )
      setFocusEditorRequest((current) =>
        current?.path ? { ...current, path: rekey(current.path) } : current,
      )
      setAgentPendingFile((current) => (current ? rekey(current) : null))
      // Read the store, not a render-time ref: the re-render has not happened.
      const movedFile = bufferStore.getSnapshot().file
      generation.current = Math.max(
        generation.current,
        movedFile?.generation ?? 0,
      )
      const opening = pendingFileOpen.current
      const sidebar = pendingSidebarOpen.current
      if (sidebar && bufferStore.isCurrent(sidebar.scope)) {
        sidebar.path = rekey(sidebar.path)
        setSidebarOpeningPath({ scope: sidebar.scope, path: sidebar.path })
      }
      if (opening && bufferStore.isCurrent(opening.scope)) {
        const destination = remapMovedPath(opening.path, from, to)
        if (destination)
          void openFile(id, destination, opening.line, opening.column, {
            reload: opening.reload,
            preview: opening.preview,
          })
      }
      const active = movedFile?.path
      if (active) writeStoredValue('local', `lemex-file-${id}`, active)
      if (!ownMoves.current.has(`${from}\0${to}`))
        setNotice(`${from} was moved to ${to}.`)
    },
    [bufferStore, session?.user.id, openFile],
  )
  const collaboration = useProjectCollaboration({
    store: bufferStore,
    scope,
    enabled: !!session && !authRequired && workspaceEditable,
    canEdit: projectCanEdit,
    onFilesChanged: async (
      affected,
      recheck,
      projectFilesOnly,
      reportedChanges,
    ): Promise<void> => {
      const id = scope.projectId
      if (!id) return
      // A navigation GET may already contain the previous saved bytes. Queue
      // a fresh read once that response has actually installed its buffer.
      const opening = pendingFileOpen.current
      if (opening?.scope === scope && affected(opening.path))
        opening.recheck = recheck
      const paths = [...bufferStore.getSnapshot().buffers.keys()].filter(
        (path) => !path.startsWith('.lake/') && affected(path),
      )
      const readFile = (path: string) =>
        api<{ content: string; hash: string }>(
          `/api/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
        )
      await Promise.allSettled([
        loadFiles(id, undefined, projectFilesOnly, reportedChanges).then(
          (listing) =>
            reconcileMissingBuffers(
              bufferStore,
              scope,
              listing.map((entry) => entry.path),
              readFile,
            ),
        ),
        refreshChangedBuffers(
          bufferStore,
          scope,
          paths,
          readFile,
          collaboration.manages,
          recheck,
        ).then(({ pendingPaths }) => {
          const active = bufferStore.getSnapshot().file
          if (
            bufferStore.isCurrent(scope) &&
            active &&
            pendingPaths.includes(active.path)
          )
            setAgentPendingFile(active.path)
        }),
      ])
    },
    onFilesMoved: handleFilesMoved,
    onProjectChanged: async () => {
      await loadProjects()
    },
  })
  const flushCollaboration = collaboration.flush

  const saveFile = useCallback(
    async ({
      automatic = false,
      path,
    }: { automatic?: boolean; path?: string } = {}) => {
      if (savePromise.current) return savePromise.current.promise
      const expected = bufferStore.getSnapshot().scope
      const id = expected.projectId
      if (!projectCanEdit || !id) return
      // Reserve the whole operation before live flushing can yield. Manual and
      // automatic saves share this promise, including its original visit.
      setSaving(true)
      const pending = {
        scope: expected,
        promise: Promise.resolve()
          .then(async () => {
            if (!bufferStore.isCurrent(expected)) return
            if (await flushCollaboration(path)) return
            if (!bufferStore.isCurrent(expected)) return
            const snapshots = bufferStore
              .dirty()
              .filter((file) => !path || file.path === path)
            const snapshot = snapshots[0]
            if (!snapshot || snapshot.readOnly) return
            bufferStore.setSaving(snapshots)
            if (
              snapshots.length > 1 ||
              (!path && snapshot.path !== fileRef.current?.path)
            ) {
              const value = await api<{
                applied: number
                requiresPreparation: boolean
                files: { path: string; hash: string }[]
              }>(`/api/projects/${encodeURIComponent(id)}/files`, {
                method: 'PUT',
                signal: AbortSignal.timeout(60_000),
                body: JSON.stringify({
                  files: snapshots.map((file) => ({
                    path: file.path,
                    content: file.content,
                    expectedHash: file.hash,
                  })),
                }),
              })
              if (!bufferStore.isCurrent(expected)) return
              bufferStore.saved(snapshots, value.files)
              if (!automatic) setNotice(`Saved ${snapshots.length} files`)
              if (value.requiresPreparation) await loadProjects()
              else if (!automatic) void loadGit(id)
              return
            }
            const value = await api<{
              content: string
              hash: string
              requiresPreparation: boolean
            }>(
              `/api/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(snapshot.path)}`,
              {
                method: 'PUT',
                signal: AbortSignal.timeout(60_000),
                body: JSON.stringify({
                  content: snapshot.content,
                  expectedHash: snapshot.hash,
                }),
              },
            )
            if (!bufferStore.isCurrent(expected)) return
            bufferStore.saved(snapshots, [
              { path: snapshot.path, hash: value.hash },
            ])
            if (!automatic) setNotice('File saved')
            if (value.requiresPreparation) await loadProjects()
            else if (!automatic) void loadGit(id)
          })
          .finally(() => {
            // A previous visit must never release a newer visit's save lock.
            if (savePromise.current === pending) {
              bufferStore.setSaving([])
              setSaving(false)
              savePromise.current = null
            }
          }),
      }
      savePromise.current = pending
      return pending.promise
    },
    [loadGit, loadProjects, bufferStore, projectCanEdit, flushCollaboration],
  )

  const automaticSave = useCallback(
    () => saveFile({ automatic: true }),
    [saveFile],
  )
  const autosave = useAutosave({
    store: bufferStore,
    scope,
    save: automaticSave,
    enabled:
      !!session &&
      !authRequired &&
      workspaceEditable &&
      projectCanEdit &&
      !opening &&
      !pendingAction &&
      !reloadTarget &&
      !deleteTarget &&
      !deleteBusy &&
      !gitOpen,
  })
  useEffect(() => {
    if (!saveVersion || !scope.projectId) return
    // Coalesce source-control refreshes while the user is making small edits.
    const timer = setTimeout(() => {
      if (bufferStore.isCurrent(scope)) void loadGit(scope.projectId!)
    }, 2500)
    return () => clearTimeout(timer)
  }, [saveVersion, scope, bufferStore, loadGit])

  const saveCompletely = useCallback(
    async (path?: string) => {
      const drafts = () =>
        bufferStore.drafts().filter((file) => !path || file.path === path)
      if (drafts().some((file) => file.readOnly && !file.unavailable))
        throw new Error(
          'Your drafts can no longer be saved to this project. Download them before continuing, or discard them.',
        )
      const expected = bufferStore.getSnapshot().scope
      // Saving is optimistic: preserve edits made during the request and save them
      // before handing a snapshot to an assistant or changing the current file.
      // A closing tab must not inherit another file's failed in-flight save.
      // Wait for the shared lock, then save just this path with the same checks.
      if (path && savePromise.current) {
        await savePromise.current.promise.catch(() => {})
        requireScope(expected)
      }
      await saveFile({ path })
      requireScope(expected)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      requireScope(expected)
      if (drafts().some((file) => !file.readOnly)) await saveFile({ path })
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      requireScope(expected)
      if (drafts().some((file) => !file.unavailable))
        throw new Error(
          'Files are still being edited. Save them before continuing.',
        )
    },
    [saveFile, bufferStore, requireScope],
  )

  const saveWorkspace = useCallback(async () => {
    requireScope(scope)
    await saveCompletely()
    if (bufferStore.getSnapshot().file?.unavailable)
      throw new Error(
        'This file was deleted or moved. Choose a saved file, or save a copy of its draft before starting work on it.',
      )
  }, [requireScope, scope, saveCompletely, bufferStore])

  const beforeApply = useCallback(async () => {
    if (savePromise.current)
      throw new Error(
        'A file save is still in progress. Wait for it to finish before applying the candidate.',
      )
    if (bufferStore.drafts().some((file) => !file.unavailable))
      throw new Error(
        'The editor has unsaved changes. Keep them and start a new run, or discard them before applying this candidate.',
      )
  }, [bufferStore])

  const discardUnsavedEdits = useCallback(async () => {
    if (savePromise.current)
      throw new Error(
        'A file save is still in progress. Wait for it to finish before discarding edits.',
      )
    bufferStore.discard(++generation.current)
    setNotice('Unsaved edits discarded')
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }, [bufferStore])

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        const current = bufferStore.getSnapshot().file
        if (current) bufferStore.keepOpen(current.path)
        void saveFile().catch((error) => setError(errorText(error)))
      }
    }
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (bufferStore.drafts().length || savePromise.current) {
        event.preventDefault()
        event.returnValue = ''
      }
    }
    window.addEventListener('keydown', keydown)
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [saveFile, bufferStore])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 2500)
    return () => clearTimeout(timer)
  }, [notice])

  const navigate = useCallback(
    (
      action: () => Promise<void>,
      destination = '',
      keepDetachedDrafts = false,
      closingPath: string | null = null,
    ) => {
      const expected = bufferStore.getSnapshot().scope
      const request = ++navigationRequest.current
      const openingRequest = openRequest.current
      setNavigationError('')
      setNavigationTarget(destination)
      return (async () => {
        try {
          if (bufferStore.drafts().length || savePromise.current)
            await saveCompletely(closingPath ?? undefined)
          if (
            request !== navigationRequest.current ||
            openRequest.current !== openingRequest ||
            !bufferStore.isCurrent(expected)
          )
            return
          if (
            bufferStore
              .drafts()
              .some((file) =>
                closingPath
                  ? file.path === closingPath
                  : !keepDetachedDrafts || !file.unavailable,
              )
          )
            throw new Error(
              'Your drafts are still in this tab. Download or save them before continuing, or discard them.',
            )
          await action()
        } catch (error) {
          if (
            request !== navigationRequest.current ||
            !bufferStore.isCurrent(expected)
          )
            return
          if (
            bufferStore
              .drafts()
              .some((file) => !closingPath || file.path === closingPath)
          ) {
            setNavigationError(errorText(error))
            setNavigationClosePath(closingPath)
            setPendingAction(() => action)
          } else setError(errorText(error))
          return { error }
        }
      })()
    },
    [bufferStore, saveCompletely],
  )

  useEffect(() => {
    if (!sessionUser || !invitationToken || authRequired) return
    let cancelled = false
    setInvitationIssue('')
    void post<Project>('/api/project-invitations/join', {
      token: invitationToken,
    })
      .then((joined) => {
        if (cancelled) return
        forgetProjectInvitation(invitationToken)
        setProjects((previous) => [
          ...previous.filter((item) => item.id !== joined.id),
          joined,
        ])
        navigate(async () => {
          writeStoredValue('local', 'lemex-project', joined.id)
          setProjectId(joined.id)
          // A newer link opened while this one was joining stays pending.
          setInvitationToken((current) =>
            current === invitationToken ? null : current,
          )
          setNotice('Shared project opened')
        }, joined.name)
      })
      .catch((error) => {
        if (!cancelled) setInvitationIssue(errorText(error))
      })
    return () => {
      cancelled = true
    }
  }, [
    sessionUser,
    invitationToken,
    invitationAttempt,
    authRequired,
    setProjectId,
    navigate,
  ])

  const chooseFile = useCallback(
    (path: string) => {
      const id = projectIdRef.current
      if (id) {
        const selection = {
          scope: bufferStore.getSnapshot().scope,
          path,
          preview: true,
        }
        pendingSidebarOpen.current = selection
        setSidebarOpeningPath({ scope: selection.scope, path })
        const action = () =>
          openFile(id, selection.path, undefined, undefined, {
            preview: selection.preview,
          })
        const finish = () => {
          if (pendingSidebarOpen.current === selection) {
            pendingSidebarOpen.current = null
            setSidebarOpeningPath(null)
          }
        }
        if (bufferStore.getSnapshot().buffers.has(path))
          void action()
            .catch((error) => setError(errorText(error)))
            .finally(finish)
        else void navigate(action, '', true).finally(finish)
      }
    },
    [navigate, openFile, bufferStore],
  )

  const openPaperLocation = useCallback(
    (location: PaperLink['source'] | PaperLink['target']) => {
      if (!projectId || !bufferStore.isCurrent(scope)) return
      const { path } = location
      const current = bufferStore.getSnapshot().file
      const action = async () => {
        if (current && current.path !== path) bufferStore.keepOpen(current.path)
        await openFile(
          projectId,
          path,
          'line' in location ? location.line : undefined,
          undefined,
          { preview: false },
        )
        if (
          'page' in location &&
          bufferStore.isCurrent(scope) &&
          bufferStore.getSnapshot().file?.path === path
        )
          setPaperPage({
            id: ++proofRequestId.current,
            path,
            page: location.page,
          })
      }
      if (bufferStore.getSnapshot().buffers.has(path))
        void action().catch((error) => setError(errorText(error)))
      else void navigate(action, '', true)
    },
    [projectId, bufferStore, scope, openFile, navigate],
  )
  const showPaperLinks = useCallback(() => setPaperLinksOpen(true), [])
  const closePaperLinks = useCallback(() => setPaperLinksOpen(false), [])

  function findPaperLinks() {
    if (
      !projectId ||
      !paperLinkPath ||
      !projectCanEdit ||
      !bufferStore.isCurrent(scope)
    )
      return
    const file = JSON.stringify(paperLinkPath)
    const comparison = paperLinkPath.endsWith('.lean')
      ? `Compare the declarations in ${file} with the project's saved PDF or LaTeX sources.`
      : `Compare the statements in ${file} with the project's existing Lean declarations.`
    setChatDraftRequest({
      id: ++chatDraftRequestId.current,
      projectId,
      contextFile: paperLinkPath,
      text: `Find paper links for this existing formalization. ${comparison} Use paper_link to record clear correspondences. Include a difference note when a definition or statement changes the mathematics. For a PDF, include a short exact excerpt from the matching page when its text is readable. Keep the paper and Lean sources unchanged and report any ambiguous matches.`,
    })
    if (mobileLayout) closePaperLinks()
    setToolsOpen(true)
  }

  const keepFileOpen = useCallback(
    (path: string) => {
      bufferStore.keepOpen(path)
      const sidebar = pendingSidebarOpen.current
      if (sidebar?.path === path && bufferStore.isCurrent(sidebar.scope))
        sidebar.preview = false
      const pending = pendingFileOpen.current
      if (pending?.path === path && bufferStore.isCurrent(pending.scope))
        pending.preview = false
    },
    [bufferStore],
  )

  const closeFileTab = useCallback(
    (path: string) => {
      const expected = bufferStore.getSnapshot().scope
      const action = async () => {
        if (!bufferStore.isCurrent(expected) || !expected.projectId) return
        const current = bufferStore.getSnapshot()
        if (current.file?.path === path) {
          const index = current.openPaths.indexOf(path)
          const next =
            current.openPaths[index + 1] ?? current.openPaths[index - 1]
          if (next) {
            await openFile(expected.projectId, next)
            // A failed read or newer navigation leaves the old tab available.
            if (
              !bufferStore.isCurrent(expected) ||
              bufferStore.getSnapshot().file?.path !== next
            )
              return
          } else {
            ++openRequest.current
            removeStoredValue('local', `lemex-file-${expected.projectId}`)
          }
        }
        bufferStore.closeFile(path)
      }
      const buffer = bufferStore.getSnapshot().buffers.get(path)
      if (
        buffer &&
        (buffer.content !== buffer.savedContent || bufferStore.isSaving(path))
      )
        navigate(action, '', false, path)
      else void action().catch((error) => setError(errorText(error)))
    },
    [bufferStore, navigate, openFile],
  )

  function rememberCreatedProject(created: Project) {
    if (created.kind === 'single-file')
      writeStoredValue('local', `lemex-file-${created.id}`, 'Main.lean')
    setProjects((previous) => [
      created,
      ...previous.filter((item) => item.id !== created.id),
    ])
  }

  function acceptCreatedProject(created: Project) {
    rememberCreatedProject(created)
    setProjectId(created.id)
    setSidebarOpen(false)
  }

  function startSingleFile(source?: UploadFile) {
    navigate(async () => {
      const expected = bufferStore.getSnapshot().scope
      setCreatingSingleFile(true)
      setCreatingPlaygroundSource(source ? 'upload' : 'blank')
      try {
        const created = await post<Project>('/api/projects', {
          kind: 'single-file',
          ...(source ? { file: source } : {}),
        })
        rememberCreatedProject(created)
        // Creation can take time. Keep the workspace the user has moved to,
        // and ask about edits made since the original click before leaving.
        if (
          !bufferStore.isCurrent(expected) ||
          savePromise.current ||
          workspaceInUse.current
        ) {
          setNotice(`${created.name} is ready. Open it from Playgrounds.`)
          return
        }
        navigate(async () => {
          requireScope(expected)
          setProjectId(created.id)
          setSidebarOpen(false)
        }, created.name)
      } catch (error) {
        if (error instanceof ApiError && error.status === 503)
          void playgroundPreparation.refresh().catch(() => {})
        throw error
      } finally {
        setCreatingSingleFile(false)
      }
    })
  }

  async function convertSingleFile() {
    if (!projectId) return
    setConvertingSingleFile(true)
    try {
      const updated = await post<Project>(
        `/api/projects/${encodeURIComponent(projectId)}/convert`,
      )
      setProjects((previous) =>
        previous.map((item) => (item.id === updated.id ? updated : item)),
      )
      setNotice('Converted to a project. Your file and chats are preserved.')
    } catch (error) {
      setError(errorText(error))
    } finally {
      setConvertingSingleFile(false)
    }
  }

  async function continueNavigation(save: boolean) {
    if (!pendingAction) return
    setNavigationError('')
    try {
      if (save) await saveCompletely(navigationClosePath ?? undefined)
      else if (navigationClosePath) {
        if (savePromise.current)
          throw new Error(
            'Wait for the current save before discarding this file.',
          )
        bufferStore.discardFile(navigationClosePath, ++generation.current)
      } else await discardUnsavedEdits()
    } catch (error) {
      setNavigationError(errorText(error))
      return
    }
    const action = pendingAction
    setPendingAction(null)
    try {
      await action()
    } catch (error) {
      setError(errorText(error))
    }
  }

  async function check(checkScope: 'file' | 'project') {
    if (
      !checkAvailable ||
      !projectId ||
      !file ||
      checkRequest.current ||
      activeCheck
    )
      return
    const id = projectId
    const expected = bufferStore.getSnapshot().scope
    checkRequest.current = true
    setStartingCheck(true)
    setError('')
    try {
      await saveCompletely()
      if (!bufferStore.isCurrent(expected)) return
      if (bufferStore.getSnapshot().file?.unavailable)
        throw new Error(
          'This file was deleted or moved. Choose a saved Lean file to check.',
        )
      const value = await post<Job>(
        `/api/projects/${encodeURIComponent(id)}/check`,
        { path: file.path, ...(checkScope === 'file' && { scope: 'file' }) },
      )
      if (bufferStore.isCurrent(expected)) {
        setJob(value)
        setJobOpen(true)
      }
    } catch (error) {
      setError(errorText(error))
    } finally {
      checkRequest.current = false
      setStartingCheck(false)
    }
  }

  async function stopCheck() {
    if (!job || terminalJob(job) || stoppingCheck) return
    const id = job.id
    setStoppingCheck(true)
    setError('')
    try {
      const stopped = await post<Job>(
        `/api/jobs/${encodeURIComponent(id)}/stop`,
      )
      setJob((current) => (current?.id === id ? stopped : current))
      if (projectIdRef.current === stopped.projectId) {
        const active = await api<Job[]>(
          `/api/projects/${encodeURIComponent(stopped.projectId)}/checks`,
        )
        setJob((current) =>
          current?.id === id ? active[0] || stopped : current,
        )
      }
    } catch (error) {
      setError(errorText(error))
    } finally {
      setStoppingCheck(false)
    }
  }

  useEffect(() => {
    if (!projectId || !sessionUser) return
    let cancelled = false
    void api<Job[]>(`/api/projects/${encodeURIComponent(projectId)}/checks`)
      .then((active) => {
        if (!cancelled && active.length)
          setJob((current) => current || active[0])
      })
      .catch((error) => {
        if (!cancelled) setError(errorText(error))
      })
    return () => {
      cancelled = true
    }
  }, [projectId, sessionUser])

  useEffect(() => {
    if (!job || terminalJob(job)) return
    const id = job.id
    let cancelled = false
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const refresh = () => {
      void api<Job>(`/api/jobs/${encodeURIComponent(id)}`, {
        signal: controller.signal,
      })
        .then((value) => {
          if (!cancelled)
            setJob((current) =>
              current?.id === id && current.status === job.status
                ? value
                : current,
            )
        })
        .catch((error) => {
          if (!cancelled) setError(errorText(error))
        })
        .finally(() => {
          if (!cancelled) timer = setTimeout(refresh, 2000)
        })
    }
    timer = setTimeout(refresh, 2000)
    return () => {
      cancelled = true
      controller.abort()
      clearTimeout(timer)
    }
  }, [job?.id, job?.status])

  useEffect(() => {
    if (
      !sessionUser ||
      !job ||
      !['failed', 'error', 'interrupted'].includes(job.status)
    )
      return
    const outcome = job.result?.timedOut
      ? {
          code: 'Check timed out',
          message:
            'Review the last module in the check output before retrying.',
        }
      : job.result?.sourceChanged && !job.result.checkedSnapshot
        ? {
            code: 'Sources changed',
            message: 'Run the check again to check the current saved files.',
          }
        : job.status === 'interrupted'
          ? {
              code: 'Check interrupted',
              message: 'Start the Lean check again.',
            }
          : {
              code: 'Check failed',
              message:
                'Review the check output for Lean errors or worker details.',
            }
    recordFailure(
      {
        action:
          job.checkScope === 'file' ? 'Lean file check' : 'Lean project check',
        ...outcome,
      },
      `check:${job.id}`,
    )
  }, [job, sessionUser])

  async function refreshAfterApply() {
    if (!projectId || !bufferStore.isCurrent(scope)) return
    const updated = await loadProjects()
    if (!bufferStore.isCurrent(scope)) return
    if (updated.find((item) => item.id === projectId)?.status !== 'ready')
      return
    await loadFiles(projectId)
    if (!bufferStore.isCurrent(scope)) return
    if (fileRef.current)
      await openFile(projectId, fileRef.current.path, undefined, undefined, {
        reload: true,
      })
    await loadGit(projectId)
  }

  async function createEntry(path: string, kind: EntryKind) {
    if (!projectId) throw new Error('Choose a project first.')
    const expected = scope
    requireScope(expected)
    if (singleFileMode && kind === 'folder')
      throw new Error(
        'Convert this playground to a project to create an empty folder.',
      )
    if (files.some((file) => file.path === path) || folders.includes(path)) {
      throw new Error(
        'A file or folder with this name already exists. Choose another name.',
      )
    }
    if (kind === 'folder') {
      await post(`/api/projects/${encodeURIComponent(projectId)}/folders`, {
        path,
      })
      if (!bufferStore.isCurrent(expected)) return
      setFileFilter('')
      setCreatedFolder(path)
      setFolders((current) =>
        [...new Set([...current, ...parentFolders(path), path])].sort(),
      )
      try {
        await loadFiles(projectId)
      } catch {
        if (!bufferStore.isCurrent(expected)) return
        setError(
          `Created folder ${path}, but the file list could not refresh. Use Refresh files to try again.`,
        )
      }
      return
    }
    setOpening(true)
    try {
      await saveCompletely()
      requireScope(expected)
      const saved = await api<{ requiresPreparation: boolean }>(
        `/api/projects/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(path)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ content: '', expectedHash: null }),
        },
      )
      if (!bufferStore.isCurrent(expected)) return
      setFileListing((current) =>
        current?.files.some((entry) => entry.path === path)
          ? current
          : {
              files: [...(current?.files ?? []), { path, size: 0 }],
              reportedChanges: [path],
            },
      )
      setFileFilter('')
      try {
        if (saved.requiresPreparation) await loadProjects()
        else {
          await loadFiles(projectId)
          if (!bufferStore.isCurrent(expected)) return
          await openFile(projectId, path, undefined, undefined, {
            preview: false,
          })
        }
      } catch {
        if (!bufferStore.isCurrent(expected)) return
        setError(
          `Created file ${path}, but the project could not refresh. Use Refresh files to try again.`,
        )
      }
    } finally {
      if (bufferStore.isCurrent(expected)) setOpening(false)
    }
  }

  async function recoverDraft(path: string) {
    if (!recoveryTarget) return
    if (!session || session.user.id !== recoveryTarget.userId)
      throw new Error(
        'The workspace account changed. Choose the draft again in this account.',
      )
    const expected = recoveryTarget.scope
    requireScope(expected)
    const id = expected.projectId
    if (!id) throw new Error('Choose a project before saving this draft.')
    const draft = bufferStore.getSnapshot().buffers.get(recoveryTarget.path)
    if (!draft?.unavailable)
      throw new Error(
        'This draft changed. Close the dialog and choose it again.',
      )
    if (path === draft.path)
      throw new Error('Choose a different filename for this copy.')
    const destination = bufferStore.getSnapshot().buffers.get(path)
    if (destination && destination.content !== destination.savedContent)
      throw new Error(
        `A draft already uses ${path}. Choose another filename for this copy.`,
      )
    const receipt = await api<{ content: string; hash: string }>(
      `/api/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({ content: draft.content, expectedHash: null }),
      },
    )
    requireScope(expected)
    if (
      receipt?.content !== draft.content ||
      !/^[a-f0-9]{64}$/.test(receipt.hash)
    )
      throw new Error(
        'The server did not confirm this copy. Your draft is kept here; retry saving it.',
      )
    await loadFiles(id)
    requireScope(expected)
    await openFile(id, path, undefined, undefined, { preview: false })
    requireScope(expected)
    const latest = bufferStore.getSnapshot().buffers.get(draft.path)
    const copied = bufferStore.getSnapshot().buffers.get(path)
    if (
      latest?.unavailable &&
      latest.content === draft.content &&
      copied?.savedContent === draft.content &&
      copied.hash === receipt.hash
    )
      bufferStore.remove(draft.path)
    setNotice(`Draft saved as ${path}`)
  }

  async function reloadSavedFile(path: string) {
    const expected = bufferStore.getSnapshot().scope
    const id = expected.projectId
    if (!id || savePromise.current) return
    const operation = { scope: expected, path }
    pendingReload.current = operation
    setReloadBusy(true)
    setError('')
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const requestedPath = operation.path
        const previous = bufferStore.getSnapshot().buffers.get(requestedPath)
        const selectedRequest = openRequest.current
        let latest: { content: string; hash: string; readOnly?: boolean }
        try {
          latest = await api(
            `/api/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(requestedPath)}`,
          )
        } catch (error) {
          if (operation.path !== requestedPath) continue
          throw error
        }
        if (
          !bufferStore.isCurrent(expected) ||
          pendingReload.current !== operation
        )
          return
        // A committed move can overtake this HTTP response. Read the new path
        // instead of selecting a stale source that no longer exists.
        if (operation.path !== requestedPath) continue
        if (openRequest.current !== selectedRequest)
          throw new Error(
            'The selected file changed. Choose Reload file again for the file you want to reload.',
          )
        const current = bufferStore.getSnapshot().buffers.get(requestedPath)
        if (current?.unavailable && !previous?.unavailable)
          throw new Error(
            'This file was deleted or moved while reloading. Your draft is kept here; choose a saved file or save a copy.',
          )
        if (
          current &&
          previous &&
          current.content !== previous.content &&
          current.content !== current.savedContent
        )
          throw new Error(
            'New edits arrived while reloading. Your draft is kept here; review it before choosing Reload file again.',
          )
        if (
          current?.generation !== previous?.generation ||
          current?.hash !== previous?.hash
        )
          continue
        setFile({
          path: requestedPath,
          ...latest,
          savedContent: latest.content,
          generation: ++generation.current,
          readOnly:
            projectAccessRef.current === 'viewer' ||
            latest.readOnly ||
            (!!current?.readOnly && !current.unavailable) ||
            requestedPath.startsWith('.lake/') ||
            filesRef.current.find((item) => item.path === requestedPath)
              ?.readOnly,
        })
        setReloadTarget(null)
        setAgentPendingFile(null)
        return
      }
      throw new Error(
        'The saved file kept changing while reloading. Your draft is kept here; try Reload file again.',
      )
    } catch (error) {
      if (bufferStore.isCurrent(expected)) {
        setError(errorText(error))
        setReloadTarget(null)
      }
    } finally {
      if (pendingReload.current === operation) {
        pendingReload.current = null
        if (bufferStore.isCurrent(expected)) setReloadBusy(false)
      }
    }
  }

  useEffect(() => {
    if (
      moveTarget &&
      !moveRequestCurrent(moveTarget, projectId, session?.user.id)
    )
      setMoveTarget(null)
  }, [moveTarget, projectId, session?.user.id])

  async function moveEntry(
    targetProjectId: string,
    from: string,
    to: string,
    updateReferences: boolean,
  ) {
    // The request is bound to the project that opened the dialog; a project
    // or account switch in between must never retarget a same-named path.
    if (!projectId || projectId !== targetProjectId)
      throw new Error(
        'The project changed. Close this dialog and choose the file again.',
      )
    const expected = scope
    requireScope(expected)
    if (singleFileMode) throw new Error(PLAYGROUND_MOVE_REASON)
    if (files.some((file) => file.path === to) || folders.includes(to))
      throw new Error(
        `${to} already exists. Choose another name or location; nothing is overwritten.`,
      )
    setOpening(true)
    try {
      // Save drafts before the server prepares reference updates. Text typed
      // during the request remains in its buffer and follows the moved path.
      await saveCompletely()
      requireScope(expected)
      if (savePromise.current)
        throw new Error(
          'Wait for the current file save to finish before renaming or moving.',
        )
      const ownKey = `${from}\0${to}`
      ownMoves.current.add(ownKey)
      setTimeout(() => ownMoves.current.delete(ownKey), 15_000)
      const moved = await post<MoveEntryResult>(
        `/api/projects/${encodeURIComponent(projectId)}/move`,
        { from, to, updateReferences },
      )
      if (!bufferStore.isCurrent(expected)) return
      // Re-key open buffers (and any text typed during the request) to the new
      // path; later saves then target the new file, never the removed one. A
      // live broadcast of this same move may already have done so.
      ++openRequest.current
      collaboration.move({ from, to })
      bufferStore.move(from, to, ++generation.current)
      // Drafts, proof focus and the remembered file follow the move too.
      handleFilesMoved({ from, to })
      setFileFilter('')
      setCreatedFolder(
        moved.kind === 'folder'
          ? to
          : to.includes('/')
            ? to.slice(0, to.lastIndexOf('/'))
            : null,
      )
      const warnings: string[] = []
      if (moved.references?.warning) warnings.push(moved.references.warning)
      try {
        const refreshed = await refreshChangedBuffers(
          bufferStore,
          expected,
          moved.references?.updatedPaths || [],
          (path) =>
            api<{ content: string; hash: string }>(
              `/api/projects/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(path)}`,
            ),
          collaboration.manages,
        )
        if (!bufferStore.isCurrent(expected)) return
        const activePath = bufferStore.getSnapshot().file?.path
        if (activePath && refreshed.pendingPaths.includes(activePath))
          setAgentPendingFile(activePath)
        if (refreshed.pendingPaths.length)
          warnings.push(
            'References were updated in the saved files. Newer editor drafts were kept; keep or download those drafts before using Reload file.',
          )
        if (refreshed.failedPaths.length)
          warnings.push(
            'Some open files could not refresh. Use Reload file to see the saved reference updates; your editor drafts are kept.',
          )
        await loadFiles(projectId)
        if (!bufferStore.isCurrent(expected)) return
        void loadGit(projectId)
      } catch {
        if (!bufferStore.isCurrent(expected)) return
        warnings.push(
          'The file list could not refresh. Use Refresh files to try again.',
        )
      }
      if (warnings.length) setError(`Moved to ${to}. ${warnings.join(' ')}`)
      const updated = moved.references?.updatedReferences || 0
      const updatedFiles = moved.references?.updatedFiles || 0
      setNotice(
        updated
          ? `Moved to ${to}; updated ${updated} ${updated === 1 ? 'reference' : 'references'} in ${updatedFiles} ${updatedFiles === 1 ? 'file' : 'files'}`
          : `Moved to ${to}`,
      )
    } finally {
      if (bufferStore.isCurrent(expected)) setOpening(false)
    }
  }

  const refreshLiveFiles = useCallback(
    async (
      paths: string[],
      source: 'agent' | 'terminal' | 'git' = 'agent',
      expected = bufferStore.getSnapshot().scope,
    ) => {
      if (!bufferStore.isCurrent(expected)) return
      const id = expected.projectId
      if (!id) return
      const current = bufferStore.getSnapshot().file
      await Promise.all([
        loadFiles(id),
        source !== 'terminal' && loadProjects(),
      ])
      if (!bufferStore.isCurrent(expected)) return
      if (source !== 'terminal') void loadGit(id)
      if (!current || (paths.length && !paths.includes(current.path))) return
      const selected = bufferStore.getSnapshot().file
      if (
        selected?.path !== current.path ||
        selected.generation !== current.generation
      )
        return
      if (current.preview) {
        // Terminal polling supplies no changed paths. Keep the reader's page
        // and scroll position until a reported edit or an explicit reload.
        if (paths.includes(current.path))
          await openFile(id, current.path, undefined, undefined, {
            reload: true,
          })
        return
      }
      if (collaboration.manages(current.path)) {
        setAgentPendingFile((pending) =>
          pending === current.path ? null : pending,
        )
        return
      }
      let latest: { content: string; hash: string }
      try {
        latest = await api(
          `/api/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(current.path)}`,
        )
      } catch (error) {
        if (collaboration.manages(current.path)) return
        const now = bufferStore.getSnapshot().file
        if (error instanceof ApiError && error.status === 404) {
          if (
            bufferStore.isCurrent(expected) &&
            now?.path === current.path &&
            now.generation === current.generation &&
            now.hash === current.hash
          ) {
            bufferStore.detach(current.path)
            setAgentPendingFile(null)
          }
          return
        }
        throw error
      }
      const now = bufferStore.getSnapshot().file
      if (collaboration.manages(current.path)) return
      if (
        !bufferStore.isCurrent(expected) ||
        now?.path !== current.path ||
        now.generation !== current.generation
      )
        return
      if (latest.hash === now.hash) {
        if (now.content === now.savedContent)
          setAgentPendingFile((pending) =>
            pending === now.path ? null : pending,
          )
        return
      }
      if (latest.content === now.content) {
        // The file can become readable before this tab receives its save ACK.
        // Keep waiting for that receipt without claiming an outside conflict.
        setAgentPendingFile((pending) =>
          pending === now.path ? null : pending,
        )
        return
      }
      if (savePromise.current || now.content !== now.savedContent) {
        setAgentPendingFile(now.path)
        return
      }
      if (now.hash !== current.hash) return
      setFile((previous) =>
        previous?.path === current.path &&
        previous.generation === current.generation &&
        previous.hash === current.hash &&
        previous.content === previous.savedContent
          ? {
              ...previous,
              content: latest.content,
              savedContent: latest.content,
              hash: latest.hash,
            }
          : previous,
      )
      setAgentPendingFile(null)
      setNotice(
        source === 'terminal'
          ? 'Terminal edits refreshed'
          : source === 'git'
            ? 'Pulled files refreshed'
            : 'Agent edits updated live',
      )
    },
    [
      bufferStore,
      loadFiles,
      loadProjects,
      loadGit,
      openFile,
      setFile,
      collaboration.manages,
    ],
  )

  useEffect(() => {
    if (!terminalOpen) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        await refreshLiveFiles([], 'terminal', scope)
        if (!disposed) await loadProjects()
      } catch (error) {
        if (!disposed) setError(errorText(error))
      }
      if (!disposed) timer = setTimeout(() => void refresh(), 2000)
    }
    void refresh()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [
    terminalOpen,
    scope,
    project?.id,
    project?.status,
    refreshLiveFiles,
    loadProjects,
  ])

  async function openTerminal() {
    const expected = bufferStore.getSnapshot().scope
    const id = expected.projectId
    if (!id || terminalStartRequest.current) return
    terminalStartRequest.current = expected
    setStartingTerminal(true)
    try {
      await saveCompletely()
      requireScope(expected)
      setTerminalProjectId(id)
    } catch (error) {
      if (bufferStore.isCurrent(expected)) setError(errorText(error))
    } finally {
      if (terminalStartRequest.current === expected) {
        terminalStartRequest.current = null
        setStartingTerminal(false)
      }
    }
  }

  async function closeTerminal() {
    const opening = terminalOpening.current
    terminalOpening.current = null
    setTerminalProjectId(null)
    setTerminalActive(false)
    const id = terminalProjectId
    if (!id || opening?.projectId !== id) return
    try {
      await post(`/api/projects/${encodeURIComponent(id)}/terminal/stop`, {
        openingId: opening.openingId,
      })
      await loadProjects()
      if (projectIdRef.current !== id) return
      await refreshLiveFiles([], 'terminal', scope)
      void loadGit(id)
    } catch (error) {
      if (projectIdRef.current === id) setError(errorText(error))
    } finally {
      if (projectIdRef.current === id)
        setTerminalRecoveryVersion((value) => value + 1)
    }
  }

  async function retryPrepare() {
    if (!projectId) return
    if (project?.repositoryAuthenticationRequired) {
      setRepositoryAccessId(projectId)
      return
    }
    try {
      await prepareProject(projectId)
    } catch (error) {
      setError(errorText(error))
    }
  }

  function askSetup() {
    if (!project || !canAskSetup) return
    setSetupHelpRequest({
      id: ++setupHelpRequestId.current,
      projectId: project.id,
    })
    setToolsOpen(true)
    setSidebarOpen(false)
  }

  async function prepareProject(
    id: string,
    credentials?: RepositoryCredentials,
  ) {
    if (projectIdRef.current === id) await saveCompletely()
    const value = await post<Project>(
      `/api/projects/${encodeURIComponent(id)}/prepare`,
      credentials,
    )
    setProjects((previous) =>
      previous.map((item) => (item.id === value.id ? value : item)),
    )
  }

  function requestDelete(target: DeleteTarget) {
    setDeleteError('')
    setDeleteTarget(target)
  }
  async function showTrash() {
    setTrashOpen(true)
    setTrashError('')
    try {
      setTrashItems(await api<TrashItem[]>('/api/trash'))
    } catch (error) {
      setTrashError(errorText(error))
    }
  }
  async function deleteItem() {
    if (!deleteTarget || deleteBusy) return
    const target = deleteTarget
    setDeleteBusy(true)
    setDeleteError('')
    try {
      if (savePromise.current)
        throw new Error(
          'Wait for the current file save to finish before deleting.',
        )
      if (
        target.kind !== 'chat' &&
        projectIdRef.current === target.projectId &&
        bufferStore
          .drafts()
          .some(
            (buffer) =>
              !target.path ||
              buffer.path === target.path ||
              buffer.path.startsWith(target.path + '/'),
          )
      )
        throw new Error(
          'Save or discard unsaved changes in the files being deleted before moving them to Trash.',
        )
      const receipt = await post<TrashItem>(
        target.kind === 'chat'
          ? `/api/chats/${encodeURIComponent(target.chatId!)}/trash`
          : `/api/projects/${encodeURIComponent(target.projectId)}/trash`,
        {
          ...(target.path === undefined ? {} : { path: target.path }),
          ...(target.kind !== 'chat' ? { stopActive: true } : {}),
        },
      )
      setLastTrash({ ...receipt, name: target.name })
      const active = projectIdRef.current === target.projectId
      if (target.kind === 'chat') {
        window.dispatchEvent(new Event('lemex-chats-changed'))
      } else if (target.kind === 'project') {
        setJob((current) =>
          current?.projectId === target.projectId ? null : current,
        )
        if (active) {
          ++openRequest.current
          setFile(null)
          setFileListing(null)
          setFolders([])
          setGit(null)
          setProjectId(null)
          removeStoredValue('local', 'lemex-project')
        }
        const remaining = await loadProjects()
        if (active) setProjectId(remaining[0]?.id || null)
      } else if (active) {
        const before = bufferStore.getSnapshot()
        const current = before.file
        const index = current ? before.openPaths.indexOf(current.path) : -1
        const neighbors = [
          ...before.openPaths.slice(index + 1),
          ...before.openPaths.slice(0, index).reverse(),
        ]
        const removed =
          !!current &&
          (current.path === target.path ||
            current.path.startsWith(target.path + '/'))
        if (target.path) bufferStore.remove(target.path)
        if (removed) ++openRequest.current
        const updated = await loadProjects()
        if (
          updated.find((item) => item.id === target.projectId)?.status ===
          'ready'
        ) {
          const remaining = await loadFiles(target.projectId)
          await loadGit(target.projectId)
          if (
            removed &&
            bufferStore.isCurrent(before.scope) &&
            !bufferStore.getSnapshot().file
          ) {
            const snapshot = bufferStore.getSnapshot()
            const next = neighbors.find((path) => {
              const draft = snapshot.buffers.get(path)
              return (
                snapshot.openPaths.includes(path) &&
                (remaining.some((item) => item.path === path) ||
                  (draft && draft.content !== draft.savedContent))
              )
            })
            if (next) await openFile(target.projectId, next)
            if (
              bufferStore.isCurrent(before.scope) &&
              !bufferStore.getSnapshot().file
            ) {
              const fallback = remaining.find(
                (item) =>
                  !item.readOnly &&
                  item.path.endsWith('.lean') &&
                  item.path !== next,
              )
              if (fallback)
                await openFile(
                  target.projectId,
                  fallback.path,
                  undefined,
                  undefined,
                  { preview: !snapshot.openPaths.length },
                )
            }
          }
        }
      }
      setNotice('Moved to Trash')
      setDeleteTarget(null)
    } catch (error) {
      setDeleteError(errorText(error))
    } finally {
      setDeleteBusy(false)
    }
  }
  async function deleteForever(item: TrashItem) {
    await post(`/api/trash/${encodeURIComponent(item.trashId)}/delete-forever`)
    forgetTrash(
      new Set([item.trashId]),
      new Set(item.kind === 'project' ? [item.projectId] : []),
    )
    if (item.kind === 'chat' || item.kind === 'project')
      window.dispatchEvent(new Event('lemex-chats-changed'))
    setNotice('Permanently deleted')
  }
  function forgetTrash(ids: Set<string>, projectIds: Set<string>) {
    setTrashItems((previous) =>
      previous.filter(
        (entry) => !ids.has(entry.trashId) && !projectIds.has(entry.projectId),
      ),
    )
    setLastTrash((previous) =>
      previous &&
      (ids.has(previous.trashId) || projectIds.has(previous.projectId))
        ? null
        : previous,
    )
  }
  async function deleteAll(items: TrashItem[]) {
    const result = await post<TrashDeleteResult>('/api/trash/delete-all', {
      trashIds: items.map((item) => item.trashId),
    })
    const ids = new Set(result.deletedTrashIds)
    const projects = new Set(
      items
        .filter((item) => item.kind === 'project' && ids.has(item.trashId))
        .map((item) => item.projectId),
    )
    forgetTrash(ids, projects)
    try {
      setTrashItems(await api<TrashItem[]>('/api/trash'))
    } catch (error) {
      setTrashError(errorText(error))
    }
    if (result.deletedTrashIds.length)
      window.dispatchEvent(new Event('lemex-chats-changed'))
    setNotice(
      result.failures.length
        ? `Deleted ${ids.size} items from Trash`
        : 'Deleted all confirmed items from Trash',
    )
    return result
  }
  async function restoreItem(item: TrashItem) {
    if (restoring) return
    setRestoring(item.trashId)
    setTrashError('')
    try {
      await post(`/api/trash/${encodeURIComponent(item.trashId)}/restore`)
      const updated = await loadProjects()
      if (item.kind === 'chat')
        window.dispatchEvent(new Event('lemex-chats-changed'))
      else if (item.kind === 'project' && !projectIdRef.current)
        setProjectId(item.projectId)
      else if (
        projectIdRef.current === item.projectId &&
        updated.find((project) => project.id === item.projectId)?.status ===
          'ready'
      ) {
        const restoredFiles = await loadFiles(item.projectId)
        await loadGit(item.projectId)
        if (!fileRef.current) {
          const next = restoredFiles.find(
            (file) =>
              !file.readOnly &&
              (file.path === item.path ||
                file.path.startsWith(item.path + '/')) &&
              file.path.endsWith('.lean'),
          )
          if (next) await openFile(item.projectId, next.path)
        }
      }
      setTrashItems((previous) =>
        previous.filter((entry) => entry.trashId !== item.trashId),
      )
      setLastTrash((previous) =>
        previous?.trashId === item.trashId ? null : previous,
      )
      setNotice('Restored from Trash')
    } catch (error) {
      setTrashError(errorText(error))
    } finally {
      setRestoring(null)
    }
  }

  const draftNavigationDialog = pendingAction && (
    <DraftNavigationDialog
      files={
        navigationClosePath
          ? dirtyFiles.filter((file) => file.path === navigationClosePath)
          : dirtyFiles
      }
      closingFile={navigationClosePath}
      destination={navigationTarget}
      error={navigationError}
      saving={saving}
      onClose={() => setPendingAction(null)}
      onDiscard={() => void continueNavigation(false)}
      onSave={() => void continueNavigation(true)}
    />
  )

  const invitationNotice = invitationToken && (
    <div
      className="workspace-alert"
      role={invitationIssue ? 'alert' : 'status'}
    >
      <span>{invitationIssue || 'Opening shared project…'}</span>
      {invitationIssue && (
        <>
          <button
            className="button small secondary"
            onClick={() => setInvitationAttempt((value) => value + 1)}
          >
            Retry invitation
          </button>
          <button
            className="button small subtle"
            onClick={() => {
              forgetProjectInvitation(invitationToken)
              setInvitationToken((current) =>
                current === invitationToken ? null : current,
              )
              setInvitationIssue('')
            }}
          >
            Dismiss
          </button>
        </>
      )}
    </div>
  )

  const projectListNotice = !invitationToken && projectListError && (
    <div className="workspace-alert" role="alert">
      <span>Your project list could not load. {projectListError}</span>
      <button
        className="button small secondary"
        disabled={projectListLoading}
        onClick={() => setProjectListAttempt((value) => value + 1)}
      >
        Retry loading projects
      </button>
    </div>
  )

  if (authRequired && !session)
    return (
      <LoginScreen
        onSession={(value) => {
          setSession(value)
          setAuthRequired(false)
        }}
      />
    )
  if (session?.user.profileComplete === false)
    return (
      <>
        <AccountSetup
          session={session}
          onProfileSaved={acceptProfile}
          onSetUpProvider={() => setSettingsModal('provider')}
          onLogout={async () => {
            const result = await navigate(logout)
            if (result) throw result.error
          }}
          invitationNotice={invitationNotice}
        />
        {draftNavigationDialog}
        {authRequired && <SessionRecovery user={session.user} />}
      </>
    )
  if (!session)
    return (
      <main className="startup-screen">
        <Brand />
        {startupError ? (
          <>
            <h1>Cannot reach the workspace</h1>
            <p className="error-message">{startupError}</p>
            <button
              className="button primary"
              onClick={() => void loadSession()}
            >
              <Icon name="refresh" size={16} />
              Try again
            </button>
          </>
        ) : (
          <>
            <span className="spinner" />
            <p>Opening your workspace…</p>
          </>
        )}
      </main>
    )

  return (
    <div
      ref={setStudioElement}
      onClickCapture={(event) => {
        const anchor =
          event.target instanceof Element ? event.target.closest('a') : null
        if (!anchor) return
        const target = new URL(anchor.href, window.location.href)
        if (
          target.origin !== window.location.origin ||
          !/^\/api\/books\/(functional-programming|theorem-proving|reference)\/content\//.test(
            target.pathname,
          )
        )
          return
        event.preventDefault()
        setBookPageRequest({
          id: ++bookPageRequestId.current,
          url: target.pathname + target.hash,
        })
        setBooksMounted(true)
        setBooksOpen(true)
      }}
      className={`studio ${toolsOpen ? '' : 'tools-hidden'} ${toolsOpen && editorHidden ? 'editor-hidden' : ''} ${singleFileView ? 'single-file-mode' : ''}`}
      style={
        {
          '--sidebar-width': `${sidebarWidth}px`,
          '--assistant-width': `${assistantWidth}px`,
          '--files-size': `${filesPercent}%`,
          '--file-tree-size': `${fileTreePercent}%`,
          '--workbench-header-height': `${headerElement ? headerSize.height : 96}px`,
        } as CSSProperties
      }
    >
      <aside
        className={`sidebar ${sidebarOpen ? 'sidebar-open' : ''}`}
        aria-label="Files and projects"
      >
        <div className="sidebar-brand">
          <Brand />
          <button
            className="icon-button mobile-only"
            title="Close sidebar"
            aria-label="Close sidebar"
            onClick={() => setSidebarOpen(false)}
          >
            <Icon name="close" />
          </button>
        </div>
        <div ref={setNavigationElement} className="sidebar-navigation">
          <div
            ref={setSourceSectionsElement}
            className="sidebar-source-sections"
          >
            {!singleFileView && (
              <section className="sidebar-files-section" aria-label="Files">
                <div className="sidebar-section-title">
                  <span>Files</span>
                  <div>
                    <button
                      className="button small subtle"
                      onClick={() => setUploadProjectId(projectId)}
                      disabled={!projectCanEdit || project?.status !== 'ready'}
                      title="Upload local files or a folder"
                    >
                      Upload
                    </button>
                    <button
                      className="icon-button"
                      onClick={() => setNewEntryKind('file')}
                      disabled={
                        !projectCanEdit || !workspaceEditable || opening
                      }
                      title="New file"
                      aria-label="New file"
                    >
                      <Icon name="filePlus" size={16} />
                    </button>
                    {!singleFileMode && (
                      <button
                        className="icon-button"
                        onClick={() => {
                          setCreatedFolder(null)
                          setNewEntryKind('folder')
                        }}
                        disabled={
                          !projectCanEdit ||
                          !workspaceEditable ||
                          opening ||
                          !foldersAvailable
                        }
                        title={
                          !workspaceEditable
                            ? 'Choose a ready project to create a folder.'
                            : foldersAvailable === null
                              ? 'Loading folders…'
                              : foldersAvailable
                                ? 'New folder'
                                : 'Folder creation is unavailable. Refresh files to try again.'
                        }
                        aria-label="New folder"
                      >
                        <Icon name="folderPlus" size={16} />
                      </button>
                    )}
                    <button
                      className="icon-button"
                      onClick={() =>
                        projectId &&
                        void loadFiles(projectId).catch((error) =>
                          setError(errorText(error)),
                        )
                      }
                      disabled={!workspaceEditable}
                      title="Refresh files"
                      aria-label="Refresh files"
                    >
                      <Icon name="refresh" size={14} />
                    </button>
                  </div>
                </div>
                {files.length + folders.length > 8 && (
                  <div className="file-filter">
                    <Icon name="search" size={13} />
                    <input
                      aria-label="Filter files"
                      value={fileFilter}
                      onChange={(event) => setFileFilter(event.target.value)}
                      placeholder="Find a file or folder…"
                    />
                  </div>
                )}
                <FileBrowser
                  key={projectId}
                  files={files}
                  folders={folders}
                  projectName={project?.name}
                  revealFolder={createdFolder}
                  selectedPath={file?.path}
                  openingPath={
                    pendingFileOpen.current?.path ??
                    (sidebarOpeningPath?.scope === scope
                      ? sidebarOpeningPath.path
                      : undefined)
                  }
                  dirty={dirty}
                  dirtyPaths={dirtyPaths}
                  disabled={opening || saving}
                  filter={fileFilter}
                  ready={workspaceEditable}
                  writable={projectCanEdit}
                  onSelect={chooseFile}
                  onKeepOpen={keepFileOpen}
                  onDownload={(path) =>
                    project && void downloadFile(project, path)
                  }
                  onDownloadProject={() =>
                    project && void downloadArchive(project)
                  }
                  onDelete={(path, kind) =>
                    projectId &&
                    requestDelete({ projectId, path, name: path, kind })
                  }
                  playground={singleFileMode}
                  onRename={(path, kind) =>
                    projectId &&
                    !singleFileMode &&
                    setMoveTarget({
                      mode: 'rename',
                      path,
                      kind,
                      projectId,
                      userId: session.user.id,
                    })
                  }
                  onMove={(path, kind) =>
                    projectId &&
                    !singleFileMode &&
                    setMoveTarget({
                      mode: 'move',
                      path,
                      kind,
                      projectId,
                      userId: session.user.id,
                    })
                  }
                />
              </section>
            )}
            {file?.path.endsWith('.lean') && project?.status === 'ready' && (
              <>
                {!singleFileView && (
                  <ResizeHandle
                    label="Resize files and outline"
                    orientation="horizontal"
                    value={fileTreePercent}
                    min={fileTreeMinimum}
                    max={fileTreeMaximum}
                    onChange={setFileTreeSize}
                    onReset={() => setFileTreeSize(45)}
                    pixelsPerUnit={() => sourceSectionsSize.height / 100}
                    unit="percent"
                    className="outline-resize-handle"
                  />
                )}
                <ProofOutline
                  key={file.path}
                  declarations={currentEditorProof?.declarations || []}
                  status={currentEditorProof?.status || 'loading'}
                  target={currentEditorProof?.target || null}
                  error={currentEditorProof?.error}
                  disabled={!currentEditorProof || currentEditorProof.disabled}
                  readOnly={!!file.readOnly}
                  onSelect={(item) => {
                    setRevealProof({
                      id: ++proofRequestId.current,
                      target: {
                        path: file.path,
                        startLine: item.startLine,
                        endLine: item.endLine,
                        name: item.name,
                      },
                    })
                    setSidebarOpen(false)
                  }}
                  onFocus={(mode) =>
                    setFocusEditorRequest({
                      id: ++proofRequestId.current,
                      path: file.path,
                      mode,
                    })
                  }
                  onUseDeclaration={(declaration, mode) =>
                    setFocusEditorRequest({
                      id: ++proofRequestId.current,
                      path: file.path,
                      declaration,
                      mode,
                    })
                  }
                />
              </>
            )}
          </div>
          {!singleFileView && (
            <ResizeHandle
              label="Resize files and projects"
              orientation="horizontal"
              value={filesPercent}
              min={filesMinimum}
              max={filesMaximum}
              onChange={setFilesSize}
              onReset={() => setFilesSize(DEFAULT_LAYOUT.files)}
              pixelsPerUnit={() => navigationSize.height / 100}
              unit="percent"
              className="navigation-resize-handle"
            />
          )}
          <section className="sidebar-projects-section" aria-label="Workspaces">
            <WorkspaceList
              projects={projects}
              selectedId={projectId}
              disabled={opening || saving}
              onCreateProject={() => setProjectModal({})}
              onDownload={(item) => void downloadWorkspace(item)}
              onSelect={(id) =>
                navigate(async () => {
                  setProjectId(id)
                  setSidebarOpen(false)
                })
              }
              onDelete={(item) =>
                requestDelete({
                  projectId: item.id,
                  name: item.name,
                  kind: 'project',
                })
              }
              onRename={setRenameTarget}
              onShare={setSharingTarget}
              playgroundActions={
                <SingleFileActions
                  available={mathlibAvailable}
                  compact
                  busy={creatingSingleFile}
                  busySource={creatingPlaygroundSource}
                  preparationState={playgroundPreparation.state}
                  onRetry={() =>
                    void playgroundPreparation
                      .retry()
                      .catch((error) => setError(errorText(error)))
                  }
                  onCreate={startSingleFile}
                  onError={setError}
                />
              }
            />
          </section>
        </div>
        {!mobileLayout && (
          <ResizeHandle
            label="Resize file sidebar"
            orientation="vertical"
            value={sidebarWidth}
            min={180}
            max={Math.max(180, sidebarMaximum)}
            onChange={setSidebarSize}
            onReset={() => setSidebarSize(DEFAULT_LAYOUT.sidebar)}
            className="sidebar-resize-handle"
          />
        )}
        {gitProjectAvailable && (
          <div className="git-sidebar">
            <button
              className="git-source-entry"
              aria-label={`Source control, ${git?.repository === false ? 'not initialized' : git?.branch || 'Git status unavailable'}, ${git?.changes?.length || 0} changes`}
              title={`Source control${git?.branch ? ` · ${git.branch}` : ''}`}
              onClick={() => setGitOpen('changes')}
            >
              <Icon name="git" size={14} />
              <span className="git-branch">
                {git?.repository === false
                  ? 'Not initialized'
                  : git?.branch || 'Git'}
              </span>
              <span className="git-source-label">Source control</span>
              <span className="git-change-count">
                {git?.changes?.length || 0}
              </span>
            </button>
            <button
              className="icon-button"
              aria-label="Refresh Git status"
              title="Refresh Git status"
              onClick={() => projectId && void loadGit(projectId)}
            >
              <Icon name="refresh" size={13} />
            </button>
          </div>
        )}
        <div className="sidebar-footer">
          <button
            type="button"
            className="account-button"
            aria-label="Account settings"
            title="Account settings · Profile, API key, and assistant preferences"
            onClick={() => setSettingsModal('account')}
          >
            <span className="user-avatar">
              {session.user.name?.[0]?.toUpperCase() || 'U'}
            </span>
            <span className="account-summary">
              <span className="user-name">{session.user.name}</span>
              <span className="account-hint">Profile &amp; API key</span>
            </span>
          </button>
          <div className="sidebar-footer-actions">
            <button
              className="icon-button"
              title={theme === 'light' ? 'Use dark theme' : 'Use light theme'}
              aria-label={
                theme === 'light' ? 'Use dark theme' : 'Use light theme'
              }
              onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
            >
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={17} />
            </button>
            <button
              className="icon-button"
              aria-label="Open Trash"
              title="Open Trash"
              onClick={() => void showTrash()}
            >
              <Icon name="trash" size={16} />
            </button>
            <button
              className="logout-button"
              disabled={loggingOut}
              onClick={() => navigate(logout)}
            >
              {loggingOut ? 'Signing out…' : 'Sign out'}
            </button>
          </div>
        </div>
      </aside>
      {sidebarOpen && mobileLayout && (
        <button
          className="sidebar-backdrop"
          aria-label="Close project sidebar"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <main
        className="workbench"
        inert={toolsOpen && editorHidden}
        aria-hidden={toolsOpen && editorHidden}
      >
        <header ref={setHeaderElement} className="workbench-header">
          <button
            className="icon-button mobile-only"
            title="Open sidebar"
            aria-label="Open projects and files"
            onClick={() => setSidebarOpen(true)}
          >
            <Icon name="menu" />
          </button>
          <div className="workspace-title">
            <Icon name={singleFileMode ? 'file' : 'folder'} size={18} />
            <strong>{project?.name || 'Welcome'}</strong>
            {!singleFileMode && git?.branch && (
              <span className="branch-label">
                <Icon name="git" size={13} />
                {git.branch}
              </span>
            )}
            {gitProjectAvailable && project.repository && (
              <ToolbarAction
                className="workspace-publish"
                label="Publish"
                icon={<Icon name="git" size={14} />}
                onClick={() => setGitOpen('publish')}
                help={
                  <>
                    Save and commit your changes, then review a push to the
                    imported repository or your existing fork. After publishing,
                    open GitHub or GitLab to finish creating a pull request or
                    merge request.
                  </>
                }
              />
            )}
          </div>
          <div className="header-actions">
            {project && !singleFileMode && (
              <ToolbarAction
                label={projectAdmin ? 'Share' : 'View project participants'}
                icon={<Icon name="external" size={15} />}
                onClick={() => setSharingTarget(project)}
                help={
                  projectAdmin
                    ? 'Invite editors or viewers to this project. Your chats and provider settings stay private.'
                    : 'See who has access to this project and their roles.'
                }
              />
            )}
            {project?.accessRole && (
              <span className="tag">
                {projectAdmin ? 'Admin' : projectCanEdit ? 'Editor' : 'Viewer'}
              </span>
            )}
            <ToolbarAction
              label="Goals"
              onClick={() => setShowInfoview((value) => !value)}
              pressed={showInfoview}
              help={
                <>
                  Show Lean’s goals, local assumptions, and messages at your
                  cursor. Click inside a proof to see what remains to prove.
                </>
              }
            />
            <ToolbarAction
              label="Lemex"
              icon={<Icon name="bot" size={15} />}
              onClick={() => setToolsOpen((value) => !value)}
              pressed={toolsOpen}
              help="Show or hide your Lemex assistant. Ask questions about the project, work on proofs, and review its changes in chat."
            />
            {projectCanEdit && project?.status === 'ready' && (
              <ToolbarAction
                label="Terminal"
                icon={<Icon name="terminal" size={15} />}
                pressed={terminalOpen}
                disabled={startingTerminal}
                onClick={() => {
                  if (terminalOpen) closeTerminal()
                  else void openTerminal()
                }}
                help="Run commands in your private working copy. File changes sync with conflict checks. Terminal Git history stays private; use Source control to publish project history."
              />
            )}
            {projectCanEdit &&
              project?.status === 'ready' &&
              !singleFileMode && (
                <ToolbarAction
                  label="Refresh setup"
                  icon={<Icon name="refresh" size={14} />}
                  onClick={retryPrepare}
                  disabled={saving || !!(job && !terminalJob(job))}
                  help={
                    <>
                      Recheck the project’s Lean environment, reuse valid
                      compiled caches, and prepare missing libraries. If setup
                      still fails, Lemex repairs it automatically when enabled.
                      Your files and pinned versions are preserved. Stop active
                      checks and chats, and close the terminal first.
                    </>
                  }
                />
              )}
            <button
              className="icon-button"
              aria-label="Git connections"
              title="Git connections"
              onClick={() => setGitConnectionsOpen(true)}
            >
              <Icon name="git" size={17} />
            </button>
            <button
              className="icon-button"
              aria-label="Assistant settings"
              title="Assistant settings"
              onClick={() => setSettingsModal('account')}
            >
              <Icon name="settings" size={17} />
            </button>
          </div>
          <div className="workspace-search-row">
            <SearchPanel
              projectId={project?.status === 'ready' ? project.id : undefined}
              onOpenSource={setLibrarySource}
            />
            <ToolbarAction
              className="workspace-docs-action"
              label="Lean docs"
              icon={<Icon name="book" size={15} />}
              onClick={() => {
                setBooksMounted(true)
                setBooksOpen((value) => !value)
              }}
              pressed={booksOpen}
              help="Browse and search the local Lean books alongside your code. Use Ask Lemex to add the current chapter or selected passage to your message."
            />
          </div>
        </header>
        {projectId && (
          <TerminalRecoveries
            key={`terminal-recoveries:${session.user.id}:${projectId}`}
            projectId={projectId}
            active={terminalOpen && terminalActive}
            refreshKey={`${terminalRecoveryVersion}:${project?.accessRole || (project ? 'admin' : 'revoked')}`}
          />
        )}
        {projectCanEdit &&
          project?.status === 'ready' &&
          project.setupRepair?.status === 'completed' && (
            <div className="workspace-alert live-edit-alert">
              <span>
                Setup repaired by Lemex.{' '}
                {project.setupRepair.changes?.length || 0} configuration files
                updated.
              </span>
              <button
                className="button small subtle"
                onClick={() => setSetupDetails(true)}
              >
                Setup details
              </button>
            </div>
          )}
        {singleFileMode && !singleFileView && (
          <div className="workspace-alert">
            <span>
              This playground has additional files. They share its terminal
              workspace. Use Convert to project for empty folders and multi-file
              Lemex requests.
            </span>
          </div>
        )}
        {autosave.issue && dirty && (
          <div className="workspace-alert autosave-alert" role="status">
            <span>{autosave.issue.message}</span>
            <button
              className="button small secondary"
              disabled={
                saving || authRequired || !!reloadTarget || !!pendingAction
              }
              onClick={autosave.retry}
            >
              Retry save
            </button>
          </div>
        )}
        {agentPendingFile &&
          file?.path === agentPendingFile &&
          !file.unavailable && (
            <div className="workspace-alert live-edit-alert" role="status">
              <span>
                The saved file changed outside this editor. Your unsaved edits
                are preserved in this editor.
              </span>
              <button
                className="button small secondary"
                onClick={() =>
                  projectId &&
                  navigate(async () => {
                    await openFile(
                      projectId,
                      agentPendingFile,
                      undefined,
                      undefined,
                      {
                        reload: true,
                      },
                    )
                    setAgentPendingFile(null)
                  })
                }
              >
                Reload saved file
              </button>
              <button
                className="icon-button"
                aria-label="Dismiss live edit notice"
                onClick={() => setAgentPendingFile(null)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          )}
        {lastTrash && (
          <div className="trash-notice" role="status">
            <span>
              <strong>
                {lastTrash.name ||
                  lastTrash.path ||
                  lastTrash.projectName ||
                  'Project'}
              </strong>{' '}
              moved to Trash.
            </span>
            {canRestoreLastTrash ? (
              <>
                <button
                  className="button small secondary"
                  onClick={() => void restoreItem(lastTrash)}
                  disabled={!!restoring}
                >
                  Undo
                </button>
                <button
                  className="button small subtle"
                  onClick={() => void showTrash()}
                >
                  Open Trash
                </button>
              </>
            ) : (
              <span>Ask a project Admin to restore this item from Trash.</span>
            )}
            <button
              className="icon-button"
              aria-label="Dismiss deletion notice"
              onClick={() => setLastTrash(null)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        )}
        {trashError && !trashOpen && (
          <div className="workspace-alert" role="alert">
            {trashError}
          </div>
        )}
        {startupError && (
          <div className="workspace-alert" role="alert">
            <span>Could not refresh your workspace. {startupError}</span>
            <button
              className="button small secondary"
              disabled={sessionRefreshing}
              onClick={() => void loadSession()}
            >
              {sessionRefreshing ? 'Refreshing…' : 'Retry workspace refresh'}
            </button>
          </div>
        )}
        {invitationNotice}
        <StorageStatus
          key={`storage:${session.user.id}`}
          initial={session.storage}
          enabled={!authRequired}
        />
        {project?.legacyRecoveryReviewAvailable &&
          !project.fileRecoveryRequired &&
          (!project.accessRole || project.accessRole === 'admin') && (
            <LegacyRecoveryNotice
              key={`legacy-recovery:${session.user.id}:${project.id}`}
              project={project}
              onRecovered={(value) => {
                if (!bufferStore.isCurrent(scope) || value.id !== project.id)
                  return
                setProjects((previous) =>
                  previous.map((item) => (item.id === value.id ? value : item)),
                )
              }}
            />
          )}
        {collaboration.issue && project && (
          <div className="workspace-alert draft-protection-alert" role="status">
            <span>{collaboration.issue}</span>
            <DraftDownloads
              files={dirtyFiles.filter((file) => !file.unavailable)}
            />
          </div>
        )}
        <DetachedDraftNotice
          files={detachedFiles}
          canRecover={projectCanEdit && !saving && !singleFileMode}
          onRecover={(path) =>
            setRecoveryTarget({ path, scope, userId: session.user.id })
          }
        />
        {error && (
          <div className="workspace-alert" role="alert">
            <span>{error}</span>
            <button
              className="icon-button"
              onClick={() => setError('')}
              aria-label="Dismiss error"
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        )}
        {projectId && !project && (
          <div
            className="workspace-alert revoked-access-notice draft-protection-alert"
            role="status"
          >
            <span>
              Your access to this project has ended. Any drafts are kept in this
              tab. Download them before opening another project.
            </span>
            <DraftDownloads files={dirtyFiles} />
          </div>
        )}
        {project && projectListNotice}
        {!project &&
        !invitationToken &&
        (projectListLoading || projectListError) ? (
          <div className="welcome-state">
            {projectListLoading ? (
              <>
                <span className="spinner" />
                <output>Loading your projects…</output>
              </>
            ) : (
              <>
                <h1>Your projects could not load</h1>
                <p className="error-message" role="alert">
                  {projectListError}
                </p>
                <button
                  className="button primary"
                  onClick={() => setProjectListAttempt((value) => value + 1)}
                >
                  Retry loading projects
                </button>
              </>
            )}
          </div>
        ) : !project ? (
          <div className="welcome-state">
            <img className="welcome-mark" src="/leanflow-mark.svg" alt="" />
            <div className="eyebrow">A place to work on proofs</div>
            <h1>Start with your project.</h1>
            <p>
              Start a Mathlib Playground, bring a Lean repository, or create a
              workspace with Mathlib, CSLib, or Physlib. Your files and
              assistant sessions are saved in your workspace.
            </p>
            <SingleFileActions
              available={mathlibAvailable}
              busy={creatingSingleFile}
              busySource={creatingPlaygroundSource}
              preparationState={playgroundPreparation.state}
              onRetry={() =>
                void playgroundPreparation
                  .retry()
                  .catch((error) => setError(errorText(error)))
              }
              primary
              onCreate={startSingleFile}
              onError={setError}
            />
            <button
              className="button secondary"
              onClick={() => setProjectModal({})}
            >
              <Icon name="plus" size={17} />
              Import or create project
            </button>
            <div className="welcome-presets">
              {session.templates.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  aria-label={`Create a ${preset.name} project`}
                  onClick={() => setProjectModal({ preset: preset.id })}
                >
                  <Icon name="folder" size={18} />
                  <strong>{preset.name}</strong>
                  <span className="welcome-preset-description">
                    {preset.description}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : project.fileRecoveryRequired ? (
          <ProjectFileRecovery
            key={project.id}
            project={project}
            drafts={dirtyFiles}
            onRecovered={(value) => {
              if (!bufferStore.isCurrent(scope) || value.id !== project.id)
                return
              setProjects((previous) =>
                previous.map((item) => (item.id === value.id ? value : item)),
              )
            }}
          />
        ) : project.status === 'needs-setup' && !projectCanEdit ? (
          <div className="preparation-state">
            <h1>Project setup is pending</h1>
            <p>An editor needs to choose this project’s Lean environment.</p>
          </div>
        ) : project.status === 'needs-setup' ? (
          <ImportedProjectSetup
            key={project.id}
            project={project}
            templates={session.templates}
            onAskSetup={canAskSetup ? askSetup : undefined}
            onConfigured={(value) =>
              setProjects((previous) =>
                previous.map((item) => (item.id === value.id ? value : item)),
              )
            }
          />
        ) : !workspaceEditable ? (
          <div className="preparation-state">
            {project.status === 'preparing' ? (
              <>
                <span className="spinner large" />
                <h1>
                  {singleFileMode
                    ? `Opening ${project.name}`
                    : `Preparing ${project.name}`}
                </h1>
                <p>
                  {singleFileMode
                    ? 'Opening your private copy of the prepared Mathlib environment.'
                    : 'Setting up the Lean toolchain and project dependencies. You can return to another project while this runs.'}
                </p>
                {projectCanEdit && (
                  <button
                    className="button secondary"
                    disabled={stoppingSetup}
                    onClick={async () => {
                      setStoppingSetup(true)
                      try {
                        await post(
                          `/api/projects/${encodeURIComponent(project.id)}/prepare/stop`,
                        )
                        await loadProjects()
                      } catch (error) {
                        setError(errorText(error))
                      } finally {
                        setStoppingSetup(false)
                      }
                    }}
                  >
                    {stoppingSetup ? 'Stopping setup…' : 'Stop setup'}
                  </button>
                )}
              </>
            ) : (
              <>
                <h1>
                  {singleFileMode
                    ? 'Playground could not open'
                    : 'Project setup needs attention'}
                </h1>
                <p className="error-message">
                  {project.error || 'The environment could not be prepared.'}
                </p>
                {projectCanEdit && (
                  <button className="button primary" onClick={retryPrepare}>
                    <Icon name="refresh" size={16} />
                    {singleFileMode ? 'Retry opening' : 'Retry setup'}
                  </button>
                )}
              </>
            )}
            {projectCanEdit && !singleFileMode && (
              <ProjectSetupDetails
                project={project}
                onAskSetup={canAskSetup ? askSetup : undefined}
              />
            )}
          </div>
        ) : (
          <>
            {projectCanEdit && project.status === 'error' && (
              <div className="workspace-alert" role="status">
                <span>
                  {project.error}{' '}
                  {singleFileMode
                    ? 'Your file is preserved. Retry opening after Mathlib preparation is ready.'
                    : 'You can edit the setup files or retry.'}
                </span>
                <button
                  className="button small secondary"
                  disabled={saving}
                  onClick={retryPrepare}
                >
                  {singleFileMode ? 'Retry opening' : 'Retry setup'}
                </button>
              </div>
            )}
            {projectCanEdit && !singleFileMode && (
              <ProjectSetupPanel
                project={project}
                onAskSetup={canAskSetup ? askSetup : undefined}
              />
            )}
            <div className="file-toolbar">
              <FileTabs
                paths={openPaths}
                previewPath={previewPath}
                file={file}
                buffers={buffers}
                opening={opening}
                joining={!!file && collaboration.joining(file.path)}
                onSelect={(path) => {
                  if (bufferStore.isCurrent(scope))
                    void openFile(project.id, path)
                }}
                onClose={closeFileTab}
                onKeepOpen={keepFileOpen}
              />
              <div className="file-actions">
                {previewPath && previewPath === file?.path && (
                  <button
                    className="icon-button"
                    aria-label={`Keep ${previewPath} open`}
                    title="Keep open"
                    onClick={(event) => {
                      event.currentTarget
                        .closest('.file-toolbar')
                        ?.querySelector<HTMLButtonElement>(
                          '[role="tab"][aria-selected="true"]',
                        )
                        ?.focus()
                      keepFileOpen(previewPath)
                    }}
                  >
                    <Icon name="pin" size={15} />
                  </button>
                )}
                {isMarkdownPath(file?.path) && (
                  <button
                    className="button small secondary"
                    aria-pressed={markdownPreview}
                    onClick={() => setMarkdownPreview((current) => !current)}
                  >
                    {markdownPreview ? 'Edit Markdown' : 'Preview Markdown'}
                  </button>
                )}
                {paperLinkPath && (
                  <button
                    type="button"
                    className="button small secondary"
                    aria-expanded={paperLinksOpen}
                    aria-haspopup={mobileLayout ? 'dialog' : undefined}
                    aria-controls={
                      paperLinksOpen ? 'paper-links-panel' : undefined
                    }
                    onClick={() => setPaperLinksOpen((value) => !value)}
                  >
                    Paper links
                  </button>
                )}
                {(isHtmlFile(file?.path) || isSvgFile(file?.path)) && (
                  <button
                    className="button small secondary"
                    aria-pressed={showingMarkup}
                    disabled={previewBusy || opening}
                    onClick={() => {
                      if (file?.preview === 'html') {
                        const expected = bufferStore.getSnapshot().scope
                        const path = file.path
                        void openFile(project.id, path, undefined, undefined, {
                          reload: true,
                          editHtml: true,
                        }).then(() => {
                          const current = bufferStore.getSnapshot().file
                          if (
                            bufferStore.isCurrent(expected) &&
                            current?.path === path &&
                            !current.preview
                          )
                            setMarkupPreview(false)
                        })
                        return
                      }
                      if (markupPreview) {
                        setMarkupPreview(false)
                        return
                      }
                      const expected = bufferStore.getSnapshot().scope
                      const path = file?.path
                      setPreviewBusy(true)
                      void (async () => {
                        try {
                          if (dirty) await saveWorkspace()
                          if (
                            bufferStore.isCurrent(expected) &&
                            bufferStore.getSnapshot().file?.path === path
                          )
                            setMarkupPreview(true)
                        } catch (error) {
                          setError(errorText(error))
                        } finally {
                          setPreviewBusy(false)
                        }
                      })()
                    }}
                  >
                    {previewBusy
                      ? 'Saving…'
                      : `${showingMarkup ? (file?.readOnly ? 'View' : 'Edit') : 'Preview'} ${isHtmlFile(file?.path) ? 'HTML' : 'SVG'}${showingMarkup && file?.readOnly ? ' source' : ''}`}
                  </button>
                )}
                {singleFileMode && (
                  <>
                    {(!file || file.path === 'Main.lean') && (
                      <button
                        className="button small subtle"
                        disabled={!file || opening}
                        onClick={() =>
                          file &&
                          saveAs(
                            new Blob([file.content], {
                              type: 'text/plain;charset=utf-8',
                            }),
                            playgroundDownloadName(project.name),
                          )
                        }
                      >
                        Download .lean
                      </button>
                    )}
                    <button
                      className="button small subtle"
                      disabled={
                        !projectCanEdit ||
                        project.status === 'preparing' ||
                        convertingSingleFile
                      }
                      onClick={() => void convertSingleFile()}
                    >
                      {convertingSingleFile
                        ? 'Converting…'
                        : 'Convert to project'}
                    </button>
                  </>
                )}
                <button
                  className="button small secondary"
                  onClick={() =>
                    void saveFile().catch((error) => setError(errorText(error)))
                  }
                  disabled={
                    !projectCanEdit ||
                    !saveableFiles.length ||
                    saving ||
                    opening ||
                    file?.readOnly
                  }
                  title="Autosave is enabled. Ctrl+S or ⌘S saves now and keeps this tab open."
                >
                  <Icon name="save" size={14} />
                  {saving
                    ? 'Saving…'
                    : saveableFiles.length > 1
                      ? `Save all (${saveableFiles.length})`
                      : 'Save'}
                </button>
                {file && !file.readOnly && (
                  <button
                    className="button small subtle"
                    disabled={saving || opening}
                    onClick={() => setReloadTarget(file.path)}
                    aria-label="Reload file"
                    title="Reload file"
                  >
                    <Icon name="refresh" size={14} />
                  </button>
                )}
                <CheckControls
                  onCheck={(scope) => void check(scope)}
                  onStop={() => void stopCheck()}
                  disabled={!checkAvailable}
                  singleFile={singleFileMode}
                  starting={startingCheck}
                  activeJob={activeCheck}
                  stopping={stoppingCheck}
                />
              </div>
            </div>
            <div className="file-reading-layout">
              <div
                ref={setTexWorkspaceElement}
                id="file-editor-panel"
                role="tabpanel"
                aria-label={file?.path || 'File editor'}
                className={`file-reading-workspace ${readingFile ? 'reading' : ''} ${texVisible ? 'tex-reading' : ''} ${texVisible && texStacked ? 'tex-stacked' : ''}`}
                style={
                  { '--tex-source-size': `${texSourceSize}%` } as CSSProperties
                }
              >
                {project.status === 'ready' ? (
                  <LeanWorkspace
                    queuedFileCheck={
                      checkAvailable
                        ? {
                            submit: () => void check('file'),
                            inProgress: startingCheck || !!activeCheck,
                          }
                        : undefined
                    }
                    key={`editor:${project.id}`}
                    projectId={project.id}
                    fileListing={fileListing}
                    file={file?.preview ? null : file}
                    joining={!!file && collaboration.joining(file.path)}
                    buffers={buffers}
                    retainedPaths={retainedPaths}
                    bufferDiscardVersion={discardVersion}
                    bufferSaveVersion={saveVersion}
                    editorImportsVersion={project.editorImportsVersion}
                    savedPaths={savedPaths}
                    bufferRemoveVersion={removeVersion}
                    removedPaths={removedPaths}
                    onRenameSources={(sources) => {
                      requireScope(scope)
                      bufferStore.register(sources)
                    }}
                    onCollaborativeUndo={collaboration.undo}
                    onCollaborativeRedo={collaboration.redo}
                    collaborators={collaboration.peers}
                    onCollaborativeSelection={collaboration.setSelection}
                    theme={theme}
                    showInfoview={
                      showInfoview && !!file?.path.endsWith('.lean')
                    }
                    goalsSize={goalsSize}
                    onGoalsSizeChange={setGoalsSize}
                    revealTarget={revealProof || undefined}
                    revealPosition={revealPosition}
                    paperLinks={currentPaperLinks}
                    onOpenPaperLink={openPaperLocation}
                    onShowPaperLinks={showPaperLinks}
                    onProofStateChange={acceptEditorProof}
                    focusEditorRequest={focusEditorRequest}
                    onFocusEditorHandled={(id) =>
                      setFocusEditorRequest((current) =>
                        current?.id === id ? null : current,
                      )
                    }
                    onFocusProof={(target, mode) => {
                      if (!bufferStore.isCurrent(scope)) return
                      setProofFocus({
                        id: ++proofRequestId.current,
                        projectId: project.id,
                        target,
                        mode,
                      })
                      setToolsOpen(true)
                      setSidebarOpen(false)
                    }}
                    onState={(state, failureReason) => {
                      if (!bufferStore.isCurrent(scope)) return
                      setLeanState(state)
                      if (
                        failureReason ||
                        state === 'Lean connection failed' ||
                        state === 'Editor update failed'
                      )
                        recordFailure({
                          action: 'Lean editor',
                          code: state,
                          message:
                            failureReason ||
                            'Use Restart Lean to reconnect. Your open edits are kept.',
                        })
                    }}
                    onChange={(path, content) => {
                      if (bufferStore.isCurrent(scope))
                        bufferStore.change(path, content)
                    }}
                    onOpenFile={(path, line, column) => {
                      if (!bufferStore.isCurrent(scope)) return
                      const source = bufferStore.getSnapshot().file?.path
                      if (source && source !== path)
                        bufferStore.keepOpen(source)
                      const action = () =>
                        openFile(project.id, path, line, column)
                      if (bufferStore.getSnapshot().buffers.has(path))
                        void action().catch((error) =>
                          setError(errorText(error)),
                        )
                      else navigate(action, '', true)
                    }}
                    onOpenLibrary={(source) => {
                      if (bufferStore.isCurrent(scope)) setLibrarySource(source)
                    }}
                  />
                ) : (
                  <textarea
                    ref={setupEditor}
                    className="setup-file-editor"
                    aria-label="Project file content"
                    spellCheck={false}
                    readOnly={file?.readOnly || !file}
                    value={file?.content || ''}
                    onChange={(event) =>
                      setFile((current) =>
                        current
                          ? { ...current, content: event.target.value }
                          : current,
                      )
                    }
                  />
                )}
                {texVisible && (
                  <ResizeHandle
                    label="Resize LaTeX source and PDF"
                    orientation={texStacked ? 'horizontal' : 'vertical'}
                    value={texSourceSize}
                    min={20}
                    max={80}
                    onChange={setTexSourceSize}
                    onReset={() => setTexSourceSize(50)}
                    pixelsPerUnit={() =>
                      (texStacked
                        ? texWorkspaceSize.height
                        : texWorkspaceSize.width) / 100
                    }
                    unit="percent"
                    className="tex-resize-handle"
                  />
                )}
                {texFiles.length > 0 && (
                  <TexPanel
                    key={`tex:${project.id}`}
                    projectId={project.id}
                    files={texFiles}
                    currentPath={file?.path}
                    visible={texVisible}
                    buffers={buffers}
                    saving={saving}
                    saveVersion={saveVersion}
                    savedPaths={savedPaths}
                    dirtyPaths={dirtyPaths}
                    paperLinkRevision={paperLinkRevision}
                    save={saveWorkspace}
                    onOpenPaperLink={openPaperLocation}
                    onOpenFile={(path, line, column) => {
                      if (!bufferStore.isCurrent(scope)) return
                      const action = async () => {
                        const needsSetupReveal =
                          project.status !== 'ready' &&
                          bufferStore.getSnapshot().file?.path !== path
                        await openFile(project.id, path, line, column)
                        if (
                          needsSetupReveal &&
                          line &&
                          bufferStore.isCurrent(scope) &&
                          bufferStore.getSnapshot().file?.path === path
                        )
                          setRevealPosition({
                            id: ++proofRequestId.current,
                            path,
                            line,
                            column: column || 1,
                          })
                      }
                      if (bufferStore.getSnapshot().buffers.has(path))
                        void action().catch((error) =>
                          setError(errorText(error)),
                        )
                      else navigate(action, '', true)
                    }}
                  />
                )}
                {pdfPreview && file ? (
                  <PdfFileViewer
                    key={`pdf:${project.id}:${file.path}:${file.generation}`}
                    projectId={project.id}
                    path={file.path}
                    revision={
                      files.find(({ path }) => path === file.path)?.revision
                    }
                    revealPage={
                      paperPage?.path === file.path ? paperPage : undefined
                    }
                    paperLinks={currentPaperLinks}
                    keepLinkedReader={previousPaperLinks?.some(
                      ({ source, status }) =>
                        status === 'current' &&
                        source.path === file.path &&
                        'page' in source &&
                        !!source.quote?.trim(),
                    )}
                    onOpenPaperLink={openPaperLocation}
                  />
                ) : imagePreview && file ? (
                  <ImageFileViewer
                    key={`image:${project.id}:${file.path}:${file.generation}`}
                    projectId={project.id}
                    path={file.path}
                    revision={file.hash}
                  />
                ) : htmlPreview && file ? (
                  <HtmlFileViewer
                    key={`html:${project.id}:${file.path}:${file.generation}`}
                    projectId={project.id}
                    path={file.path}
                    revision={`${file.hash}:${files.find(({ path }) => path === file.path)?.revision ?? ''}`}
                  />
                ) : readingFile && file ? (
                  <MarkdownFilePreview
                    key={`markdown:${project.id}:${file.path}`}
                    projectId={project.id}
                    path={file.path}
                    content={file.content}
                    files={files}
                    onOpenFile={chooseFile}
                  />
                ) : null}
              </div>
              {paperLinksOpen && paperLinkPath && (
                <PaperLinksPanel
                  result={paperLinkResult}
                  previousLinks={previousPaperLinks}
                  onRefresh={refreshPaperLinks}
                  dirtyPaths={dirtyPaths}
                  onClose={mobileLayout ? closePaperLinks : undefined}
                  onOpen={(location) => {
                    if (mobileLayout) closePaperLinks()
                    openPaperLocation(location)
                  }}
                  onFindLinks={
                    projectCanEdit &&
                    assistantProjectAvailable &&
                    project.status !== 'preparing'
                      ? findPaperLinks
                      : undefined
                  }
                />
              )}
            </div>
            {job && outcome && (
              <section className={`build-output ${jobOpen ? 'expanded' : ''}`}>
                <button
                  className="build-caption"
                  aria-expanded={jobOpen}
                  onClick={() => setJobOpen((value) => !value)}
                >
                  <Icon name="log" size={14} />
                  <strong
                    title={job.checkScope === 'file' ? job.file : undefined}
                  >
                    {job.checkScope === 'file'
                      ? `File check${job.file ? ` · ${job.file}` : ''}`
                      : singleFileMode
                        ? 'File check'
                        : 'Project check'}
                  </strong>
                  <output aria-live="polite" className={`tag ${outcome.tone}`}>
                    {!terminalJob(job) && <span className="spinner" />}
                    {outcome.icon && <Icon name={outcome.icon} size={13} />}
                    {outcome.label}
                    {earlierFileResult && ' · earlier version'}
                  </output>
                  <Icon
                    name="chevron"
                    size={13}
                    style={{ transform: jobOpen ? 'rotate(90deg)' : undefined }}
                  />
                </button>
                {jobOpen && (
                  <>
                    {outcome.tone === 'warning' && (
                      <p className="field-help">
                        Review Lean’s warnings in the output below.
                      </p>
                    )}
                    {earlierFileResult && (
                      <p className="field-help">
                        Project files changed while Lean checked this saved
                        version. Select <b>{job.file}</b> and choose{' '}
                        <b>Check File</b> again to check current sources.
                      </p>
                    )}
                    {job.checkMethod === 'lake-check' && (
                      <p className="field-help">
                        Builds the default targets and independently checks
                        every project declaration and its full dependency chain
                        with Lean’s kernel. Unused declarations from imported
                        libraries are excluded. A selected file outside the
                        default targets also receives a compiler check.
                      </p>
                    )}
                    {job.checkMethod === 'lake-build' && (
                      <p className="field-help">
                        Uses the project’s pinned Lean compiler. This check does
                        not include an independent project kernel replay.
                      </p>
                    )}
                    {job.error && (
                      <p className="error-message" role="alert">
                        {job.error}
                      </p>
                    )}
                    <pre>
                      {job.log ||
                        (job.result
                          ? pretty(job.result)
                          : job.error || 'Waiting for Lean…')}
                    </pre>
                  </>
                )}
              </section>
            )}
          </>
        )}
        {terminalOpen && project && (
          <TerminalPanel
            key={`terminal:${session.user.id}:${project.id}`}
            projectId={project.id}
            projectName={project.name}
            needsPreparation={project.status !== 'ready'}
            theme={theme}
            beforeConnect={saveCompletely}
            onClose={closeTerminal}
            onOpeningChange={(openingId) => {
              if (bufferStore.isCurrent(scope))
                terminalOpening.current = { projectId: project.id, openingId }
            }}
            onStateChange={(active) => {
              if (!bufferStore.isCurrent(scope)) return
              setTerminalActive(active)
              setTerminalRecoveryVersion((value) => value + 1)
            }}
          />
        )}
        {booksMounted && (
          <BooksPanel
            open={booksOpen}
            canAsk={projectCanEdit && project?.status === 'ready'}
            pageRequest={bookPageRequest}
            onClose={closeBooks}
            onAsk={(text) => {
              if (!project || project.status !== 'ready') return
              setChatDraftRequest({
                id: ++chatDraftRequestId.current,
                projectId: project.id,
                text,
              })
              setToolsOpen(true)
              if (mobileLayout) setBooksOpen(false)
            }}
          />
        )}
        <WorkspaceStatusBar key={`status-bar:${session.user.id}`}>
          <span>
            <span
              className={`status-dot ${project?.status === 'ready' && leanState === 'Lean connected' ? '' : 'muted'}`}
            />
            {project?.status === 'ready'
              ? leanState || 'Connecting to Lean'
              : project?.status === 'needs-setup'
                ? 'Choose a Lean environment'
                : project
                  ? project.status
                  : 'Ready to open a project'}
          </span>
          <span className="statusbar-notice" role="status">
            {saving
              ? 'Saving…'
              : readOnlyDrafts
                ? 'Unsaved drafts · download to keep'
                : dirty
                  ? autosave.issue
                    ? autosave.issue.retrying
                      ? 'Waiting to save'
                      : 'Autosave paused'
                    : 'Autosave pending…'
                  : notice || (file ? 'All changes saved' : '')}
          </span>
          <span title={project?.toolchain}>
            {project?.toolchain?.replace('leanprover/lean4:', 'Lean ')}
          </span>
        </WorkspaceStatusBar>
      </main>
      <aside
        className={`tools-panel ${toolsOpen ? '' : 'closed'}`}
        aria-label="Lemex assistant"
      >
        {!mobileLayout && toolsOpen && !editorHidden && (
          <ResizeHandle
            label="Resize assistant panel"
            orientation="vertical"
            value={assistantWidth}
            min={280}
            max={Math.max(280, assistantMaximum)}
            onChange={setAssistantSize}
            onReset={() => setAssistantSize(DEFAULT_LAYOUT.assistant)}
            direction={-1}
            className="assistant-resize-handle"
          />
        )}
        <header className="tools-header">
          <div id="lemex-panel-title" className="tools-title">
            <Icon name="bot" size={16} />
            Lemex
          </div>
          <button
            type="button"
            className="button small subtle assistant-editor-toggle"
            onClick={() => setEditorHidden((value) => !value)}
            aria-pressed={editorHidden}
          >
            {editorHidden ? 'Show editor' : 'Hide editor'}
          </button>
          <button
            className="icon-button"
            onClick={() => setToolsOpen(false)}
            aria-label="Close tools panel"
            title="Close tools panel"
          >
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="tools-content" aria-labelledby="lemex-panel-title">
          <div className="tool-view">
            {session.lemex?.configured === false ? (
              <div className="tool-idle">
                <Icon name="bot" size={30} />
                <h2>Connect Lemex</h2>
                <p>Add your personal API key to open the Lemex assistant.</p>
                <button
                  type="button"
                  className="button primary"
                  onClick={() => setSettingsModal('provider')}
                >
                  Set up API key
                </button>
              </div>
            ) : assistantProjectAvailable ? (
              <AssistantPanel
                onOpenSettings={() => setSettingsModal('provider')}
                onOpenPdf={(pdf) =>
                  setPaperPdf({ ...pdf, scope, userId: session.user.id })
                }
                key={`${session.user.id}:${project.id}`}
                projectId={project.id}
                file={
                  binaryPreview || file?.unavailable ? undefined : file?.path
                }
                currentFile={file?.unavailable ? undefined : file?.path}
                files={assistantFiles}
                focusRequest={proofFocus || undefined}
                draftRequest={chatDraftRequest}
                onDraftRequestHandled={(id) =>
                  setChatDraftRequest((current) =>
                    current?.id === id ? null : current,
                  )
                }
                editorProof={currentEditorProof || undefined}
                onFocusEditor={(request) => {
                  if (!currentEditorProof) return
                  setFocusEditorRequest({
                    ...request,
                    id: ++proofRequestId.current,
                    path: currentEditorProof.path,
                  })
                }}
                onFocusHandled={(id) =>
                  setProofFocus((current) =>
                    current?.id === id ? null : current,
                  )
                }
                onOpenTarget={(target) => {
                  if (fileRef.current?.path === target.path) {
                    setRevealProof({ id: ++proofRequestId.current, target })
                  } else {
                    navigate(async () => {
                      await openFile(
                        project.id,
                        target.path,
                        target.startLine,
                        1,
                      )
                      if (projectIdRef.current === project.id)
                        setRevealProof({ id: ++proofRequestId.current, target })
                    })
                  }
                }}
                onDeleteChat={(chat) =>
                  requestDelete({
                    projectId: project.id,
                    chatId: chat.id,
                    name: chat.title,
                    kind: 'chat',
                  })
                }
                readOnly={file?.readOnly}
                canRun={projectCanEdit}
                runUnavailableReason={
                  project.status === 'preparing'
                    ? 'Project setup is running. You can keep a draft here. Stop setup or wait for it to finish before sending a new task or applying changes.'
                    : undefined
                }
                setupHelpRequest={setupHelpRequest}
                onSetupHelpHandled={(id) =>
                  setSetupHelpRequest((current) =>
                    current?.id === id ? null : current,
                  )
                }
                session={session}
                onModelsUpdated={acceptModels}
                dirty={dirty}
                dirtyFileCount={dirtyFiles.length}
                beforeRun={saveWorkspace}
                beforeApply={async () => {
                  requireScope(scope)
                  await beforeApply()
                }}
                onDiscard={async () => {
                  requireScope(scope)
                  await discardUnsavedEdits()
                }}
                onApplied={async () => {
                  if (bufferStore.isCurrent(scope)) await refreshAfterApply()
                }}
                onFilesUpdated={(paths) =>
                  refreshLiveFiles(paths, 'agent', scope)
                }
              />
            ) : (
              <div className="tool-idle">
                <Icon name="bot" size={30} />
                <h2>Your proof partner</h2>
                <p>
                  Open a prepared project to repair proofs, formalize
                  mathematics, and explore your library with Lemex.
                </p>
              </div>
            )}
          </div>
        </div>
        <footer className="tools-footer" title={session.lemex?.revision}>
          Lemex{session.lemex?.version ? ` ${session.lemex.version}` : ''}
          {session.lemex?.revision
            ? ` · ${session.lemex.revision.slice(0, 8)}`
            : ''}
          <span>Lean-checked candidates</span>
        </footer>
      </aside>
      {librarySource && projectId && (
        <LibrarySourceDialog
          projectId={projectId}
          request={librarySource}
          onClose={() => setLibrarySource(null)}
        />
      )}
      {paperPdf &&
        paperPdf.scope === scope &&
        paperPdf.userId === session.user.id &&
        projectId && (
          <PaperPdfDialog
            key={paperPdf.buildId}
            projectId={projectId}
            pdf={paperPdf}
            dirtyPaths={dirtyPaths}
            revision={JSON.stringify([saveVersion, paperLinkRevision])}
            onClose={() => setPaperPdf(null)}
            onOpen={(target) => {
              setPaperPdf(null)
              setEditorHidden(false)
              if (mobileLayout) setToolsOpen(false)
              openPaperLocation(target)
            }}
          />
        )}
      {deleteTarget && (
        <Dialog
          title={`Delete ${deleteTarget.kind === 'project' && projects.find((item) => item.id === deleteTarget.projectId)?.kind === 'single-file' ? 'playground' : deleteTarget.kind}?`}
          subtitle="Deleted items remain recoverable in Trash."
          busy={deleteBusy}
          onClose={() => setDeleteTarget(null)}
        >
          <div className="delete-confirmation">
            <p>
              Move <strong>{deleteTarget.name}</strong> to Trash?
            </p>
            {deleteTarget.kind === 'chat' && (
              <p>
                The conversation and its saved runs will be kept in Trash for
                recovery.
              </p>
            )}
            {deleteTarget.kind === 'folder' && (
              <p>This includes all files and subfolders inside it.</p>
            )}
            {deleteTarget.kind === 'project' && (
              <p>
                The project will leave the sidebar. Its files and saved runs are
                kept so you can restore it.
              </p>
            )}
            {deleteTarget.kind !== 'chat' && (
              <p>
                Active checks, Lemex runs, terminals, and project setup will
                stop automatically before the item moves to Trash.
              </p>
            )}
            {dirty &&
              deleteTarget.projectId === projectId &&
              dirtyFiles.some(
                (buffer) =>
                  deleteTarget.kind === 'project' ||
                  buffer.path === deleteTarget.path ||
                  buffer.path.startsWith(deleteTarget.path + '/'),
              ) && (
                <p className="review-note">
                  Save or discard unsaved edits in this item before moving it to
                  Trash. Edits in other files are kept.
                </p>
              )}
            {deleteError && (
              <p className="error-message" role="alert">
                {deleteError}
              </p>
            )}
          </div>
          <footer className="dialog-actions">
            <button
              className="button secondary"
              disabled={deleteBusy}
              onClick={() => setDeleteTarget(null)}
            >
              Cancel
            </button>
            <button
              className="button danger"
              disabled={deleteBusy}
              onClick={() => void deleteItem()}
            >
              {deleteBusy
                ? deleteTarget.kind === 'chat'
                  ? 'Moving…'
                  : 'Stopping and moving…'
                : 'Move to Trash'}
            </button>
          </footer>
        </Dialog>
      )}
      {trashOpen && (
        <TrashDialog
          items={trashItems}
          error={trashError}
          restoring={restoring}
          onRestore={restoreItem}
          onDeleteForever={deleteForever}
          onDeleteAll={deleteAll}
          onClose={() => setTrashOpen(false)}
        />
      )}
      {projectModal && (
        <ProjectModal
          templates={session.templates}
          repairAvailable={session.lemex?.configured === true}
          initialPreset={projectModal.preset}
          onOpenConnections={() => setGitConnectionsOpen(true)}
          onClose={() => setProjectModal(null)}
          onCreated={(created) => {
            setProjectModal(null)
            navigate(async () => acceptCreatedProject(created))
          }}
        />
      )}
      {repositoryAccessId && (
        <RepositoryCredentialsDialog
          repository={
            projects.find((item) => item.id === repositoryAccessId)?.repository
          }
          onClose={() => setRepositoryAccessId(null)}
          onOpenConnections={() => setGitConnectionsOpen(true)}
          onSubmit={(credentials) =>
            prepareProject(repositoryAccessId, credentials)
          }
        />
      )}
      {sharingTarget &&
        (!projects.find((item) => item.id === sharingTarget.id)?.accessRole ||
        projects.find((item) => item.id === sharingTarget.id)?.accessRole ===
          'admin' ? (
          <ProjectSharingDialog
            key={sharingTarget.id}
            project={sharingTarget}
            currentUserId={session.user.id}
            onChanged={async () => {
              await loadProjects()
            }}
            onClose={() => setSharingTarget(null)}
          />
        ) : (
          <ProjectParticipantsDialog
            key={sharingTarget.id}
            project={sharingTarget}
            currentUserId={session.user.id}
            onClose={() => setSharingTarget(null)}
          />
        ))}
      {renameTarget && (
        <RenameWorkspaceDialog
          project={renameTarget}
          onClose={() => setRenameTarget(null)}
          onRenamed={(updated) => {
            setProjects((previous) =>
              previous.map((item) =>
                item.id === updated.id ? { ...item, name: updated.name } : item,
              ),
            )
            setRenameTarget(null)
            setNotice(
              updated.kind === 'single-file'
                ? 'Playground renamed'
                : 'Project renamed',
            )
            void loadProjects().catch(() => {
              // The server has already saved and returned the new name.
            })
          }}
        />
      )}
      {uploadProjectId && uploadProjectId === projectId && (
        <UploadModal
          key={uploadProjectId}
          projectId={uploadProjectId}
          onClose={() => setUploadProjectId(null)}
          onUploaded={async () => {
            if (!bufferStore.isCurrent(scope)) return
            const updated = await loadProjects()
            if (!bufferStore.isCurrent(scope)) return
            if (
              updated.find((item) => item.id === uploadProjectId)?.status ===
              'ready'
            )
              await loadFiles(uploadProjectId)
            if (bufferStore.isCurrent(scope)) setNotice('Local files uploaded')
          }}
        />
      )}
      {setupDetails && project?.setupRepair && (
        <Dialog
          title="Project setup repair"
          onClose={() => setSetupDetails(false)}
        >
          <p>{project.setupRepair.message}</p>
          <p>
            Changed:{' '}
            {project.setupRepair.changes?.join(', ') ||
              'No configuration changes accepted'}
          </p>
          <p className="field-help">
            The original configuration is retained with repair{' '}
            {project.setupRepair.id}.
          </p>
          <pre className="setup-log">{project.log}</pre>
        </Dialog>
      )}
      {settingsModal && (
        <SettingsModal
          user={session.user}
          focusProvider={settingsModal === 'provider'}
          onProfileSaved={acceptProfile}
          onModelsUpdated={acceptModels}
          onProviderSaved={() => {
            void loadSession()
          }}
          onClose={() => setSettingsModal(null)}
          onSaved={() => setNotice('Assistant settings saved')}
        />
      )}
      {gitConnectionsOpen && (
        <GitConnectionsDialog onClose={() => setGitConnectionsOpen(false)} />
      )}
      {gitOpen && project && projectCanEdit && (
        <GitModal
          key={project.id}
          project={project}
          initialInfo={git}
          initialTab={gitOpen}
          dirty={dirty}
          localBlockedReason={
            job && !terminalJob(job)
              ? 'Finish or stop the active Lean check before changing source control.'
              : undefined
          }
          onSave={saveCompletely}
          onUpdated={acceptGit}
          onPulled={(result) =>
            refreshLiveFiles(result.paths || [], 'git', scope)
          }
          onClose={() => setGitOpen(null)}
          onOpenConnections={() => setGitConnectionsOpen(true)}
        />
      )}
      {reloadTarget && (
        <Dialog
          title="Reload saved file"
          busy={reloadBusy}
          onClose={() => {
            if (!reloadBusy) setReloadTarget(null)
          }}
        >
          <p>
            Discard unsaved changes in {reloadTarget} and reload its saved
            contents? Edits in other files are kept.
          </p>
          <footer className="dialog-actions">
            <button
              className="button secondary"
              disabled={reloadBusy}
              onClick={() => setReloadTarget(null)}
            >
              Cancel
            </button>
            <button
              className="button primary"
              disabled={reloadBusy}
              onClick={() => void reloadSavedFile(reloadTarget)}
            >
              Reload this file
            </button>
          </footer>
        </Dialog>
      )}
      {recoveryTarget &&
        project &&
        recoveryTarget.userId === session.user.id &&
        bufferStore.isCurrent(recoveryTarget.scope) && (
          <CreateEntryDialog
            key={`${project.id}:${recoveryTarget.path}`}
            kind="file"
            projectName={project.name}
            presetProject={!!project.preset}
            folders={folders}
            title="Save draft as a new file"
            actionLabel="Save a copy"
            initialName={(
              recoveryTarget.path.split('/').at(-1) || 'Draft.lean'
            ).replace(/(\.[^.]*)?$/, '-recovered$1')}
            onCreate={recoverDraft}
            onClose={() => setRecoveryTarget(null)}
          />
        )}
      {draftNavigationDialog}
      {newEntryKind &&
        project &&
        (newEntryKind === 'file' || !singleFileMode) && (
          <CreateEntryDialog
            kind={newEntryKind}
            projectName={project.name}
            presetProject={
              !singleFileMode &&
              !!project.preset &&
              !project.repository &&
              !project.uploaded
            }
            folders={folders}
            onCreate={(path) => createEntry(path, newEntryKind)}
            onClose={() => setNewEntryKind(null)}
          />
        )}
      {project &&
        !singleFileMode &&
        moveRequestCurrent(moveTarget, project.id, session.user.id) && (
          <MoveEntryDialog
            key={`${moveTarget.userId}:${moveTarget.projectId}:${moveTarget.path}`}
            mode={moveTarget.mode}
            subject={moveTarget}
            projectName={project.name}
            folders={folders}
            existing={
              new Set([...files.map((entry) => entry.path), ...folders])
            }
            onSubmit={(to, updateReferences) =>
              moveEntry(
                moveTarget.projectId,
                moveTarget.path,
                to,
                updateReferences,
              )
            }
            onClose={() => setMoveTarget(null)}
          />
        )}
      {authRequired && <SessionRecovery user={session.user} />}
    </div>
  )
}
