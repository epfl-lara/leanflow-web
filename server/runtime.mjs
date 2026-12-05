import {
  TemporaryWorkspaces,
  removeDisposableTree,
} from './temporary-workspaces.mjs'
import { spawn as spawnChild } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { PreparedPresetCache } from './prepared-presets.mjs'
import { presetTemplatePaths, verifiedPublicPreset } from './public-preset.mjs'
import { PresetInstaller } from './preset-installer.mjs'
import { LeanReleases } from './lean-releases.mjs'
import { KernelStorageBudget } from './kernel-storage-budget.mjs'
import { dependencyBuildPlan } from './dependency-targets.mjs'
import { memoryBytes, workerMemoryCapacity } from './worker-memory.mjs'
import { projectImportRequirements } from './editor-imports.mjs'
import { seedFileCheck } from './project-file-cache.mjs'
import {
  serveEditorBuilds,
  prepareEditorBuild,
} from './editor-build-request.mjs'
import {
  managedWorkerDirectory,
  managedWorkerFile,
  copyManagedWorkerTree,
} from './managed-worker-files.mjs'
import { fileURLToPath } from 'node:url'
import {
  LeanCheckSupport,
  PROJECT_CHECK_COMMAND,
  toolchainName,
} from './lean-check.mjs'
import { createTexArtifactReceiver } from './tex-artifacts.mjs'
import { TEX_PDF_MAX_BYTES } from '../shared/tex.mjs'
import { ContainerEngine } from './container-engine.mjs'
import { localDependencyDirectories } from './dependency-layout.mjs'
import { gitWorkerCommand } from './git-worker-command.mjs'
import {
  SharedDependencyCache,
  configurationDigest,
  readDependencyConfiguration,
  sharedDependencyCacheSchema,
} from './shared-dependencies.mjs'

const scheduledWorker = Symbol('scheduledWorker')
const kernelStorageReservation = Symbol('kernelStorageReservation')
const dependentWorkerParent = Symbol('dependentWorkerParent')
const agentWorkerRole = Symbol('agentWorkerRole')
const gitWorkerRole = Symbol('gitWorkerRole')

const projectDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
)
const presetDefinitions = JSON.parse(
  fs.readFileSync(path.join(projectDir, 'server/presets.json'), 'utf8'),
)
const validToolchain =
  /^leanprover\/lean4:v\d+\.\d+\.\d+(?:-(?:rc\d+|nightly-[0-9-]+))?$/
const forbiddenEnv = new Set([
  'HOME',
  'ELAN_HOME',
  'LEMEX_HOME',
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
])

function ensurePrivateDirectory(base, relative) {
  try {
    managedWorkerDirectory(base, relative, () => {}, { create: true })
  } catch (error) {
    if (error.code === 'ENOTDIR' || error.code === 'ELOOP')
      throw new Error(
        'A managed worker directory was replaced by a symlink or file',
        { cause: error },
      )
    throw error
  }
  return path.join(base, relative)
}

function rejectSymlink(filename) {
  try {
    const stat = fs.lstatSync(filename)
    if (stat.isSymbolicLink())
      throw new Error('A managed worker file was replaced by a symlink')
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error(
        'A managed worker file must be a regular file without hardlinks',
      )
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function writableLakeCache(root, { mountedPackages = false } = {}) {
  const cache = ensurePrivateDirectory(root, '.lake')
  // A writable alias of a source inode would bypass the read-only workspace.
  // Pin each inspected directory; arbitrary build subfolders remain mutable.
  const pending = ['.lake']
  let entries = 0
  while (pending.length) {
    const relative = pending.pop()
    if (relative.split('/').length > 65)
      throw new Error('Writable Lake cache nesting exceeds 64 levels')
    try {
      managedWorkerDirectory(root, relative, (directory) => {
        for (const entry of fs.readdirSync(directory, {
          withFileTypes: true,
        })) {
          if (++entries > 200000)
            throw new Error('Writable Lake cache contains too many entries')
          if (
            mountedPackages &&
            relative === '.lake' &&
            entry.name === 'packages'
          )
            continue
          const stat = fs.lstatSync(`${directory}/${entry.name}`, {
            throwIfNoEntry: false,
          })
          if (!stat) continue
          if (
            (entry.isDirectory() && !stat.isDirectory()) ||
            (entry.isFile() && !stat.isFile())
          )
            throw new Error('Writable Lake cache changed during inspection')
          if (stat.isDirectory()) pending.push(`${relative}/${entry.name}`)
          else if (stat.isFile() && stat.nlink > 1)
            throw new Error(
              'Writable Lake cache must not contain hardlinked files',
            )
        }
      })
    } catch (error) {
      // Another worker may already have renamed or removed a temporary file
      // or directory. The stable mount itself must still be present.
      if (error.code !== 'ENOENT' || relative === '.lake') throw error
    }
  }
  return cache
}

const updateRegistryScript = String.raw`
import fcntl, json, os, sys, tempfile
filename = sys.argv[1]
lockfile = filename + '.lock'
fd = os.open(lockfile, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
try:
    fcntl.flock(fd, fcntl.LOCK_EX)
    try:
        with open(filename, encoding='utf-8') as stream:
            registry = json.load(stream)
    except FileNotFoundError:
        registry = {}
    if not isinstance(registry, dict):
        raise ValueError('Invalid runtime registry format')
    changes = json.load(sys.stdin)
    for key in changes.get('delete', []):
        registry.pop(key, None)
    registry.update(changes.get('set', {}))
    temp_fd, temporary = tempfile.mkstemp(prefix='.registry-', dir=os.path.dirname(filename))
    try:
        with os.fdopen(temp_fd, 'w', encoding='utf-8') as stream:
            json.dump(registry, stream, indent=2)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, filename)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    print(json.dumps(registry))
finally:
    os.close(fd)
`

export class Runtime {
  dependencyPreparationReason(root) {
    try {
      const source = this.dependencyRoot(root)
      if (!this.#sharedSource(source)) return null
      const metadata = JSON.parse(
        fs.readFileSync(path.join(source, '.ready.json'), 'utf8'),
      )
      return metadata.schema === sharedDependencyCacheSchema
        ? null
        : 'This project uses an older dependency cache. Stop active checks and chats, then use Refresh setup to rebuild the pinned environment.'
    } catch (error) {
      if (error.status === 409)
        return 'The project configuration no longer matches its prepared dependencies. Use Refresh setup to check the updated environment.'
      if (error.code === 'ENOENT')
        return 'The prepared dependencies are unavailable. Use Refresh setup to rebuild the pinned environment.'
      throw error
    }
  }
  constructor({
    dataDir,
    image = process.env.LEMEX_WORKER_IMAGE || 'lemex-web-worker:local',
    maxConcurrent = 6,
    maxQueue = 24,
    interactiveReserved = 0,
    batchReserved = 0,
    storage,
    cpus = 2,
    memory = '4g',
    memoryBudget = null,
    editorMemory = null,
    editorCpus = null,
    batchMemoryReserved = null,
    kernelExportMaxBytes = 8 * 1024 ** 3,
    pidsLimit = 512,
    cgroupParent,
    docker,
    engineKind = 'docker',
    engineExecutable = docker,
    engineEnv = {},
    engineHostAppArmor,
    hostToolchainDir = path.join(process.env.HOME || '', '.elan/toolchains'),
    scope = 'helper',
    texImage = process.env.STUDIO_TEX_IMAGE || 'leanflow-tex:local',
  } = {}) {
    if (!dataDir) throw new Error('Runtime requires an owned dataDir')
    this.dataDir = path.resolve(dataDir)
    this.runtimeDir = path.join(this.dataDir, 'runtime')
    this.image = image
    this.maxConcurrent = maxConcurrent
    this.maxQueue = maxQueue
    for (const [name, value] of Object.entries({
      interactiveReserved,
      batchReserved,
    }))
      if (!Number.isSafeInteger(value) || value < 0)
        throw new Error(`${name} must be a nonnegative integer.`)
    this.interactiveReserved = interactiveReserved
    this.batchReserved = batchReserved
    this.storage = storage
    this.temporaryStorageReservations = new Map()
    this.pendingDependentWorkers = new WeakSet()
    this.cpus = cpus
    this.memory = memory
    this.memoryBudget = memoryBudget
    this.workerMemoryBytes = memoryBytes(memory, 'worker memory')
    this.editorMemory = editorMemory || memory
    this.editorMemoryBytes = memoryBytes(this.editorMemory, 'editor memory')
    this.editorCpus = editorCpus ?? cpus
    if (!Number.isFinite(this.editorCpus) || this.editorCpus <= 0)
      throw new Error('Editor CPU limit must be positive.')
    this.batchMemoryReserved =
      batchMemoryReserved == null
        ? null
        : memoryBytes(batchMemoryReserved, 'reserved batch memory')
    this.memoryCapacity = null
    this.capacityError = null
    if (
      !Number.isSafeInteger(kernelExportMaxBytes) ||
      kernelExportMaxBytes <= 0
    )
      throw new Error('Kernel export limit must be a positive byte count.')
    this.kernelExportMaxBytes = kernelExportMaxBytes
    this.kernelStorageBudget = storage
      ? new KernelStorageBudget({
          storage,
          runtimeDir: this.runtimeDir,
          maximumBytes: kernelExportMaxBytes,
        })
      : null
    this.pidsLimit = pidsLimit
    if (
      cgroupParent !== undefined &&
      (typeof cgroupParent !== 'string' ||
        !/^[A-Za-z0-9_.@-]+\.slice$/.test(cgroupParent))
    )
      throw new Error('The container cgroup parent must be a systemd slice.')
    this.cgroupParent = cgroupParent
    if (docker !== undefined && engineExecutable !== docker)
      throw new Error(
        'Choose either the docker or engineExecutable runtime option.',
      )
    this.engine = new ContainerEngine({
      kind: engineKind,
      executable: engineExecutable,
      env: engineEnv,
      hostAppArmor: engineHostAppArmor,
      user: `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
    })
    this.hostToolchainDir = hostToolchainDir
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(scope))
      throw new Error('Invalid runtime scope')
    this.scope = scope
    this.texImage = texImage
    this.texImageId = null
    this.texInspection = null
    this.texUnavailable = null
    this.instance = null
    this.reaped = 0
    this.owner = randomUUID()
    this.children = new Set()
    this.leanCheckSupport = new LeanCheckSupport(this)
    this.apparmorEnabled = false
    this.toolchains = new Map()
    this.leanReleases = new LeanReleases(
      this.runtimeDir,
      presetDefinitions.find((p) => p.id === 'lean').toolchain,
    )
    this.presetInstaller = new PresetInstaller(this)
    this.dependencies = new Map()
    this.dependencyRegistryStamp = null
    this.sharedCache = new SharedDependencyCache(this, (relative) =>
      ensurePrivateDirectory(this.runtimeDir, relative),
    )
    this.preparedPresets = new PreparedPresetCache(this, () =>
      ensurePrivateDirectory(this.runtimeDir, 'prepared-presets'),
    )
    this.dependencyWrites = Promise.resolve()
    this.installing = new Map()
    this.toolchainQueue = Promise.resolve()
    this.queue = []
    this.ready = false
    this.error = null
    this.temporaryWorkspaces = new TemporaryWorkspaces({
      directory: path.join(this.runtimeDir, 'temporary-workspaces'),
      allowedRoots: [
        path.join(this.runtimeDir, 'template-check'),
        path.join(this.runtimeDir, 'shared-dependency-stages'),
        path.join(this.dataDir, 'setup-repairs'),
        path.join(this.dataDir, 'file-checks'),
      ],
      cleanup: (root) => this.#removeTemporaryWorkspace(root),
    })
    this.stopping = false
  }

  // Compatibility alias for callers and fixtures that inject the executable.
  get docker() {
    return this.engine.executable
  }

  set docker(value) {
    this.engine.executable = value
  }

  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    this.dataDir = await fsp.realpath(this.dataDir)
    this.runtimeDir = path.join(this.dataDir, 'runtime')
    if (this.kernelStorageBudget)
      this.kernelStorageBudget.runtimeDir = this.runtimeDir
    this.leanReleases.filename = path.join(
      this.runtimeDir,
      'lean-releases.json',
    )
    this.temporaryWorkspaces.directory = path.join(
      this.runtimeDir,
      'temporary-workspaces',
    )
    this.temporaryWorkspaces.allowedRoots = [
      path.join(this.runtimeDir, 'template-check'),
      path.join(this.runtimeDir, 'shared-dependency-stages'),
      path.join(this.dataDir, 'setup-repairs'),
      path.join(this.dataDir, 'file-checks'),
    ]
    this.lemexCommit = null
    this.lemexNativeBuildCommit = null
    this.lemexVersion = null
    await fsp.mkdir(this.runtimeDir, { recursive: true, mode: 0o700 })
    this.instance = createHash('sha256')
      .update(`${await fsp.realpath(this.dataDir)}\0${this.scope}`)
      .digest('hex')
    for (const directory of ['homes', 'elan/toolchains', 'templates'])
      await fsp.mkdir(path.join(this.runtimeDir, directory), {
        recursive: true,
        mode: 0o700,
      })
    try {
      this.capacityError = `Worker memory limits could not be verified. Ask the server administrator to check ${this.engine.label} and restart LeanFlow.`
      const info = await this.#host(['info', '--format', '{{json .}}'])
      if (info.code !== 0)
        throw new Error(
          info.stderr || `${this.engine.label} Engine is unavailable`,
        )
      let engine
      try {
        engine = this.engine.normalizeInfo(info.stdout)
      } catch (error) {
        if (error.engineUnsupported) this.capacityError = error.message
        throw error
      }
      try {
        if (engine.MemoryLimit !== true || engine.SwapLimit !== true)
          throw new Error(
            `${this.engine.label} must support memory and swap limits before workers can start. Ask the server administrator to enable these limits.`,
          )
        this.memoryCapacity = workerMemoryCapacity({
          memory: this.memory,
          memoryBudget: this.memoryBudget,
          hostMemory: engine.MemTotal,
        })
        const editorCapacity = workerMemoryCapacity({
          memory: this.editorMemory,
          memoryBudget: this.memoryBudget,
          hostMemory: engine.MemTotal,
        })
        // Container count and RAM are separate limits when editors use a
        // smaller sandbox. Every launch still charges its actual memory cap.
        this.memoryCapacity.slots = Math.max(
          this.memoryCapacity.slots,
          editorCapacity.slots,
        )
        if (
          this.batchMemoryReserved != null &&
          this.batchMemoryReserved + this.editorMemoryBytes >
            this.memoryCapacity.memoryBudgetBytes
        )
          throw new Error(
            'STUDIO_RESERVED_BATCH_MEMORY plus STUDIO_EDITOR_MEMORY exceeds the worker memory budget. Lower the reserve or editor limit.',
          )
      } catch (error) {
        this.capacityError = error.message
        throw error
      }
      this.capacityError = null
      if (this.scope === 'server') await this.#reapOrphans()
      const image = await this.#host([
        'image',
        'inspect',
        '--format',
        '{{.Id}}',
        this.image,
      ])
      if (info.code !== 0 || image.code !== 0)
        throw new Error(
          info.stderr ||
            image.stderr ||
            `${this.engine.label} worker image is unavailable`,
        )
      this.imageId = this.engine.normalizeImageId(image.stdout)
      this.dockerVersion = engine.ServerVersion
      this.cgroupDriver = engine.CgroupDriver || engine.CgroupManager || null
      this.cgroupVersion = String(engine.CgroupVersion || '').replace(/^v/, '')
      const native = await this.#host([
        'run',
        '--rm',
        '--label',
        `lemex-web.owner=${this.owner}`,
        '--label',
        `lemex-web.instance=${this.instance}`,
        '--label',
        `lemex-web.scope=${this.scope}`,
        '--read-only',
        '--network',
        'none',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        ...this.#resourceArgs(),
        this.imageId,
        '/usr/bin/cat',
        '/opt/lemex/lemex-install.json',
      ])
      if (native.code !== 0)
        throw new Error('Pinned worker image has no verified native provenance')
      const provenance = JSON.parse(native.stdout)
      this.lemexCommit =
        provenance.source_commit || provenance.native_build_commit || null
      this.lemexNativeBuildCommit = provenance.native_build_commit || null
      this.lemexVersion = provenance.version || null
      this.ready = true
      this.error = null
      // Podman has no SecurityOptions template field; its normalized engine
      // information reports the same features from its host security section.
      const security =
        this.engine.kind === 'docker'
          ? await this.#host(['info', '--format', '{{json .SecurityOptions}}'])
          : null
      try {
        this.apparmorEnabled = (
          security ? JSON.parse(security.stdout) : engine.SecurityOptions
        ).some((value) => value.startsWith('name=apparmor'))
      } catch {
        /* Engines without AppArmor do not need an AppArmor profile. */
      }
    } catch (error) {
      this.ready = false
      this.error = this.capacityError
        ? `Worker unavailable: ${this.capacityError}`
        : `Worker unavailable: ${error.message}. Run scripts/build-worker.sh.`
    }
    try {
      const registry = JSON.parse(
        await fsp.readFile(
          path.join(this.runtimeDir, 'toolchains.json'),
          'utf8',
        ),
      )
      for (const [toolchain, source] of Object.entries(registry)) {
        if (
          validToolchain.test(toolchain) &&
          fs.existsSync(path.join(source, 'bin/lean'))
        )
          this.toolchains.set(toolchain, source)
      }
    } catch {
      /* First startup has no registry. */
    }
    this.#reloadDependencies()
    if (this.ready) {
      try {
        const containers = await this.#host(['ps', '-q'])
        if (containers.code === 0) {
          const ids = containers.stdout.trim().split(/\s+/).filter(Boolean)
          const inspected = ids.length
            ? await this.#host([
                'inspect',
                '--format',
                '{{json .Mounts}}',
                ...ids,
              ])
            : { code: 0, stdout: '' }
          if (inspected.code === 0) {
            const mounts = inspected.stdout
              .trim()
              .split('\n')
              .filter(Boolean)
              .flatMap((line) => JSON.parse(line).map((mount) => mount.Source))
            await this.temporaryWorkspaces.sweep(mounts)
          }
        }
      } catch (error) {
        console.warn('Deferred startup workspace cleanup:', error.message)
      }
    }
    return this.info()
  }

  async claimTemporaryWorkspace(root) {
    const allocation = await this.storage?.reserve()
    try {
      await this.temporaryWorkspaces.claim(root)
      if (allocation) this.temporaryStorageReservations.set(root, allocation)
    } catch (error) {
      allocation?.release()
      throw error
    }
  }

  async releaseTemporaryWorkspace(root) {
    return this.temporaryWorkspaces.release(root)
  }

  async #removeTemporaryWorkspace(root) {
    const usesRoot = (candidate) =>
      candidate === root || candidate.startsWith(root + path.sep)
    // A cancelled project can leave a shared builder running for other users.
    // Its own stage claim survives the caller, including failed worker cleanup.
    if (
      [...this.children].some((child) => usesRoot(child.workspaceRoot)) ||
      this.queue.some((job) => usesRoot(path.resolve(job.root)))
    )
      return false
    this.#reloadDependencies()
    if (
      [...this.dependencies].some(([target, source]) => {
        if (target === root || source !== root) return false
        try {
          return this.#root(target) === target
        } catch {
          return false
        }
      })
    )
      return false
    await this.#persistDependencies({ delete: [root] })
    this.dependencies.delete(root)
    await removeDisposableTree(root)
    const digest = createHash('sha256').update(root).digest('hex')
    await removeDisposableTree(path.join(this.runtimeDir, 'homes', digest))
    await fsp.rm(
      path.join(
        this.runtimeDir,
        'shared-dependency-bindings',
        digest + '.json',
      ),
      { force: true },
    )
    this.temporaryStorageReservations.get(root)?.release()
    this.temporaryStorageReservations.delete(root)
    return true
  }

  #reloadDependencies() {
    const filename = path.join(this.runtimeDir, 'dependencies.json')
    const stamp = (stat) =>
      `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    let registry, loadedStamp
    try {
      if (
        stamp(fs.statSync(filename, { bigint: true })) ===
        this.dependencyRegistryStamp
      )
        return
      // Read and fingerprint the same file, even if another server atomically
      // replaces the registry during this lookup. Validate only the selected
      // binding at use, so filesystem changes never depend on this cache.
      const fd = fs.openSync(filename, 'r')
      try {
        loadedStamp = stamp(fs.fstatSync(fd, { bigint: true }))
        registry = JSON.parse(fs.readFileSync(fd, 'utf8'))
      } finally {
        fs.closeSync(fd)
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.dependencies.clear()
        this.dependencyRegistryStamp = null
        return
      }
      throw error
    }
    if (!registry || typeof registry !== 'object' || Array.isArray(registry))
      throw new Error('Invalid runtime dependency registry')
    this.dependencies = new Map(
      Object.entries(registry).filter(
        ([target, source]) =>
          path.isAbsolute(target) &&
          typeof source === 'string' &&
          path.isAbsolute(source),
      ),
    )
    this.dependencyRegistryStamp = loadedStamp
  }

  #dependencySource(root) {
    const source = this.dependencies.get(root)
    if (source && this.#root(source) !== source)
      throw new Error(
        'Dependency source must be a real directory inside the owned data directory',
      )
    return source
  }

  dependencyRoot(root) {
    this.#reloadDependencies()
    const actual = this.#root(root)
    const source = this.#dependencySource(actual) || actual
    const directory = this.#dependencyPackages(source)
    if (!directory) return null
    try {
      return fs.readdirSync(directory).length ? source : null
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }

  verifiedDependencyRoot(root) {
    const actual = this.#root(root)
    const source = this.dependencyRoot(actual)
    if (!this.#sharedSource(source)) return null
    this.#checkSharedBinding(actual, source)
    return this.dependencyPreparationReason(actual) ? null : source
  }

  transferableDependencyRoot(root) {
    const source = this.dependencyRoot(root)
    if (!source) return null
    if (this.#sharedSource(source)) return this.verifiedDependencyRoot(root)
    // templateRoot validates the server-owned marker and pinned preset config.
    // A project's own .lake directory or an arbitrary registered tree never
    // becomes a public asset merely because an editor asks to use it.
    return presetDefinitions.some(
      (preset) =>
        this.templateRoot(preset.id) === source &&
        verifiedPublicPreset(source, this.presetDefinition(preset.id)),
    )
      ? source
      : null
  }

  #dependencyPackages(source) {
    // Worker-created symlinks must never expand a selected project's mount
    // to another owned project. Check each ancestor, including dangling links.
    let directory = source
    try {
      for (const segment of ['.lake', 'packages']) {
        directory = path.join(directory, segment)
        const stat = fs.lstatSync(directory)
        if (stat.isSymbolicLink() || !stat.isDirectory())
          throw new Error(
            'Dependency directories must be real directories inside the selected dependency project',
          )
      }
      if (fs.realpathSync(directory) !== directory)
        throw new Error(
          'Dependency mount escapes the selected dependency project',
        )
      return directory
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }

  async inheritDependencies(sourceRoot, targetRoot) {
    const target = this.#root(targetRoot)
    const source = this.dependencyRoot(sourceRoot)
    if (!source) return null
    ensurePrivateDirectory(target, path.join('.lake', 'packages'))
    if (this.#sharedSource(source)) {
      const bindings = ensurePrivateDirectory(
        this.runtimeDir,
        'shared-dependency-bindings',
      )
      const filename = path.join(
        bindings,
        createHash('sha256').update(target).digest('hex') + '.json',
      )
      rejectSymlink(filename)
      await fsp.writeFile(
        filename,
        JSON.stringify({
          source,
          configuration: configurationDigest(
            readDependencyConfiguration(target),
          ),
        }),
        { mode: 0o600 },
      )
    }
    this.dependencies.set(target, source)
    await this.#persistDependencies({ set: { [target]: source } })
    return source
  }

  async clearInheritedDependencies(root, { force = false } = {}) {
    this.#reloadDependencies()
    const actual = this.#root(root)
    const source = this.dependencies.get(actual)
    if (!force && source !== actual && !this.#sharedSource(source)) return false
    this.dependencies.delete(actual)
    await this.#persistDependencies({ delete: [actual] })
    return true
  }

  async releaseVerificationWorkspace(root) {
    const actual = path.resolve(root)
    if (!actual.startsWith(this.dataDir + path.sep))
      throw new Error('Invalid verification workspace')
    if (
      [...this.children].some((child) => child.workspaceRoot === actual) ||
      this.queue.some((job) => path.resolve(job.root) === actual)
    )
      throw Object.assign(
        new Error(
          'The independent check is still stopping. Retry cleanup shortly.',
        ),
        { status: 409 },
      )
    this.#reloadDependencies()
    if (
      [...this.dependencies].some(
        ([target, source]) => target !== actual && source === actual,
      )
    )
      throw Object.assign(
        new Error('Another workspace still uses this verification copy.'),
        { status: 409 },
      )
    await this.#persistDependencies({ delete: [actual] })
    this.dependencies.delete(actual)
    const digest = createHash('sha256').update(actual).digest('hex')
    await removeDisposableTree(path.join(this.runtimeDir, 'homes', digest))
    await fsp.rm(
      path.join(
        this.runtimeDir,
        'shared-dependency-bindings',
        digest + '.json',
      ),
      { force: true },
    )
  }

  #sharedSource(source) {
    return (
      typeof source === 'string' &&
      path.dirname(source) === path.join(this.runtimeDir, 'shared-dependencies')
    )
  }

  #dependencyArtifactCache(source) {
    if (this.#sharedSource(source))
      return path.join(source, '.dependency-lake-cache')
    const key = createHash('sha256').update(source).digest('hex')
    return path.join(this.runtimeDir, 'homes', key, '.cache/lake')
  }

  async dependencyBuildPlan(root, options) {
    return dependencyBuildPlan(this, root, options)
  }

  async prepareSharedDependencies(root, options) {
    this.#assertReady()
    return this.sharedCache.prepare({ ...options, root: this.#root(root) })
  }

  async projectImportRequirements(root, options) {
    return projectImportRequirements(this, root, options)
  }

  #checkSharedBinding(root, source) {
    if (!this.#sharedSource(source)) return
    const filename = path.join(
      this.runtimeDir,
      'shared-dependency-bindings',
      createHash('sha256').update(root).digest('hex') + '.json',
    )
    rejectSymlink(filename)
    const binding = JSON.parse(fs.readFileSync(filename, 'utf8'))
    if (
      binding.source !== source ||
      binding.configuration !==
        configurationDigest(readDependencyConfiguration(root))
    ) {
      throw Object.assign(
        new Error(
          'The project dependency configuration changed. Prepare the project again before running Lean.',
        ),
        { status: 409 },
      )
    }
  }

  async #persistDependencies(changes) {
    this.dependencyWrites = this.dependencyWrites
      .catch(() => {})
      .then(async () => {
        await this.#updateRegistry('dependencies.json', changes)
        this.dependencyRegistryStamp = null
        this.#reloadDependencies()
      })
    await this.dependencyWrites
  }

  #updateRegistry(filename, changes) {
    return new Promise((resolve, reject) => {
      const child = spawnChild(
        'python3',
        ['-c', updateRegistryScript, path.join(this.runtimeDir, filename)],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      )
      let stdout = '',
        stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-4000)
      })
      const timer = setTimeout(() => child.kill('SIGTERM'), 30_000)
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') reject(error)
      })
      child.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        if (code !== 0) {
          reject(new Error(`Runtime registry update failed: ${stderr}`))
          return
        }
        try {
          resolve(JSON.parse(stdout))
        } catch (error) {
          reject(error)
        }
      })
      child.stdin.end(JSON.stringify(changes))
    })
  }

  async #reapOrphans() {
    // The server holds its data-directory lease before calling init. Helpers
    // have a different stable instance label and are never selected here.
    const list = await this.#host([
      'ps',
      '-aq',
      '--filter',
      `label=lemex-web.instance=${this.instance}`,
      '--filter',
      'label=lemex-web.scope=server',
    ])
    if (list.code !== 0)
      throw new Error(`Cannot inspect prior server workers: ${list.stderr}`)
    const ids = list.stdout.trim().split(/\s+/).filter(Boolean)
    if (!ids.length) return
    const owners = await this.#host([
      'inspect',
      '--format',
      '{{.Id}} {{index .Config.Labels "lemex-web.owner"}}',
      ...ids,
    ])
    if (owners.code !== 0)
      throw new Error(`Cannot identify prior server workers: ${owners.stderr}`)
    const orphans = owners.stdout
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([, owner]) => owner !== this.owner)
      .map(([id]) => id)
    if (!orphans.length) return
    const removed = await this.#host(['rm', '-f', ...orphans])
    if (removed.code !== 0)
      throw new Error(`Cannot clean prior server workers: ${removed.stderr}`)
    this.reaped += orphans.length
  }

  toolchainSourceRoot(toolchain) {
    const root = this.toolchains.get(toolchain)
    return root ? path.join(root, 'src', 'lean') : null
  }

  fileCheckCapacity() {
    // Short-lived workers drain via the normal scheduler. Account for the
    // editors and assistants that can stay connected throughout a check.
    const holders = [...this.children].filter((child) => child.longLived)
    const slots = holders.reduce((sum, child) => sum + child.workerSlots, 0)
    const batch = holders.reduce(
      (sum, child) =>
        sum + (child.workload === 'batch' ? child.workerSlots : 0),
      0,
    )
    const bytes = holders.reduce(
      (sum, child) => sum + child.workerMemoryBytes,
      0,
    )
    const compiler = this.#compilerReserve()
    return Math.max(
      0,
      Math.min(
        this.#slotLimit() - slots,
        this.#workloadLimits().batchLimit - batch,
        Math.floor((this.#memoryBudget() - bytes) / this.workerMemoryBytes),
      ) - compiler,
    )
  }

  canSpawnEditor({ editor = true } = {}) {
    if (this.stopping) return false
    this.#assertReady()
    return (
      !this.queue.some((job) => job.options.workload === 'interactive') &&
      this.#hasCapacity({ workload: 'interactive', editor })
    )
  }

  info() {
    return {
      ready: this.ready,
      error: this.error,
      image: this.image,
      imageId: this.imageId || null,
      engineKind: this.engine.kind,
      cgroupDriver: this.cgroupDriver || null,
      cgroupVersion: this.cgroupVersion || null,
      dockerVersion: this.dockerVersion || null,
      lemexCommit: this.lemexCommit || null,
      lemexNativeBuildCommit: this.lemexNativeBuildCommit || null,
      lemexVersion: this.lemexVersion || null,
      scope: this.scope,
      instance: this.instance,
      reaped: this.reaped,
      active: this.children.size,
      usedSlots: this.#usedSlots(),
      queued: this.queue.length,
      maxConcurrent: this.#slotLimit(),
      configuredMaxConcurrent: this.maxConcurrent,
      availability: {
        editor:
          this.ready &&
          !this.stopping &&
          this.#hasCapacity({ workload: 'interactive', editor: true }),
        batch:
          this.ready &&
          !this.stopping &&
          this.#hasCapacity({ workload: 'batch' }),
        kernel:
          this.ready &&
          !this.stopping &&
          this.#hasCapacity({ workload: 'batch', kernelCheck: true }),
      },
      compilerReservedSlots: this.#compilerReserve(),
      workloads: {
        ...this.#workloadLimits(),
        active: {
          interactive: this.#usedSlots('interactive'),
          batch: this.#usedSlots('batch'),
        },
        queued: {
          interactive: this.queue.filter(
            (job) => job.options.workload === 'interactive',
          ).length,
          batch: this.queue.filter(
            (job) => job.options.workload !== 'interactive',
          ).length,
        },
      },
      limits: {
        cpus: this.cpus,
        memory: this.memory,
        pids: this.pidsLimit,
        memoryBudgetBytes: this.memoryCapacity?.memoryBudgetBytes ?? null,
        hostMemoryBytes: this.memoryCapacity?.hostMemoryBytes ?? null,
        editorMemory: this.editorMemory,
        editorCpus: this.editorCpus,
        usedMemoryBytes: this.#usedMemory(),
        reservedBatchMemoryBytes: this.#reservedBatchMemory(),
      },
      toolchains: [...this.toolchains.keys()],
    }
  }

  async texInfo() {
    const engine = { engine: 'pdflatex', engines: ['pdflatex'] }
    if (this.texImageId)
      return { ...engine, available: true, imageId: this.texImageId }
    if (this.texUnavailable && this.texUnavailable.until > Date.now())
      return this.texUnavailable.info
    this.texInspection ||= this.#host([
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      this.texImage,
    ])
      .then((result) => {
        if (result.code !== 0)
          throw new Error('LaTeX compiler image is unavailable.')
        const id = this.engine.normalizeImageId(result.stdout)
        this.texImageId = id
        return { ...engine, available: true, imageId: id }
      })
      .catch(() => {
        const info = {
          ...engine,
          available: false,
          error:
            'LaTeX compilation is unavailable. Ask the server administrator to run scripts/build-tex-worker.sh. Availability refreshes within 30 seconds.',
        }
        this.texUnavailable = { info, until: Date.now() + 30000 }
        return info
      })
      .finally(() => {
        this.texInspection = null
      })
    return this.texInspection
  }

  templates() {
    return presetDefinitions.map((preset) => ({
      ...this.presetDefinition(preset.id),
      ready: Boolean(this.templateRoot(preset.id)),
      preparationState: this.presetInstaller.state(preset.id),
      ...(preset.id === 'lean' ? { versions: this.leanReleases.versions } : {}),
      ...(preset.id === 'mathlib'
        ? {
            playgroundReady: Boolean(this.preparedPresetEnvironment(preset.id)),
            playgroundState: this.preparedPresets.state(preset.id),
          }
        : {}),
    }))
  }

  presetDefinition(id) {
    const preset = presetDefinitions.find((preset) => preset.id === id)
    return id === 'lean'
      ? { ...preset, toolchain: `leanprover/lean4:${this.leanReleases.latest}` }
      : preset
  }

  templateInstallRoot(id) {
    const preset = this.presetDefinition(id)
    if (!preset) throw new Error('Unknown preset')
    const key = createHash('sha256')
      .update(JSON.stringify(preset))
      .digest('hex')
      .slice(0, 20)
    return path.join(this.runtimeDir, 'templates', `${id}-${key}`)
  }

  preparedPresetEnvironment(id) {
    return this.preparedPresets.get(id)
  }

  async preparePresetEnvironment(id) {
    this.#assertReady()
    return this.preparedPresets.prepare(id)
  }

  templateRoot(id) {
    const preset = this.presetDefinition(id)
    if (!preset) return null
    for (const root of presetTemplatePaths(this.runtimeDir, preset))
      if (verifiedPublicPreset(root, preset, { protectedMetadata: false }))
        return root
    return null
  }

  async home(root) {
    this.#reloadDependencies()
    return this.#prepareHome(root)
  }

  noteProjectSourceChange(root) {
    // Broadcast saves (including nested edits and undo) to build processes
    // without waiting behind a compiler. File descriptors in all workers see
    // the same directory ctime, even when edits restore the original bytes.
    const directory = fs.openSync(
      this.#root(root),
      fs.constants.O_RDONLY |
        fs.constants.O_DIRECTORY |
        fs.constants.O_NOFOLLOW,
    )
    try {
      const now = new Date()
      fs.futimesSync(directory, now, now)
    } finally {
      fs.closeSync(directory)
    }
  }

  seedFileCheck(projectRoot, snapshot, file, options) {
    const source = this.#root(projectRoot)
    const target = this.#root(snapshot)
    if (
      !source.startsWith(path.join(this.dataDir, 'projects') + path.sep) ||
      path.dirname(target) !== path.join(this.dataDir, 'file-checks')
    )
      throw new Error('Invalid file check cache workspace.')
    return seedFileCheck(this, source, target, file, options)
  }
  async homeForRoot(root) {
    return this.home(root)
  }

  leanCheckSupported(root, options) {
    return this.leanCheckSupport.supported(this.#root(root), options)
  }

  async checkProject(root, options = {}) {
    const reservation = await this.kernelStorageBudget?.acquire({
      signal: options.signal,
    })
    let spawned = false
    try {
      return await this.run(root, PROJECT_CHECK_COMMAND, {
        ...options,
        kernelCheck: true,
        readOnlyWorkspace: true,
        writeLakeCache: true,
        freshHome: true,
        cleanHome: true,
        network: 'none',
        [kernelStorageReservation]: reservation,
        onSpawn: (child) => {
          spawned = true
          options.onSpawn?.(child)
        },
      })
    } finally {
      // Once a worker exists, its verified cleanup owns the disk claim. Failed
      // container cleanup retains both the resource slot and this reservation.
      if (!spawned) await reservation?.release()
    }
  }

  #root(root) {
    const actual = fs.realpathSync(root)
    const owned = fs.realpathSync(this.dataDir)
    if (actual !== owned && !actual.startsWith(owned + path.sep))
      throw new Error('Worker roots must be inside the owned data directory')
    if (actual.includes(',') || actual.includes('\n'))
      throw new Error('Workspace path contains unsupported characters')
    return actual
  }

  #repositoryMount(root, value) {
    if (value === undefined) return null
    if (typeof value !== 'string')
      throw new Error('The terminal checkout must be an owned Git repository')
    const checkout = this.#root(value)
    if (
      checkout !== path.resolve(value) ||
      checkout === fs.realpathSync(this.dataDir) ||
      (root !== checkout && !root.startsWith(checkout + path.sep))
    )
      throw new Error('The terminal checkout must contain the selected project')
    // Do not let an ancestor such as the shared projects directory widen a
    // terminal mount. Select the nearest real Git checkout containing root.
    let candidate = root
    while (true) {
      const git = path.join(candidate, '.git')
      try {
        const stat = fs.lstatSync(git)
        if (
          candidate !== checkout ||
          !stat.isDirectory() ||
          stat.isSymbolicLink() ||
          fs.realpathSync(git) !== git
        )
          throw new Error(
            'The terminal checkout must be the selected Git repository',
          )
        break
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        if (candidate === checkout)
          throw new Error('The terminal checkout has no Git repository')
      }
      candidate = path.dirname(candidate)
    }
    return {
      root: checkout,
      selected: path.posix.join(
        '/repository',
        path.relative(checkout, root).split(path.sep).join('/'),
      ),
    }
  }

  #prepareHome(root, { fresh = false, clean = false, gitOnly = false } = {}) {
    const actual = this.#root(root)
    const key = createHash('sha256')
      .update(fresh ? `${actual}\0${randomUUID()}` : actual)
      .digest('hex')
    const home = path.join(this.runtimeDir, 'homes', key)
    const lemex = path.join(home, '.lemex')
    const elan = path.join(home, '.elan')
    ensurePrivateDirectory(this.runtimeDir, path.join('homes', key, '.lemex'))
    ensurePrivateDirectory(home, path.join('.cache', 'lake'))
    ensurePrivateDirectory(home, path.join('.elan', 'toolchains'))
    rejectSymlink(path.join(lemex, 'config.toml'))
    rejectSymlink(path.join(lemex, 'models.json'))
    rejectSymlink(path.join(elan, 'settings.toml'))
    if (!clean && managedWorkerFile(home, '.lemex/config.toml') === null) {
      for (const filename of ['config.toml', 'models.json']) {
        const source = path.join(projectDir, '.runtime/lemex', filename)
        if (fs.existsSync(source))
          managedWorkerFile(home, `.lemex/${filename}`, {
            content: fs.readFileSync(source, 'utf8'),
          })
      }
    }
    managedWorkerDirectory(home, '.elan/toolchains', (directory) => {
      for (const toolchain of gitOnly ? [] : this.toolchains.keys()) {
        const name = toolchainName(toolchain)
        const link = `${directory}/${name}`
        const target = `/opt/lean-toolchains/${name}`
        try {
          if (fs.readlinkSync(link) === target) continue
        } catch {
          /* Replace stale links. */
        }
        // Unexpected directories are preserved; recursively deleting arbitrary
        // worker content here could block the server.
        fs.rmSync(link, { force: true })
        fs.symlinkSync(target, link)
      }
    })
    managedWorkerFile(home, '.elan/settings.toml', {
      content: 'version = "12"\ntelemetry = false\n',
      maxBytes: 16384,
    })
    const dependencySource = gitOnly ? null : this.#dependencySource(actual)
    if (dependencySource && dependencySource !== actual) {
      const sourceCache = this.#dependencyArtifactCache(dependencySource)
      const privateCache = path.join(home, '.cache/lake')
      const artifactDir = path.join(sourceCache, 'artifacts')
      if (fs.existsSync(artifactDir)) {
        const resolvedCache = fs.realpathSync(sourceCache)
        const allowed = this.#sharedSource(dependencySource)
          ? dependencySource
          : fs.realpathSync(path.join(this.runtimeDir, 'homes'))
        if (
          !resolvedCache.startsWith(allowed + path.sep) ||
          fs.realpathSync(artifactDir) !== path.join(resolvedCache, 'artifacts')
        )
          throw new Error('Dependency cache escapes the managed worker home')
        const stamp = `${dependencySource}:${fs.statSync(artifactDir).mtimeMs}`
        let current = ''
        rejectSymlink(path.join(privateCache, '.dependency-source'))
        try {
          current =
            managedWorkerFile(home, '.cache/lake/.dependency-source', {
              maxBytes: 8192,
            }) || ''
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
        if (stamp !== current) {
          managedWorkerDirectory(
            home,
            '.cache/lake/artifacts',
            (directory) => {
              managedWorkerDirectory(
                this.runtimeDir,
                path.relative(this.runtimeDir, artifactDir),
                (sourceDirectory) => {
                  for (const file of fs.readdirSync(sourceDirectory, {
                    withFileTypes: true,
                  })) {
                    if (!file.isFile()) continue
                    const destination = `${directory}/${file.name}`
                    if (
                      !fresh &&
                      fs.lstatSync(destination, { throwIfNoEntry: false })
                    )
                      continue
                    try {
                      fs.symlinkSync(
                        `/opt/dependency-lake-cache/artifacts/${file.name}`,
                        destination,
                      )
                    } catch (error) {
                      if (error.code !== 'EEXIST') throw error
                    }
                  }
                },
              )
            },
            { create: true },
          )
          // Lookup maps retain exact bytes. Content-addressed artifacts stay
          // links into the read-only dependency mount; new artifacts are private.
          for (const directory of ['outputs', 'revisions']) {
            if (fs.existsSync(path.join(sourceCache, directory)))
              copyManagedWorkerTree(
                this.runtimeDir,
                path.relative(
                  this.runtimeDir,
                  path.join(sourceCache, directory),
                ),
                home,
                `.cache/lake/${directory}`,
              )
          }
          rejectSymlink(path.join(privateCache, '.dependency-source'))
          managedWorkerFile(home, '.cache/lake/.dependency-source', {
            content: stamp,
            maxBytes: 8192,
          })
        }
      }
    }
    return home
  }

  #assertReady() {
    if (!this.ready)
      throw Object.assign(
        new Error(this.error || 'Runtime has not been initialized'),
        { status: 503 },
      )
    if (this.stopping)
      throw Object.assign(new Error('Runtime is shutting down'), {
        status: 503,
      })
  }

  #slotLimit() {
    if (this.capacityError) return 0
    return Math.min(
      this.maxConcurrent,
      this.memoryCapacity?.slots ?? this.maxConcurrent,
    )
  }

  #reservations() {
    const slots = this.#slotLimit()
    // A single-slot helper cannot run both classes simultaneously. On larger
    // hosts keep at least one usable slot for each class, including after the
    // memory budget reduces the configured worker count.
    const interactiveReserved = Math.min(
      this.interactiveReserved,
      Math.max(0, slots - 1),
    )
    const batchReserved = Math.min(
      this.batchReserved,
      Math.max(0, slots - interactiveReserved),
      Math.max(0, slots - 1),
    )
    return { slots, interactiveReserved, batchReserved }
  }

  #workloadLimits() {
    const { slots, interactiveReserved, batchReserved } = this.#reservations()
    return {
      interactiveReserved,
      batchReserved,
      interactiveLimit: Math.min(
        slots - batchReserved,
        Math.floor(
          (this.#memoryBudget() - this.#reservedBatchMemory(batchReserved)) /
            this.editorMemoryBytes,
        ),
      ),
      batchLimit: Math.min(
        slots - interactiveReserved,
        Math.floor(
          (this.#memoryBudget() -
            Math.min(
              interactiveReserved * this.workerMemoryBytes,
              Math.max(0, this.#memoryBudget() - this.workerMemoryBytes),
            )) /
            this.workerMemoryBytes,
        ),
      ),
    }
  }

  #memoryBudget() {
    return (
      this.memoryCapacity?.memoryBudgetBytes ??
      this.#slotLimit() * this.workerMemoryBytes
    )
  }

  #reservedBatchMemory(count = this.#reservations().batchReserved) {
    return Math.min(
      this.batchMemoryReserved ?? count * this.workerMemoryBytes,
      Math.max(0, this.#memoryBudget() - this.editorMemoryBytes),
    )
  }

  #memoryFor(options = {}) {
    return options.editor
      ? this.editorMemoryBytes
      : this.workerMemoryBytes * this.#workerSlots(options)
  }

  #usedMemory(workload) {
    return [...this.children]
      .filter((child) => !workload || child.workload === workload)
      .reduce(
        (sum, child) =>
          sum +
          (child.workerMemoryBytes ??
            this.workerMemoryBytes * (child.workerSlots || 1)),
        0,
      )
  }

  #workload(options = {}) {
    const workload = options.workload ?? 'batch'
    if (!['interactive', 'batch'].includes(workload))
      throw new Error('Worker workload must be interactive or batch.')
    if (options.kernelCheck && workload !== 'batch')
      throw new Error('Full Lean checks must use batch capacity.')
    return workload
  }

  #liveDependencyParent(parent) {
    return Boolean(
      parent &&
      this.children.has(parent) &&
      parent.workload === 'batch' &&
      parent.agentWorker &&
      parent.texCapable &&
      parent.workerSlots === 1 &&
      !parent.kernelCheck &&
      !parent.dependentWorker &&
      !parent.cancelled &&
      parent.exitCode === null &&
      parent.signalCode === null,
    )
  }

  #supportsDependentCompiler() {
    return this.#slotLimit() >= 2 && this.#workloadLimits().batchLimit >= 2
  }

  #compilerReserve(options = {}) {
    if (
      !this.#supportsDependentCompiler() ||
      [...this.children].some((child) => child.dependentWorker)
    )
      return 0
    return options[agentWorkerRole]?.texCapable ||
      [...this.children].some((child) => this.#liveDependencyParent(child))
      ? 1
      : 0
  }

  #boundedIndependent(options) {
    return (
      !options[agentWorkerRole] &&
      Number.isSafeInteger(options.timeoutMs) &&
      options.timeoutMs > 0
    )
  }

  #importBuildBlocked(options) {
    return (
      options.savedImportRoot &&
      [...this.children].some(
        (child) => child.savedImportRoot === options.savedImportRoot,
      )
    )
  }

  #queueHead(workload) {
    // A waiting import for an occupied project needs no worker yet. Keep
    // unrelated projects and the normal weighted queue free to make progress.
    return this.queue.find(
      (job) =>
        job.options.workload === workload &&
        !this.#importBuildBlocked(job.options),
    )
  }

  #canBypassBatchHead(options) {
    if (
      options.workload !== 'batch' ||
      !this.#liveDependencyParent(options[dependentWorkerParent])
    )
      return false
    const head = this.#queueHead('batch')
    return Boolean(head && !this.#hasCapacity(head.options))
  }

  #canBackfillBatchHead(options) {
    const head = this.#queueHead('batch')
    if (
      !head?.options.kernelCheck ||
      options.workload !== 'batch' ||
      !this.#boundedIndependent(options) ||
      this.#workerSlots(options) !== 1 ||
      this.#hasCapacity(head.options)
    )
      return false
    if ([...this.children].some((child) => child.kernelCheck)) return true
    const holds = [...this.children].filter((child) => child.longLived)
    const slots = this.#workerSlots(head.options)
    const longTotal = holds.reduce((sum, child) => sum + child.workerSlots, 0)
    const longBatch = holds
      .filter((child) => child.workload === 'batch')
      .reduce((sum, child) => sum + child.workerSlots, 0)
    // Backfill only while draining ALL bounded jobs still cannot admit the
    // check. As soon as long-lived holders leave, stop filling its free slots.
    return (
      longTotal + this.#compilerReserve() + slots > this.#slotLimit() ||
      longBatch + this.#compilerReserve() + slots >
        this.#workloadLimits().batchLimit ||
      holds.reduce(
        (sum, child) =>
          sum +
          (child.workerMemoryBytes ??
            this.workerMemoryBytes * child.workerSlots),
        0,
      ) +
        this.#memoryFor(head.options) +
        this.#compilerReserve() * this.workerMemoryBytes >
        this.#memoryBudget()
    )
  }

  #workerSlots(options = {}) {
    return options.kernelCheck
      ? Math.min(3, this.#workloadLimits().batchLimit)
      : 1
  }

  #resourceArgs(memory = this.memory, cpus = this.cpus, pids = this.pidsLimit) {
    return [
      ...(this.cgroupParent ? ['--cgroup-parent', this.cgroupParent] : []),
      '--cpus',
      String(cpus),
      '--memory',
      memory,
      '--memory-swap',
      memory,
      '--pids-limit',
      String(pids),
    ]
  }

  #usedSlots(workload) {
    return [...this.children]
      .filter((child) => !workload || (child.workload || 'batch') === workload)
      .reduce((sum, child) => sum + (child.workerSlots || 1), 0)
  }

  #hasCapacity(options = {}) {
    if (this.capacityError || (!this.ready && !this.memoryCapacity))
      throw Object.assign(
        new Error(
          this.capacityError ||
            'Worker memory limits have not been initialized. Ask the server administrator to initialize the runtime before starting workers.',
        ),
        { status: 503 },
      )
    const workload = this.#workload(options)
    const limit = this.#workloadLimits()[`${workload}Limit`]
    const slots = this.#workerSlots(options)
    const compilerReserve = this.#liveDependencyParent(
      options[dependentWorkerParent],
    )
      ? 0
      : this.#compilerReserve(options)
    // Keep only one large export on disk, and charge its larger RAM/CPU budget
    // to the same pool as editors and ordinary workers.
    return (
      !this.#importBuildBlocked(options) &&
      (!options.kernelCheck ||
        ![...this.children].some((child) => child.kernelCheck)) &&
      this.#usedSlots() + slots + compilerReserve <= this.#slotLimit() &&
      this.#usedSlots(workload) +
        slots +
        (workload === 'batch' ? compilerReserve : 0) <=
        limit &&
      this.#usedMemory() +
        this.#memoryFor(options) +
        compilerReserve * this.workerMemoryBytes <=
        this.#memoryBudget() &&
      (workload !== 'interactive' ||
        this.#usedMemory('interactive') + this.#memoryFor(options) <=
          this.#memoryBudget() - this.#reservedBatchMemory())
    )
  }

  async runGit(root, args, options = {}) {
    const command = gitWorkerCommand(args)
    if (
      options.repositoryRoot !== undefined ||
      options.kernelCheck ||
      options.writeLakeCache ||
      options.writePrivateDependencyCache ||
      options.boundedScratchBytes !== undefined ||
      options.postCheckFile !== undefined
    )
      throw new Error(
        'Git workers cannot request Lean caches, kernel checks or wider repository mounts.',
      )
    return this.run(root, command, {
      ...options,
      freshHome: true,
      cleanHome: true,
      [gitWorkerRole]: true,
    })
  }

  spawn(
    root,
    args,
    {
      env = {},
      timeoutMs = 0,
      onOutput,
      network = 'none',
      signal,
      readOnlyWorkspace = false,
      writeLakeCache = false,
      writePrivateDependencyCache = false,
      savedImportRoot,
      freshHome = false,
      retainHome = false,
      readOnlyHome = false,
      cleanHome = false,
      kernelCheck = false,
      emptyRepositoryClone = false,
      repositoryRoot,
      boundedScratchBytes,
      postCheckFile,
      workload = 'batch',
      editor = false,
      [scheduledWorker]: scheduled = false,
      [kernelStorageReservation]: storageReservation,
      [agentWorkerRole]: agentRole,
      [gitWorkerRole]: gitOnly = false,
    } = {},
  ) {
    this.#assertReady()
    if (signal?.aborted)
      throw signal.reason || new Error('Worker job was cancelled')
    if (
      !Array.isArray(args) ||
      !args.length ||
      args.some((value) => typeof value !== 'string' || value.includes('\0'))
    )
      throw new Error('Worker command must be a nonempty string argument array')
    if (
      [
        readOnlyWorkspace,
        writeLakeCache,
        writePrivateDependencyCache,
        freshHome,
        retainHome,
        readOnlyHome,
        cleanHome,
        kernelCheck,
        emptyRepositoryClone,
        editor,
      ].some((value) => typeof value !== 'boolean')
    )
      throw new Error('Worker mount options must be booleans')
    if (writeLakeCache && !readOnlyWorkspace)
      throw new Error('A writable Lake cache requires a read-only workspace')
    if (
      writePrivateDependencyCache &&
      (!readOnlyWorkspace ||
        !writeLakeCache ||
        kernelCheck ||
        boundedScratchBytes !== undefined)
    )
      throw new Error(
        'Writable private dependencies require read-only sources and a writable Lake cache outside pure kernel checks',
      )
    if (retainHome && !freshHome)
      throw new Error('Only a fresh worker home can be retained for export')
    if (
      boundedScratchBytes !== undefined &&
      (!Number.isSafeInteger(boundedScratchBytes) ||
        boundedScratchBytes < 16 * 1024 ** 2 ||
        boundedScratchBytes > 512 * 1024 ** 3 ||
        !readOnlyWorkspace ||
        !writeLakeCache ||
        !freshHome ||
        !cleanHome ||
        retainHome ||
        readOnlyHome ||
        repositoryRoot !== undefined ||
        emptyRepositoryClone ||
        network !== 'none')
    )
      throw new Error(
        'Bounded scratch requires an offline pure check with fresh, disposable caches and home.',
      )
    if (
      postCheckFile !== undefined &&
      (boundedScratchBytes === undefined ||
        typeof postCheckFile !== 'string' ||
        !postCheckFile.endsWith('.lean') ||
        path.posix.isAbsolute(postCheckFile) ||
        /[\\\x00-\x1f]/.test(postCheckFile) ||
        postCheckFile.split('/').some((part) => ['', '.', '..'].includes(part)))
    )
      throw new Error('Invalid selected file in a bounded pure check.')
    const projectCheck =
      args.length === PROJECT_CHECK_COMMAND.length &&
      args.every((value, index) => value === PROJECT_CHECK_COMMAND[index])
    if (
      kernelCheck &&
      ((!projectCheck &&
        (args.length !== 2 || args[0] !== 'lake' || args[1] !== 'check')) ||
        !readOnlyWorkspace ||
        !writeLakeCache ||
        !freshHome ||
        retainHome ||
        network !== 'none')
    )
      throw new Error(
        'Kernel checking requires an isolated lake check worker with read-only source.',
      )
    if (!['none', 'bridge'].includes(network))
      throw new Error('Only isolated or outbound worker networks are supported')
    this.#workload({ kernelCheck, workload })
    if (
      editor &&
      (workload !== 'interactive' ||
        JSON.stringify(args) !== JSON.stringify(['lake', 'serve', '--']))
    )
      throw new Error(
        'Editor resources are only available to the fixed Lean server command.',
      )
    const admission = {
      kernelCheck,
      savedImportRoot,
      workload,
      editor,
      timeoutMs,
      [agentWorkerRole]: agentRole,
    }
    if (
      (!scheduled && this.#queueHead(workload)) ||
      !this.#hasCapacity(admission)
    )
      throw Object.assign(
        new Error(
          workload === 'interactive'
            ? 'Interactive worker capacity is full. Close an unused editor or terminal, then retry.'
            : 'Project workers are busy. Wait for running work to finish, then retry.',
        ),
        { status: 503 },
      )
    const workerSlots = this.#workerSlots({ kernelCheck, workload })
    let workerMemory = editor ? this.editorMemory : this.memory
    if (kernelCheck) {
      if (this.storage && !storageReservation)
        throw new Error(
          'Full Lean checks require a temporary storage reservation. Start the check through checkProject.',
        )
      const size = /^([1-9][0-9]*)([bkmg]?)$/i.exec(this.memory)
      if (!size) throw new Error('Invalid kernel worker memory limit.')
      workerMemory = `${BigInt(size[1]) * BigInt(workerSlots)}${size[2]}`
      const disk = fs.statfsSync(this.runtimeDir)
      if (
        boundedScratchBytes === undefined &&
        disk.bavail * disk.bsize < this.kernelExportMaxBytes + 512 * 1024 ** 2
      )
        throw new Error(
          'Full Lean checking needs more temporary disk space. Ask the administrator to free space or review the kernel export limit.',
        )
    }
    if (!gitOnly) this.#reloadDependencies()
    const actual = this.#root(root)
    const repository = this.#repositoryMount(actual, repositoryRoot)
    const dependencySource = gitOnly ? null : this.#dependencySource(actual)
    if (!gitOnly) this.#checkSharedBinding(actual, dependencySource)
    // Only a fixed initial Git clone may keep its empty destination empty.
    // Ready projects always pin cache paths before any project code can run.
    const initialClone =
      emptyRepositoryClone && fs.readdirSync(actual).length === 0
    const lakeCache =
      initialClone || gitOnly ? null : ensurePrivateDirectory(actual, '.lake')
    const privatePackages = lakeCache
      ? ensurePrivateDirectory(actual, '.lake/packages')
      : null
    const savedProject =
      !gitOnly &&
      !initialClone &&
      boundedScratchBytes === undefined &&
      actual.startsWith(path.join(this.dataDir, 'projects') + path.sep)
    const projectEditor =
      savedProject && args[0] === 'lake' && args[1] === 'serve'
    let editorPin, editorToolchain, publishedBuild
    const shareLocalImports = projectEditor && !editor
    const guardedBuild =
      savedProject && !projectEditor && readOnlyWorkspace && writeLakeCache
    const helpers = path.join(projectDir, 'server/project-cache-worker')
    if (projectEditor) {
      if (writePrivateDependencyCache || repository)
        throw new Error(
          'Editors require read-only project dependencies and a single workspace mount.',
        )
      freshHome = true
      cleanHome = true
      readOnlyWorkspace = true
    }
    // Managed single-file editors already have immutable public imports.
    if (shareLocalImports) {
      editorPin = managedWorkerFile(actual, 'lean-toolchain', {
        maxBytes: 256,
      })?.trim()
      editorToolchain = this.toolchains.get(editorPin)
      if (!editorToolchain)
        throw new Error(
          'Prepare the pinned Lean environment before opening the editor.',
        )
      publishedBuild = ensurePrivateDirectory(actual, '.lake/build')
    }
    const writablePrivatePackages =
      writePrivateDependencyCache &&
      (!dependencySource || dependencySource === actual)
    if (writeLakeCache && !projectEditor)
      writableLakeCache(actual, { mountedPackages: !writablePrivatePackages })
    const localCaches = []
    if (writePrivateDependencyCache || guardedBuild) {
      const configuration = readDependencyConfiguration(actual)
      const manifest = configuration['lake-manifest.json']
        ? JSON.parse(configuration['lake-manifest.json'])
        : null
      for (const relative of localDependencyDirectories(manifest)) {
        if (relative === '.') continue
        managedWorkerDirectory(actual, relative, () => {})
        const packageRoot = path.join(actual, relative)
        const cache = writableLakeCache(packageRoot)
        localCaches.push({ relative, cache })
      }
    }
    const home = this.#prepareHome(actual, {
      fresh: freshHome,
      clean: cleanHome,
      gitOnly,
    })
    const editorLake = projectEditor
      ? ensurePrivateDirectory(home, 'editor-lake')
      : null
    if (editorLake) {
      ensurePrivateDirectory(editorLake, 'packages')
      if (shareLocalImports)
        fs.symlinkSync(
          '/opt/leanflow-saved-build',
          path.join(editorLake, 'build'),
        )
    }
    const kernelTemp =
      kernelCheck && boundedScratchBytes === undefined
        ? ensurePrivateDirectory(home, 'kernel-check-tmp')
        : null
    const scratchQuarter =
      boundedScratchBytes === undefined
        ? 0
        : Math.floor(boundedScratchBytes / 4 / 4096) * 4096
    const scratchMount = (destination, size, mode = '700') =>
      `${destination}:rw,nosuid,nodev,size=${size},uid=${process.getuid?.() || 1000},gid=${process.getgid?.() || 1000},mode=${mode}`
    const name = `lemex-web-${this.owner.slice(0, 8)}-${randomUUID().slice(0, 12)}`
    const dockerArgs = [
      'run',
      '--rm',
      '-i',
      '--init',
      '--name',
      name,
      '--label',
      `lemex-web.owner=${this.owner}`,
      '--label',
      `lemex-web.instance=${this.instance}`,
      '--label',
      `lemex-web.scope=${this.scope}`,
      '--user',
      `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      ...this.#resourceArgs(
        workerMemory,
        editor ? this.editorCpus : this.cpus * workerSlots,
      ),
      '--network',
      network,
      ...(boundedScratchBytes !== undefined
        ? [
            '--tmpfs',
            scratchMount(
              '/tmp',
              boundedScratchBytes - 2 * scratchQuarter,
              '1777',
            ),
          ]
        : kernelTemp
          ? ['--mount', `type=bind,src=${kernelTemp},dst=/tmp`]
          : ['--tmpfs', '/tmp:rw,nosuid,size=1g']),
      '--workdir',
      repository?.selected || '/workspace',
      '--mount',
      `type=bind,src=${actual},dst=/workspace${readOnlyWorkspace ? ',readonly' : ''}`,
      '--mount',
      boundedScratchBytes === undefined
        ? `type=bind,src=${home},dst=/home/worker${readOnlyHome ? ',readonly' : ''}`
        : `type=bind,src=${home},dst=/opt/leanflow-home-seed,readonly`,
      '--env',
      'HOME=/home/worker',
      '--env',
      'LEMEX_HOME=/home/worker/.lemex',
      '--env',
      'ELAN_HOME=/home/worker/.elan',
      '--env',
      `LEAN_PROJECT_PATH=${repository?.selected || '/workspace'}`,
      '--env',
      'LAKE_CACHE_DIR=/home/worker/.cache/lake',
    ]
    if (kernelCheck)
      dockerArgs.push(
        '--ulimit',
        `fsize=${this.kernelExportMaxBytes}:${this.kernelExportMaxBytes}`,
      )
    if (boundedScratchBytes !== undefined)
      dockerArgs.push(
        '--log-driver',
        'none',
        '--tmpfs',
        scratchMount('/home/worker', scratchQuarter),
        '--tmpfs',
        scratchMount('/workspace/.lake', scratchQuarter),
        '--mount',
        `type=bind,src=${path.join(projectDir, 'server/cluster/bounded-run.py')},dst=/opt/leanflow-bounded-run.py,readonly`,
      )
    if (kernelCheck) {
      // Permit Bubblewrap's unprivileged inner namespaces in this worker only.
      // Keep the outer worker unprivileged, offline, capability-free and read-only.
      dockerArgs.push(
        '--security-opt',
        `seccomp=${path.join(projectDir, 'deploy/lake-check-seccomp.json')}`,
        '--security-opt',
        'systempaths=unconfined',
        '--tmpfs',
        '/run/user:rw,nosuid,noexec,size=16m,mode=1777',
      )
      if (this.apparmorEnabled)
        dockerArgs.push('--security-opt', 'apparmor=leanflow-kernel-check')
      if (projectCheck)
        dockerArgs.push(
          '--mount',
          `type=bind,src=${path.join(projectDir, 'server/lean-project-check')},dst=/opt/leanflow-project-check,readonly`,
        )
    }
    if (repository) {
      dockerArgs.push(
        '--mount',
        `type=bind,src=${repository.root},dst=/repository${readOnlyWorkspace ? ',readonly' : ''}`,
      )
      // A directory containing a mount can still be renamed. Pin each exposed
      // ancestor as well as the selected root in this second workspace alias.
      const parts = path
        .relative(repository.root, actual)
        .split(path.sep)
        .filter(Boolean)
      for (let index = 1; index <= parts.length; index++)
        dockerArgs.push(
          '--mount',
          `type=bind,src=${path.join(repository.root, ...parts.slice(0, index))},dst=/repository/${parts.slice(0, index).join('/')}${readOnlyWorkspace ? ',readonly' : ''}`,
        )
    }
    // These are future daemon bind sources. Mountpoints cannot be renamed by
    // project code, including through another workspace/repository alias.
    for (const relative of boundedScratchBytes === undefined
      ? ['.cache', '.cache/lake']
      : [])
      dockerArgs.push(
        '--mount',
        `type=bind,src=${path.join(home, relative)},dst=/home/worker/${relative}${readOnlyHome ? ',readonly' : ''}`,
      )
    if (kernelTemp)
      dockerArgs.push(
        '--mount',
        `type=bind,src=${kernelTemp},dst=/home/worker/kernel-check-tmp`,
      )
    if (lakeCache && boundedScratchBytes === undefined) {
      const readonly = readOnlyWorkspace && !writeLakeCache ? ',readonly' : ''
      for (const alias of [
        '/workspace',
        ...(repository ? [repository.selected] : []),
      ])
        dockerArgs.push(
          '--mount',
          `type=bind,src=${editorLake || lakeCache},dst=${alias}/.lake${editorLake ? '' : readonly}`,
        )
    }
    for (const [toolchain, source] of gitOnly ? [] : this.toolchains) {
      dockerArgs.push(
        '--mount',
        `type=bind,src=${source},dst=/opt/lean-toolchains/${toolchainName(toolchain)},readonly`,
      )
    }
    if (guardedBuild || shareLocalImports)
      dockerArgs.push(
        '--mount',
        `type=bind,src=${helpers},dst=/opt/leanflow-project-cache,readonly`,
      )
    if (guardedBuild) {
      if (localCaches.length)
        dockerArgs.push(
          '--env',
          'LEANFLOW_LOCAL_PACKAGES=' +
            JSON.stringify(localCaches.map(({ relative }) => relative)),
        )
      const build = ensurePrivateDirectory(actual, '.lake/build')
      dockerArgs.push(
        '--mount',
        `type=bind,src=${build},dst=/workspace/.lake/build`,
      )
    }
    if (shareLocalImports) {
      // Retain Lake's own serve command, project options and pinned compiler.
      // Only editor setup-file invocations take the build lock, so idle and
      // already elaborating editors never keep another participant waiting.
      dockerArgs.push(
        '--mount',
        `type=bind,src=${editorToolchain},dst=/opt/leanflow-editor-toolchain,readonly`,
        '--mount',
        `type=bind,src=${helpers}/lean,dst=/opt/lean-toolchains/${toolchainName(editorPin)}/bin/lean,readonly`,
        '--env',
        `ELAN_TOOLCHAIN=${editorPin}`,
        '--mount',
        `type=bind,src=${publishedBuild},dst=/opt/leanflow-saved-build,readonly`,
      )
    }
    if (lakeCache) {
      const directory = dependencySource
        ? this.#dependencyPackages(dependencySource)
        : privatePackages
      if (!directory)
        throw new Error('Selected dependency packages are unavailable')
      const readonly =
        (dependencySource || readOnlyWorkspace) && !writablePrivatePackages
          ? ',readonly'
          : ''
      for (const alias of [
        '/workspace',
        ...(repository ? [repository.selected] : []),
      ])
        dockerArgs.push(
          '--mount',
          `type=bind,src=${directory},dst=${alias}/.lake/packages${readonly}`,
        )
      if (dependencySource && dependencySource !== actual) {
        const cache = this.#dependencyArtifactCache(dependencySource)
        if (fs.existsSync(path.join(cache, 'artifacts')))
          dockerArgs.push(
            '--mount',
            `type=bind,src=${cache},dst=/opt/dependency-lake-cache,readonly`,
          )
      }
    }
    // Only generated build state of contained path packages becomes writable.
    // Their source trees retain the workspace's read-only mount in every alias.
    for (const { relative, cache } of localCaches)
      for (const alias of [
        '/workspace',
        ...(repository ? [repository.selected] : []),
      ])
        dockerArgs.push(
          '--mount',
          `type=bind,src=${cache},dst=${alias}/${relative}/.lake`,
        )
    if (
      gitOnly &&
      fs
        .lstatSync(path.join(actual, '.lake'), { throwIfNoEntry: false })
        ?.isDirectory()
    )
      dockerArgs.push(
        '--tmpfs',
        '/workspace/.lake:rw,nosuid,nodev,noexec,size=16m',
      )
    const childEnv = { ...process.env }
    // Lean's executable task pool otherwise uses the host CPU count, even when
    // Docker gives this worker a smaller quota. This is a scheduler setting,
    // not a strict compiler-process limit or the Lean compiler's -j flag.
    const workerEnv = {
      ...env,
      LEAN_NUM_THREADS:
        env.LEAN_NUM_THREADS ??
        String(Math.max(1, Math.floor(editor ? this.editorCpus : this.cpus))),
    }
    for (const [key, value] of Object.entries(workerEnv)) {
      if (
        !/^[A-Z][A-Z0-9_]*$/.test(key) ||
        forbiddenEnv.has(key) ||
        this.engine.reservesEnvironment(key)
      )
        throw new Error(`Unsupported worker environment key: ${key}`)
      if (value !== undefined && value !== null) {
        childEnv[key] = String(value)
        dockerArgs.push('--env', key)
      }
    }
    dockerArgs.push(
      this.imageId || this.image,
      ...(savedProject &&
      !projectEditor &&
      !projectCheck &&
      (args[0] === 'lake' || writeLakeCache)
        ? guardedBuild
          ? ['python3', '-I', '/opt/leanflow-project-cache/build_lock.py']
          : ['flock', '--exclusive', '--no-fork', '/workspace']
        : []),
      ...(boundedScratchBytes === undefined
        ? args
        : [
            'python3',
            '-I',
            '/opt/leanflow-bounded-run.py',
            ...(postCheckFile === undefined
              ? ['--']
              : ['--then-lean', postCheckFile, '--']),
            ...args,
          ]),
    )
    if (kernelTemp) storageReservation?.track(kernelTemp)
    const child = this.#launchWorker(root, dockerArgs, {
      childEnv,
      home,
      name,
      signal,
      timeoutMs,
      onOutput,
      freshHome,
      retainHome,
      workerSlots,
      kernelCheck,
      workload,
      editor,
      storageReservation,
      [agentWorkerRole]: agentRole,
    })
    child.savedImportRoot = savedImportRoot
    if (shareLocalImports) {
      try {
        const close = serveEditorBuilds(home, (file, header, buildSignal) =>
          prepareEditorBuild(this, actual, file, header, buildSignal),
        )
        child.once('close', close)
      } catch (error) {
        child.kill()
        throw error
      }
    }
    return child
  }

  #launchWorker(
    root,
    dockerArgs,
    {
      childEnv,
      home,
      name,
      signal,
      timeoutMs,
      onOutput,
      freshHome = false,
      retainHome = false,
      workerSlots = 1,
      kernelCheck = false,
      workload = 'batch',
      editor = false,
      storageReservation,
      [dependentWorkerParent]: dependencyParent,
      [agentWorkerRole]: agentRole,
    },
  ) {
    if (
      !this.#hasCapacity({
        kernelCheck,
        workload,
        editor,
        timeoutMs,
        [agentWorkerRole]: agentRole,
        [dependentWorkerParent]: dependencyParent,
      })
    )
      throw Object.assign(
        new Error('All workspace workers are busy; try again shortly'),
        { status: 503 },
      )
    const child = this.#spawnEngine(dockerArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      env: childEnv,
    })
    child.workerHome = home
    child.workerSlots = workerSlots
    child.workerMemoryBytes = this.#memoryFor({ kernelCheck, workload, editor })
    child.editor = editor
    child.kernelCheck = kernelCheck
    child.workload = workload
    child.dependentWorker = Boolean(dependencyParent)
    child.agentWorker = Boolean(agentRole)
    child.texCapable = agentRole?.texCapable === true
    child.longLived =
      workload === 'interactive' ||
      Boolean(agentRole) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0
    child.containerName = name
    child.workspaceRoot = path.resolve(root)
    this.children.add(child)
    let timer
    let closing = false
    let removal
    const removeWorker = async () => {
      try {
        const result = await this.#host(['rm', '-f', name])
        if (
          result.code === 0 ||
          /No such (?:container|object)/i.test(result.stderr)
        )
          return
      } catch {
        // Cleanup failures are actionable without exposing host configuration.
      }
      throw Object.assign(
        new Error(
          'The project worker could not be stopped. Try again, or ask the server administrator to check the worker service.',
        ),
        { status: 503, workerCleanup: true },
      )
    }
    const originalKill = child.kill.bind(child)
    child.kill = (signal = 'SIGTERM') => {
      if (closing) return false
      closing = true
      child.cancelled = true
      // Killing the container removes the complete worker process tree, including
      // language servers, shell jobs, MCP tools, and agent code-mode subprocesses.
      removal = removeWorker()
      removal.catch(() => {})
      try {
        originalKill(signal)
      } catch {
        /* Already exited. */
      }
      return true
    }
    const abort = () => child.kill('SIGTERM')
    signal?.addEventListener('abort', abort, { once: true })
    if (timeoutMs > 0)
      timer = setTimeout(() => {
        child.timedOut = true
        child.kill('SIGTERM')
      }, timeoutMs)
    if (onOutput) {
      child.stdout.on('data', (chunk) => onOutput(chunk.toString(), 'stdout'))
      child.stderr.on('data', (chunk) => onOutput(chunk.toString(), 'stderr'))
    }
    const closed = new Promise((resolve) => child.once('close', resolve))
    const released = Promise.withResolvers()
    child.workerReleased = released.promise
    let cleanup
    child.cleanupWorker = () => {
      cleanup ||= (async () => {
        await closed
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        await removal?.catch(() => {})
        // The final removal happens after the Docker client has exited, so a
        // cancelled launch cannot create its container after this check.
        await removeWorker()
        // Export callers own a retained fresh home until they have transferred
        // its output. Every other fresh home is removed when the worker stops.
        if (freshHome && !retainHome) await removeDisposableTree(home)
        await storageReservation?.release()
        this.children.delete(child)
        released.resolve()
        this.#drain()
      })().catch((error) => {
        cleanup = undefined
        throw error
      })
      return cleanup
    }
    child.workerStopped = child.cleanupWorker()
    // Callers observe cleanup failure through run() or workerStopped. Retain
    // the child in the live set so a later project stop can retry safely.
    child.workerStopped.catch(() => {})
    return child
  }

  spawnAgentWhenAvailable(
    root,
    args,
    { dependentTools = false, ...options } = {},
  ) {
    if (typeof dependentTools !== 'boolean')
      throw new Error('Dependent assistant tools must be a boolean.')
    return this.#schedule(
      root,
      args,
      {
        ...options,
        workload: 'batch',
        [agentWorkerRole]: { texCapable: dependentTools },
      },
      true,
    )
  }

  spawnWhenAvailable(root, args, options = {}) {
    return this.#schedule(root, args, options, true)
  }

  run(root, args, options = {}) {
    return this.#schedule(root, args, options, false)
  }

  async runTex(sourceRoot, outputRoot, options = {}) {
    if (options.engine !== undefined && options.engine !== 'pdflatex')
      throw Object.assign(
        new Error('Only the pdfLaTeX engine is supported. Select pdfLaTeX.'),
        { status: 400 },
      )
    if (
      typeof options.rootFile !== 'string' ||
      options.rootFile.length > 1024 ||
      !/\.tex$/i.test(options.rootFile) ||
      path.posix.isAbsolute(options.rootFile) ||
      options.rootFile.includes('\\') ||
      [...options.rootFile].some((character) => character.charCodeAt(0) < 32) ||
      options.rootFile
        .split('/')
        .some((part) => !part || part === '.' || part === '..')
    )
      throw Object.assign(
        new Error('Choose a relative .tex main file inside this project.'),
        { status: 400 },
      )
    const parent = options.parentWorker
    if (
      parent !== undefined &&
      (!this.#liveDependencyParent(parent) ||
        this.pendingDependentWorkers.has(parent))
    )
      throw Object.assign(
        new Error(
          'This assistant worker is unavailable or already waiting for a compiler. Retry from the active assistant run.',
        ),
        { status: 409 },
      )
    if (parent !== undefined && !this.#supportsDependentCompiler())
      throw Object.assign(
        new Error(
          'This server cannot run an assistant and its LaTeX compiler together. Compile from the project PDF panel after the assistant finishes, or ask the administrator to increase worker capacity.',
        ),
        { status: 503 },
      )
    const controller = new AbortController()
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal
    const parentEnded = () =>
      controller.abort(
        new Error('The assistant worker ended before its compiler finished.'),
      )
    if (parent !== undefined) {
      this.pendingDependentWorkers.add(parent)
      parent.once('close', parentEnded)
    }
    try {
      signal.throwIfAborted()
      const info = await this.texInfo()
      signal.throwIfAborted()
      if (!info.available)
        throw Object.assign(new Error(info.error), { status: 503 })
      const timeoutMs = options.timeoutMs ?? 120_000
      if (
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > 10 * 60_000
      )
        throw new Error('LaTeX compilation timeout must be at most 10 minutes.')
      const token = randomUUID()
      const receiver = createTexArtifactReceiver(
        token,
        options.onOutput,
        (error) => controller.abort(error),
      )
      const worker = { kind: 'tex', outputRoot }
      const result = await this.#schedule(
        sourceRoot,
        [
          'python3',
          '-I',
          '/opt/tex-compile-worker.py',
          options.rootFile,
          token,
        ],
        {
          signal,
          timeoutMs,
          onSpawn: options.onSpawn,
          onOutput: (text, stream) => receiver.append(text, stream),
          maxOutputBytes: 512 * 1024,
          ...(parent === undefined ? {} : { [dependentWorkerParent]: parent }),
        },
        false,
        worker,
      )
      if (result.cancelled || result.timedOut) {
        if (controller.signal.aborted) throw controller.signal.reason
        return { ...result, stdout: '', stderr: '' }
      }
      const stdout = await receiver.publish(outputRoot)
      return { ...result, stdout, stderr: '', truncated: false }
    } finally {
      if (parent !== undefined) {
        parent.removeListener('close', parentEnded)
        this.pendingDependentWorkers.delete(parent)
      }
    }
  }

  #spawnTex(root, args, options, worker) {
    if (this.stopping) throw new Error('Runtime is shutting down')
    options.signal?.throwIfAborted()
    if (!this.#hasCapacity(options))
      throw Object.assign(new Error('All workspace workers are busy.'), {
        status: 503,
      })
    const source = this.#root(root),
      output = this.#root(worker.outputRoot)
    if (
      source !== path.resolve(root) ||
      output !== path.resolve(worker.outputRoot) ||
      !fs.statSync(source).isDirectory() ||
      !fs.statSync(output).isDirectory() ||
      source === this.dataDir ||
      output === this.dataDir ||
      source === output ||
      source.startsWith(output + path.sep) ||
      output.startsWith(source + path.sep) ||
      fs.readdirSync(output).length
    )
      throw new Error(
        'LaTeX builds require separate source and empty output directories inside managed storage.',
      )
    const name = `lemex-web-${this.owner.slice(0, 8)}-tex-${randomUUID().slice(0, 8)}`
    const dockerArgs = [
      'run',
      '--rm',
      '--log-driver',
      'none',
      '-i',
      '--init',
      '--name',
      name,
      '--label',
      `lemex-web.owner=${this.owner}`,
      '--label',
      `lemex-web.instance=${this.instance}`,
      '--label',
      `lemex-web.scope=${this.scope}`,
      '--user',
      `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      ...this.#resourceArgs(
        this.memory,
        this.cpus,
        Math.min(this.pidsLimit, 128),
      ),
      '--ulimit',
      `fsize=${TEX_PDF_MAX_BYTES * 2}:${TEX_PDF_MAX_BYTES * 2}`,
      '--network',
      'none',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,noexec,size=512m',
      '--tmpfs',
      `/output:rw,nosuid,nodev,noexec,size=72m,mode=0700,uid=${process.getuid?.() || 1000},gid=${process.getgid?.() || 1000}`,
      '--workdir',
      '/tmp',
      '--mount',
      `type=bind,src=${source},dst=/workspace,readonly`,
      '--env',
      'HOME=/tmp/home',
      this.texImageId,
      ...args,
    ]
    return this.#launchWorker(root, dockerArgs, {
      ...options,
      childEnv: { ...process.env },
      name,
    })
  }

  #spawnScheduled(root, args, options, worker) {
    options.signal?.throwIfAborted()
    if (
      options[dependentWorkerParent] &&
      !this.#liveDependencyParent(options[dependentWorkerParent])
    )
      throw Object.assign(
        new Error(
          'The assistant worker ended before its dependent work could start.',
        ),
        { status: 409 },
      )
    const admitted = options.beforeSpawn?.()
    if (admitted && typeof admitted.then === 'function') {
      Promise.resolve(admitted).catch(() => {})
      throw new Error('Worker admission callback must finish synchronously.')
    }
    if (worker?.kind === 'maintenance')
      return this.#launchWorker(root, args, {
        ...options,
        name: worker.name,
        childEnv: { ...process.env },
      })
    return worker?.kind === 'tex'
      ? this.#spawnTex(root, args, options, worker)
      : this.spawn(root, args, { ...options, [scheduledWorker]: true })
  }

  #spawnForCaller(root, args, options, worker) {
    const child = this.#spawnScheduled(root, args, options, worker)
    try {
      options.onSpawn?.(child)
      return child
    } catch (error) {
      child.kill()
      throw error
    }
  }

  #schedule(root, args, options, spawnOnly, worker) {
    const workload = this.#workload(options)
    options = { ...options, workload }
    if (
      options.beforeSpawn !== undefined &&
      typeof options.beforeSpawn !== 'function'
    )
      throw new Error('Worker admission callback must be a function.')
    if (
      options.onQueued !== undefined &&
      typeof options.onQueued !== 'function'
    )
      throw new Error('Worker queue callback must be a function.')
    if (worker?.kind === 'tex') {
      if (this.stopping) throw new Error('Runtime is shutting down')
    } else this.#assertReady()
    if (
      options.input !== undefined &&
      typeof options.input !== 'string' &&
      !Buffer.isBuffer(options.input)
    )
      return Promise.reject(
        new Error('Worker stdin input must be text or bytes'),
      )
    if (options.signal?.aborted)
      return Promise.reject(
        options.signal.reason || new Error('Worker job was cancelled'),
      )
    if (
      (!this.#queueHead(workload) ||
        ((this.#canBypassBatchHead(options) ||
          this.#canBackfillBatchHead(options)) &&
          !this.queue.some((job) =>
            this.#liveDependencyParent(job.options[dependentWorkerParent]),
          ))) &&
      this.#hasCapacity(options)
    )
      return spawnOnly
        ? Promise.resolve(this.#spawnForCaller(root, args, options, worker))
        : this.#run(root, args, options, worker)
    if (options.queue === false)
      return Promise.reject(
        Object.assign(
          new Error(
            workload === 'interactive'
              ? 'Interactive worker capacity is full. Close an unused editor or terminal, then retry.'
              : 'Project workers are busy. Wait for running work to finish, then retry.',
          ),
          { status: 503 },
        ),
      )
    // Leave a queue place for the other class as well as its worker reserve.
    const reserveQueue =
      this.maxQueue > 1 &&
      (this.interactiveReserved > 0 || this.batchReserved > 0)
        ? 1
        : 0
    if (
      this.queue.length >= this.maxQueue ||
      this.queue.filter((job) => job.options.workload === workload).length >=
        this.maxQueue - reserveQueue
    )
      return Promise.reject(
        Object.assign(
          new Error(
            'The project work queue is full. Wait for running work to finish, then retry.',
          ),
          {
            status: 503,
          },
        ),
      )
    return new Promise((resolve, reject) => {
      const job = { root, args, options, resolve, reject, spawnOnly, worker }
      const abort = () => {
        const index = this.queue.indexOf(job)
        if (index >= 0) {
          this.queue.splice(index, 1)
          reject(options.signal.reason || new Error('Worker job was cancelled'))
          this.#drain()
        }
      }
      job.abort = abort
      options.signal?.addEventListener('abort', abort, { once: true })
      this.queue.push(job)
      try {
        options.onQueued?.()
      } catch (error) {
        this.queue.splice(this.queue.indexOf(job), 1)
        options.signal?.removeEventListener('abort', abort)
        reject(error)
        this.#drain()
        return
      }
      if (options[dependentWorkerParent]) this.#drain()
    })
  }

  #run(root, args, options, worker) {
    return new Promise((resolve, reject) => {
      let child
      try {
        child = this.#spawnScheduled(root, args, options, worker)
        options.onSpawn?.(child)
      } catch (error) {
        child?.kill()
        reject(error)
        return
      }
      let stdout = '',
        stderr = '',
        truncated = false
      const maxBytes = options.maxOutputBytes || 16 * 1024 * 1024
      const append = (current, chunk) => {
        if (current.length >= maxBytes) {
          truncated = true
          return current
        }
        return (current + chunk.toString()).slice(0, maxBytes)
      }
      child.stdout.on('data', (chunk) => {
        stdout = append(stdout, chunk)
      })
      child.stderr.on('data', (chunk) => {
        stderr = append(stderr, chunk)
      })
      child.once('error', reject)
      child.once('close', (code, signal) => {
        child.workerStopped.then(
          () =>
            resolve({
              code: code ?? (child.timedOut ? 124 : 130),
              stdout,
              stderr,
              signal,
              timedOut: Boolean(child.timedOut),
              cancelled: Boolean(child.cancelled),
              truncated,
            }),
          reject,
        )
      })
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') reject(error)
      })
      child.stdin.end(options.input)
    })
  }

  #drain() {
    while (
      !this.stopping &&
      this.#usedSlots() < this.#slotLimit() &&
      this.queue.length
    ) {
      const batchHead = this.#queueHead('batch')
      let index = -1
      // A live parent's child has priority over ordinary bounded backfill.
      // A ready weighted head keeps its place and cannot be overtaken.
      if (!batchHead || !this.#hasCapacity(batchHead.options))
        index = this.queue.findIndex(
          (job) =>
            this.#canBypassBatchHead(job.options) &&
            this.#hasCapacity(job.options),
        )
      if (index < 0) {
        const seen = new Set()
        index = this.queue.findIndex((job) => {
          if (
            seen.has(job.options.workload) ||
            this.#importBuildBlocked(job.options)
          )
            return false
          seen.add(job.options.workload)
          return this.#hasCapacity(job.options)
        })
      }
      if (index < 0)
        index = this.queue.findIndex(
          (job) =>
            this.#canBackfillBatchHead(job.options) &&
            this.#hasCapacity(job.options),
        )
      if (index < 0) break
      const [job] = this.queue.splice(index, 1)
      job.options.signal?.removeEventListener('abort', job.abort)
      if (job.options.signal?.aborted) {
        job.reject(
          job.options.signal.reason || new Error('Worker job was cancelled'),
        )
        continue
      }
      if (job.spawnOnly) {
        try {
          job.resolve(
            this.#spawnForCaller(job.root, job.args, job.options, job.worker),
          )
        } catch (error) {
          job.reject(error)
        }
      } else
        this.#run(job.root, job.args, job.options, job.worker).then(
          job.resolve,
          job.reject,
        )
    }
  }

  #runMaintenance(root, args, options = {}) {
    const name = `lemex-maintenance-${this.owner.slice(0, 8)}-${randomUUID().slice(0, 8)}`
    return this.#schedule(
      root,
      ['run', '--name', name, ...this.#resourceArgs(), ...args],
      options,
      false,
      { kind: 'maintenance', name },
    )
  }

  async prepareToolchain(toolchain, { onOutput } = {}) {
    this.#assertReady()
    if (!validToolchain.test(toolchain))
      throw new Error(
        'Only pinned official Lean 4 release toolchains are supported',
      )
    if (this.toolchains.has(toolchain)) return { toolchain, ready: true }
    if (this.installing.has(toolchain)) return this.installing.get(toolchain)
    const install = this.toolchainQueue.then(() =>
      this.#prepareToolchain(toolchain, onOutput),
    )
    this.toolchainQueue = install.catch(() => {})
    this.installing.set(toolchain, install)
    try {
      return await install
    } catch (error) {
      error.infrastructure = true
      throw error
    } finally {
      this.installing.delete(toolchain)
    }
  }

  async #prepareToolchain(toolchain, onOutput) {
    const name = toolchainName(toolchain)
    const existing = path.join(this.hostToolchainDir, name)
    let source
    if (fs.existsSync(path.join(existing, 'bin/lean'))) {
      source = fs.realpathSync(existing)
      onOutput?.(
        `Using existing ${toolchain} through a read-only mount.\n`,
        'stdout',
      )
    } else {
      const cache = ensurePrivateDirectory(this.runtimeDir, 'elan')
      onOutput?.(
        `Downloading pinned toolchain ${toolchain} into the server cache.\n`,
        'stdout',
      )
      const result = await this.#runMaintenance(
        cache,
        [
          '--rm',
          '--init',
          '--label',
          `lemex-web.owner=${this.owner}`,
          '--label',
          `lemex-web.instance=${this.instance}`,
          '--label',
          `lemex-web.scope=${this.scope}`,
          '--user',
          `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
          '--read-only',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--tmpfs',
          '/tmp:rw,nosuid,size=1g',
          '--mount',
          `type=bind,src=${cache},dst=/elan`,
          '--env',
          'ELAN_HOME=/elan',
          '--env',
          'HOME=/tmp',
          this.imageId || this.image,
          '/opt/elan/bin/elan',
          'toolchain',
          'install',
          toolchain,
        ],
        { onOutput, timeoutMs: 30 * 60 * 1000 },
      )
      if (result.code !== 0)
        throw new Error(`Lean toolchain installation failed: ${result.stderr}`)
      source = path.join(cache, 'toolchains', name)
      if (!fs.existsSync(path.join(source, 'bin/lean')))
        throw new Error(
          'Toolchain installer did not produce the expected pinned toolchain',
        )
    }
    // Verify the binary in a read-only container before trusting a cache entry.
    const check = await this.#runMaintenance(
      source,
      [
        '--rm',
        '--label',
        `lemex-web.owner=${this.owner}`,
        '--label',
        `lemex-web.instance=${this.instance}`,
        '--label',
        `lemex-web.scope=${this.scope}`,
        '--user',
        `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--network',
        'none',
        '--mount',
        `type=bind,src=${source},dst=/verify,readonly`,
        this.imageId || this.image,
        '/verify/bin/lean',
        '--version',
      ],
      { timeoutMs: 60_000 },
    )
    if (
      check.code !== 0 ||
      /\bversion\s+([^,\s)]+)/.exec(check.stdout)?.[1] !==
        toolchain.split(':v')[1]
    )
      throw new Error(`Toolchain version verification failed for ${toolchain}`)
    this.toolchains.set(toolchain, source)
    const registry = await this.#updateRegistry('toolchains.json', {
      set: { [toolchain]: source },
    })
    for (const [version, directory] of Object.entries(registry))
      if (
        validToolchain.test(version) &&
        fs.existsSync(path.join(directory, 'bin/lean'))
      )
        this.toolchains.set(version, directory)
    return { toolchain, ready: true }
  }

  // Every engine process, including cleanup, uses the same translated
  // arguments and engine environment so it addresses the same container store.
  #spawnEngine(args, options) {
    return spawnChild(this.engine.executable, this.engine.args(args), {
      ...options,
      env: this.engine.environment(options.env),
    })
  }

  #host(args, { onOutput, timeoutMs = 60_000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = this.#spawnEngine(args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = '',
        stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout = (stdout + chunk).slice(-4 * 1024 * 1024)
        onOutput?.(chunk.toString(), 'stdout')
      })
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-4 * 1024 * 1024)
        onOutput?.(chunk.toString(), 'stderr')
      })
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        const nameIndex = args.indexOf('--name')
        if (args[0] === 'run' && nameIndex > 0) {
          try {
            this.#spawnEngine(['rm', '-f', args[nameIndex + 1]], {
              stdio: 'ignore',
            }).unref()
          } catch {
            /* The timed-out run already reports failure to its caller. */
          }
        }
      }, timeoutMs)
      child.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        resolve({ code: code ?? 124, stdout, stderr })
      })
    })
  }

  async stopOrphanedPresetWorkers(owner) {
    if (!/^[a-f0-9-]{36}$/.test(owner) || owner === this.owner)
      throw new Error('Invalid abandoned preset worker owner')
    const list = await this.#host([
      'ps',
      '-aq',
      '--filter',
      `label=lemex-web.owner=${owner}`,
    ])
    if (list.code !== 0)
      throw new Error('Cannot inspect abandoned preset workers')
    const ids = list.stdout.trim().split(/\s+/).filter(Boolean)
    if (ids.length) {
      const stopped = await this.#host(['rm', '-f', ...ids])
      if (stopped.code !== 0)
        throw new Error('Cannot stop abandoned preset workers')
    }
  }

  async shutdown() {
    this.stopping = true
    this.presetInstaller.stop()
    for (const job of this.queue.splice(0)) {
      job.options.signal?.removeEventListener('abort', job.abort)
      job.reject(new Error('Runtime is shutting down'))
    }
    const children = [...this.children]
    for (const child of children) child.kill('SIGTERM')
    const list = await this.#host([
      'ps',
      '-aq',
      '--filter',
      `label=lemex-web.owner=${this.owner}`,
    ])
    const containers = list.stdout.trim().split(/\s+/).filter(Boolean)
    if (containers.length) await this.#host(['rm', '-f', ...containers])
    await Promise.allSettled(children.map((child) => child.workerStopped))
    await Promise.allSettled([...this.sharedCache.building.values()])
    await this.presetInstaller.close()
  }

  async stopProject(root) {
    const resolved = path.resolve(root)
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const job = this.queue[index]
      if (path.resolve(job.root) !== resolved) continue
      this.queue.splice(index, 1)
      job.options.signal?.removeEventListener('abort', job.abort)
      job.reject(
        Object.assign(new Error('This project stopped its queued work.'), {
          status: 409,
        }),
      )
    }
    const children = [...this.children].filter(
      (child) => child.workspaceRoot === resolved,
    )
    for (const child of children) child.kill('SIGTERM')
    const results = await Promise.allSettled(
      children.map((child) => child.cleanupWorker()),
    )
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}

export const createRuntime = (options) => new Runtime(options)
