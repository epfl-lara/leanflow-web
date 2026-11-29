import { promises as fs } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import compression from 'compression'
import { WebSocketServer } from 'ws'
import { Auth, sameOrigin } from './auth.mjs'
import { installEntraAuthRoutes, loadEntraConfig } from './entra-auth.mjs'
import { authRequestJson, isPublicAuthRequest } from './auth-request-limits.mjs'
import {
  expectedSessionUser,
  requireBrowserSessionBinding,
  requireSessionUser,
} from './session-identity.mjs'
import { Runtime } from './runtime.mjs'
import { Terminals, validateTerminalOpeningId } from './terminals.mjs'
import { WorkspaceStore, validateRepository } from './workspaces.mjs'
import { GitConnections } from './git-connections.mjs'
import { loadConfig } from './config.mjs'
import { EventStore, JobManager } from './events.mjs'
import { loadClusterChecks } from './cluster/load.mjs'
import { eventStreamAdmission, streamRunEvents } from './event-stream.mjs'
import { staticAssets } from './static-assets.mjs'
import { TexBuildManager } from './tex-builds.mjs'
import { AgentManager } from './agents.mjs'
import { Settings } from './settings.mjs'
import { Providers, providerFor } from './providers.mjs'
import { providerRequestsFor } from './provider-requests.mjs'
import { ModelDiscovery } from './model-discovery.mjs'
import { ModelPreferences } from './model-preferences.mjs'
import { ChatStore } from './chats.mjs'
import { TrashManager } from './trash.mjs'
import { createChatTitleGenerator } from './chat-titles.mjs'
import { searchDeclarations } from './search.mjs'
import { LspFrames, validateClientUris } from './rpc.mjs'
import { leanTransport } from './lean-transport.mjs'
import { EditorAdmission } from './editor-admission.mjs'
import { editorStopped, queuedEditor } from './queued-editor.mjs'
import {
  EDITOR_QUEUE_METHOD,
  REPOSITORY_TREE_CHANGED,
} from '../shared/editor-queue.mjs'
import { LeanRequests } from './lean-requests.mjs'
import { LeanProgress } from './lean-progress.mjs'
import { LeanEditPolicy } from './lean-edit-policy.mjs'
import { LeanWidgetPolicy } from './lean-widget-policy.mjs'
import { ProjectActivity } from './project-activity.mjs'
import { acquireServerLease } from './lease.mjs'
import { repairProjectSetup, withSetupRepairDeadline } from './setup-repair.mjs'
import { GitPublisher } from './git-publish.mjs'
import { validateGitBranch } from './git-branches.mjs'
import { pdfDisposition } from './pdf-preview.mjs'
import { projectPaperLinks, projectTexPaperLinks } from './paper-links.mjs'
import { isPdfFile } from '../shared/file-previews.mjs'
import { readMediaPreview, sendMediaPreview } from './media-preview.mjs'
import { installProjectDownloadRoutes } from './project-downloads.mjs'
import { installProjectSharingRoutes } from './project-sharing.mjs'
import { ProjectDocuments } from './project-documents.mjs'
import { installTerminalRecoveryRoutes } from './terminal-recovery.mjs'
import {
  installLegacyRecoveryRoutes,
  recoveryIdleCheck,
} from './legacy-project-recovery-routes.mjs'
import { PROJECT_CONFIGURATION_FILES } from '../shared/project-configuration.mjs'
import { proofTargetReference } from './proof-target.mjs'
import { loadCapacity } from './capacity.mjs'
import { StorageCapacity, loadStorageCapacity } from './storage-capacity.mjs'
import { LeanBooks, installBookRoutes } from './lean-books.mjs'
import {
  sourceBodyKind,
  isSmallSourceBody,
  sourceRequestAdmission,
  sourceRequestHandler,
  finishSourceRequest,
} from './source-request-admission.mjs'
import {
  MAX_BATCH_JSON_BYTES,
  MAX_SOURCE_JSON_BYTES,
  SMALL_SOURCE_JSON_BYTES,
  MAX_UPLOAD_JSON_BYTES,
} from '../shared/source-limits.mjs'

const projectDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
)
const publicProject = (project) => {
  const { root: _root, ...rest } = project
  return rest
}
const publicJob = (job) => {
  const {
    snapshot: _snapshot,
    verificationRoot: _verificationRoot,
    pendingPaperSave: _pendingPaperSave,
    followupContexts: _followupContexts,
    owner: _owner,
    ...rest
  } = job
  return rest
}
const publicRunReceipt = (job) => {
  const { changes, liveChanges, ...rest } = publicJob(job)
  return {
    ...rest,
    changeCount: changes?.length || 0,
    liveChangeCount: liveChanges?.length || 0,
    changePaths: (changes || []).map((change) => change.path),
    liveChangePaths: (liveChanges || []).map((change) => change.path),
    ...(job.proofTarget
      ? { proofTarget: proofTargetReference(job.proofTarget) }
      : {}),
  }
}
const runMetadata = (job) => {
  const fields = [
    'id',
    'kind',
    'projectId',
    'chatId',
    'file',
    'currentFile',
    'outputFile',
    'files',
    'mode',
    'purpose',
    'model',
    'effort',
    'status',
    'createdAt',
    'updatedAt',
    'maxSeconds',
    'liveEdits',
    'liveRevision',
    'documentCheckAttempt',
    'liveUndone',
    'progress',
  ]
  const result = Object.fromEntries(
    fields
      .filter((key) => job[key] !== undefined)
      .map((key) => [key, job[key]]),
  )
  if (job.proofTarget)
    result.proofTarget = proofTargetReference(job.proofTarget)
  if (Array.isArray(job.liveChanges))
    result.liveChangePaths = job.liveChanges.map((change) => change.path)
  if (Array.isArray(job.changes))
    result.changePaths = job.changes.map((change) => change.path)
  return result
}
const chatTranscript = (job, eventCursor, reasoningBlocks) => ({
  ...runMetadata(job),
  prompt: job.prompt || '',
  message: job.message || '',
  messageBaseOffset: job.messageBaseOffset || 0,
  messageTruncated: !!job.messageTruncated,
  reasoningBlocks,
  reasoningHistoryAvailable: true,
  followups: (job.followups || []).map((entry) => ({
    ...entry,
    ...(entry.proofTarget
      ? { proofTarget: proofTargetReference(entry.proofTarget) }
      : {}),
  })),
  changeCount: job.changes?.length || 0,
  liveChangeCount: job.liveChanges?.length || 0,
  reasoningChars: job.reasoning?.length || 0,
  reasoningSummaryChars: job.reasoningSummary?.length || 0,
  logChars: job.log?.length || 0,
  ...(job.toolActivity
    ? {
        toolActivity: job.toolActivity.map(
          ({ input: _input, output: _output, ...step }) => step,
        ),
        toolActivityTruncated: !!job.toolActivityTruncated,
      }
    : {}),
  eventCursor,
  ...(job.usage ? { usage: job.usage } : {}),
  ...(job.verification
    ? {
        verification: Object.fromEntries(
          [
            'kind',
            'compiled',
            'complete',
            'kernelChecked',
            'reason',
            'editsAllowed',
            'informalization',
          ]
            .filter((key) => job.verification[key] !== undefined)
            .map((key) => [key, job.verification[key]]),
        ),
      }
    : {}),
  ...(job.error ? { error: job.error } : {}),
})

export async function createStudio({
  dataDir = process.env.STUDIO_DATA_DIR || path.join(projectDir, '.data'),
  runtime: suppliedRuntime,
  clusterChecks: suppliedClusterChecks,
  storage: suppliedStorage,
  config: suppliedConfig,
  gitConnections: suppliedGitConnections,
  titleGenerator: suppliedTitleGenerator,
  capacity = loadCapacity(),
  books = new LeanBooks(),
  modelDiscoverer,
  providerLimits,
  entraConfig = loadEntraConfig(),
  entraProviderFetch,
} = {}) {
  dataDir = path.resolve(dataDir)
  const workspaceDataDir = dataDir
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 })
  dataDir = await fs.realpath(dataDir)
  const storage =
    suppliedStorage ||
    new StorageCapacity({ dataDir, ...loadStorageCapacity() })
  const auth = new Auth(dataDir)
  await auth.init()
  const config = suppliedConfig || (await loadConfig(dataDir))
  if (providerLimits) config.providerLimits = providerLimits
  const providers = await new Providers(
    dataDir,
    auth.key,
    config.provider?.LEMEX_BASE_URL,
    config.redact,
  ).init()
  config.redact = providers.redact
  config.providerForUser = async (owner) => {
    const provider = providers.provider(owner)
    await providerRequestsFor(config).prepare(provider)
    return provider
  }
  const modelDiscovery = new ModelDiscovery({
    dataDir,
    config,
    providers,
    ...(modelDiscoverer ? { discover: modelDiscoverer } : {}),
  })
  config.modelsForUser = (owner, options) => modelDiscovery.get(owner, options)
  const modelPreferences = new ModelPreferences(dataDir)
  const runtime =
    suppliedRuntime ||
    new Runtime({
      dataDir,
      scope: 'server',
      maxConcurrent: capacity.workers,
      interactiveReserved: capacity.interactiveWorkers,
      batchReserved: capacity.batchWorkers,
      maxQueue: capacity.workerQueue,
      cpus: capacity.workerCpus,
      memory: capacity.workerMemory,
      memoryBudget: capacity.workerMemoryBudget,
      editorMemory: capacity.editorMemory,
      editorCpus: capacity.editorCpus,
      batchMemoryReserved: capacity.batchMemoryReserved,
      kernelExportMaxBytes: capacity.kernelExportMaxBytes,
      storage,
    })
  await runtime.init()
  let clusterChecks = suppliedClusterChecks || null
  try {
    if (suppliedClusterChecks === undefined)
      clusterChecks = await loadClusterChecks({ dataDir, runtime })
  } catch {
    console.warn(
      '[LeanFlow cluster] Distributed checks are unavailable. Local serving remains active; inspect the private cluster configuration and worker image.',
    )
  }

  const effectiveInteractive = runtime.info().workloads?.interactiveLimit
  if (
    Number.isSafeInteger(effectiveInteractive) &&
    effectiveInteractive < capacity.editors
  )
    console.warn(
      `[LeanFlow capacity] Interactive workers allow ${effectiveInteractive} concurrent editors and terminals; STUDIO_MAX_EDITORS is ${capacity.editors}. Worker reservations and the memory budget still apply. Close unused sessions or review the worker capacity settings.`,
    )
  let playgroundPreparation = Promise.resolve()
  const preparePlayground = () => {
    if (runtime.preparePresetEnvironment && runtime.templateRoot('mathlib'))
      playgroundPreparation = storage
        .withReservation({}, () => runtime.preparePresetEnvironment('mathlib'))
        .catch((error) => {
          console.warn(
            'Mathlib Playground preparation failed:',
            config.redact(error.message),
          )
        })
  }
  const playgroundState = () => ({
    state:
      runtime.templates().find((preset) => preset.id === 'mathlib')
        ?.playgroundState || 'unavailable',
  })
  preparePlayground()
  // Startup stays responsive while shared, pinned library caches are prepared.
  // Injected runtimes are controlled by their caller (for example fixtures).
  const presetPreparation = suppliedRuntime
    ? Promise.resolve()
    : (async () => {
        if (!runtime.info().ready) return
        try {
          await runtime.leanReleases.refresh(
            runtime.presetInstaller.controller.signal,
          )
        } catch (error) {
          console.warn(
            'Using cached Lean releases:',
            config.redact(error.message),
          )
        }
        if (runtime.stopping || process.env.STUDIO_AUTO_PREPARE_PRESETS === '0')
          return
        await storage.withReservation(
          { signal: runtime.presetInstaller.controller.signal },
          () =>
            runtime.presetInstaller.prepareAll({
              onProgress: (id, message) =>
                console.info(`Preset ${id}:`, config.redact(message)),
              onReady: (id) => {
                if (id === 'mathlib') preparePlayground()
              },
            }),
        )
      })().catch((error) =>
        console.warn(
          'Preset preparation failed:',
          config.redact(error.message),
        ),
      )
  const gitConnections =
    suppliedGitConnections ||
    (await new GitConnections({ dataDir, validateRepository }).init())
  const gitIdentity = async (owner) => {
    const { identity } = await gitConnections.get(owner)
    return {
      name:
        identity.name ||
        auth.users.find((user) => user.id === owner)?.name ||
        owner,
      email: identity.email || `${owner}@lemex-web.local`,
    }
  }
  const workspaces = new WorkspaceStore({
    dataDir: workspaceDataDir,
    runtime,
    onRepositoryReady: (project) =>
      clusterChecks?.prepareRepository?.(project, { afterSetup: true }),
    setupBuildTimeoutMs: capacity.setupBuildTimeoutMs,
    storage,
    referenceUpdateCapacity: {
      maxConcurrent: capacity.sourceRequests ?? 2,
      maxPerUser: capacity.sourceRequestsPerUser ?? 1,
      maxQueued: capacity.workerQueue ?? 24,
    },
    gitCredentials: (owner, repository) =>
      gitConnections.credentials(owner, repository),
  })
  await workspaces.init()
  workspaces.memberships.isActiveUser = (actor) => auth.isActive(actor)
  workspaces.assertActorActive = (actor) => {
    if (!auth.isActive(actor))
      throw Object.assign(new Error('Account access is no longer available.'), {
        status: 404,
      })
  }
  const isAuthenticated = (request, actor) =>
    auth.identify(request)?.id === actor
  const projectDocuments = new ProjectDocuments({
    workspaces,
    isAuthenticated,
    displayName: (actor) =>
      auth.users.find((user) => user.id === actor)?.name || actor,
  })
  const events = new EventStore(dataDir),
    settings = new Settings(dataDir)
  const chats = new ChatStore({
    dataDir,
    workspaces,
    events,
    redact: config.redact,
    titleGenerator: suppliedTitleGenerator || createChatTitleGenerator(config),
  })
  await chats.init()
  const texBuilds = new TexBuildManager({
    dataDir,
    events,
    runtime,
    workspaces,
    assertCanStart: (owner, projectId) => requireNoGit(projectId, owner),
  })
  await texBuilds.init()
  const agents = new AgentManager({
    gitContext: (owner, projectId, options) =>
      publisher.agentContext(owner, projectId, options),
    gitConnections,
    gitIdentity,
    texBuilds,
    runtime,
    workspaces,
    events,
    config,
    settings,
    chats,
    books,
    assertCanStart: (owner, projectId) => requireNoGit(projectId, owner),
    maxConcurrent: capacity.agents,
    maxQueue: capacity.agentQueue,
    maxQueuePerUser: capacity.agentQueuePerUser ?? 4,
  })
  await agents.recoverInformalizationSaves()
  workspaces.setupRepair = async (args) =>
    agents.runSetupRepair(
      (signal, providerReservation) =>
        withSetupRepairDeadline(
          (boundedSignal) =>
            repairProjectSetup({
              runtime,
              config,
              ...args,
              signal: boundedSignal,
              providerReservation,
            }),
          { signal, timeoutMs: capacity.setupRepairTimeoutMs },
        ),
      {
        signal: args.signal,
        owner: args.owner,
        provider: await providerFor(config, args.owner),
        onQueued: () => args.onProgress?.('waiting-for-repair'),
        onProviderQueued: (message) => {
          args.onProgress?.('waiting-for-rcp')
          args.onOutput?.(message + '\n')
        },
        onStarted: () => args.onProgress?.('repairing-setup'),
      },
    )
  const jobs = new JobManager({
    runtime,
    workspaces,
    events,
    checkTimeoutMs: capacity.checkTimeoutMs,
    checkExecutor: clusterChecks,
  })
  const activity = new ProjectActivity({
    texBuilds,
    events,
    jobs,
    agents,
    workspaces,
    runtime,
  })
  const app = express(),
    server = http.createServer(app),
    sockets = new Set(),
    socketProjects = new Map(),
    socketActors = new Map()
  let localEditors = 0
  const totalEditorCapacity = (remoteSlots) =>
    Math.min(capacity.editors + remoteSlots, capacity.totalEditors ?? Infinity)
  const editorAdmission = new EditorAdmission({
    capacity: () =>
      totalEditorCapacity(
        clusterChecks?.editorAdmissionCapacity?.() ??
          clusterChecks?.editorCapacity() ??
          0,
      ),
    maxPerUser: capacity.editorsPerUser ?? capacity.editors,
    maxPerProject: capacity.editorsPerProject,
    maxQueued: capacity.editorQueue ?? 128,
    maxQueuedPerUser: capacity.editorQueuePerUser ?? 3,
    maxWaitMs: capacity.editorQueueWaitMs ?? 60 * 60_000,
  })
  const closeProjectEditors = (projectId) => {
    for (const ws of sockets)
      if (socketProjects.get(ws) === projectId)
        ws.close(1012, 'Project configuration changed. Retry setup.')
  }
  const configurationPaths = new Set(PROJECT_CONFIGURATION_FILES)
  const unsubscribeConfigurationChanges = workspaces.subscribeChanges(
    (event) => {
      if (!event.paths.some((filename) => configurationPaths.has(filename)))
        return
      const project = workspaces.db
        .prepare(
          "SELECT json_extract(data,'$.needsPreparation') AS needsPreparation FROM projects WHERE id=?",
        )
        .get(event.projectId)
      if (project?.needsPreparation) closeProjectEditors(event.projectId)
    },
  )
  const origin = process.env.STUDIO_ORIGIN
  const terminals = new Terminals({
    runtime,
    capacity,
    workspaces,
    gitConnections,
    gitIdentity,
    redact: config.redact,
    isAuthenticated,
  })
  let publisher
  const requireNoGit = (
    projectId,
    owner,
    { includeArchived = false, ignoreStopping = false } = {},
  ) => {
    if (includeArchived) {
      try {
        workspaces.get(projectId, owner)
      } catch (error) {
        if (
          error.status !== 404 ||
          !workspaces.db
            .prepare(
              "SELECT 1 FROM projects AS p JOIN project_members AS m ON m.project=p.id WHERE p.id=? AND m.user=? AND m.role='admin'",
            )
            .get(projectId, owner)
        )
          throw error
      }
    } else workspaces.get(projectId, owner)
    if (!ignoreStopping) activity.assertCanStart(owner, projectId)
    if (publisher?.busy.has(projectId))
      throw Object.assign(
        new Error(
          'Wait for the current Git operation before starting other project work.',
        ),
        { status: 409 },
      )
  }
  const requireNoRun = (projectId, owner, { ignoreGit = false } = {}) => {
    if (!ignoreGit) requireNoGit(projectId, owner)
    else activity.assertCanStart(owner, projectId)
    terminals.assertIdle(projectId, { actor: owner })
    const active = events.db
      .prepare(
        "SELECT owner FROM jobs WHERE json_extract(payload,'$.projectId')=? AND (json_extract(payload,'$.status') IN ('queued','starting','running','stopping','verifying','preparing') OR json_extract(payload,'$.cleanupFailed')=1) ORDER BY owner<>? DESC LIMIT 1",
      )
      .get(projectId, owner)
    if (active)
      throw Object.assign(
        new Error(
          active.owner !== owner
            ? 'Another collaborator has active work in this project. Wait for it to finish before changing the project environment.'
            : 'Stop active Lean checks, TeX builds, and Lemex runs before changing the project environment.',
        ),
        { status: 409 },
      )
  }
  const requireNoActiveWork = (
    projectId,
    owner,
    {
      ignoreStopping = false,
      ignoreTerminalRunId,
      ignoreJobId,
      action = 'deleting or restoring project data',
    } = {},
  ) => {
    requireNoGit(projectId, owner, { includeArchived: true, ignoreStopping })
    terminals.assertIdle(projectId, {
      ignoreRunId: ignoreTerminalRunId,
      actor: owner,
    })
    const active = events.db
      .prepare(
        "SELECT owner FROM jobs WHERE json_extract(payload,'$.projectId')=? AND id<>? AND (json_extract(payload,'$.status') IN ('queued','starting','running','stopping','verifying','preparing') OR json_extract(payload,'$.cleanupFailed')=1) ORDER BY owner<>? DESC LIMIT 1",
      )
      .get(projectId, ignoreJobId || '', owner)
    if (active || workspaces.jobs.has(projectId))
      throw Object.assign(
        new Error(
          (active && active.owner !== owner) ||
            (workspaces.jobs.has(projectId) &&
              workspaces.preparationActors.get(projectId) !== owner)
            ? 'Another collaborator has active work in this project. Wait for it to finish before moving project data.'
            : `Stop active Lean checks, TeX builds, and Lemex runs, and wait for project preparation, before ${action}.`,
        ),
        { status: 409 },
      )
  }
  workspaces.assertConfigurationIdle = (
    id,
    actor,
    { terminalRunId, agentRunId } = {},
  ) =>
    requireNoActiveWork(id, actor, {
      ignoreTerminalRunId: terminalRunId,
      ignoreJobId: agentRunId,
      action: 'updating project configuration',
    })
  const trash = new TrashManager({
    texBuilds,
    workspaces,
    chats,
    events,
    assertIdle: requireNoActiveWork,
    redact: config.redact,
  })
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    if (/^\/api(?:\/|$)/i.test(req.path))
      res.setHeader('Cache-Control', 'no-store')
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (!sameOrigin(req, origin))
        return res.status(403).json({
          error: origin
            ? 'This address is not enabled for sign-in or changes. Open the configured workspace address.'
            : 'This address is not enabled for sign-in or changes. Ask the server administrator to configure the public HTTPS address (STUDIO_ORIGIN).',
        })
      if (!req.is('application/json'))
        return res.status(415).json({ error: 'Send this request as JSON.' })
    }
    next()
  })
  // Public account requests have their own small, bounded parser.
  app.use(authRequestJson())
  const entraAuth = installEntraAuthRoutes(app, {
    auth,
    config: entraConfig,
    providerFetch: entraProviderFetch,
  })
  // Protected requests authenticate before allocating a source/upload body.
  app.use('/api', (req, res, next) => {
    const publicAccountRequest = isPublicAuthRequest(req)
    if (publicAccountRequest && /^\/login\/?$/i.test(req.path)) return next()
    const expectedUser = expectedSessionUser(req)
    req.user = auth.identify(req)
    if (publicAccountRequest && !req.user) return next()
    if (!req.user)
      return res
        .status(401)
        .json({ error: 'Sign in with your collaborator access token.' })
    requireSessionUser(req.user, expectedUser)
    if (req.method !== 'GET' || !/^\/session\/?$/i.test(req.path))
      requireBrowserSessionBinding(req, expectedUser)
    next()
  })
  const ordinaryJson = express.json({ limit: SMALL_SOURCE_JSON_BYTES })
  const sourceParsers = {
    source: express.json({ limit: MAX_SOURCE_JSON_BYTES }),
    batch: express.json({ limit: MAX_BATCH_JSON_BYTES }),
    upload: express.json({ limit: MAX_UPLOAD_JSON_BYTES }),
  }
  app.use(
    sourceRequestAdmission({
      bulk: capacity.sourceRequests ?? 2,
      bulkPerUser: capacity.sourceRequestsPerUser ?? 1,
      small: capacity.smallSourceRequests ?? 8,
      smallPerUser: capacity.smallSourceRequestsPerUser ?? 2,
    }),
  )
  app.use((req, res, next) => {
    if (isPublicAuthRequest(req)) return next()
    const kind = sourceBodyKind(req)
    const parser =
      !kind || isSmallSourceBody(req) ? ordinaryJson : sourceParsers[kind]
    parser(req, res, next)
  })
  app.get('/health', (_req, res) =>
    res.json({ ok: true, runtime: runtime.info().ready }),
  )
  app.post('/api/login', async (req, res) => {
    const user = await auth.login(
      req.body?.token,
      req.socket.remoteAddress || 'unknown',
    )
    // Recovery preserves unsaved buffers belonging to the current account.
    // Check the authenticated identity before replacing the browser cookie.
    if (
      req.body?.expectedUserId !== undefined &&
      req.body.expectedUserId !== user.id
    )
      return res.status(409).json({
        error:
          'This token belongs to a different account. Use the access token for the workspace you have open.',
      })
    if (req.body.apiKey !== undefined) {
      const base = providers.selection(user.id, req.body)
      const key = await providers.validate(req.body.apiKey, undefined, base)
      await providers.save(user.id, key, base)
    }
    res.setHeader(
      'Set-Cookie',
      auth.cookie(user, !!origin?.startsWith('https:')),
    )
    res.json({ user: auth.public(user) })
  })
  app.post('/api/logout', (_req, res) => {
    res.setHeader(
      'Set-Cookie',
      'lemex_web=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
    )
    res.json({ ok: true })
  })
  // Only explicit browser activity renews sign-in. Polls and event streams must
  // not keep an unattended account signed in indefinitely.
  app.post('/api/session/activity', (req, res) => {
    if (
      !req.body ||
      typeof req.body !== 'object' ||
      Array.isArray(req.body) ||
      Object.keys(req.body).length
    )
      throw Object.assign(
        new Error('Send an empty JSON object to renew your session.'),
        { status: 400 },
      )
    res.setHeader(
      'Set-Cookie',
      auth.cookie(req.user, !!origin?.startsWith('https:')),
    )
    res.json({ ok: true })
  })
  app.put('/api/profile', async (req, res) =>
    res.json(await auth.updateProfile(req.user, req.body)),
  )
  app.get('/api/templates', (_req, res) => res.json(runtime.templates()))
  app.get('/api/storage', async (_req, res) =>
    res.json(await storage.status({ refresh: true })),
  )
  app.get('/api/session', async (req, res) => {
    let modelAccess
    try {
      modelAccess = await modelDiscovery.get(req.user.id)
    } catch (error) {
      modelAccess = {
        models: [],
        defaultModel: null,
        modelError: config.redact(error.message),
        modelErrorRetryable: error.status === 429,
      }
    }
    res.json({
      user: auth.public(req.user),
      eventTransport:
        process.env.STUDIO_EVENT_TRANSPORT === 'poll' ? 'poll' : 'sse',
      capacity: {
        ...capacity,
        editors: totalEditorCapacity(clusterChecks?.editorCapacity() ?? 0),
        editorAdmission: editorAdmission.info(),
      },
      runtime: runtime.info(),
      storage: await storage.status(),
      models: modelAccess.models,
      savedModels: await modelPreferences.get(req.user.id, modelAccess),
      defaultModel: modelAccess.defaultModel,
      modelsUpdatedAt: modelAccess.modelsUpdatedAt || null,
      templates: runtime.templates(),
      lemex: {
        ...config.lemex,
        ...providers.status(req.user.id),
        modelError: modelAccess.modelError || null,
        modelErrorRetryable: !!modelAccess.modelErrorRetryable,
      },
    })
  })
  const publicModels = async (owner, access) => ({
    models: access.models,
    defaultModel: access.defaultModel,
    modelsUpdatedAt: access.modelsUpdatedAt,
    savedModels: await modelPreferences.get(owner, access),
    providerId: access.providerId,
    isRcp: access.isRcp,
  })
  app.get('/api/models', async (req, res) =>
    res.json(
      await publicModels(req.user.id, await modelDiscovery.get(req.user.id)),
    ),
  )
  app.post('/api/models/refresh', async (req, res) =>
    res.json(
      await publicModels(
        req.user.id,
        await modelDiscovery.get(req.user.id, { refresh: true }),
      ),
    ),
  )
  app.put('/api/models/preferences', async (req, res) => {
    const access = await modelDiscovery.get(req.user.id)
    await modelPreferences.save(req.user.id, req.body?.savedModels, access)
    res.json(await publicModels(req.user.id, access))
  })
  app.get('/api/provider', (req, res) =>
    res.json(providers.status(req.user.id)),
  )
  app.put('/api/provider', async (req, res) => {
    const base = providers.selection(req.user.id, req.body)
    const key = await providers.validate(req.body?.apiKey, undefined, base)
    res.json(await providers.save(req.user.id, key, base))
  })
  app.get('/api/admin/users', async (req, res) => {
    auth.requireAdmin(req.user)
    await auth.refreshUsers()
    res.json(
      auth.users.map((user) => ({
        ...auth.public(user),
        lemex: providers.status(user.id),
      })),
    )
  })
  app.post('/api/admin/users', async (req, res) => {
    res.status(201).json(await auth.createUser(req.user, req.body))
  })
  app.get('/api/playground', (_req, res) => res.json(playgroundState()))
  app.post('/api/playground/prepare', (_req, res) => {
    preparePlayground()
    res.status(202).json(playgroundState())
  })
  app.get('/api/settings', async (req, res) =>
    res.json({
      ...(await settings.get(req.user.id)),
      basePrompt: await fs.readFile(
        path.join(projectDir, 'prompts/lean-assistant.md'),
        'utf8',
      ),
    }),
  )
  app.put('/api/settings', async (req, res) =>
    res.json(await settings.save(req.user.id, req.body)),
  )
  app.get('/api/projects', (req, res) =>
    res.json(workspaces.list(req.user.id).map(publicProject)),
  )
  installProjectSharingRoutes(app, {
    workspaces,
    auth,
    async onAccessChanged(projectId, actor, { previousRole } = {}) {
      const currentRole = workspaces.memberships.role(projectId, actor)
      const rank = { viewer: 1, editor: 2, admin: 3 }
      // Promotions and repeated grants preserve ongoing sessions. Revocation
      // and downgrades close them before any further privileged activity.
      if (
        currentRole &&
        (!previousRole || rank[currentRole] >= rank[previousRole])
      )
        return
      projectDocuments.closeAccess(projectId, actor)
      for (const ws of sockets)
        if (
          socketProjects.get(ws) === projectId &&
          socketActors.get(ws) === actor
        )
          ws.close(1008, 'Project access changed. Reopen the project.')
      const stopping = [terminals.closeProject(projectId, actor)]
      // Viewers may compile. Only losing project access cancels their TeX build.
      if (!currentRole)
        stopping.push(texBuilds.stopRevokedProject(actor, projectId))
      let editor = false
      try {
        workspaces.requireEditor(projectId, actor)
        editor = true
      } catch (error) {
        if (![403, 404].includes(error.status)) throw error
      }
      if (!editor) {
        const runs = new Map(
          events.activeMetadata(actor, projectId).map((job) => [job.id, job]),
        )
        for (const manager of [agents, jobs])
          for (const id of manager.active.keys()) {
            const job = events.getMetadata(id)
            if (job.projectId === projectId && job.owner === actor)
              runs.set(id, job)
          }
        for (const job of runs.values()) {
          if (job.kind === 'agent')
            stopping.push(
              agents.stop(
                actor,
                job.id,
                'Editor access to this project was removed.',
              ),
            )
          if (job.kind === 'check') stopping.push(jobs.stop(actor, job.id))
        }
      }
      const results = await Promise.allSettled(stopping)
      const failed = results.find((result) => result.status === 'rejected')
      if (failed) throw failed.reason
    },
  })
  installTerminalRecoveryRoutes(app, workspaces)
  // File permissions also live in WorkspaceStore. This boundary protects
  // process launch and owner-only administration before any side effects.
  app.use('/api/projects/:id', (req, _res, next) => {
    const ownerOnly = new Set(['/convert', '/rename'])
    if (
      ownerOnly.has(req.path) ||
      (req.path === '/trash' && req.body?.path === undefined)
    )
      workspaces.requireAdmin(req.params.id, req.user.id)
    else if (
      [
        '/terminal/stop',
        '/prepare',
        '/environment',
        '/prepare/stop',
        '/git',
      ].includes(req.path) ||
      (!['GET', 'HEAD'].includes(req.method) &&
        ['/file', '/files', '/folders', '/move', '/upload', '/trash'].includes(
          req.path,
        ))
    )
      workspaces.requireEditor(req.params.id, req.user.id)
    next()
  })
  app.get('/api/git-connections', async (req, res) =>
    res.json(await gitConnections.get(req.user.id)),
  )
  app.put('/api/git-connections', async (req, res) => {
    const input = req.body
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw Object.assign(
        new Error('Choose a Git connection or commit identity to save.'),
        { status: 400 },
      )
    if (input.action === 'connect')
      return res.json(await gitConnections.connect(req.user.id, input))
    if (input.action === 'identity')
      return res.json(await gitConnections.setIdentity(req.user.id, input))
    throw Object.assign(
      new Error('Choose a Git connection or commit identity to save.'),
      { status: 400 },
    )
  })
  app.delete('/api/git-connections', async (req, res) =>
    res.json(
      await gitConnections.disconnect(
        req.user.id,
        req.query.host,
        req.query.repository,
      ),
    ),
  )
  app.post(
    '/api/projects',
    sourceRequestHandler(async (req, res) =>
      res
        .status(201)
        .json(publicProject(await workspaces.create(req.user.id, req.body))),
    ),
  )
  app.get('/api/projects/:id', (req, res) =>
    res.json(publicProject(workspaces.get(req.params.id, req.user.id))),
  )
  app.post('/api/projects/:id/file-recovery/retry', async (req, res) => {
    const { id } = req.params
    const actor = req.user.id
    workspaces.requireAdmin(id, actor)
    if (
      !req.body ||
      typeof req.body !== 'object' ||
      Array.isArray(req.body) ||
      Object.keys(req.body).length
    )
      throw Object.assign(
        new Error('Send an empty object to retry file recovery.'),
        {
          status: 400,
        },
      )
    const assertIdle = recoveryIdleCheck(id, actor, {
      requireNoActiveWork,
      managers: [jobs, agents, texBuilds],
      events,
    })
    assertIdle()
    const project = await workspaces.retryFileRecovery(id, actor, {
      assertIdle,
    })
    await agents.recoverInformalizationSaves(id)
    res.json(publicProject(project))
  })
  installLegacyRecoveryRoutes(app, {
    workspaces,
    requireNoActiveWork,
    managers: [jobs, agents, texBuilds],
    events,
    publicProject,
  })
  app.post('/api/projects/:id/terminal/stop', async (req, res) => {
    workspaces.get(req.params.id, req.user.id)
    const input = req.body === undefined ? {} : req.body
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some((key) => key !== 'openingId')
    )
      throw Object.assign(
        new Error(
          'This terminal request is invalid. Reopen the terminal and retry.',
        ),
        { status: 400 },
      )
    const openingId = validateTerminalOpeningId(input.openingId)
    await terminals.closeProject(req.params.id, req.user.id, { openingId })
    res.json({ stopped: true })
  })
  app.post('/api/projects/:id/convert', async (req, res) =>
    res.json(
      publicProject(
        await workspaces.convertSingleFile(req.params.id, req.user.id),
      ),
    ),
  )
  app.post('/api/projects/:id/rename', async (req, res) =>
    res.json(
      publicProject(
        await workspaces.rename(req.params.id, req.user.id, req.body),
      ),
    ),
  )
  app.post('/api/projects/:id/prepare', async (req, res) => {
    requireNoRun(req.params.id, req.user.id)
    res.json(
      publicProject(
        await workspaces.prepare(req.params.id, req.user.id, {
          assertIdle: () => requireNoRun(req.params.id, req.user.id),
          repositoryToken: req.body?.repositoryToken,
          repositoryUsername: req.body?.repositoryUsername,
        }),
      ),
    )
  })
  app.post('/api/projects/:id/environment', async (req, res) => {
    requireNoRun(req.params.id, req.user.id)
    res.json(
      publicProject(
        await workspaces.initializeEnvironment(
          req.params.id,
          req.user.id,
          req.body,
          { assertIdle: () => requireNoRun(req.params.id, req.user.id) },
        ),
      ),
    )
  })
  app.post('/api/projects/:id/prepare/stop', async (req, res) =>
    res.json(
      publicProject(
        await workspaces.stopPreparation(req.params.id, req.user.id),
      ),
    ),
  )
  app.post(
    '/api/projects/:id/upload',
    sourceRequestHandler(async (req, res) => {
      requireNoActiveWork(req.params.id, req.user.id)
      const result = await workspaces.upload(
        req.params.id,
        req.user.id,
        req.body.files,
      )
      if (result.requiresPreparation) closeProjectEditors(req.params.id)
      res.json(result)
    }),
  )
  app.get('/api/projects/:id/files', async (req, res) => {
    const projectOnly = req.get('X-LeanFlow-File-Listing') === 'project'
    const files = await workspaces.files(req.params.id, req.user.id, {
      projectOnly,
    })
    res.json(projectOnly ? { files } : files)
  })
  app.put(
    '/api/projects/:id/files',
    sourceRequestHandler(async (req, res) => {
      const saved = await workspaces.writeFiles(
        req.params.id,
        req.user.id,
        req.body?.files,
        {
          assertConfigurationIdle: () =>
            requireNoRun(req.params.id, req.user.id),
        },
      )
      if (saved.requiresPreparation) closeProjectEditors(req.params.id)
      res.json(saved)
    }),
  )
  app.get('/api/projects/:id/folders', async (req, res) =>
    res.json(await workspaces.folders(req.params.id, req.user.id)),
  )
  app.post(
    '/api/projects/:id/folders',
    sourceRequestHandler(async (req, res) =>
      res
        .status(201)
        .json(
          await workspaces.createFolder(req.params.id, req.user.id, req.body),
        ),
    ),
  )
  app.post('/api/projects/:id/move', async (req, res) => {
    const { id } = req.params
    const actor = req.user.id
    // Ordinary moves share the workspace write lock with saves and private-copy
    // publication. Stale writes conflict at their old paths; an open terminal
    // or an active run does not need to block the whole project.
    const assertIdle = () => requireNoGit(id, actor)
    assertIdle()
    res.json(await workspaces.moveEntry(id, actor, req.body, { assertIdle }))
  })
  app.get('/api/projects/:id/file', async (req, res) =>
    res.json(
      await workspaces.readFile(req.params.id, req.user.id, req.query.path),
    ),
  )
  installProjectDownloadRoutes(app, workspaces)
  app.get('/api/projects/:id/paper-links', async (req, res) => {
    const controller = new AbortController()
    const disconnected = () => controller.abort()
    res.once('close', disconnected)
    try {
      const result = await projectPaperLinks(
        workspaces,
        req.params.id,
        req.user.id,
        req.query.path,
        { signal: controller.signal },
      )
      if (!res.destroyed) res.json(result)
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      res.off('close', disconnected)
    }
  })
  app.get('/api/projects/:id/file-preview', async (req, res) => {
    if (!isPdfFile(req.query.path)) {
      const preview = await readMediaPreview(
        workspaces,
        req.params.id,
        req.user.id,
        req.query.path,
      )
      return sendMediaPreview(res, preview)
    }
    const preview = await workspaces.readPdfPreview(
      req.params.id,
      req.user.id,
      req.query.path,
    )
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', pdfDisposition(preview.path))
    res.send(preview.content)
  })
  app.post('/api/projects/:id/library-source', async (req, res) =>
    res.json(
      await workspaces.readLibrarySource(req.params.id, req.user.id, req.body),
    ),
  )
  app.put(
    '/api/projects/:id/file',
    sourceRequestHandler(async (req, res) => {
      if (
        [
          'lean-toolchain',
          'lakefile.lean',
          'lakefile.toml',
          'lake-manifest.json',
        ].includes(req.query.path)
      )
        requireNoRun(req.params.id, req.user.id)
      try {
        const saved = await workspaces.writeFile(
          req.params.id,
          req.user.id,
          req.query.path,
          req.body.content,
          req.body.expectedHash,
        )
        if (saved.requiresPreparation) closeProjectEditors(req.params.id)
        res.json(saved)
      } catch (error) {
        if (
          error.sourceCommitted === true &&
          configurationPaths.has(req.query.path)
        )
          closeProjectEditors(req.params.id)
        throw error
      }
    }),
  )
  app.post('/api/projects/:id/trash', async (req, res) => {
    if (
      !req.body ||
      typeof req.body !== 'object' ||
      Array.isArray(req.body) ||
      (req.body.path !== undefined && typeof req.body.path !== 'string') ||
      (req.body.stopActive !== undefined &&
        typeof req.body.stopActive !== 'boolean')
    )
      throw Object.assign(
        new Error(
          'Choose a file or folder path, or omit path to archive the project. stopActive must be true or false.',
        ),
        { status: 400 },
      )
    workspaces.get(req.params.id, req.user.id)
    requireNoGit(req.params.id, req.user.id)
    if (
      [...terminals.sessions].some(
        (session) =>
          session.projectId === req.params.id && session.actor !== req.user.id,
      )
    )
      throw Object.assign(
        new Error(
          'Another collaborator has an open terminal. Ask them to close it before moving project data.',
        ),
        { status: 409 },
      )
    const move = async () => {
      const assertIdle = () =>
        requireNoActiveWork(req.params.id, req.user.id, {
          ignoreStopping: true,
        })
      assertIdle()
      return workspaces.trash(req.params.id, req.user.id, req.body.path, {
        assertIdle,
        candidateRunIds:
          req.body.path === undefined
            ? events
                .projectMetadata(req.user.id, req.params.id)
                .map((job) => job.id)
            : [],
      })
    }
    const receipt = await activity.withStopped(
      req.user.id,
      req.params.id,
      async () => {
        await terminals.closeProject(req.params.id)
        for (const ws of sockets)
          if (
            req.body.path === undefined &&
            socketProjects.get(ws) === req.params.id
          )
            ws.close(1001, 'Project processes stopped for Trash.')
        return move()
      },
      { preserveEditors: req.body.path !== undefined },
    )
    if (receipt.kind === 'project')
      for (const ws of sockets)
        if (socketProjects.get(ws) === receipt.projectId)
          ws.close(1001, 'Project archived.')
    if (
      receipt.kind !== 'project' &&
      workspaces.get(receipt.projectId, req.user.id).needsPreparation
    )
      closeProjectEditors(receipt.projectId)
    res.json(receipt)
  })
  app.get('/api/trash', async (req, res) =>
    res.json(
      [
        ...(await workspaces.listTrashWithSizes(req.user.id, {
          projectRunIds: (id) =>
            events.projectMetadata(req.user.id, id).map((job) => job.id),
        })),
        ...chats.listTrash(req.user.id),
      ].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    ),
  )
  app.post('/api/trash/delete-all', async (req, res) =>
    res.json(await trash.deleteAll(req.user.id, req.body)),
  )
  app.post('/api/trash/:id/delete-forever', async (req, res) => {
    if (
      !req.body ||
      typeof req.body !== 'object' ||
      Array.isArray(req.body) ||
      Object.keys(req.body).length
    )
      throw Object.assign(
        new Error('Send an empty object to delete this item forever.'),
        {
          status: 400,
        },
      )
    res.json(await trash.deleteForever(req.user.id, req.params.id))
  })
  app.post('/api/trash/:id/restore', async (req, res) => {
    let entry
    try {
      entry = workspaces.getTrash(req.params.id, req.user.id)
    } catch (error) {
      if (error.status !== 404) throw error
      return res.json(chats.restore(req.user.id, req.params.id))
    }
    const assertIdle = () => requireNoActiveWork(entry.projectId, req.user.id)
    assertIdle()
    const result = await workspaces.restore(req.params.id, req.user.id, {
      assertIdle,
    })
    if (workspaces.get(entry.projectId, req.user.id).needsPreparation)
      closeProjectEditors(entry.projectId)
    res.json(result)
  })
  publisher = await new GitPublisher({
    dataDir,
    runtime,
    workspaces,
    assertIdle: (id, owner) => requireNoRun(id, owner, { ignoreGit: true }),
    redact: config.redact,
    gitCredentials: (owner, repository) =>
      gitConnections.credentials(owner, repository),
  }).init()
  const gitInfo = async (id, user) => ({
    ...(await publisher.metadata(user.id, id)),
    author: await gitIdentity(user.id),
  })
  app.get('/api/projects/:id/git', async (req, res) => {
    publisher.requireProjectAccess(req.user.id, req.params.id)
    activity.assertCanStart(req.user.id, req.params.id)
    res.json(await gitInfo(req.params.id, req.user))
  })
  app.post('/api/projects/:id/git', async (req, res) => {
    publisher.requireProjectAccess(req.user.id, req.params.id)
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
      throw Object.assign(new Error('Send the Git action as a JSON object.'), {
        status: 400,
      })
    const { action, name, message, authorName, authorEmail, reviewToken } =
      req.body
    if (action === 'preview-push')
      return res.json(
        await publisher.preview(req.user.id, req.params.id, req.body),
      )
    if (action === 'push')
      return res.json(
        await publisher.push(req.user.id, req.params.id, req.body),
      )
    if (action === 'pull')
      return res.json(
        await publisher.pull(req.user.id, req.params.id, req.body),
      )
    if (action === 'initialize') {
      await publisher.withProject(
        req.user.id,
        req.params.id,
        () =>
          workspaces.initializeGit(req.params.id, req.user.id, {
            assertIdle: () =>
              requireNoRun(req.params.id, req.user.id, { ignoreGit: true }),
          }),
        { workspaceLock: false },
      )
      return res.json(await gitInfo(req.params.id, req.user))
    }
    if (action === 'enable-publishing') {
      await workspaces.enablePublishing(req.params.id, req.user.id, {
        assertIdle: () => requireNoRun(req.params.id, req.user.id),
      })
      return res.json(await gitInfo(req.params.id, req.user))
    }
    await publisher.withProject(req.user.id, req.params.id, async (project) => {
      const options = { network: 'none', timeoutMs: 60_000, queue: false }
      const gitRoot = workspaces.repositoryRoot(project)
      const command = async (args, input) => {
        const result = await (runtime.runGit || runtime.run).call(
          runtime,
          gitRoot,
          [
            'git',
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'credential.helper=',
            ...args,
          ],
          { ...options, input },
        )
        if (result.truncated)
          throw Object.assign(
            new Error(
              'Git returned too much output to complete this action safely. Ignore generated files or use a separate Git checkout.',
            ),
            { status: 413 },
          )
        if (result.code !== 0)
          throw new Error(
            result.stderr || result.stdout || 'Git operation failed.',
          )
        return result
      }
      if (action === 'branch') {
        await command(['switch', '-c', validateGitBranch(name)])
      } else if (action === 'commit') {
        if (
          typeof message !== 'string' ||
          !message.trim() ||
          message.length > 2000
        )
          throw Object.assign(new Error('Enter a commit message.'), {
            status: 400,
          })
        const listed = await command([
          'ls-files',
          '-z',
          '--cached',
          '--others',
          '--exclude-standard',
        ])
        const files = []
        const prefix = project.subdirectory ? project.subdirectory + '/' : ''
        for (const filename of listed.stdout.split('\0').filter(Boolean)) {
          if (prefix && !filename.startsWith(prefix)) continue
          const relative = filename.slice(prefix.length)
          if (relative.startsWith('.lake/')) continue
          try {
            await workspaces.gitFilePath(project.id, req.user.id, relative)
            files.push(filename)
          } catch (error) {
            if (error.status === 404) files.push(filename)
          }
        }
        if (!files.length)
          throw Object.assign(
            new Error('There are no project files to commit.'),
            { status: 409 },
          )
        if (reviewToken !== undefined) {
          if (
            typeof reviewToken !== 'string' ||
            !/^[a-f0-9]{64}$/.test(reviewToken) ||
            (
              await publisher.metadata(req.user.id, project.id, undefined, {
                queue: false,
              })
            ).reviewToken !== reviewToken
          )
            throw Object.assign(
              new Error(
                'Project files or Git history changed after this review. Refresh and review the current changes before committing.',
              ),
              { status: 409 },
            )
        }
        if (
          authorName !== undefined &&
          (typeof authorName !== 'string' ||
            !authorName.trim() ||
            authorName.length > 200 ||
            /[<>\x00-\x1f]/.test(authorName))
        )
          throw Object.assign(new Error('Enter a valid commit author name.'), {
            status: 400,
          })
        if (
          authorEmail !== undefined &&
          (typeof authorEmail !== 'string' ||
            authorEmail.length > 254 ||
            !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9][A-Za-z0-9.-]*$/.test(
              authorEmail,
            ))
        )
          throw Object.assign(new Error('Enter a valid commit author email.'), {
            status: 400,
          })
        const withPaths = (args) =>
          command(
            [
              '--literal-pathspecs',
              ...args,
              '--pathspec-from-file=-',
              '--pathspec-file-nul',
            ],
            files.map((filename) => filename + '\0').join(''),
          )
        await withPaths(['add', '-A'])
        const identity = await gitIdentity(req.user.id)
        // A checkout may already have staged sibling or private files. Commit only
        // the admitted project paths, leaving unrelated staged work untouched.
        await withPaths([
          '-c',
          `user.name=${authorName?.trim() || identity.name}`,
          '-c',
          `user.email=${authorEmail || identity.email}`,
          'commit',
          '--only',
          '-m',
          message.trim(),
        ])
      } else
        throw Object.assign(new Error('Choose branch or commit.'), {
          status: 400,
        })
    })
    res.json(await gitInfo(req.params.id, req.user))
  })
  app.get('/api/projects/:id/tex', async (req, res) =>
    res.json(
      await texBuilds.state(req.user.id, req.params.id, {
        rootFile: req.query.rootFile,
      }),
    ),
  )
  app.post('/api/projects/:id/tex/build', async (req, res) => {
    requireNoGit(req.params.id, req.user.id)
    res
      .status(202)
      .json(await texBuilds.start(req.user.id, req.params.id, req.body))
  })
  const projectTexBuild = (req) => {
    const job = texBuilds.get(req.user.id, req.params.buildId)
    if (job.projectId !== req.params.id)
      throw Object.assign(new Error('TeX build not found.'), { status: 404 })
    return job
  }
  app.get('/api/projects/:id/tex/builds/:buildId', (req, res) =>
    res.json(projectTexBuild(req)),
  )
  app.post('/api/projects/:id/tex/builds/:buildId/stop', async (req, res) => {
    projectTexBuild(req)
    res.json(await texBuilds.stop(req.user.id, req.params.buildId))
  })
  app.get('/api/projects/:id/tex/builds/:buildId/pdf', async (req, res) => {
    projectTexBuild(req)
    const preview = await texBuilds.readPdf(req.user.id, req.params.buildId)
    res.type('application/pdf')
    res.setHeader('Content-Disposition', pdfDisposition(preview.path))
    res.send(preview.content)
  })
  app.get('/api/projects/:id/tex/builds/:buildId/synctex', async (req, res) => {
    const job = projectTexBuild(req)
    if (
      typeof req.query.page !== 'string' ||
      !/^[1-9]\d{0,6}$/u.test(req.query.page)
    )
      throw Object.assign(new Error('Choose a positive PDF page number.'), {
        status: 400,
      })
    const page = Number(req.query.page)
    const controller = new AbortController()
    const disconnected = () => controller.abort()
    res.once('close', disconnected)
    try {
      const boxes = await texBuilds.readSyncTex(req.user.id, job.id, page)
      const paths = [...new Set(boxes.map((box) => box.path))]
      let links = []
      try {
        links = await projectTexPaperLinks(
          workspaces,
          job.projectId,
          req.user.id,
          paths,
          {
            signal: controller.signal,
          },
        )
      } catch (error) {
        if (![400, 403, 404, 409, 413, 415].includes(error.status)) throw error
      }
      controller.signal.throwIfAborted()
      await texBuilds.assertSyncTexCurrent(req.user.id, job.id, {
        signal: controller.signal,
      })
      if (!res.destroyed) res.json({ page, boxes, links })
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      res.off('close', disconnected)
    }
  })
  app.post('/api/projects/:id/check', (req, res) => {
    requireNoGit(req.params.id, req.user.id)
    const job = jobs.check(
      req.user.id,
      req.params.id,
      req.body.path,
      req.body.scope,
    )
    res.status(202).json(publicJob(events.snapshot(job.id, req.user.id)))
  })
  app.get('/api/projects/:id/checks', (req, res) => {
    workspaces.get(req.params.id, req.user.id)
    res.json(
      events
        .activeMetadata(req.user.id, req.params.id, 'check')
        .map((job) => publicJob(events.snapshot(job.id, req.user.id))),
    )
  })
  app.get('/api/jobs/:id', (req, res) =>
    res.json(publicJob(events.snapshot(req.params.id, req.user.id))),
  )
  app.post('/api/jobs/:id/stop', async (req, res) => {
    await jobs.stop(req.user.id, req.params.id)
    res.json(publicJob(events.snapshot(req.params.id, req.user.id)))
  })
  app.get('/api/projects/:id/chats', (req, res) =>
    res.json(chats.list(req.user.id, req.params.id)),
  )
  app.post('/api/projects/:id/chats', (req, res) =>
    res.status(201).json(chats.create(req.user.id, req.params.id, req.body)),
  )
  app.get('/api/chats/:id', (req, res) => {
    const { chat, runs } = chats.history(req.params.id, req.user.id)
    res.json({
      chat,
      runs: runs.map((job) =>
        chatTranscript(job, events.cursor(job.id), events.reasoningBlocks(job)),
      ),
    })
  })
  app.patch('/api/chats/:id', (req, res) =>
    res.json(chats.rename(req.params.id, req.user.id, req.body)),
  )
  app.post('/api/chats/:id/title', async (req, res) => {
    const controller = new AbortController()
    const disconnected = () => controller.abort()
    res.once('close', disconnected)
    try {
      const result = await chats.suggestTitle(req.params.id, req.user.id, {
        signal: controller.signal,
      })
      if (!res.destroyed) res.json(result)
    } finally {
      res.off('close', disconnected)
    }
  })
  app.post('/api/chats/:id/runs', async (req, res) => {
    const chat = chats.get(req.params.id, req.user.id)
    requireNoGit(chat.projectId, req.user.id)
    if (
      !req.body ||
      typeof req.body !== 'object' ||
      Array.isArray(req.body) ||
      (req.body.chatId !== undefined && req.body.chatId !== chat.id)
    )
      throw Object.assign(new Error('Choose the same chat as this request.'), {
        status: 400,
      })
    const job = await agents.start(req.user.id, chat.projectId, {
      ...req.body,
      chatId: chat.id,
    })
    res.status(202).json(publicJob(events.snapshot(job.id, req.user.id)))
  })
  app.post('/api/chats/:id/trash', (req, res) =>
    res.json(chats.trash(req.user.id, req.params.id)),
  )
  app.post('/api/projects/:id/runs', async (req, res) => {
    requireNoGit(req.params.id, req.user.id)
    const job = await agents.start(req.user.id, req.params.id, req.body)
    res.status(202).json(publicJob(events.snapshot(job.id, req.user.id)))
  })
  app.get('/api/projects/:id/runs', (req, res) => {
    workspaces.get(req.params.id, req.user.id)
    res.json(
      req.query.summary === '1'
        ? events.summaries(req.user.id, req.params.id)
        : events.listMetadata(req.user.id, req.params.id).map(runMetadata),
    )
  })
  app.get('/api/runs/:id', (req, res) =>
    res.json(
      req.query.view === 'metadata'
        ? publicRunReceipt(events.snapshotMetadata(req.params.id, req.user.id))
        : publicJob(events.snapshot(req.params.id, req.user.id)),
    ),
  )
  app.get('/api/runs/:id/reasoning/:blockId', (req, res) => {
    const position = req.query.offset
    const offset =
      position === undefined
        ? 0
        : typeof position === 'string' && position.trim()
          ? Number(position)
          : NaN
    res.json(
      events.reasoningPage(
        req.params.id,
        req.user.id,
        req.params.blockId,
        offset,
      ),
    )
  })
  app.post('/api/runs/:id/messages', async (req, res) => {
    await agents.message(req.user.id, req.params.id, req.body)
    res.json(
      publicRunReceipt(events.snapshotMetadata(req.params.id, req.user.id)),
    )
  })
  app.post('/api/runs/:id/recheck-document', (req, res) => {
    if (
      req.body !== undefined &&
      (!req.body ||
        typeof req.body !== 'object' ||
        Array.isArray(req.body) ||
        Object.keys(req.body).some((key) => key !== 'documentCheckAttempt'))
    )
      throw Object.assign(
        new Error(
          'Send the current document check attempt or an empty object.',
        ),
        { status: 400 },
      )
    const result = agents.recheckDocument(
      req.user.id,
      req.params.id,
      req.body?.documentCheckAttempt,
    )
    res
      .status(result.status === 'verifying' ? 202 : 200)
      .json(publicJob(events.snapshot(req.params.id, req.user.id)))
  })
  for (const action of ['stop', 'undo', 'apply'])
    app.post(`/api/runs/:id/${action}`, async (req, res) => {
      await agents[action](req.user.id, req.params.id)
      res.json(publicJob(events.snapshot(req.params.id, req.user.id)))
    })
  const admitEventStream = eventStreamAdmission({
    maxConcurrent: capacity.eventStreams ?? 256,
    maxPerUser: capacity.eventStreamsPerUser ?? 16,
  })
  app.get('/api/runs/:id/events', (req, res) => {
    events.getMetadata(req.params.id, req.user.id)
    const after = Number(req.headers['last-event-id'] || req.query.after || 0)
    if (!Number.isSafeInteger(after) || after < 0)
      return res.status(400).json({ error: 'Invalid event cursor.' })
    if (req.query.transport === 'poll')
      return res.json({ events: events.eventPage(req.params.id, after) })
    if (!admitEventStream(req, res)) return
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()
    streamRunEvents(req, res, events, req.params.id, after, {
      isAuthorized: () => isAuthenticated(req, req.user.id),
    })
  })
  app.use('/api/books', compression())
  installBookRoutes(app, books)
  let searches = 0
  app.post('/api/search', async (req, res) => {
    if (searches >= capacity.searches)
      throw Object.assign(new Error('Search is busy. Try again shortly.'), {
        status: 429,
      })
    searches++
    try {
      res.json(await searchDeclarations(req.body, req.user.id, workspaces))
    } finally {
      searches--
    }
  })
  app.use('/api', (_req, res) =>
    res.status(404).json({ error: 'API endpoint not found.' }),
  )
  app.use(compression())
  app.use(staticAssets(path.join(projectDir, 'client/dist')))
  app.use((error, req, res, _next) => {
    finishSourceRequest(req)
    if (res.headersSent) return res.end()
    const message = config.redact(error.message || 'Unexpected server error.')
    res.status(error.status || error.statusCode || 500).json({ error: message })
  })

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_SOURCE_JSON_BYTES,
  })
  server.on('upgrade', (req, socket, head) => {
    const reject = (status) => {
      socket.end(
        `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n`,
      )
    }
    let url
    try {
      url = new URL(req.url || '/', 'http://leanflow.invalid')
    } catch {
      return reject('400 Bad Request')
    }
    const user = auth.identify(req)
    const match = /^\/websocket\/([a-zA-Z0-9_-]+)$/.exec(url.pathname)
    const terminalMatch = /^\/websocket\/terminal\/([a-zA-Z0-9_-]+)$/.exec(
      url.pathname,
    )
    const collaborationMatch =
      /^\/websocket\/collaboration\/([a-zA-Z0-9_-]+)$/.exec(url.pathname)
    if (!user) return reject('401 Unauthorized')
    if (!sameOrigin(req, origin)) return reject('403 Forbidden')
    if (!match && !terminalMatch && !collaborationMatch)
      return reject('404 Not Found')
    try {
      const allowed = terminalMatch
        ? new Set(['openingId', 'expectedUserId'])
        : new Set(['expectedUserId'])
      if ([...url.searchParams.keys()].some((key) => !allowed.has(key)))
        return reject('400 Bad Request')
      const expectedUser = expectedSessionUser(req)
      requireSessionUser(user, expectedUser)
      requireBrowserSessionBinding(req, expectedUser)
    } catch (error) {
      return reject(
        error.status === 401
          ? '401 Unauthorized'
          : error.status === 428
            ? '428 Precondition Required'
            : '400 Bad Request',
      )
    }
    let project
    try {
      project = workspaces.get(
        (collaborationMatch || terminalMatch || match)[1],
        user.id,
      )
    } catch {
      return reject('404 Not Found')
    }
    if (activity.isStopping(user.id, project.id)) return reject('409 Conflict')
    if (collaborationMatch)
      return projectDocuments.upgrade(req, socket, head, {
        projectId: project.id,
        actor: user.id,
      })
    if (project.status !== 'ready') return reject('409 Conflict')
    if (terminalMatch) {
      let openingId
      try {
        const query = url.searchParams
        if (query.getAll('openingId').length > 1)
          return reject('400 Bad Request')
        openingId = validateTerminalOpeningId(
          query.get('openingId') ?? undefined,
        )
        workspaces.requireEditor(project.id, user.id)
        requireNoGit(project.id, user.id)
        terminals.assertCapacity(project.id)
      } catch (error) {
        return reject(
          error.status === 400
            ? '400 Bad Request'
            : error.status === 429
              ? '429 Too Many Requests'
              : error.status === 403
                ? '403 Forbidden'
                : '409 Conflict',
        )
      }
      return terminals.upgrade(req, socket, head, project, user.id, {
        openingId,
      })
    }
    try {
      editorAdmission.assertCanQueue(user.id)
    } catch {
      return reject('429 Too Many Requests')
    }
    wss.handleUpgrade(req, socket, head, (ws) =>
      wss.emit('connection', ws, req, project, user.id),
    )
  })
  wss.on('connection', (ws, request, project, actor) => {
    sockets.add(ws)
    socketProjects.set(ws, project.id)
    socketActors.set(ws, actor)
    let queueNotice = null,
      remoteAllowed = true,
      announcedWaiting = false,
      noticePending = false
    const sendQueueNotice = () => {
      if (
        !queueNotice ||
        (queueNotice.state !== 'waiting' && !announcedWaiting)
      )
        return
      if (ws.readyState === 1 && isAuthenticated(request, actor)) {
        if (queueNotice.state === 'waiting') announcedWaiting = true
        transport?.sendToClient({
          jsonrpc: '2.0',
          method: EDITOR_QUEUE_METHOD,
          params: queueNotice,
        })
      }
    }
    const notifyQueue = (notice) => {
      queueNotice = notice
      // Waiting time must not consume the newly admitted editor's idle window.
      if (notice.state === 'starting') lastActivity = Date.now()
      if (notice.state !== 'waiting') return sendQueueNotice()
      if (noticePending) return
      noticePending = true
      queueMicrotask(() => {
        noticePending = false
        if (queueNotice?.state === 'waiting') sendQueueNotice()
      })
    }
    let child,
      alive = true,
      lastActivity = Date.now()
    let requests, progress, editPolicy, widgetPolicy, transport
    try {
      const currentProject = () => {
        if (!isAuthenticated(request, actor))
          throw Object.assign(
            new Error('Account access changed. Sign in again.'),
            { status: 403 },
          )
        const current = workspaces.get(project.id, actor)
        if (current.status !== 'ready' || current.root !== project.root)
          throw Object.assign(
            new Error('This project is not ready for a Lean connection.'),
            { status: 409 },
          )
        return current
      }
      // Existing projects may predate remote repository support. This bounded
      // background preparation never holds the WebSocket or an editor slot.
      let preload = clusterChecks?.prepareRepository?.(currentProject())
      const localEditor = (fallback) => {
        if (fallback?.unsupported) {
          remoteAllowed = false
          // A previously cold binding can become eligible while this socket
          // waits in the local queue. Retry placement once after its preload.
          preload?.then(
            () => {
              remoteAllowed = true
            },
            () => {},
          )
          preload = undefined
        }
        const current = currentProject()
        if (activity.isStopping(actor, project.id))
          throw Object.assign(
            new Error('This project is stopping. Wait a moment.'),
            { status: 503 },
          )
        if (localEditors >= capacity.editors)
          throw Object.assign(
            new Error(
              'Local Lean editor capacity is full. Waiting for an editor.',
            ),
            { status: 503 },
          )
        const local = runtime.spawn(current.root, ['lake', 'serve', '--'], {
          workload: 'interactive',
          // Keep repository editors at their existing worker size. The smaller
          // allocation was measured for managed single-file Mathlib workspaces.
          editor: current.kind === 'single-file',
          network: 'none',
          readOnlyWorkspace: true,
          writeLakeCache: true,
          freshHome: true,
          cleanHome: true,
        })
        localEditors++
        editorStopped(local).then(
          () => localEditors--,
          () => {
            // Keep the slot if the runtime could not confirm cleanup.
          },
        )
        return local
      }
      child = queuedEditor({
        admission: editorAdmission,
        actor,
        projectId: project.id,
        onStatus: notifyQueue,
        canStart: () => {
          const current = currentProject()
          if (activity.isStopping(actor, project.id)) return false
          return (
            (remoteAllowed && clusterChecks?.canOpenEditor?.(current)) ||
            (localEditors < capacity.editors &&
              (runtime.canSpawnEditor?.({
                editor: current.kind === 'single-file',
              }) ??
                true))
          )
        },
        start: () => {
          const current = currentProject()
          if (activity.isStopping(actor, project.id))
            throw Object.assign(
              new Error('This project is stopping. Wait a moment.'),
              { status: 503 },
            )
          // A local-only grant should not capture project sources or wait
          // behind remote snapshot preparations before starting its worker.
          return remoteAllowed &&
            clusterChecks &&
            (clusterChecks.canOpenEditor?.(current) ?? true)
            ? clusterChecks.openEditor(
                {
                  project: current,
                  actor,
                  workspaces,
                  onRepositoryTreeChanged: () =>
                    ws.close(1012, REPOSITORY_TREE_CHANGED),
                },
                localEditor,
              )
            : localEditor()
        },
      })
      transport = leanTransport(ws, child, {
        isWaiting: () => queueNotice?.state === 'waiting',
      })
      const sendToClient = (message) => {
        if (!isAuthenticated(request, actor)) {
          ws.close(1008, 'Account access changed. Sign in again.')
          child?.kill()
          return
        }
        transport.sendToClient(message)
      }
      requests = new LeanRequests({
        sendToClient,
      })
      const forward = (message) => {
        if (requests.receive(message)) sendToClient(message)
      }
      editPolicy = new LeanEditPolicy({
        sendToClient: forward,
        sendToLean: transport.sendToLean,
      })
      widgetPolicy = new LeanWidgetPolicy({
        sendToClient: forward,
        sendToLean: transport.sendToLean,
      })
      progress = new LeanProgress(sendToClient)
      const frames = new LspFrames((message) => {
        progress.server(message)
        if (widgetPolicy.server(message) && editPolicy.server(message))
          forward(message)
      })
      child.stdout.on('data', (chunk) => {
        try {
          frames.push(chunk)
        } catch {
          ws.close(1011, 'Lean returned an invalid message.')
          child.kill()
        }
      })
      child.stderr.on('data', (chunk) =>
        console.error(
          `[LeanFlow Web · Lean ${project.id}] ${config.redact(chunk.toString()).slice(0, 2000)}`,
        ),
      )
      child.on('error', () => ws.close(1011, 'Lean could not start.'))
      child.on('close', () =>
        ws.close(
          child.startupError ? 1013 : 1011,
          child.startupError
            ? Buffer.from(config.redact(child.startupError.message))
                .subarray(0, 100)
                .toString('utf8')
            : 'Lean stopped. Reopen the project to reconnect.',
        ),
      )
      child.stdin.on('error', () => ws.close(1011, 'Lean connection closed.'))
      ws.on('message', (data) => {
        lastActivity = Date.now()
        try {
          if (!isAuthenticated(request, actor)) {
            ws.close(1008, 'Account access changed. Sign in again.')
            child?.kill()
            return
          }
          workspaces.accessibleProject(project.id, actor)
          const message = validateClientUris(JSON.parse(data.toString()))
          // Re-send after initialize so the client's early notification handler
          // observes waiting even if it attached after the socket opened.
          if (
            message.method === 'initialize' &&
            queueNotice?.state === 'waiting'
          )
            sendQueueNotice()
          requests.track(message)
          progress.client(message)
          if (widgetPolicy.client(message) && editPolicy.client(message))
            transport.sendToLean(message)
        } catch (error) {
          if (error.sourceTooLarge) ws.close(1009, error.message)
          else ws.close(1008, 'Invalid Lean message or workspace path.')
        }
      })
    } catch (error) {
      ws.close(1013, config.redact(error.message).slice(0, 100))
    }
    ws.on('pong', () => {
      alive = true
    })
    const heartbeat = setInterval(() => {
      if (!isAuthenticated(request, actor)) {
        ws.close(1008, 'Account access changed. Sign in again.')
        child?.kill()
        return
      }
      if (
        !alive ||
        (queueNotice?.state !== 'waiting' &&
          Date.now() - lastActivity > 30 * 60_000)
      )
        return ws.terminate()
      alive = false
      ws.ping()
    }, 30_000)
    ws.on('close', () => {
      clearInterval(heartbeat)
      transport?.dispose()
      requests?.dispose()
      progress?.dispose()
      editPolicy?.dispose()
      child?.kill()
      sockets.delete(ws)
      socketProjects.delete(ws)
      socketActors.delete(ws)
    })
    ws.on('error', () => child?.kill())
  })
  let closePromise
  const close = () => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      editorAdmission.close()
      entraAuth.close()
      chats.stopNaming()
      const stopped = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections()
      const terminalsStopped = terminals.close()
      await projectDocuments.close()
      for (const ws of sockets) ws.terminate()
      const checksStopped = jobs.shutdown(),
        agentsStopped = agents.shutdown(),
        texStopped = texBuilds.shutdown()
      const clusterStopped = clusterChecks?.close()
      await runtime.shutdown?.()
      await Promise.allSettled([
        modelDiscovery.close(),
        checksStopped,
        agentsStopped,
        texStopped,
        clusterStopped,
        terminalsStopped,
        playgroundPreparation,
        presetPreparation,
        ...workspaces.jobs.values(),
      ])
      await stopped
      chats.close()
      unsubscribeConfigurationChanges()
      workspaces.close()
      events.close()
    })()
    return closePromise
  }
  return {
    app,
    server,
    auth,
    runtime,
    storage,
    workspaces,
    projectDocuments,
    events,
    agents,
    texBuilds,
    chats,
    config,
    settings,
    providers,
    modelDiscovery,
    modelPreferences,
    gitConnections,
    publisher,
    close,
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const dataDir = path.resolve(
    process.env.STUDIO_DATA_DIR || path.join(projectDir, '.data'),
  )
  const { release } = await acquireServerLease(dataDir)
  let studio
  try {
    studio = await createStudio({ dataDir })
  } catch (error) {
    await release()
    throw error
  }
  const port = Number(process.env.PORT || 8090),
    host = process.env.HOST || '127.0.0.1'
  studio.server.listen(port, host, () =>
    console.log(
      `LeanFlow Web: ${process.env.STUDIO_ORIGIN || `http://${host}:${port}`}\nBackend: http://${host}:${port}\nPublic origin: ${process.env.STUDIO_ORIGIN || 'not configured (set STUDIO_ORIGIN for HTTPS hosting)'}\nDeveloped by EPFL LARA · https://epfl-lara.github.io/\nAccess token file: ${path.join(process.env.STUDIO_DATA_DIR || path.join(projectDir, '.data'), 'auth/owner.token')}\nLemex revision: ${studio.config.lemex.revision || 'unknown'}`,
    ),
  )
  studio.server.on('error', (error) => {
    console.error(`[LeanFlow Web] ${studio.config.redact(error.message)}`)
    studio
      .close()
      .finally(release)
      .finally(() => process.exit(1))
  })
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.once(signal, () =>
      studio
        .close()
        .then(release)
        .then(() => process.exit(0)),
    )
}
