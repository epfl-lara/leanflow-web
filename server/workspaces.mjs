import { removeDisposableTree } from './temporary-workspaces.mjs'
import { withBuildCacheRead } from './project-file-cache.mjs'
import { durableSourceWrite } from './durable-source-write.mjs'
import { SaveEvents } from './save-events.mjs'
import { ReferenceUpdateAdmission } from './reference-update-admission.mjs'
import {
  createTerminalReconciliation,
  queueTerminalChanges,
  reconcileTerminal,
  recoverTerminalBackups,
} from './terminal-reconcile.mjs'
import {
  captureTerminalIdentities,
  matchTerminalMoves,
  prepareTerminalReferenceUpdates,
} from './terminal-reference-updates.mjs'
import { storageFailure } from './storage-capacity.mjs'
import { ProjectMemberships } from './project-memberships.mjs'
import {
  LegacyProjectRecovery,
  legacyRecoveryMessage,
} from './legacy-project-recovery.mjs'
import {
  ProjectTransactions,
  assertTransactionPaths,
} from './project-transactions.mjs'
import {
  storedDiskBytes,
  storedManifest,
  removeStoredTree,
  verifyRestoredFileLinks,
} from './trash-storage.mjs'
import { DatabaseSync } from 'node:sqlite'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import {
  repositoryLocation,
  projectDirectory,
  uploadedFiles,
  detectProjectDirectory,
  cloneRepository,
  repositoryAccessError,
} from './project-import.mjs'
import {
  validateGitCredentials,
  clearGitCredentials,
  gitHttpsDestination,
} from './git-credentials.mjs'
import { runAuthenticatedRepositoryGit } from './repository-git.mjs'
import { runSetupStep, setupCommandLabel } from './setup-output.mjs'
import {
  projectLibraries,
  projectEnvironmentImports,
  environmentSmokeProof,
  dependencyBuildTargets,
  dependencyBuildCommand,
  projectBuildCommand,
} from './project-libraries.mjs'
import {
  runPinnedLake,
  dependencyCacheCommands,
  runDependencyCache,
  setupInfrastructureFailure,
  setupFailureMessage,
  dependencyFailureMessage,
  certifyDependencyBuilds,
  changedDependencyPin,
  readOnlyDependencyFailure,
} from './pinned-lake.mjs'
import {
  configurationDigest,
  readDependencyConfiguration,
} from './shared-dependencies.mjs'
import { singleFileSource, availablePlaygroundName } from './single-files.mjs'
import { sourceFingerprint } from './source-fingerprint.mjs'
import { FileCheckSlots } from './file-check-slots.mjs'
import { SharedSourceRead, waitFor } from './shared-source-read.mjs'
import { validateDependencyLayout } from './dependency-layout.mjs'
import { preparePrivateSetupDependencies } from './setup-dependencies.mjs'
import { checkEditorImports } from './editor-imports.mjs'
import {
  hasLeanConfiguration,
  initializeLeanEnvironment,
  leanBasicsLakefile,
} from './project-initialization.mjs'
import {
  libraryModulePath,
  sourceSelection,
  toolchainSourceModule,
} from './library-sources.mjs'

import {
  sourceFileByteLimit,
  MAX_SOURCE_BATCH_BYTES,
  MAX_PROJECT_FILES,
} from '../shared/source-limits.mjs'
import {
  MAX_PDF_FILE_BYTES,
  isHtmlFile,
  isPdfFile,
  isBinaryAssetFile,
  uploadFileByteLimit,
} from '../shared/file-previews.mjs'
import {
  MoveError,
  assertMovableTree,
  assertMovePaths,
  moveWithoutReplacing,
  parseMoveRequest,
  unchangedFileMoves,
} from './workspace-moves.mjs'
import {
  prepareReferenceUpdates,
  applyReferenceUpdates,
} from './workspace-reference-scan.mjs'
import { pdfSizeError, validatePdfBytes } from './pdf-preview.mjs'
import {
  makePaperLink,
  mergePaperLinkChanges,
  PAPER_LINKS_FILE,
  upsertPaperLink,
} from './paper-links.mjs'
import { validateBinaryAsset } from './binary-assets.mjs'
import {
  isTexFile,
  safeTexPath,
  isTexInputFile,
  TEX_SOURCE_MAX_BYTES,
  TEX_SOURCE_MAX_FILES,
  TEX_FILE_MAX_BYTES,
  TEX_PDF_MAX_BYTES,
  TEX_ROOT_MAX_BYTES,
} from '../shared/tex.mjs'
import { validateSetupBuildTimeout } from './capacity.mjs'
import { validateGitBranch } from './git-branches.mjs'
import { PROJECT_CONFIGURATION_FILES } from '../shared/project-configuration.mjs'
import {
  CONFIGURATION_FILES,
  WorkspaceError,
  fail,
  isSecret,
  relativeFile,
} from './workspace-paths.mjs'
export {
  WorkspaceError,
  validateWorkspaceFilePath,
} from './workspace-paths.mjs'
const MAX_FILES = MAX_PROJECT_FILES
const PRESETS = new Set(['lean', 'mathlib', 'cslib', 'physlib'])
const GIT_ARGS = [
  'git',
  '-c',
  'credential.helper=',
  '-c',
  'http.followRedirects=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.file.allow=never',
]
const SETUP_EVENT_TYPES = new Set([
  'preparing',
  'output',
  'warning',
  'setup-repair',
  'ready',
  'error',
])
const sha = (value) => createHash('sha256').update(value).digest('hex')
const clone = (value) => JSON.parse(JSON.stringify(value))

function validateOwner(owner) {
  if (
    typeof owner !== 'string' ||
    !owner ||
    owner.length > 200 ||
    /[\x00-\x1f]/.test(owner)
  )
    fail('Invalid user identity')
}

function validateId(value, label = 'project') {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(value)
  )
    fail(`Invalid ${label} identifier`)
  return value
}

function projectName(value) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 120 ||
    /[\x00-\x1f]/.test(value)
  )
    fail('Names must contain 1–120 printable characters')
  return value.trim()
}

function validateToolchain(value) {
  if (
    typeof value !== 'string' ||
    !/^leanprover\/lean4:v4\.\d+\.\d+(?:-rc\d+)?$/.test(value)
  ) {
    throw Object.assign(
      new WorkspaceError(
        'Use a pinned official Lean 4 release, such as leanprover/lean4:v4.34.1. Nightly toolchains are not supported.',
      ),
      { unsupportedEnvironment: true },
    )
  }
  return value
}

function validateRef(value) {
  if (value == null || value === '') return null
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(value) ||
    value.includes('..') ||
    value.endsWith('/') ||
    value.endsWith('.lock') ||
    value.includes('//')
  )
    fail('Invalid Git branch or revision')
  return value
}

// Reject all non-public IP ranges, including IPv4 mapped IPv6. HTTP redirects
// and credential helpers are separately disabled for the Git subprocess.
function publicAddress(address) {
  let addr = address.toLowerCase().replace(/^\[|\]$/g, '')
  if (addr.startsWith('::ffff:')) addr = addr.slice(7)
  if (isIP(addr) === 4) {
    const [a, b] = addr.split('.').map(Number)
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  if (isIP(addr) === 6) return addr.startsWith('2') || addr.startsWith('3')
  return false
}

export async function validateRepository(value, resolve = lookup) {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    /[\x00-\x20]/.test(value)
  )
    fail('Enter an HTTPS Git repository URL')
  let url
  try {
    url = new URL(value)
  } catch {
    fail('Enter an HTTPS Git repository URL')
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port && url.port !== '443')
  )
    fail(
      'Use an HTTPS repository URL without credentials, query parameters, or a custom port',
    )
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    (!host.includes('.') && !isIP(host))
  )
    fail('Private repository hosts are not permitted')
  let addresses
  try {
    addresses = isIP(host)
      ? [{ address: host }]
      : await resolve(host, { all: true, verbatim: true })
  } catch {
    fail('Repository host could not be resolved')
  }
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
    fail('Private repository hosts are not permitted')
  if (
    !url.pathname ||
    url.pathname === '/' ||
    /(?:^|\/)\.{1,2}(?:\/|$)/.test(url.pathname)
  )
    fail('Repository URL must include a repository path')
  return url.href
}

async function exists(filename) {
  try {
    return await fs.lstat(filename)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// Dependency packages sometimes contain links to documentation or tools.
// Only recognize a target that can be matched to a regular file in the same
// package's listing. The walker never follows a link to determine its type.
function dependencyLinkTarget(relative, link, prefix) {
  const docs = relative.endsWith('.md')
  const script = relative.endsWith('.py')
  const tail = link.replace(/^(?:\.\.\/)*/, '')
  if (
    (!docs && !script) ||
    tail.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return null
  const target = path.posix.join(path.posix.dirname(relative), link)
  return target.startsWith(prefix + '/') &&
    ((docs && target.endsWith('.md')) ||
      (script &&
        target === relative.slice(0, -3) &&
        !CONFIGURATION_FILES.has(path.posix.basename(target))))
    ? target
    : null
}

async function guarded(root, relative, options = {}) {
  const normalized = relativeFile(relative, options)
  const realRoot = await fs.realpath(root)
  if (realRoot !== path.resolve(root))
    fail('Workspace directory is not safe', 409)
  let current = root
  const parts = normalized.split('/')
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i])
    const stat = await exists(current)
    if (!stat) continue
    if (stat.isSymbolicLink()) fail('Symbolic links are not accessible', 403)
    if (i < parts.length - 1 && !stat.isDirectory())
      fail('Parent path is not a directory')
  }
  return current
}

async function workspaceFileBytes(
  filename,
  {
    missing = false,
    byteLimit = sourceFileByteLimit(filename),
    tooLargeMessage = isHtmlFile(filename)
      ? `HTML source files larger than ${byteLimit / (1024 * 1024)} MiB are too large for the editor. Use the preview or download the original to edit it locally.`
      : `Files larger than ${byteLimit / (1024 * 1024)} MiB are not editable. Reduce the file or split Lean sources into smaller modules.`,
    signal,
    requireUnchanged = false,
  } = {},
) {
  let handle
  try {
    handle = await fs.open(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (missing) return null
      fail('File not found', 404)
    }
    if (error.code === 'ELOOP') fail('Symbolic links are not accessible', 403)
    throw error
  }
  try {
    // Comparing the opened descriptor also detects a parent-directory symlink
    // swapped between the earlier path check and open().
    if (
      (await fs.realpath(`/proc/self/fd/${handle.fd}`)) !==
      path.resolve(filename)
    )
      fail('File path changed during access', 409, 'SOURCE_CHANGED')
    const stat = await handle.stat()
    if (!stat.isFile()) fail('Path is not a regular file')
    if (stat.size > byteLimit) fail(tooLargeMessage, 413)
    const chunks = []
    let size = 0
    while (true) {
      signal?.throwIfAborted()
      // Read at most one byte beyond the limit, even when a worker grows the
      // file after stat(). Never allocate an unbounded preview or source read.
      const chunk = Buffer.allocUnsafe(
        Math.min(64 * 1024, byteLimit + 1 - size),
      )
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (!bytesRead) break
      size += bytesRead
      if (size > byteLimit) fail(tooLargeMessage, 413)
      chunks.push(chunk.subarray(0, bytesRead))
    }
    if (requireUnchanged) {
      const after = await handle.stat()
      if (
        size !== stat.size ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs
      )
        fail(
          'This file changed during download. Try downloading it again.',
          409,
        )
    }
    return { content: Buffer.concat(chunks, size), mode: stat.mode & 0o777 }
  } finally {
    await handle.close()
  }
}

async function textFile(filename, missing = false) {
  const file = await workspaceFileBytes(filename, { missing })
  if (!file) return null
  if (isBinaryAssetFile(filename))
    fail(
      'Binary assets are read only. Upload a new file to replace this asset.',
      415,
    )
  const { content, mode } = file
  if (content.includes(0)) fail('Binary files are not editable', 415)
  const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let text
  try {
    text = decoded.decode(content)
  } catch {
    fail('Only UTF-8 files are editable', 415)
  }
  return { content: text, hash: sha(content), mode }
}

async function fileHash(filename, signal) {
  const handle = await fs.open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    if (
      (await fs.realpath(`/proc/self/fd/${handle.fd}`)) !==
      path.resolve(filename)
    )
      fail('Source file changed during access', 409, 'SOURCE_CHANGED')
    if (!(await handle.stat()).isFile())
      fail('Source file changed during access', 409)
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      signal?.throwIfAborted()
      hash.update(chunk)
    }
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

const unsupportedFileCheckCopy = Symbol('unsupported file check input')

async function copyWorkspace(
  source,
  target,
  {
    omitDependencies = false,
    omitFiles = [],
    omitBuilds = false,
    signal,
    checkSourceBytes,
  } = {},
) {
  let entries = 0,
    bytes = 0,
    leanSources = 0
  const visit = async (from, to, prefix = '', depth = 0) => {
    signal?.throwIfAborted()
    if (depth > 64) {
      if (checkSourceBytes !== undefined) throw unsupportedFileCheckCopy
      fail('Project directory nesting exceeds 64 levels', 413)
    }
    const directory = await fs.open(
      from,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    try {
      if (
        (await fs.realpath(`/proc/self/fd/${directory.fd}`)) !==
        path.resolve(from)
      )
        fail('Source directory changed during snapshot', 409)
      await fs.mkdir(to, { recursive: true, mode: 0o700 })
      const anchor = `/proc/self/fd/${directory.fd}`
      for (const entry of await fs.readdir(anchor, { withFileTypes: true })) {
        signal?.throwIfAborted()
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name
        // Start with just the fingerprinted sources. Only Lake-selected
        // imports may later seed an isolated file check.
        if (
          checkSourceBytes !== undefined &&
          ['.git', '.lake'].includes(entry.name)
        )
          continue
        if (
          entry.name === 'node_modules' ||
          entry.name === '.ready.json' ||
          isSecret(entry.name) ||
          omitFiles.includes(relative) ||
          (omitBuilds &&
            ((omitDependencies && entry.name === '.lake') ||
              relative === '.lake/build' ||
              relative.endsWith('/.lake/build'))) ||
          (omitDependencies && relative === '.lake/packages')
        ) {
          if (checkSourceBytes !== undefined) throw unsupportedFileCheckCopy
          continue
        }
        if (checkSourceBytes !== undefined && ++entries > MAX_FILES)
          throw unsupportedFileCheckCopy
        if (entry.name.endsWith('.lean') && entry.name !== 'lakefile.lean')
          leanSources++
        const original = path.join(from, entry.name)
        const anchored = path.join(anchor, entry.name)
        const destination = path.join(to, entry.name)
        if (entry.isDirectory())
          await visit(original, destination, relative, depth + 1)
        else if (entry.isSymbolicLink()) {
          const link = await fs.readlink(anchored)
          if (checkSourceBytes !== undefined) {
            const resolved = await fs.realpath(anchored).catch((error) => {
              if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code))
                return null
              throw error
            })
            if (
              path.isAbsolute(link) ||
              !path
                .resolve('/workspace', path.relative(source, from), link)
                .startsWith('/workspace/') ||
              !resolved ||
              !resolved.startsWith(source + path.sep) ||
              path
                .relative(source, resolved)
                .split(path.sep)
                .some((part) => part === '.git' || part === '.lake')
            )
              throw unsupportedFileCheckCopy
          }
          await fs.symlink(link, destination)
        } else if (entry.isFile()) {
          const file = await fs.open(
            anchored,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          )
          try {
            if ((await fs.realpath(`/proc/self/fd/${file.fd}`)) !== original)
              fail('Source file changed during snapshot', 409)
            const stat = await file.stat()
            if (
              checkSourceBytes !== undefined &&
              (bytes += stat.size) > checkSourceBytes
            )
              throw unsupportedFileCheckCopy
            if (!stat.isFile()) fail('Source file changed during snapshot', 409)
            await fs.copyFile(
              `/proc/self/fd/${file.fd}`,
              destination,
              constants.COPYFILE_FICLONE,
            )
            await fs.chmod(destination, stat.mode & 0o777)
          } finally {
            await file.close()
          }
        } else if (checkSourceBytes !== undefined)
          throw unsupportedFileCheckCopy
      }
    } finally {
      await directory.close()
    }
  }
  await visit(source, target)
  return { leanSources, bytes }
}

// TeX receives a bounded immutable copy, never the editable project or candidate.
// Descriptor anchors prevent a changing parent directory from redirecting reads.
async function captureTexInputs(
  source,
  target,
  signal,
  rootFile = 'main.tex',
  hashInputs = Boolean(target),
) {
  const selected = safeTexPath(rootFile)
  const prefix =
    path.posix.dirname(selected) === '.' ? '' : path.posix.dirname(selected)
  const inputRoot = prefix ? await guarded(source, prefix) : source
  const files = []
  const stamps = []
  let bytes = 0
  let directories = 0
  const visit = async (directory, destination, prefix = '', depth = 0) => {
    signal?.throwIfAborted()
    if (depth > 32 || ++directories > 8192)
      fail(
        'TeX input folders exceed the supported nesting or directory count.',
        413,
      )
    const handle = await fs.open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    try {
      if ((await fs.realpath(`/proc/self/fd/${handle.fd}`)) !== directory)
        fail(
          'TeX source directory changed during capture. Save and compile again.',
          409,
        )
      if (destination)
        await fs.mkdir(destination, { recursive: true, mode: 0o700 })
      for (const entry of (
        await fs.readdir(`/proc/self/fd/${handle.fd}`, { withFileTypes: true })
      ).sort((a, b) => a.name.localeCompare(b.name))) {
        signal?.throwIfAborted()
        if (
          entry.name.startsWith('.') ||
          isSecret(entry.name) ||
          entry.name === 'node_modules'
        )
          continue
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name
        const original = path.join(directory, entry.name)
        const output = destination ? path.join(destination, entry.name) : null
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory())
          await visit(original, output, relative, depth + 1)
        else if (entry.isFile() && isTexInputFile(relative)) {
          safeTexPath(relative)
          if (files.length >= TEX_SOURCE_MAX_FILES)
            fail('TeX projects support at most 4,096 input files.', 413)
          const file = await fs.open(
            `/proc/self/fd/${handle.fd}/${entry.name}`,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          )
          try {
            if ((await fs.realpath(`/proc/self/fd/${file.fd}`)) !== original)
              fail(
                'TeX input changed during capture. Save and compile again.',
                409,
              )
            const before = await file.stat()
            if (!before.isFile()) fail('TeX input changed during capture.', 409)
            const limit =
              relative === selected
                ? TEX_ROOT_MAX_BYTES
                : isPdfFile(relative)
                  ? TEX_PDF_MAX_BYTES
                  : TEX_FILE_MAX_BYTES
            const checkSize = (size) => {
              if (size > limit)
                fail(
                  `This TeX input exceeds ${limit / (1024 * 1024)} MiB: ${relative}. Split large source files or reduce large figures.`,
                  413,
                )
              if (bytes + size > TEX_SOURCE_MAX_BYTES)
                fail(
                  `The LaTeX inputs in this folder exceed ${TEX_SOURCE_MAX_BYTES / (1024 * 1024)} MiB in total. Move unused figures or compile a chapter from its own folder.`,
                  413,
                )
            }
            checkSize(before.size)
            stamps.push({
              path: relative,
              size: before.size,
              ino: before.ino,
              mtime: before.mtimeMs,
              ctime: before.ctimeMs,
            })
            if (!hashInputs) {
              bytes += before.size
              files.push({ path: relative, size: before.size })
              continue
            }
            const digest = createHash('sha256')
            const copy = output ? await fs.open(output, 'wx', 0o400) : null
            let size = 0
            try {
              const buffer = Buffer.allocUnsafe(65536)
              while (true) {
                signal?.throwIfAborted()
                const { bytesRead } = await file.read(
                  buffer,
                  0,
                  Math.min(buffer.length, limit + 1 - size),
                  null,
                )
                if (!bytesRead) break
                size += bytesRead
                checkSize(size)
                const chunk = buffer.subarray(0, bytesRead)
                digest.update(chunk)
                await copy?.writeFile(chunk)
              }
            } finally {
              await copy?.close()
            }
            const after = await file.stat()
            if (
              before.size !== size ||
              before.size !== after.size ||
              before.mtimeNs !== after.mtimeNs ||
              before.mtimeMs !== after.mtimeMs ||
              before.ctimeMs !== after.ctimeMs
            )
              fail(
                'TeX input changed during capture. Save and compile again.',
                409,
              )
            bytes += size
            files.push({ path: relative, hash: digest.digest('hex'), size })
          } finally {
            await file.close()
          }
        }
      }
    } finally {
      await handle.close()
    }
  }
  await visit(inputRoot, target ? path.join(target, prefix) : null, prefix)
  files.sort((a, b) => a.path.localeCompare(b.path))
  return {
    files,
    bytes,
    sourceRevision: sha(JSON.stringify(files)),
    workspaceRevision: sha(
      JSON.stringify(stamps.sort((a, b) => a.path.localeCompare(b.path))),
    ),
  }
}

// Node lacks openat(); Linux descriptor paths provide the same stable parent
// anchoring. Repository processes cannot redirect writes through swapped links.
async function writeParent(
  root,
  filename,
  { durable = false, create = true } = {},
) {
  const parts = relativeFile(filename, { write: true }).split('/')
  const name = parts.pop()
  let directory = await fs.open(
    root,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  let current = root
  try {
    if ((await fs.realpath(`/proc/self/fd/${directory.fd}`)) !== root)
      fail('Workspace directory is not safe', 409)
    for (const part of parts) {
      const child = `/proc/self/fd/${directory.fd}/${part}`
      if (create) {
        try {
          await fs.mkdir(child, { mode: 0o700 })
          if (durable) await directory.sync()
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
        }
      }
      let next
      try {
        next = await fs.open(
          child,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        )
      } catch (error) {
        if (error.code === 'ENOTDIR' || error.code === 'ELOOP')
          fail('Parent directory is not safe', 403)
        throw error
      }
      await directory.close()
      directory = next
      current = path.join(current, part)
      if ((await fs.realpath(`/proc/self/fd/${directory.fd}`)) !== current)
        fail('Parent directory changed during save', 409)
    }
    return { handle: directory, name, anchor: `/proc/self/fd/${directory.fd}` }
  } catch (error) {
    await directory.close()
    throw error
  }
}

async function assertTrashTree(directory, depth = 0) {
  if (depth > 64) fail('Folder nesting exceeds 64 levels', 413)
  const handle = await fs.open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  try {
    if ((await fs.realpath(`/proc/self/fd/${handle.fd}`)) !== directory)
      fail('Folder changed during deletion', 409)
    for (const entry of await fs.readdir(`/proc/self/fd/${handle.fd}`, {
      withFileTypes: true,
    })) {
      if (
        isSecret(entry.name) ||
        ['.lake', 'node_modules'].includes(entry.name)
      )
        fail(
          `The folder contains protected project data (${entry.name}). Archive the project to preserve it instead.`,
          403,
        )
      if (entry.isSymbolicLink())
        fail(
          'Folders containing symbolic links cannot be deleted through the file browser. Archive the project instead.',
          403,
        )
      if (entry.isDirectory())
        await assertTrashTree(path.join(directory, entry.name), depth + 1)
      else if (!entry.isFile())
        fail('Only regular files and folders can be deleted', 403)
    }
  } finally {
    await handle.close()
  }
}

/** Persistent user-scoped workspaces. The runtime owns process isolation. */
export class WorkspaceStore {
  constructor({
    dataDir,
    runtime,
    resolveHost = lookup,
    gitCredentials = async () => null,
    onRepositoryReady,
    setupRepair,
    setupBuildTimeoutMs = 1800000,
    storage,
    referenceUpdateCapacity,
  }) {
    if (!dataDir || !runtime)
      throw new Error('WorkspaceStore requires dataDir and runtime')
    this.dataDir = path.resolve(dataDir)
    this.runtime = runtime
    this.storage = storage
    this.fileCheckSlots = new FileCheckSlots(
      () => this.runtime.fileCheckCapacity?.() ?? 2,
    )
    this.referenceUpdateAdmission = new ReferenceUpdateAdmission(
      referenceUpdateCapacity,
    )
    this.setupBuildTimeoutMs = validateSetupBuildTimeout(setupBuildTimeoutMs)
    this.resolveHost = resolveHost
    this.gitCredentials = gitCredentials
    this.onRepositoryReady = onRepositoryReady
    this.setupRepair = setupRepair
    this.projectsDir = path.join(this.dataDir, 'projects')
    this.snapshotsDir = path.join(this.dataDir, 'candidates')
    this.historyDir = path.join(this.dataDir, 'history')
    this.trashDir = path.join(this.dataDir, 'trash')
    this.jobs = new Map()
    this.locks = new Map()
    this.fingerprintReads = new WeakMap()
    this.editorImportBuilds = new Map()
    this.preparationControllers = new Map()
    this.preparationActors = new Map()
    this.preparationAllocations = new Map()
    this.changeListeners = new Set()
    this.fileListings = new Map()
    this.saveEvents = new SaveEvents({
      append: (entries) => this.#saveEventBatch(entries),
      onError: (error) => this.#saveDiagnostic(null, error, 'activity'),
    })
    this.terminalStarts = new Map()
    this.terminalCopies = new Map()
  }

  async init() {
    const previousDataDir = this.dataDir
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    this.dataDir = await fs.realpath(this.dataDir)
    this.projectsDir = path.join(this.dataDir, 'projects')
    this.snapshotsDir = path.join(this.dataDir, 'candidates')
    this.historyDir = path.join(this.dataDir, 'history')
    this.trashDir = path.join(this.dataDir, 'trash')
    await Promise.all(
      [this.projectsDir, this.snapshotsDir, this.historyDir, this.trashDir].map(
        (dir) => fs.mkdir(dir, { recursive: true, mode: 0o700 }),
      ),
    )
    this.db = new DatabaseSync(path.join(this.dataDir, 'workspaces.sqlite'))
    this.db.exec('PRAGMA synchronous=FULL;')
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner); CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, time TEXT NOT NULL, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS events_project ON events(project, id);',
    )
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS trash (id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS trash_owner ON trash(owner);',
    )
    this.memberships = new ProjectMemberships(this.db)
    this.transactions = new ProjectTransactions({
      db: this.db,
      historyDir: this.historyDir,
      validatePath: (filename) => relativeFile(filename, { write: true }),
      openParent: writeParent,
      verifySourceLinks: (project, filename, source) =>
        verifyRestoredFileLinks({
          db: this.db,
          trashDir: this.trashDir,
          project,
          filename,
          source,
        }),
    })
    for (const row of this.db.prepare('SELECT data FROM projects').all()) {
      const project = JSON.parse(row.data)
      const checkout = path.join(this.projectsDir, validateId(project.id))
      const selected = path.join(
        checkout,
        projectDirectory(project.subdirectory),
      )
      const previousCheckout = path.join(
        previousDataDir,
        'projects',
        project.id,
      )
      const previousSelected = path.join(
        previousCheckout,
        projectDirectory(project.subdirectory),
      )
      if (
        previousDataDir !== this.dataDir &&
        [previousCheckout, previousSelected].includes(project.root)
      ) {
        const migratedRoot =
          project.root === previousCheckout ? checkout : selected
        const root = await exists(project.root)
        if (root && (await fs.realpath(project.root)) !== migratedRoot)
          throw new Error('Invalid persisted workspace directory')
        if (!root) {
          project.status = 'error'
          project.needsPreparation = false
          project.error =
            'The saved project directory is missing. Restore its files before retrying setup.'
        }
        project.root = migratedRoot
        this.#save(project)
      }
      if (project.root !== checkout && project.root !== selected)
        throw new Error('Invalid persisted workspace directory')
      if (
        project.kind === 'project' &&
        project.protected &&
        project.preset === 'mathlib' &&
        project.autoRepair === false
      ) {
        // Earlier playground copies retained protection when converted.
        delete project.protected
        this.#save(project)
      }
      if (project.kind === 'single-file') {
        let changed = false
        if (
          project.status === 'error' &&
          !project.needsPreparation &&
          (await exists(project.root))
        ) {
          project.needsPreparation = true
          changed = true
        }
        if (project.protected) {
          delete project.protected
          changed = true
        }
        if (project.name === 'Untitled.lean') {
          project.name = availablePlaygroundName(
            'Scratch.lean',
            this.#namedWorkspaces(project.owner),
            project.id,
          )
          changed = true
        }
        if (changed) this.#save(project)
      }
      if (project.status === 'preparing') {
        project.status = 'error'
        if (project.kind === 'single-file') project.needsPreparation = true
        project.error =
          project.kind === 'single-file'
            ? 'Opening was interrupted by a server restart. Retry opening to continue.'
            : (await this.#partialClone(project))
              ? 'Project import was interrupted before cloning finished. Create a new import; the partial files were preserved.'
              : 'Preparation was interrupted by a server restart. Retry preparation to continue.'
        if (project.setupRepair?.status === 'running')
          project.setupRepair = {
            ...project.setupRepair,
            status: 'failed',
            message:
              'Lemex setup repair was interrupted by a server restart. Any saved configuration change records were retained; the disposable workspace will be cleaned up.',
          }
        this.#save(project)
        this.#event(project, 'interrupted', project.error)
      }
    }
    await this.transactions.recoverPending({
      projectFor: (id) => this.#record(id),
      onCommitted: (project, changes) =>
        this.#transactionConfiguration(project, changes),
    })
    this.legacyRecovery = new LegacyProjectRecovery({
      db: this.db,
      historyDir: this.historyDir,
      validatePath: (filename) => relativeFile(filename, { write: true }),
    })
    await this.legacyRecovery.init(
      this.db
        .prepare('SELECT data FROM projects')
        .all()
        .map((row) => JSON.parse(row.data)),
    )
    for (const row of this.db.prepare('SELECT data FROM trash').all()) {
      const entry = JSON.parse(row.data)
      if (
        this.transactions.errors.has(entry.projectId) ||
        this.legacyRecovery.pending.has(entry.projectId)
      )
        continue
      if (!['moving', 'restoring'].includes(entry.state)) continue
      const content = await exists(
        path.join(this.trashDir, validateId(entry.trashId, 'trash'), 'content'),
      )
      if (entry.state === 'moving') entry.state = content ? 'trashed' : 'failed'
      else if (content) {
        const project = this.#record(entry.projectId)
        try {
          const destination = await guarded(project.root, entry.path, {
            write: true,
          })
          const restored = await exists(destination)
          if (
            entry.kind === 'folder' &&
            restored?.isDirectory() &&
            restored.dev === entry.reserved?.dev &&
            restored.ino === entry.reserved?.ino
          ) {
            // A crash can leave our empty restore reservation. Its recorded
            // identity and rmdir's empty-only behavior protect user content.
            const parent = await writeParent(project.root, entry.path)
            try {
              const anchored = `${parent.anchor}/${parent.name}`
              const current = await exists(anchored)
              if (
                current?.isDirectory() &&
                current.dev === entry.reserved.dev &&
                current.ino === entry.reserved.ino
              )
                await fs.rmdir(anchored).catch((error) => {
                  if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
                })
            } finally {
              await parent.handle.close()
            }
          }
          entry.state =
            entry.kind === 'file' &&
            restored?.dev === content.dev &&
            restored?.ino === content.ino
              ? 'restored'
              : 'trashed'
        } catch {
          entry.state = 'trashed'
        }
      } else {
        const project = this.#record(entry.projectId)
        try {
          entry.state = (await exists(
            await guarded(project.root, entry.path, { write: true }),
          ))
            ? 'restored'
            : 'failed'
        } catch {
          entry.state = 'failed'
        }
      }
      this.#saveTrash(entry)
    }
    return this
  }

  close() {
    this.saveEvents.close()
    this.fileListings.clear()
    this.db?.close()
  }

  #save(project) {
    project.updatedAt = new Date().toISOString()
    const stored = { ...project }
    delete stored.log
    delete stored.accessRole
    delete stored.fileRecoveryRequired
    delete stored.legacyFileRecoveryRequired
    delete stored.legacyRecoveryReviewAvailable
    if (project.fileRecoveryRequired === true) {
      // Recovery is a temporary read view. An allowed metadata edit must not
      // persist it over the project's readiness before the interrupted write.
      const original = this.#record(project.id)
      for (const key of ['status', 'error', 'needsPreparation']) {
        if (Object.hasOwn(original, key)) stored[key] = original[key]
        else delete stored[key]
      }
    }
    this.db
      .prepare(
        'INSERT INTO projects(id,owner,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,owner=excluded.owner',
      )
      .run(project.id, project.owner, JSON.stringify(stored))
  }

  #event(project, type, message) {
    const sanitized = String(message).replace(
      /(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g,
      '$1[redacted]@',
    )
    this.db.prepare('INSERT INTO events(project,time,data) VALUES(?,?,?)').run(
      project.id,
      new Date().toISOString(),
      JSON.stringify({
        type,
        message: sanitized,
        ...(this.preparationControllers.has(project.id) &&
        SETUP_EVENT_TYPES.has(type)
          ? { scope: 'setup' }
          : {}),
      }),
    )
  }

  #saveDiagnostic(projectId, error, phase) {
    const now = Date.now()
    if (this.saveWarningAt && now - this.saveWarningAt < 30000) return
    this.saveWarningAt = now
    console.warn('[LeanFlow files] Save follow-up could not finish.', {
      project: projectId,
      phase,
      code: error.code || error.name,
    })
  }

  #saveEventBatch(entries) {
    // Audit is optional. Never nest within a metadata transaction or wait on
    // the durable file journal's writer; source ACKs already stand on fsync.
    if (this.db.isTransaction) return
    const previousTimeout = this.db.prepare('PRAGMA busy_timeout').get().timeout
    let ownedTransaction = false
    try {
      this.db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE;')
      ownedTransaction = true
      for (const { projectId, filename, count } of entries) {
        if (
          !this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)
        )
          continue
        this.#event(
          { id: projectId },
          'saved',
          `Saved ${filename}${count > 1 ? ` (${count} updates)` : ''}.\n`,
        )
      }
      this.db.exec('COMMIT')
      ownedTransaction = false
    } catch (error) {
      if (ownedTransaction) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          /* The original audit failure is diagnostic only. */
        }
      }
      this.#saveDiagnostic(null, error, 'activity')
    } finally {
      this.db.exec(`PRAGMA busy_timeout=${previousTimeout}`)
    }
  }

  #optionalEvent(project, type, message) {
    try {
      this.#event(project, type, message)
    } catch (error) {
      this.#saveDiagnostic(project.id, error, 'activity')
    }
  }

  #setupPhase(project, phase) {
    project.setupPhase = phase
    this.#save(project)
  }

  markDependencyPreparation(id, owner, reason) {
    const project = this.get(id, owner)
    project.needsPreparation = true
    project.dependencyWarning = reason
    this.#save(project)
    this.#event(project, 'warning', reason + '\n')
  }

  events(id, owner, after = 0) {
    this.get(id, owner)
    return this.db
      .prepare(
        'SELECT id,time,data FROM events WHERE project=? AND id>? ORDER BY id LIMIT 500',
      )
      .all(id, Math.max(0, Number(after) || 0))
      .map((r) => ({ id: r.id, time: r.time, ...JSON.parse(r.data) }))
  }

  list(owner) {
    validateOwner(owner)
    return this.db
      .prepare(
        'SELECT data FROM projects WHERE id IN (SELECT project FROM project_members WHERE user=?) ORDER BY rowid DESC',
      )
      .all(owner)
      .map((r) => JSON.parse(r.data))
      .filter((project) => !project.archivedAt)
      .map((project) => {
        delete project.log
        project.accessRole = this.memberships.role(project.id, owner)
        return this.#dependencyStatus(project)
      })
  }

  #dependencyStatus(project) {
    if (this.legacyRecovery?.deferred.has(project.id))
      project.legacyRecoveryReviewAvailable = true
    const legacy = this.legacyRecovery?.pending.has(project.id)
    const recoveryError =
      this.transactions.errors.get(project.id) ||
      (legacy ? legacyRecoveryMessage : null)
    if (recoveryError) {
      project.status = 'error'
      project.needsPreparation = false
      project.error = recoveryError
      project.fileRecoveryRequired = true
      if (legacy && !this.transactions.errors.has(project.id))
        project.legacyFileRecoveryRequired = true
      return project
    }
    if (project.status !== 'ready') return project
    const reason = this.runtime.dependencyPreparationReason?.(project.root)
    if (reason) {
      project.needsPreparation = true
      project.dependencyWarning = reason
    }
    return project
  }

  #namedWorkspaces(owner) {
    return this.db
      .prepare(
        "SELECT id, json_extract(data, '$.name') AS name FROM projects WHERE owner=?",
      )
      .all(owner)
  }

  #owned(id, owner) {
    validateId(id)
    validateOwner(owner)
    this.assertActorActive?.(owner)
    const project = this.#record(id)
    if (this.memberships.role(id, owner) !== 'admin')
      fail('Project admin access is required.', 403)
    this.#assertWritable(id)
    return project
  }

  #record(id) {
    const row = this.db.prepare('SELECT data FROM projects WHERE id=?').get(id)
    if (!row) fail('Project not found', 404)
    return JSON.parse(row.data)
  }

  // Editor traffic needs current authorization on every message. Load setup
  // history and inspect dependency files only for callers requesting details.
  accessibleProject(id, actor) {
    validateId(id)
    validateOwner(actor)
    this.assertActorActive?.(actor)
    const project = this.#record(id)
    const accessRole = this.memberships.role(id, actor)
    if (!accessRole || project.archivedAt) fail('Project not found', 404)
    project.accessRole = accessRole
    return project
  }

  get(id, actor) {
    const project = this.accessibleProject(id, actor)
    this.#dependencyStatus(project)
    project.log = this.#setupLog(project)
    return project
  }

  requireEditor(id, actor, { details = true } = {}) {
    const project = details
      ? this.get(id, actor)
      : this.accessibleProject(id, actor)
    if (project.accessRole === 'viewer')
      fail(
        'This project is shared with view access. Ask a project admin for editor access.',
        403,
      )
    this.#assertWritable(id)
    return project
  }

  assertRecoveryReady(id) {
    this.#assertWritable(id)
  }

  #assertWritable(id) {
    this.transactions.assertWritable(id)
    this.legacyRecovery?.assertWritable(id)
  }

  async legacyFileRecovery(id, actor, options = {}) {
    this.requireAdmin(id, actor)
    const signal = options.signal || AbortSignal.timeout(30000)
    const project = await this.#locked(id, async () => {
      const project = this.requireAdmin(id, actor)
      const wasPending = this.legacyRecovery.pending.has(id)
      const wasDeferred = this.legacyRecovery.deferred.has(id)
      try {
        await this.legacyRecovery.refreshUnavailable(project, { signal })
      } finally {
        if (
          wasPending !== this.legacyRecovery.pending.has(id) ||
          wasDeferred !== this.legacyRecovery.deferred.has(id)
        )
          this.#changed(id, [], 'project')
      }
      return project
    })
    // Previews are read only and revision-bound. Hashing large histories must
    // not hold the project write queue while another Admin resolves an update.
    const page = await this.legacyRecovery.list(project, { ...options, signal })
    this.requireAdmin(id, actor)
    return page
  }

  async legacyRecoveryOriginal(id, actor, transactionId, filename) {
    this.requireAdmin(id, actor)
    return this.#locked(id, async () => {
      const original = await this.legacyRecovery.original(
        this.requireAdmin(id, actor),
        transactionId,
        relativeFile(filename, { write: true }),
      )
      this.requireAdmin(id, actor)
      return original
    })
  }

  async resolveLegacyFileRecovery(
    id,
    actor,
    transactionId,
    input,
    { assertIdle = () => {} } = {},
  ) {
    this.requireAdmin(id, actor)
    return this.#locked(id, async () => {
      this.requireAdmin(id, actor)
      const project = this.#record(id)
      this.transactions.assertWritable(id)
      assertIdle()
      const removedPaths = []
      const paths = await this.legacyRecovery.resolve(
        project,
        actor,
        transactionId,
        input,
        async (prepared, review) => {
          if (input.decision === 'keep-current') {
            const changes = review.error
              ? [...CONFIGURATION_FILES].map((filename) => ({
                  path: filename,
                  beforeHash: 'unknown',
                  afterHash: null,
                }))
              : review.files.map((file) => ({
                  path: file.path,
                  beforeHash: file.originalHash,
                  afterHash: file.currentHash,
                }))
            this.#transactionConfiguration(project, changes)
          }
          if (!prepared.length) return
          removedPaths.push(
            ...prepared
              .filter((change) => change.after === null)
              .map((change) => change.path),
          )
          await this.transactions.apply(project, prepared, {
            authorize: () => {
              this.requireAdmin(id, actor)
              assertIdle()
            },
            onCommitted: (current, changes) =>
              this.#transactionConfiguration(current, changes),
          })
        },
        () => {
          this.requireAdmin(id, actor)
          assertIdle()
        },
      )
      this.#optionalEvent(
        project,
        'file-recovery',
        `Reviewed an older interrupted file update (${input.decision}).\n`,
      )
      this.#changed(id, paths, 'files', removedPaths)
      this.#changed(id, [], 'project')
      return this.get(id, actor)
    })
  }

  async retryFileRecovery(id, actor, { assertIdle = () => {} } = {}) {
    this.requireAdmin(id, actor)
    return this.#locked(id, async () => {
      this.requireAdmin(id, actor)
      assertIdle()
      if (!this.transactions.errors.has(id))
        this.legacyRecovery?.assertWritable(id)
      await this.transactions.retry(this.#record(id), {
        onCommitted: (project, changes) =>
          this.#transactionConfiguration(project, changes),
      })
      this.#changed(id, [], 'project')
      return this.get(id, actor)
    })
  }

  requireAdmin(id, actor) {
    const project = this.get(id, actor)
    if (project.accessRole !== 'admin')
      fail(
        'Project admin access is required to change sharing or project settings.',
        403,
      )
    return project
  }

  subscribeChanges(listener) {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  watchSourceChanges(id, changed) {
    return this.subscribeChanges((event) => {
      if (
        event.projectId === id &&
        event.kind === 'files' &&
        event.paths.length
      )
        changed()
    })
  }

  invalidateFileListing(projectId) {
    this.fileListings.delete(projectId)
    this.fileListings.delete(`${projectId}:project`)
  }

  // `moves` ([{from, to}]) tells live editors that a path was renamed rather
  // than deleted, so they can carry open drafts to the destination.
  #changed(
    projectId,
    paths = [],
    kind = 'files',
    removedPaths = [],
    moves = [],
    originRunId,
  ) {
    this.invalidateFileListing(projectId)
    if (kind === 'files' && paths.length)
      this.runtime.noteProjectSourceChange?.(this.#record(projectId).root)
    // Listeners enqueue their own work. Never await a socket, agent or another
    // workspace operation while the nonreentrant project write queue is held.
    if (kind === 'access') {
      const actor = this.preparationActors.get(projectId)
      if (actor) {
        try {
          this.requireEditor(projectId, actor)
        } catch {
          this.preparationControllers
            .get(projectId)
            ?.abort(new Error('Project editor access was removed.'))
        }
      }
    }
    for (const [runId, copy] of this.terminalCopies)
      if (copy.projectId === projectId && copy.reconciliation)
        queueTerminalChanges(copy.reconciliation, {
          paths,
          kind,
          removedPaths,
          moves,
          own: runId === originRunId,
        })
    this.#notifyChanges({
      projectId,
      paths,
      kind,
      removedPaths,
      ...(moves.length ? { moves } : {}),
    })
  }

  #notifyChanges(event) {
    for (const listener of this.changeListeners) {
      try {
        listener(event)
      } catch {
        /* A transport cannot fail a durable write. */
      }
    }
  }

  participants(id, actor) {
    this.get(id, actor)
    return { members: this.memberships.members(id) }
  }

  sharing(id, actor) {
    this.requireAdmin(id, actor)
    return this.memberships.list(id)
  }

  async setMember(
    id,
    actor,
    userId,
    role,
    { assertAuthorized, onPreviousRole } = {},
  ) {
    assertAuthorized?.()
    this.requireAdmin(id, actor)
    return this.#locked(id, () => {
      assertAuthorized?.()
      const project = this.requireAdmin(id, actor)
      this.assertActorActive?.(userId)
      onPreviousRole?.(this.memberships.role(id, userId))
      this.memberships.set(project, userId, role)
      this.#changed(id, [], 'access')
      return this.memberships.list(id)
    })
  }

  async removeMember(
    id,
    actor,
    userId,
    { assertAuthorized, onPreviousRole } = {},
  ) {
    assertAuthorized?.()
    this.requireAdmin(id, actor)
    return this.#locked(id, () => {
      assertAuthorized?.()
      const project = this.requireAdmin(id, actor)
      onPreviousRole?.(this.memberships.role(id, userId))
      this.memberships.remove(project, userId)
      this.#changed(id, [], 'access')
      return this.memberships.list(id)
    })
  }

  async createShareLink(id, actor, role, { assertAuthorized } = {}) {
    assertAuthorized?.()
    this.requireAdmin(id, actor)
    return this.#locked(id, () => {
      assertAuthorized?.()
      this.requireAdmin(id, actor)
      return this.memberships.createLink(id, role)
    })
  }

  async revokeShareLink(id, actor, linkId, { assertAuthorized } = {}) {
    assertAuthorized?.()
    this.requireAdmin(id, actor)
    return this.#locked(id, () => {
      assertAuthorized?.()
      this.requireAdmin(id, actor)
      this.memberships.revokeLink(id, linkId)
      return this.sharing(id, actor)
    })
  }

  async joinShareLink(actor, token, { assertAuthorized } = {}) {
    validateOwner(actor)
    assertAuthorized?.()
    this.assertActorActive?.(actor)
    const invitation = this.memberships.invitation(token)
    return this.#locked(invitation.project, () => {
      assertAuthorized?.()
      this.assertActorActive?.(actor)
      const current = this.memberships.invitation(token)
      const row = this.db
        .prepare('SELECT data FROM projects WHERE id=?')
        .get(current.project)
      if (!row) fail('This invitation is no longer available.', 404)
      const project = JSON.parse(row.data)
      if (project.archivedAt)
        fail('This invitation is no longer available.', 404)
      const previous = this.memberships.role(project.id, actor)
      // Joining a viewer link must not downgrade an existing Editor or Admin.
      if (!previous || (previous === 'viewer' && current.role === 'editor')) {
        this.memberships.set(project, actor, current.role)
        this.#changed(project.id, [], 'access')
      }
      return this.get(project.id, actor)
    })
  }

  #setupLog(project) {
    const scoped = project.setupEventAfter !== undefined
    if (!scoped && !project.setupStartedAt) return ''
    // Older attempts have no scope tag. Their recorded start and first terminal
    // event still distinguish setup from later saves, diffs and agent activity.
    const after = scoped
      ? project.setupEventAfter
      : this.db
          .prepare(
            'SELECT COALESCE(MAX(id),0) AS id FROM events WHERE project=? AND time<?',
          )
          .get(project.id, project.setupStartedAt).id
    const filter = scoped
      ? "json_extract(data,'$.scope')='setup'"
      : "json_extract(data,'$.type') IN ('preparing','output','warning','setup-repair','ready','error','interrupted')"
    const terminal =
      project.status !== 'preparing'
        ? this.db
            .prepare(
              `SELECT MIN(id) AS id FROM events WHERE project=? AND id>? AND ${filter} AND json_extract(data,'$.type') IN ('ready','error','interrupted')`,
            )
            .get(project.id, after).id
        : null
    const limit = 20000
    const messages = []
    let before = terminal === null ? Number.MAX_SAFE_INTEGER : terminal + 1,
      length = 0
    while (length <= limit) {
      const rows = this.db
        .prepare(
          `SELECT id,data FROM events WHERE project=? AND id>? AND id<? AND ${filter} ORDER BY id DESC LIMIT 100`,
        )
        .all(project.id, after, before)
      for (const row of rows) {
        const event = JSON.parse(row.data)
        const prefix =
          event.type === 'warning'
            ? 'Warning: '
            : event.type === 'error'
              ? 'Error: '
              : ''
        const message = prefix + event.message
        messages.push(message)
        length += message.length
        before = row.id
        if (length > limit) break
      }
      if (rows.length < 100) break
    }
    const log = messages.reverse().join('')
    const notice =
      '[Showing the latest setup output; earlier output was omitted.]\n'
    return length > limit ? notice + log.slice(-(limit - notice.length)) : log
  }

  #saveTrash(entry) {
    this.db
      .prepare(
        'INSERT INTO trash(id,owner,project,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      )
      .run(entry.trashId, entry.owner, entry.projectId, JSON.stringify(entry))
  }

  #trashReceipt(entry) {
    const project = this.#record(entry.projectId)
    return {
      trashId: entry.trashId,
      projectId: entry.projectId,
      projectName: project.name,
      workspaceKind: project.kind === 'single-file' ? 'single-file' : 'project',
      name:
        entry.path === null
          ? project.name
          : entry.name || path.posix.basename(entry.path),
      path: entry.path,
      kind: entry.kind,
      recoverable: entry.state === 'trashed',
      createdAt: entry.createdAt,
      sizeBytes: Number.isSafeInteger(entry.sizeBytes) ? entry.sizeBytes : null,
      ...(entry.state === 'deleting' ? { deleting: true } : {}),
      ...(entry.state === 'restored' ? { restored: true } : {}),
    }
  }

  listTrash(owner) {
    validateOwner(owner)
    return this.db
      .prepare(
        "SELECT data FROM trash WHERE project IN (SELECT project FROM project_members WHERE user=? AND role='admin') AND json_extract(data,'$.state') IN ('trashed','deleting') ORDER BY rowid DESC",
      )
      .all(owner)
      .map((row) => this.#trashReceipt(JSON.parse(row.data)))
  }

  async listTrashWithSizes(owner, { projectRunIds = () => [] } = {}) {
    for (const receipt of this.listTrash(owner)) {
      if (receipt.sizeBytes !== null) continue
      await this.#locked(receipt.projectId, async () => {
        const row = this.db
          .prepare(
            "SELECT data FROM trash WHERE id=? AND project IN (SELECT project FROM project_members WHERE user=? AND role='admin')",
          )
          .get(receipt.trashId, owner)
        if (!row) return
        const entry = JSON.parse(row.data)
        if (!['trashed', 'deleting'].includes(entry.state)) return
        entry.sizeBytes = await this.#trashSize(
          entry,
          projectRunIds(entry.projectId),
        )
        this.#saveTrash(entry)
      })
    }
    return this.listTrash(owner)
  }

  #projectTrash(id, owner) {
    return this.db
      .prepare('SELECT data FROM trash WHERE project=? AND owner=?')
      .all(id, owner)
      .map((row) => JSON.parse(row.data))
  }

  async #projectSnapshots(project, candidateRunIds = []) {
    candidateRunIds.forEach((id) => validateId(id, 'run'))
    const trusted = new Set(candidateRunIds)
    const snapshots = []
    for (const name of await fs.readdir(this.snapshotsDir)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(name)) continue
      const ownership = await storedManifest(
        this.snapshotsDir,
        name,
        'ownership.json',
      )
      const manifest = await storedManifest(this.snapshotsDir, name)
      const records = [ownership, manifest].filter((record) => record !== null)
      const claimed = records.some(
        (record) =>
          record.projectId === project.id && record.owner === project.owner,
      )
      if (!claimed && !trusted.has(name)) continue
      for (const record of records)
        if (
          record.projectId !== project.id ||
          record.owner !== project.owner ||
          record.runId !== name ||
          record.root !== path.join(this.snapshotsDir, name, 'workspace')
        )
          fail(
            'A saved candidate has invalid project metadata. Contact the administrator.',
            409,
          )
      // Terminal recovery belongs to its initiating account, independently of
      // project membership and the shared project's lifetime.
      if (manifest?.purpose === 'terminal') {
        // Older recoveries may still have a binding to this project's cache.
        // Retained files no longer need it, but an open copy still does.
        if (!this.terminalCopies.has(name) && (await exists(manifest.root))) {
          await this.#releaseTerminalDependencies(manifest.root)
        }
        continue
      }
      snapshots.push(name)
    }
    return snapshots
  }

  async #projectStorage(project, candidateRunIds = []) {
    return [
      { directory: this.projectsDir, name: validateId(project.id) },
      { directory: this.historyDir, name: project.id },
      ...(await this.#projectSnapshots(project, candidateRunIds)).map(
        (name) => ({
          directory: this.snapshotsDir,
          name,
        }),
      ),
      ...this.#projectTrash(project.id, project.owner).map((entry) => ({
        directory: this.trashDir,
        name: validateId(entry.trashId, 'trash'),
      })),
    ]
  }

  async #trashSize(entry, candidateRunIds = []) {
    return storedDiskBytes(
      entry.kind === 'project'
        ? [
            ...(await this.#projectStorage(
              this.#record(entry.projectId),
              candidateRunIds,
            )),
            {
              directory: this.trashDir,
              name: validateId(entry.trashId, 'trash'),
            },
          ]
        : [
            {
              directory: this.trashDir,
              name: validateId(entry.trashId, 'trash'),
            },
          ],
    )
  }

  getTrash(trashId, owner) {
    validateId(trashId, 'trash')
    validateOwner(owner)
    const row = this.db
      .prepare(
        "SELECT data FROM trash WHERE id=? AND project IN (SELECT project FROM project_members WHERE user=? AND role='admin')",
      )
      .get(trashId, owner)
    if (!row) fail('Recoverable deletion not found', 404)
    return this.#trashReceipt(JSON.parse(row.data))
  }

  async trash(
    id,
    owner,
    filename,
    { assertIdle = () => {}, candidateRunIds = [] } = {},
  ) {
    if (filename === undefined) this.requireAdmin(id, owner)
    else this.requireEditor(id, owner)
    if (filename !== undefined) relativeFile(filename, { write: true })
    return this.#locked(id, async () => {
      const project =
        filename === undefined
          ? this.requireAdmin(id, owner)
          : this.requireEditor(id, owner)
      this.#assertWritable(id)
      this.#assertPlaygroundFile(project, filename)
      if (project.protected && filename === undefined)
        fail(
          'This Mathlib workspace is protected and cannot be deleted. You can manage its individual files.',
          403,
        )
      if (project.status === 'preparing' || this.jobs.has(id))
        fail(
          'Wait for project preparation to finish before deleting files or archiving the project.',
          409,
        )
      assertIdle()
      const trashId = randomUUID(),
        createdAt = new Date().toISOString()
      const container = path.join(this.trashDir, trashId)
      if (filename === undefined) {
        const entry = {
          trashId,
          projectId: id,
          projectName: project.name,
          name: project.name,
          owner: project.owner,
          path: null,
          kind: 'project',
          createdAt,
          state: 'trashed',
        }
        await fs.mkdir(container, { mode: 0o700 })
        await fs.writeFile(
          path.join(container, 'metadata.json'),
          JSON.stringify(entry),
          { mode: 0o600, flag: 'wx' },
        )
        entry.sizeBytes = await this.#trashSize(entry, candidateRunIds)
        if (this.jobs.has(id) || this.get(id, owner).status === 'preparing')
          fail(
            'Wait for project preparation to finish before archiving the project.',
            409,
          )
        assertIdle()
        // Archive the metadata only; cached dependency owners and project history
        // retain their stable paths for completed candidates and later restores.
        project.archivedAt = createdAt
        project.archivedTrashId = trashId
        this.db.exec('BEGIN IMMEDIATE')
        try {
          this.#saveTrash(entry)
          this.#save(project)
          this.#event(
            project,
            'archived',
            'Project archived. Restore it from the recoverable deletion receipt.\n',
          )
          this.db.exec('COMMIT')
        } catch (error) {
          this.db.exec('ROLLBACK')
          throw error
        }
        this.#changed(id, [], 'project')
        return this.#trashReceipt(entry)
      }
      const destination = await guarded(project.root, filename, { write: true })
      const stat = await exists(destination)
      if (!stat) fail('File or folder not found', 404)
      if (!stat.isFile() && !stat.isDirectory())
        fail('Only regular files and folders can be deleted', 403)
      if (stat.isDirectory()) await assertTrashTree(destination)
      const entry = {
        trashId,
        projectId: id,
        projectName: project.name,
        name: path.posix.basename(filename),
        owner: project.owner,
        path: filename,
        kind: stat.isDirectory() ? 'folder' : 'file',
        createdAt,
        state: 'moving',
      }
      const parent = await writeParent(project.root, filename)
      try {
        const anchored = `${parent.anchor}/${parent.name}`
        const current = await fs.lstat(anchored)
        if (
          current.isSymbolicLink() ||
          current.dev !== stat.dev ||
          current.ino !== stat.ino
        )
          fail(
            'File or folder changed during deletion. Refresh the file tree and try again.',
            409,
          )
        await fs.mkdir(container, { mode: 0o700 })
        await fs.writeFile(
          path.join(container, 'metadata.json'),
          JSON.stringify({ ...entry, state: 'trashed' }),
          { mode: 0o600, flag: 'wx' },
        )
        this.#saveTrash(entry)
        if (this.jobs.has(id) || this.get(id, owner).status === 'preparing')
          fail(
            'Wait for project preparation to finish before deleting files.',
            409,
          )
        assertIdle()
        await fs.rename(anchored, path.join(container, 'content'))
        entry.state = 'trashed'
        entry.sizeBytes = await this.#trashSize(entry)
        this.#saveTrash(entry)
        this.#invalidateConfiguration(project, filename)
        this.#event(
          project,
          'trashed',
          `Moved ${filename} to recoverable trash (${trashId}).\n`,
        )
        this.#changed(id, [filename], 'files', [filename])
        return this.#trashReceipt(entry)
      } catch (error) {
        const moved = await exists(path.join(container, 'content'))
        if (moved) entry.state = 'trashed'
        else {
          entry.state = 'failed'
          entry.error = 'Deletion did not move any project files.'
        }
        this.#saveTrash(entry)
        throw error
      } finally {
        await parent.handle.close()
      }
    })
  }

  async restore(trashId, owner, { assertIdle = () => {} } = {}) {
    validateId(trashId, 'trash')
    validateOwner(owner)
    const row = this.db
      .prepare(
        "SELECT data FROM trash WHERE id=? AND project IN (SELECT project FROM project_members WHERE user=? AND role='admin')",
      )
      .get(trashId, owner)
    if (!row) fail('Recoverable deletion not found', 404)
    const initial = JSON.parse(row.data)
    return this.#locked(initial.projectId, async () => {
      const current = this.db
        .prepare(
          "SELECT data FROM trash WHERE id=? AND project IN (SELECT project FROM project_members WHERE user=? AND role='admin')",
        )
        .get(trashId, owner)
      if (!current) fail('Recoverable deletion not found', 404)
      const entry = JSON.parse(current.data)
      if (entry.state === 'restored') return this.#trashReceipt(entry)
      if (entry.state !== 'trashed')
        fail('This deletion is not ready to restore', 409)
      const project = this.#owned(entry.projectId, owner)
      if (project.status === 'preparing' || this.jobs.has(project.id))
        fail(
          'Wait for project preparation to finish before restoring deleted files.',
          409,
        )
      assertIdle()
      if (entry.kind === 'project') {
        if (!project.archivedAt || project.archivedTrashId !== trashId)
          fail(
            'This project archive no longer matches the deletion receipt',
            409,
          )
        const root = await exists(project.root)
        if (!root?.isDirectory() || root.isSymbolicLink())
          fail('The archived project directory is unavailable', 409)
        assertIdle()
        delete project.archivedAt
        delete project.archivedTrashId
        entry.state = 'restored'
        entry.restoredAt = new Date().toISOString()
        this.db.exec('BEGIN IMMEDIATE')
        try {
          this.#saveTrash(entry)
          this.#save(project)
          this.#event(project, 'restored', 'Project restored.\n')
          this.db.exec('COMMIT')
        } catch (error) {
          this.db.exec('ROLLBACK')
          throw error
        }
        this.#changed(
          entry.projectId,
          entry.path ? [entry.path] : [],
          entry.kind === 'project' ? 'project' : 'files',
        )
        return this.#trashReceipt(entry)
      }
      if (project.archivedAt)
        fail('Restore the archived project before restoring its files', 409)
      this.#assertPlaygroundFile(project, entry.path)
      const destination = await guarded(project.root, entry.path, {
        write: true,
      })
      if (await exists(destination))
        fail(
          'A file or folder already exists at the restore path. Move it before restoring.',
          409,
        )
      const content = path.join(this.trashDir, trashId, 'content')
      const source = await exists(content)
      if (
        !source ||
        source.isSymbolicLink() ||
        (entry.kind === 'file' ? !source.isFile() : !source.isDirectory())
      )
        fail('The recoverable file data is unavailable', 409)
      const parent = await writeParent(project.root, entry.path)
      try {
        const anchored = `${parent.anchor}/${parent.name}`
        if (await exists(anchored))
          fail(
            'A file or folder already exists at the restore path. Move it before restoring.',
            409,
          )
        if (
          this.jobs.has(project.id) ||
          this.get(project.id, owner).status === 'preparing'
        )
          fail(
            'Wait for project preparation to finish before restoring deleted files.',
            409,
          )
        assertIdle()
        entry.state = 'restoring'
        this.#saveTrash(entry)
        if (entry.kind === 'file') {
          // link() publishes a regular file atomically with EEXIST protection.
          // Keep the trash link rather than discarding stored data on restore.
          await fs.link(content, anchored)
        } else {
          // Reserve an absent directory atomically. Renaming the saved tree can
          // replace only our own empty reservation, never user files or a tree.
          await fs.mkdir(anchored, { mode: 0o700 })
          const reserved = await fs.lstat(anchored)
          entry.reserved = { dev: reserved.dev, ino: reserved.ino }
          this.#saveTrash(entry)
          try {
            const current = await fs.lstat(anchored)
            if (
              !current.isDirectory() ||
              current.dev !== reserved.dev ||
              current.ino !== reserved.ino
            )
              fail(
                'The restore path changed. Move the existing path before restoring.',
                409,
              )
            await fs.rename(content, anchored)
          } catch (error) {
            const current = await exists(anchored)
            if (
              current?.isDirectory() &&
              current.dev === reserved.dev &&
              current.ino === reserved.ino
            )
              await fs.rmdir(anchored).catch(() => {})
            throw error
          }
        }
        entry.state = 'restored'
        entry.restoredAt = new Date().toISOString()
        this.#saveTrash(entry)
        this.#invalidateConfiguration(project, entry.path)
        this.#event(
          project,
          'restored',
          `Restored ${entry.path} from recoverable trash.\n`,
        )
        this.#changed(
          entry.projectId,
          entry.path ? [entry.path] : [],
          entry.kind === 'project' ? 'project' : 'files',
        )
        return this.#trashReceipt(entry)
      } catch (error) {
        if (await exists(content)) {
          entry.state = 'trashed'
          this.#saveTrash(entry)
        }
        if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(error.code))
          fail(
            'A file or folder already exists at the restore path. Move it before restoring.',
            409,
          )
        throw error
      } finally {
        await parent.handle.close()
      }
    })
  }

  async deleteForever(
    trashId,
    owner,
    { assertIdle = () => {}, candidateRunIds = [] } = {},
  ) {
    validateId(trashId, 'trash')
    validateOwner(owner)
    const initial = this.db
      .prepare(
        "SELECT project FROM trash WHERE id=? AND project IN (SELECT project FROM project_members WHERE user=? AND role='admin')",
      )
      .get(trashId, owner)
    if (!initial) fail('Recoverable deletion not found', 404)
    return this.#locked(initial.project, async () => {
      const row = this.db
        .prepare(
          "SELECT data FROM trash WHERE id=? AND project IN (SELECT project FROM project_members WHERE user=? AND role='admin')",
        )
        .get(trashId, owner)
      if (!row) fail('Recoverable deletion not found', 404)
      const entry = JSON.parse(row.data)
      if (!['trashed', 'deleting'].includes(entry.state))
        fail(
          'This item was restored and cannot be permanently deleted from Trash.',
          409,
        )
      const project = this.#owned(entry.projectId, owner)
      if (project.status === 'preparing' || this.jobs.has(project.id))
        fail(
          'Wait for project preparation to stop before permanently deleting its data.',
          409,
        )
      assertIdle()
      let locations = [{ directory: this.trashDir, name: trashId }]
      if (entry.kind === 'project') {
        if (!project.archivedAt || project.archivedTrashId !== trashId)
          fail(
            'This project archive no longer matches the deletion receipt.',
            409,
          )
        const checkout = this.repositoryRoot(project)
        const snapshots =
          entry.deletion?.snapshots ||
          (await this.#projectSnapshots(project, candidateRunIds))
        const trash =
          entry.deletion?.trash ||
          this.#projectTrash(project.id, project.owner).map(
            (item) => item.trashId,
          )
        snapshots.forEach((id) => validateId(id, 'run'))
        trash.forEach((id) => validateId(id, 'trash'))
        const roots = [
          project.root,
          ...snapshots.map((id) =>
            path.join(this.snapshotsDir, id, 'workspace'),
          ),
        ]
        for (const root of new Set([checkout, ...roots])) {
          const stat = await exists(root)
          if (
            stat &&
            (!stat.isDirectory() ||
              stat.isSymbolicLink() ||
              (await fs.realpath(root)) !== root)
          )
            fail(
              'A stored workspace directory is unsafe. Contact the administrator before permanently deleting it.',
              403,
            )
        }
        // Refresh the runtime's dependency registry before checking references.
        // Cached packages outside these trees remain owned by the runtime.
        if (await exists(project.root))
          this.runtime.dependencyRoot?.(project.root)
        const inside = (filename, root) =>
          filename === root || filename.startsWith(root + path.sep)
        for (const [target, source] of this.runtime.dependencies || [])
          if (
            inside(source, checkout) &&
            !inside(target, checkout) &&
            !snapshots.some((id) =>
              inside(target, path.join(this.snapshotsDir, id)),
            )
          )
            fail(
              'Another saved workspace still uses this project’s dependency cache. Remove that workspace before deleting this project forever.',
              409,
            )
        locations = [
          ...snapshots.map((name) => ({ directory: this.snapshotsDir, name })),
          { directory: this.historyDir, name: project.id },
          { directory: this.projectsDir, name: project.id },
          ...trash.map((name) => ({ directory: this.trashDir, name })),
        ]
        // Archiving closes editor sockets asynchronously. Wait for their workers
        // and candidate workers before removing any mounted project content.
        for (const root of new Set([checkout, ...roots]))
          await this.runtime.stopProject?.(root)
        assertIdle()
        for (const root of roots)
          if (await exists(root))
            await this.runtime.clearInheritedDependencies?.(root, {
              force: true,
            })
        entry.deletion = { snapshots, trash }
      }
      assertIdle()
      const receipt = this.#trashReceipt(entry)
      entry.state = 'deleting'
      this.#saveTrash(entry)
      // Leave a retryable deleting receipt after a filesystem failure; partly
      // removed content must never become available for restoration again.
      for (const { directory, name } of locations)
        await removeStoredTree(directory, name)
      this.db.exec('BEGIN IMMEDIATE')
      try {
        if (entry.kind === 'project') {
          this.db.prepare('DELETE FROM events WHERE project=?').run(project.id)
          this.db
            .prepare(
              'DELETE FROM legacy_transaction_resolutions WHERE project=?',
            )
            .run(project.id)
          this.db
            .prepare('DELETE FROM trash WHERE project=? AND owner=?')
            .run(project.id, project.owner)
          this.db
            .prepare('DELETE FROM projects WHERE id=? AND owner=?')
            .run(project.id, project.owner)
          this.db
            .prepare('DELETE FROM project_members WHERE project=?')
            .run(project.id)
          this.db
            .prepare('DELETE FROM project_share_links WHERE project=?')
            .run(project.id)
        } else
          this.db
            .prepare('DELETE FROM trash WHERE id=? AND owner=?')
            .run(trashId, entry.owner)
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
      return { ...receipt, recoverable: false, deleted: true }
    })
  }

  async #locked(id, fn) {
    const previous = this.locks.get(id) || Promise.resolve()
    const next = previous.catch(() => {}).then(fn)
    this.locks.set(id, next)
    try {
      return await next
    } finally {
      if (this.locks.get(id) === next) this.locks.delete(id)
    }
  }

  async create(owner, input = {}) {
    validateOwner(owner)
    if (!input || typeof input !== 'object' || Array.isArray(input))
      fail('Invalid project configuration')
    const singleFile = singleFileSource(input, (value) =>
      relativeFile(value, { write: true }),
    )
    const files =
      input.files === undefined
        ? null
        : uploadedFiles(input.files, (value) =>
            relativeFile(value, { write: true }),
          )
    if (files && input.repository)
      fail('Choose a repository or local files, not both.')
    if (input.autoRepair !== undefined && typeof input.autoRepair !== 'boolean')
      fail('Choose whether Lemex may repair project setup.')
    if (
      input.publishingEnabled !== undefined &&
      typeof input.publishingEnabled !== 'boolean'
    )
      fail('Choose whether to enable repository publishing.')
    const definitions = await this.runtime.templates()
    if (input.libraries !== undefined && (files || input.repository))
      fail(
        'Imported projects keep their own dependency configuration. Select libraries when creating a new project.',
      )
    const selection = projectLibraries(
      singleFile ? ['mathlib'] : input.libraries,
      definitions,
    )
    const preset =
      selection?.preset || input.preset || (files ? 'lean' : 'mathlib')
    if (!PRESETS.has(preset)) fail('Unknown project preset')
    const location = input.repository
      ? repositoryLocation(input.repository, input)
      : { subdirectory: projectDirectory(input.subdirectory) }
    const revision = validateRef(location.revision || input.revision)
    const repository = location.repository
      ? await validateRepository(location.repository, this.resolveHost)
      : null
    const credentials = await this.#importCredentials(owner, input, repository)
    if (revision && !repository) fail('A revision requires a Git repository')
    if (
      !repository &&
      (input.publishingEnabled !== undefined ||
        input.workingBranch !== undefined)
    )
      fail('Publishing settings require a Git repository import.')
    if (input.workingBranch !== undefined && input.publishingEnabled !== true)
      fail('Enable publishing before choosing a working branch.')
    if (
      input.workingBranch !== undefined &&
      typeof input.workingBranch !== 'string'
    )
      fail('Enter a valid working branch name.')
    const definition = Array.isArray(definitions)
      ? definitions.find((p) => (p.id || p.preset) === preset)
      : definitions[preset]
    if (
      singleFile &&
      (!definition?.ready ||
        definition.playgroundReady === false ||
        !(await this.runtime.templateRoot('mathlib')))
    )
      fail(
        definition?.playgroundState === 'verifying'
          ? 'Mathlib Playground is being checked. Try again shortly.'
          : definition?.playgroundState === 'failed'
            ? 'Mathlib Playground needs a new check. Use Retry Mathlib preparation, then try again.'
            : 'Mathlib Playground is not prepared on this server. Ask the administrator to prepare Mathlib, then try again.',
        503,
      )
    const toolchain = input.toolchain
      ? validateToolchain(input.toolchain)
      : definition?.toolchain || null
    if (
      !repository &&
      preset !== 'lean' &&
      input.toolchain &&
      definition?.toolchain &&
      toolchain !== definition.toolchain
    )
      fail(
        `The ${preset} preset requires ${definition.toolchain}. Choose Lean basics to use another pinned version.`,
      )
    if (!repository && !toolchain)
      fail('The selected preset is not configured', 503)
    const name =
      input.name ||
      singleFile?.path ||
      (location.subdirectory
        ? path.posix.basename(location.subdirectory)
        : repository
          ? new URL(repository).pathname
              .split('/')
              .filter(Boolean)
              .at(-1)
              .replace(/\.git$/, '')
          : files
            ? 'Uploaded project'
            : `${preset} project`)
    projectName(name)
    const id = randomUUID()
    const workingBranch =
      input.publishingEnabled === true
        ? validateGitBranch(
            input.workingBranch?.trim() || `leanflow/${id.slice(0, 8)}`,
            { message: 'Enter a valid working branch name.' },
          )
        : undefined
    const root = path.join(this.projectsDir, id)
    const allocation = await this.storage?.reserve()
    let handedOff = false
    let createdRoot
    try {
      await fs.mkdir(root, { recursive: false, mode: 0o700 })
      createdRoot = await fs.lstat(root)
      const project = {
        id,
        name: name.trim(),
        owner,
        status: 'preparing',
        toolchain,
        preset,
        ...(singleFile
          ? { kind: 'single-file', presetInitialized: false }
          : {}),
        ...(selection ? { libraries: selection.libraries } : {}),
        repository,
        revision,
        ...(input.publishingEnabled !== undefined
          ? { publishingEnabled: input.publishingEnabled }
          : {}),
        ...(workingBranch ? { workingBranch } : {}),
        root,
        subdirectory: location.subdirectory || '',
        uploaded: !!files,
        autoRepair: singleFile ? false : input.autoRepair !== false,
        createdAt: new Date().toISOString(),
      }
      if (singleFile)
        await fs.writeFile(path.join(root, 'Main.lean'), singleFile.content, {
          mode: 0o600,
          flag: 'wx',
        })
      if (files)
        for (const file of files) {
          const destination = await guarded(root, file.path, { write: true })
          await fs.mkdir(path.dirname(destination), {
            recursive: true,
            mode: 0o700,
          })
          await fs.writeFile(destination, file.content, {
            mode: 0o600,
            flag: 'wx',
          })
        }
      if (singleFile && input.name === undefined)
        project.name = availablePlaygroundName(
          singleFile.path,
          this.#namedWorkspaces(owner),
        )
      this.#save(project)
      this.#event(project, 'created', `Creating ${project.name}.\n`)
      this.#beginPrepare(project, credentials, owner, allocation)
      handedOff = true
      if (singleFile) await this.jobs.get(project.id)
      return clone(this.#owned(project.id, owner))
    } catch (error) {
      if (
        createdRoot &&
        !this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)
      ) {
        const current = await exists(root)
        if (
          current?.isDirectory() &&
          !current.isSymbolicLink() &&
          current.dev === createdRoot.dev &&
          current.ino === createdRoot.ino
        )
          await removeDisposableTree(root).catch((cleanupError) => {
            console.warn(
              '[LeanFlow storage] Incomplete project cleanup needs a retry.',
              { project: id, code: cleanupError.code || cleanupError.name },
            )
          })
      }
      throw storageFailure(error)
    } finally {
      if (!handedOff) {
        allocation?.release()
        clearGitCredentials(credentials)
      }
    }
  }

  async rename(id, owner, input) {
    this.requireAdmin(id, owner)
    if (!input || typeof input !== 'object' || Array.isArray(input))
      fail('Enter a name for this workspace.')
    const name = projectName(input.name)
    return this.#locked(id, async () => {
      const project = this.requireAdmin(id, owner)
      if (this.jobs.has(id))
        fail('Wait for setup to finish before renaming this project.', 409)
      if (
        this.#namedWorkspaces(owner).some(
          (item) => item.id !== id && item.name === name,
        )
      )
        fail(
          'A workspace, including an item in Trash, already uses that name. Choose a different name.',
          409,
        )
      project.name = name
      this.#save(project)
      this.#event(project, 'renamed', `Renamed workspace to ${name}.\n`)
      return clone(project)
    })
  }

  async convertSingleFile(id, owner) {
    this.requireAdmin(id, owner)
    return this.#locked(id, async () => {
      const project = this.requireAdmin(id, owner)
      if (project.status === 'preparing' || this.jobs.has(id))
        fail(
          'Wait for playground preparation to finish before converting.',
          409,
        )
      if (project.kind === 'single-file') {
        project.kind = 'project'
        if (project.status === 'error') project.needsPreparation = true
        delete project.presetInitialized
        this.#save(project)
        this.#event(
          project,
          'converted',
          'Playground converted to a project. Files and chats are preserved.\n',
        )
      }
      return clone(project)
    })
  }

  async #importCredentials(owner, input, repository, loadSaved = true) {
    if (
      !repository &&
      (input.repositoryToken !== undefined ||
        input.repositoryUsername !== undefined)
    )
      fail('Repository credentials require a Git repository import.')
    const explicit = validateGitCredentials({
      token: input.repositoryToken,
      username: input.repositoryUsername,
    })
    if (explicit.token || !repository || !loadSaved) return explicit
    const saved = await this.gitCredentials(owner, repository)
    return saved ? validateGitCredentials(saved) : explicit
  }

  #beginPrepare(
    project,
    credentials = validateGitCredentials({}),
    actor = project.owner,
    allocation,
  ) {
    if (this.jobs.has(project.id)) {
      allocation?.release()
      return
    }
    if (credentials.token && !project.imported)
      project.repositoryAuthenticationRequired = true
    project.setupStartedAt = new Date().toISOString()
    project.setupPhase = 'reading-project'
    project.setupEventAfter = this.db
      .prepare('SELECT COALESCE(MAX(id),0) AS id FROM events WHERE project=?')
      .get(project.id).id
    delete project.setupBuildStatus
    this.#save(project)
    const controller = new AbortController()
    this.preparationControllers.set(project.id, controller)
    this.preparationActors.set(project.id, actor)
    const job = Promise.resolve()
      .then(async () => {
        try {
          this.requireEditor(project.id, actor)
          await this.#prepareProject(project, credentials)
        } catch (error) {
          if (
            !project.autoRepair ||
            !this.setupRepair ||
            error.unsupportedEnvironment ||
            error.repositoryValidation ||
            controller.signal.aborted ||
            (!project.imported &&
              !project.uploaded &&
              !error.setupEnvironment) ||
            [403, 404, 409, 413, 429, 503].includes(error.status) ||
            error.infrastructure
          ) {
            if (!controller.signal.aborted)
              this.#event(
                project,
                'warning',
                !project.imported && project.repository
                  ? project.repositoryCloned
                    ? 'The repository was cloned, but its selected revision could not be prepared. Check the revision and repository connection, then retry.\n'
                    : 'The repository could not be imported. Lemex setup repair can run after the project files are available. Check the clone error and retry with the direct HTTPS clone URL.\n'
                  : !this.setupRepair
                    ? 'Lemex setup repair is unavailable on this server. You can edit setup files and retry.\n'
                    : !project.autoRepair
                      ? 'Automatic setup repair is disabled for this project. You can edit setup files and retry.\n'
                      : error.pinnedEnvironment
                        ? 'Automatic repair cannot change the chosen Lean version or resolved dependency pins. Check the configuration described in the setup error before retrying.\n'
                        : error.repositoryValidation
                          ? 'A dependency repository is not permitted during setup. Follow the repository URL error before retrying; automatic repair cannot change its pinned source.\n'
                          : error.unsupportedEnvironment
                            ? 'Automatic repair cannot change the chosen Lean version. Check the supported release and dependency requirements in the setup error.\n'
                            : error.infrastructure ||
                                [429, 503].includes(error.status)
                              ? 'Automatic repair cannot resolve a network or worker failure. Follow the setup error and retry when access or capacity is available.\n'
                              : 'Automatic repair was skipped to preserve the project files. Follow the setup error before retrying.\n',
              )
            throw error
          }
          try {
            await this.#repairPreparation(project, error, controller.signal)
          } catch (repairError) {
            throw new Error(
              `${error.message}\nAutomatic setup repair also failed: ${repairError.message}`,
              { cause: repairError },
            )
          }
          await this.#prepareProject(project, credentials)
        }
        if (project.status === 'ready' && project.kind !== 'single-file')
          this.onRepositoryReady?.(project)
      })
      .catch(async (error) => {
        error = storageFailure(error)
        if (error.repositoryAuthenticationRequired && !project.imported)
          project.repositoryAuthenticationRequired = true
        project.status = 'error'
        project.needsPreparation = Boolean(
          project.kind === 'single-file' ||
          project.uploaded ||
          project.imported ||
          (!project.repository &&
            (await exists(path.join(project.root, 'lean-toolchain')))),
        )
        const partialClone =
          controller.signal.aborted && (await this.#partialClone(project))
        if (error.workerCleanup) project.setupCleanupFailed = true
        project.error = error.workerCleanup
          ? error.message
          : controller.signal.aborted
            ? partialClone
              ? 'Project import stopped before cloning finished. Create a new import; the partial files were preserved.'
              : 'Project setup stopped. You can retry when ready.'
            : error.message || 'Project preparation failed'
        if (project.setupRepair?.status === 'running')
          project.setupRepair = {
            ...project.setupRepair,
            status: 'failed',
            message: project.error,
          }
        this.#save(project)
        this.#event(project, 'error', `${project.error}\n`)
      })
      .finally(() => {
        if (allocation && project.setupCleanupFailed)
          this.preparationAllocations.set(project.id, allocation)
        else allocation?.release()
        clearGitCredentials(credentials)
        this.jobs.delete(project.id)
        this.preparationControllers.delete(project.id)
        this.preparationActors.delete(project.id)
        this.#changed(project.id, [], 'project')
      })
    this.jobs.set(project.id, job)
    this.#changed(project.id, [], 'project')
  }

  async prepare(id, owner, { assertIdle = () => {}, ...input } = {}) {
    this.requireEditor(id, owner)
    return this.#locked(id, async () => {
      const project = this.requireEditor(id, owner)
      const credentials = await this.#importCredentials(
        owner,
        input,
        project.repository,
        !project.imported,
      )
      if (project.archivedAt) fail('Project not found', 404)
      if (project.setupCleanupFailed) await this.#cleanupSetupWorkers(project)
      assertIdle()
      if (this.jobs.has(id)) return project
      const allocation = await this.storage?.reserve()
      let handedOff = false
      try {
        this.requireEditor(id, owner)
        assertIdle()
        project.status = 'preparing'
        delete project.needsPreparation
        delete project.error
        delete project.dependencyWarning
        delete project.log
        if (project.setupRepair) {
          project.setupRepairHistory = [
            ...(project.setupRepairHistory || []),
            project.setupRepair,
          ]
          delete project.setupRepair
        }
        this.#save(project)
        this.#beginPrepare(project, credentials, owner, allocation)
        handedOff = true
        return clone(project)
      } finally {
        if (!handedOff) {
          allocation?.release()
          clearGitCredentials(credentials)
        }
      }
    })
  }

  async initializeEnvironment(
    id,
    owner,
    input,
    { assertIdle = () => {} } = {},
  ) {
    this.requireEditor(id, owner)
    return this.#locked(id, async () => {
      const project = this.requireEditor(id, owner)
      if (project.status !== 'needs-setup' || this.jobs.has(id))
        fail(
          'Choose an environment only for an imported repository without Lean setup.',
          409,
        )
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        Object.keys(input).some(
          (key) => !['libraries', 'toolchain'].includes(key),
        )
      )
        fail('Choose the Lean version and libraries for this project.')
      assertIdle()
      const allocation = await this.storage?.reserve()
      let handedOff = false
      try {
        this.requireEditor(id, owner)
        assertIdle()
        // Recover a save interrupted after files were added, or a setup supplied
        // while this page was open. Normal preparation preserves its own pins.
        if (
          (await hasLeanConfiguration(project.root)) ||
          (await this.#detectImportedProject(project, project.root))
        ) {
          project.status = 'preparing'
          delete project.error
          delete project.needsPreparation
          this.#beginPrepare(project, undefined, owner, allocation)
          handedOff = true
          this.#event(
            project,
            'output',
            'Existing Lean configuration detected. Continuing setup with its pinned environment.\n',
          )
          return clone(project)
        }
        const definitions = await this.runtime.templates()
        const selection = projectLibraries(input.libraries, definitions)
        if (!selection)
          fail('Choose the libraries for this project, or Lean basics.')
        const definition = definitions.find(
          (item) => item.id === selection.preset,
        )
        const toolchain = validateToolchain(
          input.toolchain || definition.toolchain,
        )
        if (selection.preset !== 'lean' && toolchain !== definition.toolchain)
          fail('The selected libraries require their compatible Lean version.')
        let template = await this.runtime.templateRoot(selection.preset)
        if (
          template &&
          selection.preset === 'lean' &&
          readDependencyConfiguration(template)['lean-toolchain']?.trim() !==
            toolchain
        )
          template = null
        if (selection.preset !== 'lean' && !template)
          fail(
            'This library is not prepared. Choose an available library or try again later.',
            503,
          )
        const changed = await initializeLeanEnvironment(project.root, {
          template,
          toolchain,
          imports: selection.imports.length ? selection.imports : ['Lean'],
        })
        project.preset = selection.preset
        project.libraries = selection.libraries
        project.toolchain = toolchain
        project.initializedEnvironment = true
        project.environmentFiles = changed
        delete project.error
        delete project.needsPreparation
        project.status = 'preparing'
        this.#save(project)
        this.#beginPrepare(project, undefined, owner, allocation)
        handedOff = true
        this.#event(
          project,
          'output',
          `Added the selected Lean environment. Imported files were preserved.\n`,
        )
        return clone(project)
      } finally {
        if (!handedOff) allocation?.release()
      }
    })
  }

  async stopPreparation(id, owner) {
    const project = this.requireEditor(id, owner)
    this.preparationControllers
      .get(id)
      ?.abort(new Error('Project setup stopped.'))
    if (project.setupCleanupFailed) {
      await this.#locked(id, async () => {
        const current = this.requireEditor(id, owner)
        if (current.setupCleanupFailed) await this.#cleanupSetupWorkers(current)
      })
      this.preparationControllers
        .get(id)
        ?.abort(new Error('Project setup stopped.'))
    }
    await this.jobs.get(id)
    return this.requireEditor(id, owner)
  }

  async #cleanupSetupWorkers(project) {
    if (!this.runtime.stopProject)
      fail(
        'The setup worker could not be stopped. Ask the server administrator to check the worker service before retrying.',
        503,
      )
    // Only retry cleanup for this failed setup. Shared dependency builders have
    // their own roots and must remain available to other projects.
    const roots = new Set([this.repositoryRoot(project), project.root])
    for (const root of roots) await this.runtime.stopProject(root)
    this.preparationAllocations.get(project.id)?.release()
    this.preparationAllocations.delete(project.id)
    delete project.setupCleanupFailed
    this.#save(project)
  }

  repositoryRoot(project) {
    return path.join(this.projectsDir, validateId(project.id))
  }

  async enablePublishing(id, owner, { assertIdle = () => {} } = {}) {
    return this.#locked(id, async () => {
      const project = this.requireEditor(id, owner)
      if (project.archivedAt) fail('Project not found', 404)
      this.#ready(project, true)
      assertIdle()
      project.publishingEnabled = true
      this.#save(project)
      return clone(project)
    })
  }

  async #preparePublishingBranch(project) {
    if (!project.workingBranch || project.publishingBranchPrepared) return
    const root = this.repositoryRoot(project)
    const run = (args) =>
      (this.runtime.runGit || this.runtime.run).call(
        this.runtime,
        root,
        [...GIT_ARGS, ...args],
        {
          network: 'none',
          timeoutMs: 30000,
          signal: this.preparationControllers.get(project.id)?.signal,
        },
      )
    const current = await run(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const currentBranch = current.code === 0 ? current.stdout.trim() : null
    if (!project.publishingBaseBranch)
      project.publishingBaseBranch = await this.#publishingBaseBranch(
        project,
        currentBranch,
        run,
      )
    if (currentBranch !== project.workingBranch) {
      const head = await run(['rev-parse', '--verify', 'HEAD'])
      const refs = await run([
        'for-each-ref',
        '--format=%(refname:strip=2)%00%(objectname)',
        'refs/heads',
      ])
      if (head.code !== 0 || refs.code !== 0)
        fail(
          'The imported Git revision is unavailable. Retry project setup.',
          409,
        )
      const branches = new Map(
        refs.stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => line.split('\0')),
      )
      const existing = branches.get(project.workingBranch)
      const reused = existing === head.stdout.trim()
      const collision =
        existing ||
        [...branches.keys()].some(
          (name) =>
            name.startsWith(project.workingBranch + '/') ||
            project.workingBranch.startsWith(name + '/'),
        )
      if (collision && !reused) {
        const requested = project.workingBranch
        let replacement = `leanflow-${project.id.slice(0, 8)}`
        while (
          [...branches.keys()].some(
            (name) =>
              name === replacement || name.startsWith(replacement + '/'),
          )
        )
          replacement = `leanflow-${randomUUID()}`
        project.workingBranch = replacement
        project.publishingWarning = `The working branch ${requested} conflicts with an existing branch. Using ${replacement} at the imported revision; existing branches are preserved.`
        this.#save(project)
        this.#event(project, 'warning', project.publishingWarning + '\n')
      }
      try {
        await this.#command(
          project,
          [
            ...GIT_ARGS,
            'switch',
            ...(reused ? [] : ['-c']),
            project.workingBranch,
          ],
          30000,
        )
      } catch (error) {
        error.status = 409
        throw error
      }
    }
    project.publishingBranchPrepared = true
    this.#save(project)
    this.#event(
      project,
      'output',
      `Working branch ${project.workingBranch} is ready. No changes have been pushed.\n`,
    )
  }

  async #publishingBaseBranch(project, currentBranch, run) {
    if (project.revision) {
      const fetched = await textFile(
        path.join(this.repositoryRoot(project), '.git', 'FETCH_HEAD'),
        true,
      )
      const requested = project.revision.replace(/^refs\/heads\//, '')
      for (const line of fetched?.content.split('\n') || []) {
        const branch = line.match(
          /^[a-f0-9]{40,64}\t[^\t]*\tbranch '([^']+)' of /,
        )?.[1]
        if (branch === requested) {
          try {
            return validateGitBranch(branch)
          } catch {
            break
          }
        }
      }
    }
    const origin = await run([
      'symbolic-ref',
      '--quiet',
      '--short',
      'refs/remotes/origin/HEAD',
    ])
    const candidate =
      (currentBranch !== project.workingBranch ? currentBranch : null) ||
      (origin.code === 0 ? origin.stdout.trim().replace(/^origin\//, '') : null)
    try {
      return validateGitBranch(candidate)
    } catch {
      return undefined
    }
  }

  async upload(id, owner, input) {
    const project = this.requireEditor(id, owner)
    this.#ready(project)
    const files = uploadedFiles(input, (value) =>
      relativeFile(value, { write: true }),
    )
    return this.#locked(id, async () => {
      this.requireEditor(id, owner)
      if (files.some((file) => CONFIGURATION_FILES.has(file.path)))
        this.assertConfigurationIdle?.(id, owner)
      for (const file of files)
        if (
          await exists(await guarded(project.root, file.path, { write: true }))
        )
          fail(
            `A file named ${file.path} already exists. Rename it before uploading; existing files are preserved.`,
            409,
          )
      return this.#applyLocked(
        project,
        files.map((file) => ({
          path: file.path,
          beforeHash: null,
          before: null,
          after: file.content,
        })),
        'uploaded',
        () => this.requireEditor(id, owner),
      )
    })
  }

  async gitFilePath(id, owner, filename) {
    const project = this.get(id, owner)
    const relative = relativeFile(filename, { write: true })
    const stat = await exists(
      await guarded(project.root, relative, { write: true }),
    )
    if (stat && !stat.isFile())
      fail('Only regular project files can be committed.', 403)
    return relative
  }

  async #repairPreparation(project, cause, signal) {
    const attempt = randomUUID()
    const container = path.join(this.dataDir, 'setup-repairs', attempt)
    const candidate = path.join(container, 'workspace')
    await fs.mkdir(container, { recursive: true, mode: 0o700 })
    project.setupRepair = {
      id: attempt,
      status: 'running',
      startedAt: new Date().toISOString(),
      message:
        'Automatic setup failed. Lemex is repairing the project configuration.',
    }
    this.#setupPhase(project, 'repairing-setup')
    this.#save(project)
    this.#event(
      project,
      'setup-repair',
      `${project.setupRepair.message}\nOriginal error: ${cause.message}\n`,
    )
    await fs.mkdir(candidate, { mode: 0o700 })
    try {
      await this.runtime.claimTemporaryWorkspace?.(candidate)
      await this.#repairCandidate(project, {
        cause,
        signal,
        container,
        candidate,
      })
    } finally {
      try {
        if (this.runtime.releaseTemporaryWorkspace)
          await this.runtime.releaseTemporaryWorkspace(candidate)
        else await removeDisposableTree(candidate)
      } catch (error) {
        console.warn('Deferred setup workspace cleanup:', error.message)
      }
    }
  }

  async #repairCandidate(project, { cause, signal, container, candidate }) {
    await copyWorkspace(project.root, candidate, {
      omitFiles: ['.lake'],
      signal,
    })
    signal.throwIfAborted()
    const allowed = new Set(PROJECT_CONFIGURATION_FILES)
    const before = new Map()
    for (const entry of await this.#walk(candidate, {
      includeLinks: true,
      limit: Infinity,
      signal,
    }))
      before.set(
        entry.path,
        entry.link === undefined
          ? {
              hash: await fileHash(
                await guarded(candidate, entry.path),
                signal,
              ),
            }
          : { link: entry.link },
      )
    signal.throwIfAborted()
    await this.setupRepair({
      owner: this.preparationActors.get(project.id) || project.owner,
      root: candidate,
      project: { name: project.name, toolchain: project.toolchain },
      error: cause.message,
      signal,
      onOutput: (message) => this.#event(project, 'setup-repair', message),
      onProgress: (phase) => this.#setupPhase(project, phase),
      onActivity: (activity) => {
        project.setupRepair.activity = activity
        this.#save(project)
      },
    })
    signal.throwIfAborted()
    // Evaluate repaired configuration in the disposable copy before admitting
    // it. Lake files are executable; include any evaluation-time source edits
    // in the integrity comparison below, and create the lockfile here.
    this.#setupPhase(project, 'validating-repair')
    const repairedToolchain = validateToolchain(
      (
        await textFile(await guarded(candidate, 'lean-toolchain'))
      ).content.trim(),
    )
    const originalToolchain = await textFile(
      await guarded(project.root, 'lean-toolchain'),
      true,
    )
    if (
      originalToolchain &&
      /^leanprover\/lean4:v4\.\d+\.\d+(?:-rc\d+)?$/.test(
        originalToolchain.content.trim(),
      ) &&
      originalToolchain.content.trim() !== repairedToolchain
    )
      fail(
        'Setup repair changed the pinned Lean release. The original environment was preserved.',
        409,
      )
    await validateDependencyLayout(
      await this.#dependencyConfiguration({ root: candidate }),
    )
    await this.#prepareToolchain(repairedToolchain, { signal })
    const commands = []
    if (!(await exists(path.join(candidate, 'lake-manifest.json'))))
      commands.push(['lake', 'update'])
    commands.push(['lake', 'env', 'lean', '--version'])
    for (const args of commands) {
      const onOutput = (message) =>
        this.#event(project, 'setup-repair', message)
      const checked = await runSetupStep(
        `Testing repair: ${setupCommandLabel(args)}`,
        () =>
          runPinnedLake(this.runtime, candidate, args, {
            signal,
            network: 'bridge',
            timeoutMs: 900000,
            onOutput,
          }),
        { onOutput, signal },
      )
      signal.throwIfAborted()
      if (checked.code !== 0)
        throw new Error(
          `Repaired setup did not pass its isolated environment check: ${(checked.stderr || checked.stdout || '').slice(-2000)}`,
        )
    }
    const repairedConfiguration = await this.#dependencyConfiguration({
      root: candidate,
    })
    let repairedManifest = null,
      originalManifest = null
    try {
      repairedManifest = JSON.parse(repairedConfiguration['lake-manifest.json'])
    } catch {
      /* Checked by Lake. */
    }
    try {
      originalManifest = JSON.parse(
        (
          await textFile(
            await guarded(project.root, 'lake-manifest.json'),
            true,
          )
        )?.content,
      )
    } catch {
      /* Missing or invalid lockfiles can be repaired. */
    }
    this.#assertRepairDependencyPins(originalManifest, repairedManifest)
    for (const command of dependencyCacheCommands(repairedManifest, {
      toolchain: repairedToolchain,
    })) {
      await runDependencyCache(this.runtime, candidate, command, {
        signal,
        network: 'bridge',
        timeoutMs: 5400000,
        onOutput: (message) => this.#event(project, 'setup-repair', message),
      })
    }
    const repairBuildPlan = await this.runtime.dependencyBuildPlan?.(
      candidate,
      {
        signal,
        onOutput: (message) => this.#event(project, 'setup-repair', message),
      },
    )
    for (const target of dependencyBuildTargets(repairedManifest, {
      includeInherited: true,
      includeMathlib: true,
    })) {
      const onOutput = (message) =>
        this.#event(project, 'setup-repair', message)
      const built = await runSetupStep(
        `Testing repair: building dependency ${target.replace(/^@/, '')}`,
        () =>
          runPinnedLake(
            this.runtime,
            candidate,
            dependencyBuildCommand(target, repairBuildPlan),
            {
              signal,
              network: 'bridge',
              timeoutMs: 1800000,
              onOutput,
            },
          ),
        { onOutput, signal },
      )
      signal.throwIfAborted()
      if (built.code !== 0)
        throw new Error(
          `Repaired setup could not build dependency ${target}: ${(built.stderr || built.stdout || '').slice(-2000)}`,
        )
    }
    await this.runtime.inheritDependencies?.(candidate, candidate)
    await this.#checkProjectEnvironment({ ...project, root: candidate }, signal)
    const finalConfiguration = await this.#dependencyConfiguration({
      root: candidate,
    })
    if (
      originalToolchain &&
      /^leanprover\/lean4:v4\.\d+\.\d+(?:-rc\d+)?$/.test(
        originalToolchain.content.trim(),
      ) &&
      finalConfiguration['lean-toolchain']?.trim() !==
        originalToolchain.content.trim()
    )
      fail(
        'Setup repair changed the pinned Lean release. The original environment was preserved.',
        409,
      )
    let finalManifest = null
    try {
      finalManifest = JSON.parse(finalConfiguration['lake-manifest.json'])
    } catch {
      /* Validated by the environment check. */
    }
    this.#assertRepairDependencyPins(originalManifest, finalManifest)
    const after = new Map(
      (
        await this.#walk(candidate, {
          includeLinks: true,
          limit: Infinity,
          signal,
        })
      ).map((entry) => [entry.path, entry]),
    )
    const changes = []
    for (const filename of new Set([...before.keys(), ...after.keys()])) {
      const previous = before.get(filename),
        entry = after.get(filename)
      const changed =
        previous?.link !== entry?.link ||
        (entry?.link === undefined &&
          previous?.hash !==
            (entry
              ? await fileHash(await guarded(candidate, filename), signal)
              : undefined))
      if (!changed) continue
      if (!allowed.has(filename) || entry?.link !== undefined)
        fail(
          `Setup repair tried to change ${filename}. Source files were preserved; only Lake configuration and lean-toolchain changes are accepted.`,
          409,
        )
      const original = await textFile(
        await guarded(project.root, filename, { write: true }),
        true,
      )
      const beforeHash = previous?.hash ?? null
      if ((original?.hash ?? null) !== beforeHash)
        fail(
          `Setup configuration ${filename} changed during repair. Your current files were preserved. Retry setup with the current configuration.`,
          409,
        )
      changes.push({
        path: filename,
        mode: original?.mode ?? 0o600,
        beforeHash,
        before: original?.content ?? null,
        after: entry
          ? (await textFile(await guarded(candidate, filename))).content
          : null,
      })
    }
    const pinned = await textFile(await guarded(candidate, 'lean-toolchain'))
    validateToolchain(pinned.content.trim())
    if (
      !(await exists(path.join(candidate, 'lakefile.lean'))) &&
      !(await exists(path.join(candidate, 'lakefile.toml')))
    )
      fail('Setup repair did not produce a Lake project configuration.')
    const actor = this.preparationActors.get(project.id) || project.owner
    const repairId = project.setupRepair.id
    const authorize = () => {
      signal.throwIfAborted()
      const current = this.requireEditor(project.id, actor)
      if (
        current.root !== project.root ||
        current.status !== 'preparing' ||
        current.setupRepair?.id !== repairId
      )
        fail(
          'Project setup changed during repair. Retry setup with the current files.',
          409,
        )
    }
    await this.#locked(project.id, async () => {
      authorize()
      // Validate the whole configuration used by the isolated check, including
      // files the agent left unchanged. Never combine a repair with a newer edit.
      for (const filename of allowed) {
        const original = await textFile(
          await guarded(project.root, filename, { write: true }),
          true,
        )
        if ((original?.hash ?? null) !== (before.get(filename)?.hash ?? null))
          fail(
            `Setup configuration ${filename} changed during repair. Your current files were preserved. Retry setup with the current configuration.`,
            409,
          )
      }
      authorize()
      // Retain the familiar repair record outside writable worker mounts. The
      // transaction separately fsyncs original bytes, stages every replacement,
      // and recovers the whole configuration after an interrupted commit.
      const record = await fs.open(
        path.join(container, 'changes.json'),
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      )
      try {
        await record.writeFile(
          JSON.stringify({
            projectId: project.id,
            createdAt: new Date().toISOString(),
            changes,
          }),
        )
        await record.sync()
      } finally {
        await record.close()
      }
      const directory = await fs.open(
        container,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
      try {
        await directory.sync()
      } finally {
        await directory.close()
      }
      authorize()
      if (changes.length) {
        // Persist the intended protected configuration before any file commit.
        // Recovery retains this marker only when the committed bytes match it.
        project.repairedConfiguration = true
        project.repairedConfigurationDigest =
          configurationDigest(finalConfiguration)
        this.#save(project)
        await this.transactions.apply(project, changes, { authorize })
      }
    })
    project.setupRepair.changes = changes.map((change) => change.path)
    if (changes.length) {
      project.repairedConfiguration = true
      project.repairedConfigurationDigest =
        configurationDigest(finalConfiguration)
    }
    project.setupRepair.message = changes.length
      ? 'Lemex updated setup files. Checking the Lean environment again.'
      : 'Lemex checked setup without changing configuration. Checking the original project again.'
    this.#save(project)
    this.#event(
      project,
      'setup-repair',
      `${project.setupRepair.message}\nChanged: ${project.setupRepair.changes.join(', ')}\n`,
    )
  }

  async #partialClone(project) {
    return Boolean(
      project.repository &&
      !project.repositoryCloned &&
      !project.imported &&
      (await fs.readdir(this.repositoryRoot(project))).length > 0,
    )
  }

  async #importRepository(project, checkout, entries, credentials) {
    if (project.imported) return
    if (entries.length && !project.repositoryCloned)
      fail(
        'An interrupted import left project files. Create a new import to preserve these files safely.',
        409,
      )
    if (project.repositoryCloned)
      await this.#clearInterruptedImportLocks(project, checkout)
    else {
      this.#setupPhase(project, 'cloning-repository')
      project.repository = await cloneRepository(project.repository, {
        signal: this.preparationControllers.get(project.id)?.signal,
        validateRepository: (url) => validateRepository(url, this.resolveHost),
        isEmpty: async () => (await fs.readdir(checkout)).length === 0,
        onOutput: (message) => this.#event(project, 'output', message),
        run: (url) =>
          this.#repositoryCommand(
            project,
            [
              'clone',
              ...(credentials.token ? [] : ['--depth=1']),
              '--no-recurse-submodules',
              '--',
              url,
              '.',
            ],
            credentials,
          ),
      })
      // A completed clone survives a failed or stopped revision fetch. Retry
      // continues from here without deleting files or cloning over them.
      project.repositoryCloned = true
      this.#save(project)
    }
    if (project.revision) {
      this.#setupPhase(project, 'selecting-revision')
      await validateRepository(project.repository, this.resolveHost)
      try {
        await this.#repositoryCommand(
          project,
          [
            'fetch',
            ...(credentials.token ? [] : ['--depth=1']),
            '--',
            project.repository,
            project.revision,
          ],
          credentials,
        )
      } catch (error) {
        if (
          /couldn't find remote ref|not our ref|unadvertised object|not a valid object/i.test(
            error.message,
          )
        )
          throw new WorkspaceError(
            `Revision ${project.revision} was not found. Create a new import with an existing branch, tag, or full commit hash.\n${error.message}`,
          )
        throw repositoryAccessError(error)
      }
      await this.#command(project, [
        ...GIT_ARGS,
        'checkout',
        '--detach',
        'FETCH_HEAD',
      ])
    }
    project.imported = true
    delete project.repositoryAuthenticationRequired
    clearGitCredentials(credentials)
    this.#save(project)
  }

  async #clearInterruptedImportLocks(project, checkout) {
    if (
      [...(this.runtime.children || [])].some(
        (child) => child.workspaceRoot === checkout,
      )
    )
      fail(
        'A repository worker is still running. Stop setup and retry after it has stopped.',
        503,
      )
    const git = path.join(checkout, '.git')
    const directory = await fs.lstat(git)
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      (await fs.realpath(git)) !== git
    )
      fail(
        'The incomplete checkout has unsafe Git metadata. Create a new import; its files were preserved.',
        409,
      )
    // This checkout has never been admitted for editing. Only these generated
    // locks can belong to the stopped fetch/checkout; preserve all other files.
    for (const name of ['shallow.lock', 'index.lock']) {
      const filename = path.join(git, name)
      const lock = await exists(filename)
      if (!lock) continue
      if (!lock.isFile() || lock.nlink !== 1)
        fail(
          'An interrupted Git lock is not a regular file. Create a new import; its files were preserved.',
          409,
        )
      await fs.unlink(filename)
      this.#event(
        project,
        'output',
        `Removed interrupted Git lock ${name} before resuming the import.\n`,
      )
    }
  }

  async #repositoryCommand(project, args, credentials) {
    if (!credentials.token)
      return this.#command(
        project,
        [...GIT_ARGS, ...args],
        900000,
        'bridge',
        {},
        {
          emptyRepositoryClone: args[0] === 'clone',
        },
      )
    const { pin } = await gitHttpsDestination(project.repository, {
      validateRepository,
      resolveHost: this.resolveHost,
    })
    const onOutput = (message) => this.#event(project, 'output', message)
    const signal = this.preparationControllers.get(project.id)?.signal
    const result = await runSetupStep(
      setupCommandLabel([...GIT_ARGS, ...args], { gitCommand: args[0] }),
      () =>
        runAuthenticatedRepositoryGit({
          runtime: this.runtime,
          dataDir: this.dataDir,
          root: this.repositoryRoot(project),
          args: [...pin, ...args],
          credentials,
          emptyRepositoryClone: args[0] === 'clone',
          signal,
        }),
      { onOutput, signal },
    )
    if (result.timedOut || result.cancelled)
      throw Object.assign(
        new Error(
          `Repository ${args[0] === 'clone' ? 'clone' : 'revision fetch'} ${result.timedOut ? 'reached its 15-minute time limit' : 'was cancelled'}. ` +
            (args[0] === 'clone'
              ? 'Any partial files were preserved. Create a new import or upload the project files.'
              : 'Retry setup with a fresh token to resume the completed clone.'),
        ),
        { infrastructure: true },
      )
    if (result.code !== 0)
      throw Object.assign(
        new Error(
          `Git repository access failed: ${(result.stderr || result.stdout || '').slice(-4000)}`,
        ),
        { infrastructure: true },
      )
    return result
  }

  async #initializeRepository(project) {
    if (
      !project.repository &&
      !(await exists(path.join(this.repositoryRoot(project), '.git')))
    ) {
      if (!(await exists(path.join(project.root, '.gitignore'))))
        await fs
          .writeFile(path.join(project.root, '.gitignore'), '.lake/\n', {
            mode: 0o600,
            flag: 'wx',
          })
          .catch((error) => {
            if (error.code !== 'EEXIST') throw error
          })
      await this.#command(
        project,
        [...GIT_ARGS, 'init', '--template=', '-b', 'main'],
        30000,
      )
    }
  }

  async #command(
    project,
    args,
    timeoutMs = 900000,
    network = 'none',
    env = {},
    {
      emptyRepositoryClone = false,
      queue = true,
      signal = this.preparationControllers.get(project.id)?.signal,
    } = {},
  ) {
    const label = setupCommandLabel(args, { gitCommand: args[GIT_ARGS.length] })
    const run =
      args[0] === 'git'
        ? (this.runtime.runGit || this.runtime.run).bind(this.runtime)
        : runPinnedLake.bind(null, this.runtime)
    const onOutput = (output) =>
      this.#event(
        project,
        'output',
        typeof output === 'string'
          ? output
          : output?.text || output?.data || '',
      )
    const result = await runSetupStep(
      label,
      () =>
        run(
          args[0] === 'git' ? this.repositoryRoot(project) : project.root,
          args,
          {
            timeoutMs,
            network,
            emptyRepositoryClone,
            queue,
            signal,
            ...(args[0] !== 'git' && project.repairedConfiguration
              ? {
                  readOnlyWorkspace: true,
                  writeLakeCache: true,
                  writePrivateDependencyCache: true,
                }
              : {}),
            env: {
              GIT_TERMINAL_PROMPT: '0',
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_LFS_SKIP_SMUDGE: '1',
              ...env,
            },
            onOutput: label ? onOutput : undefined,
          },
        ),
      { onOutput, signal },
    )
    if (result.code !== 0)
      throw Object.assign(
        new Error(
          [
            setupFailureMessage(result),
            `${args[0]} failed (exit ${result.code}): ${(result.stderr || result.stdout || '').slice(-2000)}`,
          ]
            .filter(Boolean)
            .join('\n'),
        ),
        { infrastructure: setupInfrastructureFailure(result) },
      )
    return result
  }

  #assertRepairDependencyPins(original, repaired) {
    if (changedDependencyPin(original, repaired))
      fail(
        'Setup repair changed a pinned dependency source or revision. The original lockfile was preserved.',
        409,
      )
  }

  async #dependencyConfiguration(project) {
    const configuration = {}
    for (const name of [
      'lean-toolchain',
      'lake-manifest.json',
      'lakefile.lean',
      'lakefile.toml',
    ]) {
      const file = await textFile(await guarded(project.root, name), true)
      if (file) configuration[name] = file.content
    }
    return configuration
  }

  async #sharedDependencies(project, signal) {
    if (!this.runtime.prepareSharedDependencies) return null
    const configuration = await this.#dependencyConfiguration(project)
    let shared
    try {
      shared = await this.runtime.prepareSharedDependencies(project.root, {
        owner: this.preparationActors.get(project.id) || project.owner,
        toolchain: project.toolchain,
        configuration,
        signal,
        validateRepository: (url) => this.#validateDependencyRepository(url),
        onOutput: (message) => {
          if (!signal?.aborted)
            this.#event(
              project,
              'output',
              typeof message === 'string' ? message : message?.text || '',
            )
        },
      })
    } catch (error) {
      signal?.throwIfAborted()
      // A private retry has the same resource and repository requirements.
      // Keep the actionable failure and avoid repeating that expensive work.
      if (error.infrastructure || error.repositoryValidation) throw error
      this.#event(
        project,
        'warning',
        `Shared dependency preparation failed: ${error.message}\nContinuing with a private environment.\n`,
      )
      return null
    }
    signal?.throwIfAborted()
    if (!shared) return null
    const current = await this.#dependencyConfiguration(project)
    if (configurationDigest(current) !== configurationDigest(configuration))
      fail(
        'The project configuration changed during dependency preparation. Retry preparation with the current files.',
        409,
      )
    await this.runtime.inheritDependencies(shared.root, project.root)
    this.#event(
      project,
      'output',
      shared.reused
        ? 'Using the shared, verified dependency cache.\n'
        : 'Prepared a shared, verified dependency cache.\n',
    )
    return shared
  }

  async #validateDependencyRepository(url) {
    try {
      return await validateRepository(url, this.resolveHost)
    } catch (error) {
      error.repositoryValidation = true
      throw error
    }
  }

  async #validateDependencyRepositories(project) {
    await validateDependencyLayout(await this.#dependencyConfiguration(project))
    const file = await textFile(
      await guarded(project.root, 'lake-manifest.json'),
      true,
    )
    if (!file) return
    let manifest
    try {
      manifest = JSON.parse(file.content)
    } catch {
      return
    } // Lake reports malformed lockfiles.
    for (const dependency of Array.isArray(manifest?.packages)
      ? manifest.packages
      : [])
      if (dependency?.type === 'git')
        await this.#validateDependencyRepository(dependency.url)
  }

  async #checkProjectEnvironment(project, signal) {
    const configuration = await this.#dependencyConfiguration(project)
    let manifest = null
    try {
      manifest = JSON.parse(configuration['lake-manifest.json'])
    } catch {
      /* Lean-only projects can have no dependencies. */
    }
    const imports = projectEnvironmentImports(project, manifest)
    this.#event(
      project,
      'output',
      `Checking that ${imports.join(', ')} are ready for proofs.\n`,
    )
    const onOutput = (message) => this.#event(project, 'output', message)
    const result = await runSetupStep(
      'Testing library imports with Lean',
      () =>
        runPinnedLake(
          this.runtime,
          project.root,
          ['lake', 'env', 'lean', '--stdin'],
          {
            input: environmentSmokeProof(imports),
            signal,
            network: 'none',
            timeoutMs: 180000,
            readOnlyWorkspace: true,
            writeLakeCache: true,
            onOutput: (message) =>
              this.#event(
                project,
                'output',
                typeof message === 'string' ? message : message?.text || '',
              ),
          },
        ),
      { onOutput, signal },
    )
    signal?.throwIfAborted()
    if (result.code !== 0)
      throw Object.assign(
        new Error(
          `The project environment is not ready (${imports.join(', ')}). ${(result.stderr || result.stdout || 'The import check failed.').slice(-2000)}`,
        ),
        {
          setupEnvironment: true,
          infrastructure: setupInfrastructureFailure(result),
        },
      )
  }

  async #checkEditorImports(project, options = {}) {
    const result = await runSetupStep(
      'Checking project module imports',
      async () => {
        const readiness = await checkEditorImports(this.runtime, project.root, {
          ...options,
          onOutput: undefined,
        })
        return { ...readiness, code: readiness.ready ? 0 : 1 }
      },
      options,
    )
    if (!result.ready) {
      project.setupBuildStatus = 'warnings'
      project.buildWarning = [project.buildWarning, result.message]
        .filter(Boolean)
        .join('\n')
      this.#event(project, 'warning', result.message + '\n')
    } else this.#event(project, 'output', result.message + '\n')
    return result
  }

  async refreshEditorImports(id, owner, { signal, onOutput } = {}) {
    const project = this.requireEditor(id, owner)
    this.#ready(project)
    if (project.kind === 'single-file') return { ready: true, message: '' }
    let fingerprint = await this.checkFingerprint(id, owner, { signal })
    let pending = this.editorImportBuilds.get(id)
    while (
      pending &&
      (!pending.build.active || pending.fingerprint !== fingerprint)
    ) {
      // Only one rebuild may write to a project's Lake cache at a time.
      // After it releases the cache, fingerprint the latest saved files.
      await waitFor(
        pending.build.task.catch(() => {}),
        signal,
      )
      fingerprint = await this.checkFingerprint(id, owner, { signal })
      pending = this.editorImportBuilds.get(id)
    }
    const current = this.requireEditor(id, owner, { details: false })
    this.#ready(current)
    signal?.throwIfAborted()
    if (!pending) {
      const listeners = new Set()
      const build = new SharedSourceRead((buildSignal) =>
        this.#buildEditorImports(current, fingerprint, {
          signal: buildSignal,
          onOutput: (text) => {
            for (const listener of listeners) listener(text)
          },
        }).finally(() => this.editorImportBuilds.delete(id)),
      )
      pending = { fingerprint, build, listeners }
      this.editorImportBuilds.set(id, pending)
    }
    const listener = (text) => {
      if (
        onOutput &&
        !signal?.aborted &&
        ['editor', 'admin'].includes(this.memberships.role(id, owner))
      )
        onOutput(text)
    }
    pending.listeners.add(listener)
    try {
      const readiness = await pending.build.wait(signal)
      signal?.throwIfAborted()
      this.requireEditor(id, owner, { details: false })
      return readiness
    } finally {
      pending.listeners.delete(listener)
    }
  }

  async #buildEditorImports(project, fingerprint, { signal, onOutput }) {
    const id = project.id
    // Build saved sources in their own cache. Candidate artifacts are untrusted
    // inputs and belong to a different workspace. Keep the source mount read only
    // and do not hold a workspace lock while waiting for a worker or compiler.
    let changed = false
    const stopWatching = this.watchSourceChanges(id, () => {
      changed = true
    })
    try {
      return await this.#compileEditorImports(project, fingerprint, {
        signal,
        onOutput,
        changed: () => changed,
      })
    } finally {
      stopWatching()
    }
  }

  async #compileEditorImports(
    project,
    fingerprint,
    { signal, onOutput, changed },
  ) {
    const id = project.id
    let readiness
    try {
      const requiredImports = await this.runtime.projectImportRequirements?.(
        project.root,
        { signal },
      )
      const plan = requiredImports?.length
        ? await this.runtime.dependencyBuildPlan?.(project.root, {
            signal,
            requiredImports,
            includeRoot: true,
            onOutput,
          })
        : null
      const configuration = await this.#dependencyConfiguration(project)
      const manifest = JSON.parse(configuration['lake-manifest.json'] || 'null')
      const build = await runPinnedLake(
        this.runtime,
        project.root,
        projectBuildCommand(manifest, plan),
        {
          network: 'none',
          readOnlyWorkspace: true,
          writeLakeCache: true,
          timeoutMs: Math.min(this.setupBuildTimeoutMs, 180000),
          signal,
          onOutput,
        },
      )
      signal?.throwIfAborted()
      readiness =
        build.code === 0
          ? await checkEditorImports(this.runtime, project.root, {
              signal,
            })
          : {
              ready: false,
              message:
                'Saved files need a successful project build before all imports can load in the editor. Fix the build errors and run Check project, then Restart Lean.',
            }
    } catch {
      signal?.throwIfAborted()
      readiness = {
        ready: false,
        message:
          'Editor imports could not be rebuilt. Run Check project to inspect the failure, then Restart Lean.',
      }
    }
    signal?.throwIfAborted()
    return this.#locked(id, async () => {
      const current = this.#record(id)
      if (current.archivedAt || project.root !== current.root)
        fail('Project not found', 404)
      this.#ready(current)
      if (
        changed() ||
        fingerprint !== (await sourceFingerprint(current.root, { signal }))
      )
        readiness = {
          ready: false,
          message:
            'Saved files changed while editor imports were being built. Run Check project for the latest files, then Restart Lean.',
        }
      signal?.throwIfAborted()
      current.setupBuildStatus = readiness.ready ? 'passed' : 'warnings'
      if (readiness.ready) {
        current.editorImportsVersion = (current.editorImportsVersion || 0) + 1
        delete current.buildWarning
      } else current.buildWarning = readiness.message
      this.#save(current)
      this.#event(
        current,
        readiness.ready ? 'output' : 'warning',
        readiness.ready
          ? 'Saved project modules are ready for editor imports.\n'
          : readiness.message + '\n',
      )
      if (readiness.ready)
        this.#notifyChanges({
          projectId: id,
          paths: [],
          kind: 'editor-imports',
        })
      return readiness
    })
  }

  #importWarning(project, message) {
    if (project.importWarning?.includes(message)) return
    project.importWarning = [project.importWarning, message]
      .filter(Boolean)
      .join('\n')
    this.#save(project)
    this.#event(project, 'warning', message + '\n')
  }

  #detectImportedProject(project, root) {
    return detectProjectDirectory(root, {
      onWarning: (message) => this.#importWarning(project, message),
    })
  }

  async #prepareProject(project, credentials) {
    if (project.repairedConfiguration) {
      const digest = configurationDigest(
        await this.#dependencyConfiguration(project),
      )
      if (!project.repairedConfigurationDigest)
        project.repairedConfigurationDigest = digest
      else if (project.repairedConfigurationDigest !== digest) {
        delete project.repairedConfiguration
        delete project.repairedConfigurationDigest
      }
    }
    let presetImport =
      project.initializedEnvironment && !project.customEnvironment
    if (presetImport) {
      const template = await this.runtime.templateRoot(project.preset)
      if (
        template &&
        configurationDigest(readDependencyConfiguration(template)) ===
          configurationDigest(readDependencyConfiguration(project.root))
      )
        await this.runtime.inheritDependencies?.(template, project.root)
      else {
        await this.runtime.clearInheritedDependencies?.(project.root, {
          force: true,
        })
        presetImport = false
      }
    }
    this.preparationControllers.get(project.id)?.signal.throwIfAborted()
    this.#setupPhase(project, 'reading-project')
    this.#event(project, 'preparing', 'Preparing the project environment.\n')
    if (project.customEnvironment && !project.repository && !project.uploaded) {
      const template = await this.runtime.templateRoot(project.preset)
      if (
        template &&
        configurationDigest(readDependencyConfiguration(template)) ===
          configurationDigest(readDependencyConfiguration(project.root))
      ) {
        delete project.customEnvironment
        await this.runtime.inheritDependencies?.(template, project.root)
      }
    }
    if (
      (!presetImport && (project.repository || project.uploaded)) ||
      project.customEnvironment
    )
      await this.runtime.clearInheritedDependencies?.(project.root, {
        force: project.customEnvironment === true,
      })
    const checkout = this.repositoryRoot(project)
    const prepared =
      project.kind === 'single-file' && !project.customEnvironment
        ? this.runtime.preparedPresetEnvironment?.(project.preset)
        : null
    if (
      project.kind === 'single-file' &&
      !project.customEnvironment &&
      this.runtime.preparedPresetEnvironment &&
      !prepared
    )
      fail(
        'Mathlib Playground is being prepared or needs a new check. Retry Mathlib preparation, then open this playground again.',
        503,
      )
    const entries = await fs.readdir(checkout)
    if (project.repository)
      try {
        await this.#importRepository(project, checkout, entries, credentials)
      } finally {
        clearGitCredentials(credentials)
      }
    else if (
      !project.repository &&
      (!entries.length ||
        (project.kind === 'single-file' && !project.presetInitialized))
    ) {
      let template = await this.runtime.templateRoot(project.preset)
      if (template && project.preset === 'lean') {
        const cachedToolchain = (
          await textFile(await guarded(template, 'lean-toolchain'))
        ).content.trim()
        if (cachedToolchain !== project.toolchain) template = null
      }
      if (template) {
        const inherit = typeof this.runtime.inheritDependencies === 'function'
        await copyWorkspace(template, project.root, {
          omitDependencies: inherit,
          omitFiles: project.kind === 'single-file' ? ['Main.lean'] : [],
        })
        if (inherit)
          await this.runtime.inheritDependencies(template, project.root)
        if (project.libraries?.length && project.kind !== 'single-file') {
          const selection = projectLibraries(
            project.libraries,
            await this.runtime.templates(),
          )
          await fs.writeFile(
            path.join(project.root, 'Main.lean'),
            `${selection.imports.map((name) => `import ${name}`).join('\n')}\n\ntheorem addition_commutes (a b : Nat) : a + b = b + a := by\n  exact Nat.add_comm a b\n`,
            { mode: 0o600 },
          )
        }
      } else {
        if (project.preset !== 'lean')
          fail(
            `The ${project.preset} preset is still being installed. Retry after the preset becomes ready.`,
            503,
          )
        await fs.writeFile(
          path.join(project.root, 'lean-toolchain'),
          `${project.toolchain}\n`,
          { mode: 0o600 },
        )
        await fs.writeFile(
          path.join(project.root, 'lakefile.toml'),
          leanBasicsLakefile,
          { mode: 0o600 },
        )
        await fs.writeFile(
          path.join(project.root, 'Main.lean'),
          '-- Welcome to your Lean workspace.\n\ntheorem hello_lean (n : Nat) : n + 0 = n := by\n  simp\n',
          { mode: 0o600 },
        )
      }
      if (project.kind === 'single-file') {
        project.presetInitialized = true
        this.#save(project)
      }
    }
    if (project.repository || project.uploaded) {
      if (!project.subdirectory)
        project.subdirectory = await this.#detectImportedProject(
          project,
          checkout,
        )
      let selected = project.subdirectory
        ? await guarded(checkout, projectDirectory(project.subdirectory))
        : checkout
      if (!(await exists(selected))?.isDirectory())
        fail('The selected project subdirectory was not found.', 404)
      if (selected !== checkout && !(await hasLeanConfiguration(selected))) {
        const nested = await this.#detectImportedProject(project, selected)
        if (nested) {
          project.subdirectory = [project.subdirectory, nested]
            .filter(Boolean)
            .join('/')
          selected = await guarded(
            checkout,
            projectDirectory(project.subdirectory),
          )
        }
      }
      if (selected !== project.root)
        this.#event(
          project,
          'output',
          `Using Lean project in ${project.subdirectory}.\n`,
        )
      project.root = selected
      this.#save(project)
      if (!(await hasLeanConfiguration(project.root))) {
        if (await exists(path.join(checkout, '.gitmodules')))
          this.#importWarning(
            project,
            'Git submodules were not imported. If the Lean project is in a submodule, import that repository directly. Otherwise, choose a new Lean environment for these files.',
          )
        project.status = 'needs-setup'
        delete project.error
        delete project.needsPreparation
        delete project.toolchain
        this.#save(project)
        this.#event(
          project,
          'output',
          'Repository imported. Choose a Lean version and libraries to start formalizing its contents.\n',
        )
        return
      }
    }
    await this.#preparePublishingBranch(project)
    if (
      prepared &&
      configurationDigest(readDependencyConfiguration(project.root)) ===
        prepared.configuration
    ) {
      await this.#initializeRepository(project)
      this.preparationControllers.get(project.id)?.signal.throwIfAborted()
      project.status = 'ready'
      project.setupBuildStatus = 'reused'
      delete project.needsPreparation
      delete project.error
      this.#save(project)
      this.#event(
        project,
        'ready',
        'Mathlib Playground ready. Reused the verified, prepared Mathlib environment.\n',
      )
      return
    }
    if (prepared)
      fail(
        'The prepared Mathlib environment changed. Retry Mathlib preparation, then retry this playground.',
        503,
      )
    const toolchainFile = await guarded(project.root, 'lean-toolchain')
    const pinned = await textFile(toolchainFile, true)
    if (!pinned)
      fail(
        'This repository has no lean-toolchain file. Add a pinned Lean 4 toolchain before retrying.',
      )
    const toolchain = validateToolchain(pinned.content.trim())
    if (
      !project.repository &&
      !project.uploaded &&
      project.preset !== 'lean' &&
      project.toolchain &&
      project.toolchain !== toolchain
    )
      fail(
        'The selected toolchain does not match the cached preset. Use a custom Lean project for another version.',
      )
    project.toolchain = toolchain
    this.#setupPhase(project, 'preparing-lean')
    const signal = this.preparationControllers.get(project.id)?.signal
    // A shared toolchain download may serve another project. Stop this wait
    // immediately without killing that shared download or changing its cache.
    await runSetupStep(
      `Preparing Lean ${toolchain.replace('leanprover/lean4:', '')}`,
      () =>
        this.#prepareToolchain(toolchain, {
          signal,
          onOutput: (message) => {
            if (!signal?.aborted) this.#event(project, 'output', message)
          },
        }),
      {
        onOutput: (message) => this.#event(project, 'output', message),
        signal,
      },
    )
    this.preparationControllers.get(project.id)?.signal.throwIfAborted()
    // Existing lockfiles are authoritative. Lake fetches missing packages using
    // the pinned manifest when evaluating its environment.
    this.#setupPhase(project, 'preparing-dependencies')
    await this.#validateDependencyRepositories(project)
    if (!(await exists(path.join(project.root, 'lake-manifest.json'))))
      await this.#command(project, ['lake', 'update'], 900000, 'bridge')
    let selectedTemplate = presetImport
      ? await this.runtime.templateRoot(project.preset)
      : null
    if (
      selectedTemplate &&
      configurationDigest(readDependencyConfiguration(selectedTemplate)) !==
        configurationDigest(readDependencyConfiguration(project.root))
    ) {
      await this.runtime.clearInheritedDependencies?.(project.root, {
        force: true,
      })
      selectedTemplate = null
    }
    const shared =
      selectedTemplate &&
      this.runtime.dependencyRoot?.(project.root) === selectedTemplate
        ? { reused: true }
        : project.repository ||
            project.uploaded ||
            project.customEnvironment ||
            project.setupRepair?.status === 'running'
          ? await this.#sharedDependencies(project, signal)
          : null
    // Building a imported project's user proofs may fail legitimately. Preparation
    // requires usable dependencies and a Lake environment; proof errors belong in LSP.
    await this.#command(
      project,
      ['lake', 'env', 'lean', '--version'],
      900000,
      'bridge',
    )
    if (project.repository || project.uploaded || project.customEnvironment) {
      let manifest = null
      try {
        manifest = JSON.parse(
          (await textFile(await guarded(project.root, 'lake-manifest.json')))
            .content,
        )
      } catch (error) {
        if (
          !(error instanceof WorkspaceError) &&
          !(error instanceof SyntaxError)
        )
          throw error
      }
      for (const command of dependencyCacheCommands(manifest, {
        toolchain: project.toolchain,
      }))
        if (!shared || command.args.includes(`--package=${manifest?.name}`))
          await runDependencyCache(this.runtime, project.root, command, {
            signal,
            network: 'bridge',
            timeoutMs: 5400000,
            onOutput: (message) => this.#event(project, 'output', message),
          })
      // Imported projects need their own compiled modules for cross-file imports.
      const requiredImports =
        shared?.requiredImports ??
        (await this.runtime.projectImportRequirements?.(project.root, {
          signal,
        }))
      // Private environments need the same import coverage as shared caches.
      // Files outside the default targets can import optional local modules or
      // dependency libraries that an ordinary `lake build` never prepares.
      const buildPlan = await this.runtime.dependencyBuildPlan?.(project.root, {
        signal,
        requiredImports,
        includeRoot: true,
        onOutput: (message) => this.#event(project, 'output', message),
      })
      if (!shared)
        for (const target of dependencyBuildTargets(manifest, {
          includeInherited: true,
          includeMathlib: true,
        }))
          await this.#command(
            project,
            dependencyBuildCommand(target, buildPlan),
            1800000,
            'bridge',
          )
      // Failed user proofs remain repairable, so they do not make an otherwise
      // usable environment unavailable in the editor.
      this.#setupPhase(project, 'building-project')
      const build = await runSetupStep(
        `Building project ${project.name}`,
        () =>
          runPinnedLake(
            this.runtime,
            project.root,
            projectBuildCommand(manifest, buildPlan),
            {
              timeoutMs: this.setupBuildTimeoutMs,
              network: 'none',
              signal: this.preparationControllers.get(project.id)?.signal,
              ...(project.repairedConfiguration
                ? {
                    readOnlyWorkspace: true,
                    writeLakeCache: true,
                    writePrivateDependencyCache: true,
                  }
                : {}),
              onOutput: (output) =>
                this.#event(
                  project,
                  'output',
                  typeof output === 'string'
                    ? output
                    : output?.text || output?.data || '',
                ),
            },
          ),
        {
          onOutput: (message) => this.#event(project, 'output', message),
          signal,
        },
      )
      signal?.throwIfAborted()
      if (build.code !== 0) {
        const readOnlyNativeBuild = shared && readOnlyDependencyFailure(build)
        const dependency = readOnlyNativeBuild
          ? null
          : dependencyFailureMessage(build)
        if (dependency)
          throw Object.assign(new Error(dependency), {
            setupEnvironment: true,
            infrastructure: setupInfrastructureFailure(build),
          })
        project.setupBuildStatus = 'warnings'
        project.buildWarning =
          (readOnlyNativeBuild
            ? 'Some project targets need native build files outside the shared library cache. The library import check will confirm whether editing and Lean checks are available. Build native executable targets in a writable local checkout.'
            : setupFailureMessage(build)) ||
          'Some project targets did not compile. Open their files to inspect and repair the Lean errors.'
        this.#event(project, 'warning', `${project.buildWarning}\n`)
      } else {
        project.setupBuildStatus = 'passed'
        delete project.buildWarning
      }
      if (!shared) {
        await this.runtime.inheritDependencies?.(project.root, project.root)
        await certifyDependencyBuilds(this.runtime, project.root, manifest, {
          signal,
          buildPlan,
          onOutput: (message) => this.#event(project, 'output', message),
        })
      }
    }
    this.#setupPhase(project, 'checking-environment')
    await this.#checkProjectEnvironment(project, signal)
    await this.#checkEditorImports(project, {
      signal,
      onOutput: (message) => this.#event(project, 'output', message),
    })
    await this.#initializeRepository(project)
    if (await exists(path.join(checkout, '.git'))) {
      try {
        const result = await this.#command(
          project,
          [...GIT_ARGS, 'rev-parse', 'HEAD'],
          30000,
        )
        project.sourceRevision = result.stdout.trim()
        this.#event(
          project,
          'output',
          `Project source revision: ${project.sourceRevision}\n`,
        )
      } catch {
        /* Fresh projects can have no commit yet. */
      }
    }
    signal?.throwIfAborted()
    project.status = 'ready'
    delete project.needsPreparation
    if (project.setupRepair?.status === 'running')
      project.setupRepair = {
        ...project.setupRepair,
        status: 'completed',
        message: 'Lemex repaired setup; the Lean environment check passed.',
      }
    delete project.error
    this.#save(project)
    this.#event(
      project,
      'ready',
      `Project ready. Lean ${project.toolchain.replace('leanprover/lean4:', '')}; library import check passed.${project.buildWarning ? ' Some project targets still need attention; see the build messages above.' : ''}\n`,
    )
  }

  #ready(project, allowConfigurationChange = false) {
    this.#assertWritable(project.id)
    if (
      project.status !== 'ready' &&
      !(
        allowConfigurationChange &&
        (project.status === 'needs-setup' ||
          (project.status === 'error' && project.needsPreparation))
      )
    )
      fail(
        project.status === 'needs-setup'
          ? 'Choose a Lean environment to finish setting up this imported project.'
          : project.status === 'error'
            ? project.error || 'Project needs preparation'
            : 'Project is still being prepared',
        409,
      )
  }

  async #walk(
    root,
    {
      dependencies = false,
      revisions = false,
      dependencyRoot = root,
      includeLinks = false,
      foldersOnly = false,
      fileFilter,
      limit = MAX_FILES,
      signal,
    } = {},
  ) {
    const result = []
    let revisionsReliable = true
    // Keep the optional checks for dependency links bounded per listing.
    let remainingLinkChecks = 64
    const visit = async (directory, prefix = '', depth = 0, dependency) => {
      signal?.throwIfAborted()
      if (depth > 64) fail('Project directory nesting exceeds 64 levels', 413)
      let handle
      try {
        // Files and folders share the same descriptor boundary. A worker can
        // rename a listed directory before recursion; never follow its replacement.
        handle = await fs.open(
          directory,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        )
        if (
          (await fs.realpath(`/proc/self/fd/${handle.fd}`)) !==
          path.resolve(directory)
        )
          fail(
            'Folder changed during access. Refresh the file tree and try again.',
            409,
            'SOURCE_CHANGED',
          )
        const anchor = `/proc/self/fd/${handle.fd}`
        const entries = await fs.readdir(anchor, { withFileTypes: true })
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          signal?.throwIfAborted()
          if (result.length >= limit) break
          if (
            isSecret(entry.name) ||
            entry.name === '.ready.json' ||
            entry.name === 'node_modules' ||
            entry.name === '.lake'
          )
            continue
          const relative = prefix ? `${prefix}/${entry.name}` : entry.name
          const full = path.join(directory, entry.name)
          const anchored = `${anchor}/${entry.name}`
          if (entry.isSymbolicLink()) {
            const trackTarget =
              revisions &&
              revisionsReliable &&
              dependency &&
              remainingLinkChecks > 0
            if (trackTarget) remainingLinkChecks--
            const link = includeLinks
              ? await fs.readlink(anchored)
              : trackTarget
                ? await fs.readlink(anchored).catch(() => null)
                : null
            const target =
              trackTarget &&
              link &&
              dependencyLinkTarget(relative, link, dependency.prefix)
            if (target) dependency.targets.add(target)
            else revisionsReliable = false
            if (includeLinks)
              result.push({
                path: relative,
                size: 0,
                link,
              })
          } else if (entry.isDirectory()) {
            if (foldersOnly) {
              try {
                relativeFile(relative, { write: true })
              } catch (error) {
                if (error instanceof WorkspaceError) continue
                throw error
              }
              result.push({ path: relative })
            }
            await visit(full, relative, depth + 1, dependency)
          } else if (
            !foldersOnly &&
            entry.isFile() &&
            (!fileFilter || fileFilter(relative))
          ) {
            // lstat on the pinned parent cannot expose metadata through a
            // symlink swapped in after readdir returned its directory entries.
            const stat = await fs.lstat(anchored, { bigint: revisions })
            if (!stat.isFile())
              fail(
                'File changed during access. Refresh the file tree and try again.',
                409,
              )
            result.push({
              path: relative,
              size: Number(stat.size),
              ...(revisions
                ? {
                    revision: `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
                  }
                : {}),
            })
          }
        }
      } catch (error) {
        if (error.code === 'ENOTDIR' || error.code === 'ELOOP')
          fail(
            'Folder changed during access. Refresh the file tree and try again.',
            409,
          )
        throw error
      } finally {
        await handle?.close()
      }
    }
    await visit(root)
    if (dependencies) {
      const deps = path.join(dependencyRoot, '.lake', 'packages')
      const stat = await exists(deps)
      if (stat?.isDirectory() && !stat.isSymbolicLink()) {
        await guarded(dependencyRoot, '.lake/packages/check/placeholder.lean')
        const projects = await fs.readdir(deps, { withFileTypes: true })
        for (const project of projects) {
          if (
            !project.isDirectory() ||
            isSecret(project.name) ||
            result.length >= limit
          )
            continue
          const start = result.length
          const prefix = `.lake/packages/${project.name}`
          const dependency = { prefix, targets: new Set() }
          await visit(path.join(deps, project.name), prefix, 0, dependency)
          // Check the unfiltered listing. Reaching the bound before removing
          // unrelated entries can also hide Lean inputs.
          if (result.length >= limit) revisionsReliable = false
          // Dependency navigation intentionally includes Lean source and documentation.
          for (let i = result.length - 1; i >= start; i--) {
            dependency.targets.delete(result[i].path)
            if (!/\.(lean|md|toml)$/.test(result[i].path)) result.splice(i, 1)
            else result[i].readOnly = true
          }
          if (dependency.targets.size) revisionsReliable = false
        }
      }
    }
    // A bounded or symlink-omitting listing cannot certify all Lean inputs.
    // Omit revisions so editors keep their conservative invalidation policy.
    if (revisions && (!revisionsReliable || result.length >= limit))
      return result.map(({ revision: _revision, ...file }) => file)
    return result
  }

  async files(id, owner, { projectOnly = false } = {}) {
    const project = this.get(id, owner)
    const key = projectOnly ? `${id}:project` : id
    let listing = this.fileListings.get(key)
    if (!listing || listing.root !== project.root) {
      listing = {
        root: project.root,
        task: (async () => {
          const dependencyRoot = projectOnly
            ? project.root
            : (await this.runtime.dependencyRoot?.(project.root)) ||
              project.root
          return this.#walk(project.root, {
            dependencies: !projectOnly,
            revisions: true,
            dependencyRoot,
          })
        })(),
      }
      // Coalesce concurrent tabs without retaining stale filesystem metadata.
      // A busy server may track only a bounded number of scans at once.
      if (this.fileListings.size < 128 || this.fileListings.has(key))
        this.fileListings.set(key, listing)
    }
    let files
    try {
      files = await listing.task
    } finally {
      if (this.fileListings.get(key) === listing) this.fileListings.delete(key)
    }
    const current = this.get(id, owner)
    if (current.root !== listing.root)
      fail('This project changed during access. Refresh the file tree.', 409)
    return files.map((file) => ({
      ...file,
      ...(current.accessRole === 'viewer' ? { readOnly: true } : {}),
    }))
  }

  async folders(id, owner) {
    const project = this.get(id, owner)
    return (await this.#walk(project.root, { foldersOnly: true })).map(
      (folder) => folder.path,
    )
  }

  async texSourcePaths(id, owner, { signal } = {}) {
    const project = this.get(id, owner)
    const files = await this.#walk(project.root, {
      fileFilter: isTexFile,
      limit: TEX_SOURCE_MAX_FILES,
      signal,
    })
    return files.map(({ path }) => path)
  }

  async createFolder(id, owner, input) {
    this.requireEditor(id, owner)
    if (!input || typeof input !== 'object' || Array.isArray(input))
      fail('Enter a folder name.')
    const filename = relativeFile(input.path, { write: true })
    if (CONFIGURATION_FILES.has(filename.split('/')[0]))
      fail(
        'This name is reserved for a project setup file. Choose another folder name.',
      )
    return this.#locked(id, async () => {
      const project = this.requireEditor(id, owner)
      this.#ready(project, true)
      if (project.kind === 'single-file')
        fail(
          'Convert the playground to a project before creating folders.',
          409,
        )
      if (this.jobs.has(id))
        fail(
          'Wait for project preparation to finish before creating folders.',
          409,
        )
      await guarded(project.root, filename, { write: true })
      const parent = await writeParent(project.root, filename)
      try {
        await fs.mkdir(`${parent.anchor}/${parent.name}`, { mode: 0o700 })
      } catch (error) {
        if (error.code === 'EEXIST')
          fail(
            'A file or folder with this name already exists. Choose another name.',
            409,
          )
        throw error
      } finally {
        await parent.handle.close()
      }
      this.#event(project, 'saved', `Created folder ${filename}.\n`)
      this.#changed(id, [filename])
      return { path: filename }
    })
  }

  #moveEntryProject(id, owner, assertIdle) {
    const project = this.requireEditor(id, owner)
    this.#ready(project)
    if (project.kind === 'single-file')
      fail(
        'Convert the playground to a project before renaming or moving files.',
        409,
      )
    if (this.jobs.has(id))
      fail(
        'Wait for project preparation to finish before renaming or moving files.',
        409,
      )
    assertIdle()
    return project
  }

  async #moveEntryState(
    id,
    owner,
    from,
    to,
    assertIdle,
    { verifyTree = false } = {},
  ) {
    const project = this.#moveEntryProject(id, owner, assertIdle)
    const source = await guarded(project.root, from, { write: true })
    const stat = await exists(source)
    if (!stat) fail('File or folder not found. Refresh the file tree.', 404)
    if (!stat.isFile() && !stat.isDirectory())
      fail('Only regular files and folders can be moved.', 403)
    const kind = stat.isDirectory() ? 'folder' : 'file'
    const destination = await guarded(project.root, to, { write: true })
    if (await exists(destination))
      fail(
        'A file or folder with this name already exists at the destination. Choose another name or location.',
        409,
      )
    const parentStat = await exists(path.dirname(destination))
    if (!parentStat?.isDirectory())
      fail(
        'The destination folder does not exist. Create it first or choose an existing folder.',
        404,
      )
    if (verifyTree && kind === 'folder')
      await assertMovableTree(source, { isSecret }).catch((error) => {
        throw error instanceof MoveError
          ? new WorkspaceError(error.message, error.status)
          : error
      })
    return {
      project: this.#moveEntryProject(id, owner, assertIdle),
      stat,
      kind,
    }
  }

  /** Renames or moves a project file or folder without overwriting anything. */
  async moveEntry(id, owner, input, { assertIdle = () => {} } = {}) {
    this.requireEditor(id, owner)
    const request = parseMoveRequest(input)
    const from = relativeFile(request.from, { write: true })
    const to = relativeFile(request.to, { write: true })
    assertMovePaths(from, to)
    if (CONFIGURATION_FILES.has(from) || CONFIGURATION_FILES.has(to))
      fail(
        'Project setup files cannot be renamed or moved. Edit them in place instead.',
        403,
      )
    const commit = (referencePlan) =>
      this.#locked(id, async () => {
        const { project, stat, kind } = await this.#moveEntryState(
          id,
          owner,
          from,
          to,
          assertIdle,
          { verifyTree: true },
        )
        const fromParent = await writeParent(project.root, from)
        try {
          const toParent = await writeParent(project.root, to)
          try {
            const anchored = `${fromParent.anchor}/${fromParent.name}`
            const current = await fs.lstat(anchored)
            if (
              current.isSymbolicLink() ||
              current.dev !== stat.dev ||
              current.ino !== stat.ino
            )
              fail(
                'File or folder changed during the move. Refresh the file tree and try again.',
                409,
              )
            assertIdle()
            if (this.jobs.has(id))
              fail(
                'Wait for project preparation to finish before renaming or moving files.',
                409,
              )
            try {
              await moveWithoutReplacing(fromParent, toParent, kind)
            } catch (error) {
              throw error instanceof MoveError
                ? new WorkspaceError(error.message, error.status)
                : error
            }
            await fromParent.handle.sync().catch(() => {})
            await toParent.handle.sync().catch(() => {})
          } finally {
            await toParent.handle.close()
          }
        } finally {
          await fromParent.handle.close()
        }
        // The rename is committed. An audit-log failure must not turn it into an
        // error response or keep collaborators from learning about it.
        try {
          this.#optionalEvent(project, 'saved', `Moved ${from} to ${to}.\n`)
        } finally {
          this.#changed(id, [from, to], 'files', [from], [{ from, to }])
        }
        const references = referencePlan
          ? await applyReferenceUpdates(referencePlan, {
              readFile: async (filename) =>
                textFile(
                  await guarded(project.root, filename, { write: true }),
                ),
              apply: (changes) =>
                this.#applyLocked(project, changes, 'saved', () => {
                  this.requireEditor(id, owner)
                  assertIdle()
                }),
            })
          : undefined
        return { from, to, kind, ...(references ? { references } : {}) }
      })
    if (!request.updateReferences) return commit()

    // Reject invalid destinations before admission, and recheck after waiting.
    // No workspace write lock is held while the bounded scan queue is pending.
    await this.#moveEntryState(id, owner, from, to, assertIdle)
    return this.referenceUpdateAdmission.run(id, owner, async () => {
      const { project } = await this.#moveEntryState(
        id,
        owner,
        from,
        to,
        assertIdle,
        { verifyTree: true },
      )
      let referencePlan
      try {
        const signal = AbortSignal.timeout(5000)
        const files = await this.#walk(project.root, {
          limit: MAX_FILES + 1,
          signal,
        })
        referencePlan = await prepareReferenceUpdates({
          from,
          to,
          files: files.slice(0, MAX_FILES),
          readFile: async (filename) => {
            this.requireEditor(id, owner)
            return textFile(
              await guarded(project.root, filename, { write: true }),
            )
          },
          signal,
          isProtected: (filename) =>
            filename.split('/').some((part) => CONFIGURATION_FILES.has(part)),
        })
        if (files.length > MAX_FILES) referencePlan.skippedFiles++
      } catch {
        // Reference discovery is optional. It must not bring back a global
        // editing lock or turn a supported move into a refusal.
        referencePlan = { updates: [], skippedFiles: 1 }
      }
      // Retain the scan slot through the checked write, including any queued
      // commit, so prepared text cannot accumulate outside the memory budget.
      return commit(referencePlan)
    })
  }

  async validateEditorContextFile(id, owner, filename) {
    const project = this.get(id, owner)
    const relative = relativeFile(filename)
    const root = relative.startsWith('.lake/packages/')
      ? (await this.runtime.dependencyRoot?.(project.root)) || project.root
      : project.root
    try {
      const absolute = await guarded(root, relative)
      const stat = await fs.lstat(absolute)
      if (stat.isSymbolicLink()) fail('Symbolic links are not accessible', 403)
      if (!stat.isFile()) return null
      if ((await fs.realpath(absolute)) !== path.resolve(absolute))
        fail('File path changed during access', 409)
      return relative
    } catch (error) {
      // Normalization above still rejects unsafe paths. Optional context can
      // disappear or become inaccessible without blocking the rest of a task.
      if (
        ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code) ||
        (error instanceof WorkspaceError && error.status === 400)
      )
        return null
      throw error
    }
  }

  async readFile(id, owner, filename) {
    const project = this.accessibleProject(id, owner)
    relativeFile(filename)
    const root = filename.startsWith('.lake/packages/')
      ? (await this.runtime.dependencyRoot?.(project.root)) || project.root
      : project.root
    let source
    try {
      source = await textFile(await guarded(root, filename))
    } catch (error) {
      // Name the path so a renamed or moved file is easy to recognise.
      if (error instanceof WorkspaceError && error.status === 404)
        fail(
          `File not found: ${filename}. It may have been renamed, moved or deleted.`,
          404,
        )
      throw error
    }
    const { content, hash } = source
    return {
      content,
      hash,
      ...(project.accessRole === 'viewer' ? { readOnly: true } : {}),
    }
  }

  async readCollaborativeFile(id, actor, filename) {
    this.accessibleProject(id, actor)
    return this.#locked(id, async () => {
      const source = await this.readFile(id, actor, filename)
      this.accessibleProject(id, actor)
      return source
    })
  }

  async readDownloadFile(id, owner, filename, { byteLimit, signal } = {}) {
    const project = this.get(id, owner)
    const relative = relativeFile(filename)
    const root = relative.startsWith('.lake/packages/')
      ? (await this.runtime.dependencyRoot?.(project.root)) || project.root
      : project.root
    const { content, mode } = await workspaceFileBytes(
      await guarded(root, relative),
      {
        byteLimit: byteLimit ?? 32 * 1024 * 1024,
        tooLargeMessage:
          'This file is too large to download here. Download it from the project’s Git repository instead.',
        signal,
        requireUnchanged: true,
      },
    )
    return { content, mode, path: relative }
  }

  async readPdfPreview(id, owner, filename, { signal } = {}) {
    const project = this.get(id, owner)
    const relative = relativeFile(filename)
    if (!isPdfFile(relative)) fail('Choose a .pdf file to preview.', 415)
    const root = relative.startsWith('.lake/packages/')
      ? (await this.runtime.dependencyRoot?.(project.root)) || project.root
      : project.root
    const { content } = await workspaceFileBytes(
      await guarded(root, relative),
      {
        byteLimit: MAX_PDF_FILE_BYTES,
        signal,
        tooLargeMessage: pdfSizeError,
      },
    )
    return { content: validatePdfBytes(relative, content), path: relative }
  }

  async readLibrarySource(id, owner, input) {
    const project = this.get(id, owner)
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      (input.uri !== undefined && input.module !== undefined)
    )
      fail('Choose a module or a Lean definition location.')
    const module =
      input.uri !== undefined
        ? toolchainSourceModule(project.toolchain, input.uri)
        : input.module
    const signature = input.signature === undefined ? '' : input.signature
    const filename = libraryModulePath(module)
    if (typeof signature !== 'string' || signature.length > 16_000)
      fail('The declaration signature must be at most 16,000 characters.')
    let source
    let displayPath
    if (/^(?:Init|Lean|Std)(?:\.|$)/.test(module)) {
      const root = this.runtime.toolchainSourceRoot?.(project.toolchain)
      if (!root)
        fail(
          'The project’s Lean sources are unavailable. Prepare the project and try again.',
          404,
        )
      try {
        source = await textFile(await guarded(root, filename))
      } catch (error) {
        if (error.code === 'ENOENT' || error.status === 404)
          fail(
            'This module is unavailable in the project’s Lean installation. Use Open source to view the indexed version.',
            404,
          )
        throw error
      }
      displayPath = `Lean library/${filename}`
    } else {
      // Use the module, never the declaration's namespace. Existing workspace
      // reads also handle packages mounted from a shared dependency cache.
      const candidates = (await this.files(id, owner)).filter(
        (file) =>
          file.path.startsWith('.lake/packages/') &&
          file.path.endsWith(`/${filename}`),
      )
      if (candidates.length !== 1)
        fail(
          candidates.length
            ? 'More than one installed library contains this module. Open it from the library file tree.'
            : 'This module is not installed in the project. Use Open source to view the indexed version.',
          404,
        )
      displayPath = candidates[0].path
      source = await this.readFile(id, owner, displayPath)
    }
    let selection = sourceSelection(source.content, signature)
    if (input.uri !== undefined) {
      const endLine = input.endLine ?? input.line
      if (
        !Number.isSafeInteger(input.line) ||
        input.line < 1 ||
        !Number.isSafeInteger(endLine) ||
        endLine < input.line ||
        endLine > source.content.split('\n').length
      )
        fail(
          'The definition position is outside the local source file. Request its definition again.',
        )
      selection = { line: input.line, endLine }
    }
    return {
      module,
      path: displayPath,
      toolchain: project.toolchain || null,
      content: source.content,
      readOnly: true,
      ...selection,
    }
  }

  #assertPlaygroundFile(project, filename) {
    if (project.kind === 'single-file' && CONFIGURATION_FILES.has(filename))
      fail('Convert it to a project before editing setup files.', 409)
  }

  #invalidateConfiguration(project, filename, changed = true) {
    if (!changed || !CONFIGURATION_FILES.has(filename)) return false
    return this.#requirePreparation(project)
  }

  #requirePreparation(project) {
    let protectedConfiguration = false
    if (project.repairedConfiguration && project.repairedConfigurationDigest)
      try {
        protectedConfiguration =
          project.repairedConfigurationDigest ===
          configurationDigest(readDependencyConfiguration(project.root))
      } catch {
        /* Invalid user configuration follows ordinary setup recovery. */
      }
    if (!protectedConfiguration) {
      delete project.repairedConfiguration
      delete project.repairedConfigurationDigest
    }
    delete project.log
    project.status = 'error'
    project.needsPreparation = true
    project.customEnvironment = true
    project.error =
      'Project configuration changed. Retry setup to prepare and test the updated environment.'
    this.#save(project)
    return true
  }

  configurationFingerprint(id, owner) {
    const project = this.get(id, owner)
    return configurationDigest(readDependencyConfiguration(project.root))
  }

  async refreshExternalConfiguration(
    id,
    owner,
    previous,
    { paths = [], removedPaths = [] } = {},
  ) {
    this.get(id, owner)
    return this.#locked(id, () => {
      const project = this.get(id, owner)
      if (paths.length) this.#changed(id, paths, 'files', removedPaths)
      if (project.status === 'preparing') return false
      let current
      try {
        current = configurationDigest(readDependencyConfiguration(project.root))
      } catch {
        // Missing, oversized, or non-regular configuration needs the same
        // recovery path as a changed file. Never follow terminal-made links.
      }
      return current === previous ? false : this.#requirePreparation(project)
    })
  }

  async writeFile(
    id,
    owner,
    filename,
    content,
    expectedHash,
    { assertAuthorized } = {},
  ) {
    assertAuthorized?.()
    const project = this.requireEditor(id, owner, { details: false })
    this.#ready(project, true)
    if (isBinaryAssetFile(filename))
      fail(
        'Binary assets are read only. Upload a new file with a different name.',
        415,
      )
    if (
      typeof content !== 'string' ||
      Buffer.byteLength(content) >
        sourceFileByteLimit(typeof filename === 'string' ? filename : '') ||
      content.includes('\0')
    )
      fail(
        `File content must be UTF-8 text at most ${sourceFileByteLimit(typeof filename === 'string' ? filename : '') / (1024 * 1024)} MiB. Reduce the file or split Lean sources into smaller modules.`,
        413,
      )
    if (
      expectedHash !== undefined &&
      expectedHash !== null &&
      (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash))
    )
      fail('Send the original file version before retrying this save.')
    return this.#locked(id, async () => {
      assertAuthorized?.()
      const project = this.requireEditor(id, owner, { details: false })
      if (project.archivedAt) fail('Project not found', 404)
      this.#ready(project, true)
      if (this.jobs.has(id))
        fail('Wait for project preparation to finish before saving.', 409)
      this.#assertPlaygroundFile(project, filename)
      const destination = await guarded(project.root, filename, { write: true })
      const before = await textFile(destination, true)
      if (
        expectedHash === undefined &&
        this.memberships.list(id).members.length > 1
      )
        fail(
          'Shared project saves require the original file version. Reload the file and try again.',
        )
      const exactRetry =
        expectedHash !== undefined &&
        expectedHash !== (before?.hash ?? null) &&
        before?.content === content
      if (
        expectedHash !== undefined &&
        expectedHash !== (before?.hash ?? null) &&
        !exactRetry
      )
        fail(
          'The file changed since it was opened. Reload it before saving.',
          409,
        )
      const configurationChanged = before?.content !== content || exactRetry
      if (CONFIGURATION_FILES.has(filename) && configurationChanged)
        this.assertConfigurationIdle?.(id, owner)
      let parent
      try {
        parent = await writeParent(project.root, filename, { durable: true })
      } catch (cause) {
        if (cause.status || cause.statusCode) throw cause
        throw Object.assign(
          new Error(
            'Storage could not prepare this save. Your original file is unchanged. Keep or download your draft, then retry.',
            { cause },
          ),
          { status: 503 },
        )
      }
      let committed = false
      let requiresPreparation = false
      let saveError
      try {
        await durableSourceWrite({
          parent,
          destination,
          content,
          mode: before?.mode ?? 0o600,
          unchanged: before?.content === content,
          authorize: async () => {
            assertAuthorized?.()
            this.requireEditor(id, owner, { details: false })
            const current = await textFile(destination, true)
            if ((current?.hash ?? null) !== (before?.hash ?? null))
              fail(
                'The file changed during saving. Reload it before saving.',
                409,
              )
            assertAuthorized?.()
            this.requireEditor(id, owner, { details: false })
          },
        })
        committed = true
      } catch (error) {
        committed = error.sourceCommitted === true
        saveError = error
      } finally {
        await parent.handle
          .close()
          .catch((error) => this.#saveDiagnostic(id, error, 'close'))
      }
      if (committed) {
        try {
          requiresPreparation = this.#invalidateConfiguration(
            project,
            filename,
            configurationChanged,
          )
        } catch (error) {
          this.#saveDiagnostic(id, error, 'configuration')
          saveError ||= Object.assign(
            new Error(
              'The updated file is visible, but its project setup status could not be recorded. Keep or download your draft, then retry saving before starting project work.',
              { cause: error },
            ),
            { status: 503, sourceCommitted: true },
          )
        } finally {
          this.#changed(id, [filename])
        }
        if (CONFIGURATION_FILES.has(filename))
          this.#optionalEvent(project, 'saved', `Saved ${filename}.\n`)
        else this.saveEvents.record(id, filename)
      }
      if (saveError) throw saveError
      return { content, hash: sha(content), requiresPreparation }
    })
  }

  async initializeGit(id, owner, { assertIdle = () => {} } = {}) {
    this.requireEditor(id, owner)
    return this.#locked(id, async () => {
      const project = this.requireEditor(id, owner)
      this.#ready(project, true)
      assertIdle()
      const git = path.join(this.repositoryRoot(project), '.git')
      const metadata = await exists(git)
      if (metadata) {
        if (!metadata.isDirectory() || metadata.isSymbolicLink())
          fail('Use a standalone Git repository for Source control.', 409)
        return
      }
      if (project.repository)
        fail(
          'The imported repository is incomplete. Retry its clone or import it again before changing Git history.',
          409,
        )
      await this.#initializeRepository(project)
    })
  }

  async gitStatus(id, owner, { queue = true } = {}) {
    const project = this.get(id, owner)
    this.#ready(project, true)
    const metadata = await exists(
      path.join(this.repositoryRoot(project), '.git'),
    )
    if (!metadata)
      return {
        repository: false,
        branch: null,
        revision: null,
        changes: [],
        diff: '',
      }
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      fail('Source control requires a standalone Git repository.', 409)
    const status = await this.#command(
      project,
      [
        ...GIT_ARGS,
        'status',
        '--porcelain=v1',
        '--branch',
        '--untracked-files=all',
        '-z',
      ],
      30000,
      'none',
      {},
      { queue },
    )
    const records = status.stdout.split('\0').filter(Boolean)
    if (status.truncated)
      fail(
        'Git status is too large to review safely. Ignore generated files or use a separate Git checkout.',
        413,
      )
    const branchLine = records[0]?.startsWith('## ')
      ? records.shift().slice(3).split('...')[0]
      : null
    const branch =
      branchLine?.replace(/^(?:No commits yet on |Initial commit on )/, '') ||
      null
    const changes = []
    for (let i = 0; i < records.length; i++) {
      const record = records[i]
      const item = { status: record.slice(0, 2), path: record.slice(3) }
      if (/[RC]/.test(item.status)) item.from = records[++i]
      if (project.subdirectory) {
        const prefix = project.subdirectory + '/'
        if (
          !item.path.startsWith(prefix) ||
          (item.from && !item.from.startsWith(prefix))
        )
          continue
        item.path = item.path.slice(prefix.length)
        if (item.from) item.from = item.from.slice(prefix.length)
      }
      try {
        relativeFile(item.path)
        if (item.from) relativeFile(item.from)
        changes.push(item)
      } catch {
        /* Secret paths never appear in API results. */
      }
    }
    // Restrict diff pathspecs to visible files so accidental secrets cannot leak.
    const visible = [
      ...new Set(changes.flatMap((c) => [c.path, c.from || c.path])),
    ]
      .filter((p) => !p.startsWith('.lake/'))
      .map((p) => (project.subdirectory ? `${project.subdirectory}/${p}` : p))
    const head = await (this.runtime.runGit || this.runtime.run).call(
      this.runtime,
      this.repositoryRoot(project),
      [...GIT_ARGS, 'rev-parse', '--verify', 'HEAD'],
      { network: 'none', timeoutMs: 30000, queue },
    )
    if (head.truncated)
      fail(
        'Git history could not be read completely. Refresh Source control.',
        409,
      )
    const revision =
      head.code === 0 && /^[a-f0-9]{40,64}$/.test(head.stdout.trim())
        ? head.stdout.trim()
        : null
    const difference = visible.length
      ? await this.#command(
          project,
          [
            ...GIT_ARGS,
            '--literal-pathspecs',
            'diff',
            '--no-ext-diff',
            '--no-textconv',
            ...(revision ? ['HEAD'] : []),
            '--',
            ...visible,
          ],
          30000,
          'none',
          {},
          { queue },
        )
      : { stdout: '' }
    if (difference.truncated)
      fail(
        'The Git diff is too large to review safely. Use smaller changes or a separate Git checkout.',
        413,
      )
    const diff = difference.stdout
    return {
      repository: true,
      branch,
      revision,
      changes,
      diff: diff.slice(0, 500000),
      diffTruncated: diff.length > 500000,
    }
  }

  async texSourceVersion(id, owner, rootFile = 'main.tex', { signal } = {}) {
    const project = this.get(id, owner)
    return (await captureTexInputs(project.root, null, signal, rootFile))
      .workspaceRevision
  }

  async savedTexInputs(id, owner, rootFile, { signal } = {}) {
    return this.#locked(id, async () => {
      const project = this.get(id, owner)
      this.assertRecoveryReady(id)
      return captureTexInputs(project.root, null, signal, rootFile, true)
    })
  }

  async captureTexSource(
    id,
    owner,
    destination,
    {
      sourceRoot,
      verificationRunId,
      runId,
      signal,
      rootFile = 'main.tex',
    } = {},
  ) {
    const project = this.get(id, owner)
    this.assertRecoveryReady(id)
    const parent = path.dirname(destination)
    if (
      path.basename(destination) !== 'source' ||
      path.dirname(parent) !== path.join(this.dataDir, 'tex-builds') ||
      (await fs.realpath(parent)) !== parent
    )
      fail('Invalid TeX build directory.', 403)
    let root = project.root
    if (sourceRoot !== undefined || verificationRunId !== undefined) {
      const snapshotId = verificationRunId ?? runId
      const { manifest } = await this.#manifest({
        root: sourceRoot,
        runId: snapshotId,
      })
      if (
        manifest.projectId !== id ||
        (manifest.actor || manifest.owner) !== owner ||
        manifest.runId !== snapshotId ||
        (verificationRunId !== undefined &&
          (!runId ||
            manifest.purpose !== 'verification' ||
            manifest.sourceRunId !== runId))
      )
        fail('Invalid TeX candidate workspace.', 403)
      root = manifest.root
    }
    const capture = () =>
      this.#locked(id, async () => {
        this.get(id, owner)
        this.assertRecoveryReady(id)
        const captured = await captureTexInputs(
          root,
          destination,
          signal,
          rootFile,
        )
        this.get(id, owner)
        return captured
      })
    return this.storage
      ? this.storage.withReservation(
          { bytes: TEX_SOURCE_MAX_BYTES, signal },
          capture,
        )
      : capture()
  }

  async snapshot(id, owner, runId, { signal, allowUnprepared = false } = {}) {
    signal?.throwIfAborted()
    const project = this.get(id, owner)
    this.#ready(project, allowUnprepared)
    validateId(runId, 'run')
    const snapshot = await this.#capture(
      this.requireEditor(id, owner),
      runId,
      owner,
      { signal, allowUnprepared },
    )
    this.requireEditor(id, owner)
    return snapshot
  }

  async terminalSnapshot(id, actor, runId, { signal } = {}) {
    const project = this.requireEditor(id, actor)
    this.#ready(project)
    validateId(runId, 'terminal')
    signal?.throwIfAborted()
    let snapshot, reservation, createdContainer
    await this.#locked(`\0terminal-admission\0${actor}`, async () => {
      const retained = await this.#terminalRecoveryReceipts(actor, undefined, {
        includeActive: true,
      })
      const starting = this.terminalStarts.get(actor) || new Set()
      const occupied = new Set([
        ...retained.map((receipt) => receipt.runId),
        ...starting,
        ...[...this.terminalCopies]
          .filter(([, copy]) => copy.actor === actor)
          .map(([copyId]) => copyId),
      ])
      if (occupied.size >= 8)
        fail(
          'You have 8 private terminal copies awaiting recovery. Download and delete unneeded copies before opening another terminal.',
          409,
        )
      if (this.terminalCopies.has(runId))
        fail('A private terminal already exists for this run.', 409)
      starting.add(runId)
      this.terminalStarts.set(actor, starting)
      reservation = {
        actor,
        projectId: id,
        phase: 'starting',
        reconciliation: createTerminalReconciliation(),
      }
      this.terminalCopies.set(runId, reservation)
    })
    try {
      snapshot = await this.#capture(project, runId, actor, {
        purpose: 'terminal',
        signal,
        onClaimed: (identity) => {
          createdContainer = identity
        },
      })
      reservation.identities = await captureTerminalIdentities(
        snapshot.files,
        async (filename) =>
          fs.lstat(await guarded(snapshot.root, filename), { bigint: true }),
      )
      signal?.throwIfAborted()
      this.requireEditor(id, actor)
      // Private Git metadata never includes the original checkout's history,
      // hooks, sibling folders or credentials. Source control owns publication.
      const initialized = await (this.runtime.runGit || this.runtime.run).call(
        this.runtime,
        snapshot.root,
        [...GIT_ARGS, 'init', '-b', 'terminal'],
        {
          workload: 'interactive',
          network: 'none',
          signal,
          freshHome: true,
          cleanHome: true,
          timeoutMs: 30000,
        },
      )
      if (initialized.code !== 0)
        fail(
          'The private terminal repository could not be prepared. Try opening it again.',
          503,
        )
      this.requireEditor(id, actor)
      await this.retainTerminalSnapshot(
        snapshot,
        'The terminal was interrupted before all edits were published. Download this private copy to recover its files.',
        { active: true },
      )
      return snapshot
    } catch (error) {
      try {
        if (snapshot)
          await this.cleanupTerminalSnapshot(snapshot, {
            finalize: true,
          }).catch(() => {})
        else if (createdContainer)
          await this.#cleanupIncompleteCapture(
            project,
            runId,
            actor,
            createdContainer,
          )
      } finally {
        // Reservations are ours even when mkdir/ownership creation failed.
        if (this.terminalCopies.get(runId) === reservation)
          this.terminalCopies.delete(runId)
      }
      throw error
    } finally {
      const starting = this.terminalStarts.get(actor)
      starting?.delete(runId)
      if (!starting?.size) this.terminalStarts.delete(actor)
    }
  }

  async syncTerminal(snapshot, previousChanges = [], options = {}) {
    const runId = validateId(snapshot?.runId, 'terminal')
    return this.#locked(`\0terminal-copy\0${runId}`, () =>
      this.#syncTerminal(snapshot, previousChanges, options),
    )
  }

  async #terminalPublicationProject(
    manifest,
    previousChanges,
    authorize,
    assertCopyCurrent,
  ) {
    await assertCopyCurrent()
    authorize()
    const project = this.requireEditor(manifest.projectId, manifest.actor)
    if (this.jobs.has(project.id))
      fail('Wait for project setup before publishing terminal changes.', 409)
    this.#ready(project, true)
    const configuration = new Map(
      manifest.files
        .filter((file) => CONFIGURATION_FILES.has(file.path))
        .map((file) => [file.path, file.hash]),
    )
    for (const change of previousChanges) {
      if (!CONFIGURATION_FILES.has(change.path)) continue
      configuration.set(
        change.path,
        change.after === null ? null : sha(change.after),
      )
    }
    for (const filename of CONFIGURATION_FILES) {
      const current = await textFile(
        await guarded(project.root, filename, { write: true }),
        true,
      )
      if ((current?.hash ?? null) !== (configuration.get(filename) ?? null))
        fail(`The project's ${filename} configuration changed.`, 409)
    }
    return project
  }

  async #syncTerminal(
    snapshot,
    previousChanges,
    { assertAuthorized, onUnpublished, onReferenceWarning },
  ) {
    assertAuthorized?.()
    const { manifest, container } = await this.#manifest(snapshot)
    if (manifest.purpose !== 'terminal')
      fail('Invalid private terminal copy.', 403)
    const copy = this.terminalCopies.get(manifest.runId)
    if (!copy)
      fail(
        'This terminal has finished. Reopen a terminal to publish changes.',
        409,
      )
    const state = (copy.reconciliation ||= createTerminalReconciliation())
    previousChanges = state.previousChanges ?? previousChanges
    const identity = await fs.lstat(manifest.root)
    const assertCopyCurrent = async () => {
      let current
      try {
        current = await fs.lstat(manifest.root)
        await this.#manifest(snapshot)
      } catch {
        fail(
          'The private terminal copy changed during publication. Its changes were not published.',
          409,
        )
      }
      if (current.dev !== identity.dev || current.ino !== identity.ino)
        fail(
          'The private terminal copy changed during publication. Its changes were not published.',
          409,
        )
    }
    const actor = manifest.actor
    const authorize = () => {
      assertAuthorized?.()
      this.requireEditor(manifest.projectId, actor)
    }
    const receive = (project, accepted) =>
      reconcileTerminal({
        state,
        manifest,
        container,
        previousChanges: accepted,
        sharedRoot: project.root,
        openParent: writeParent,
        authorize,
      })
    const receiveIdentities = async () => {
      if (!state.identityPaths.size) return
      const paths = [...state.identityPaths]
      state.identityPaths.clear()
      copy.identities ||= new Map()
      const received = await captureTerminalIdentities(
        paths,
        async (filename) =>
          fs.lstat(await guarded(manifest.root, filename), { bigint: true }),
      )
      for (const filename of paths) copy.identities.delete(filename)
      for (const [filename, identity] of received)
        copy.identities.set(filename, identity)
    }
    previousChanges = await this.#locked(manifest.projectId, async () => {
      const project = await this.#terminalPublicationProject(
        manifest,
        previousChanges,
        authorize,
        assertCopyCurrent,
      )
      return receive(project, previousChanges)
    })
    await receiveIdentities()
    const unpublished = new Set()
    let changes
    try {
      changes = await this.changes(snapshot, {
        skipNoneditable: true,
        ignoredPaths: state.ignoredPaths,
        onSkipped: (filename) => unpublished.add(filename),
      })
    } catch (error) {
      await assertCopyCurrent()
      if (
        error.code === 'ENOENT' ||
        error.code === 'SOURCE_CHANGED' ||
        (error instanceof WorkspaceError && error.status === 404)
      )
        fail(
          'Terminal files changed during synchronization. Updates will retry; if this terminal is closing, recover its preserved private copy.',
          503,
          'TERMINAL_SOURCE_CHANGED',
        )
      throw error
    }
    for (const previous of previousChanges)
      if (unpublished.has(previous.path)) changes.push(previous)
    const identityPaths = [
      ...new Set([
        ...manifest.files.map((file) => file.path),
        ...changes.map((change) => change.path),
      ]),
    ]
    const captureIdentities = () =>
      captureTerminalIdentities(identityPaths, async (filename) =>
        fs.lstat(await guarded(manifest.root, filename), { bigint: true }),
      )
    const currentIdentities = await captureIdentities()
    const transition = this.#liveTransition(previousChanges, changes)
    const moveTransition = transition.filter(
      (change) => !CONFIGURATION_FILES.has(change.path),
    )
    const moves = matchTerminalMoves(
      moveTransition,
      copy.identities,
      currentIdentities,
    )
    const uncertainMove =
      unchangedFileMoves(moveTransition).length > moves.length
    let referenceResult
    const commit = (referencePlan) =>
      this.#locked(manifest.projectId, async () => {
        const project = await this.#terminalPublicationProject(
          manifest,
          previousChanges,
          authorize,
          assertCopyCurrent,
        )
        if (
          state.pendingEvents.some((event) =>
            event.paths.some((filename) =>
              transition.some(
                (change) =>
                  filename === change.path ||
                  filename.startsWith(change.path + '/') ||
                  change.path.startsWith(filename + '/'),
              ),
            ),
          )
        )
          fail(
            'The project changed during terminal synchronization. Updates will retry.',
            503,
            'TERMINAL_SOURCE_CHANGED',
          )
        const confirmedMoves = moves.length
          ? matchTerminalMoves(
              moveTransition,
              copy.identities,
              await captureIdentities(),
            )
          : []
        const committedMoves = moves.filter(({ from, to }) =>
          confirmedMoves.some((move) => move.from === from && move.to === to),
        )
        for (const change of transition) {
          if (
            change.after === null ||
            committedMoves.some((move) => move.to === change.path) ||
            ![...state.deletedPaths].some(
              (removed) =>
                change.path === removed ||
                change.path.startsWith(removed + '/'),
            )
          )
            continue
          if (
            !(await exists(
              await guarded(project.root, change.path, { write: true }),
            ))
          )
            fail(
              `The project moved or removed ${change.path} before this terminal could publish its edit.`,
              409,
            )
        }
        if (transition.some((change) => CONFIGURATION_FILES.has(change.path)))
          this.assertConfigurationIdle?.(project.id, actor, {
            terminalRunId: manifest.runId,
          })
        // A rename proof must still name the same private inode after scanning.
        if (referencePlan && committedMoves.length !== moves.length)
          referencePlan = { updates: [], skippedFiles: 1 }
        authorize()
        await assertCopyCurrent()
        await this.#applyLocked(project, transition, 'saved', authorize, {
          moves: committedMoves,
          originRunId: manifest.runId,
        })
        state.previousChanges = changes
        copy.identities = currentIdentities
        if (referencePlan)
          referenceResult = await applyReferenceUpdates(referencePlan, {
            readFile: async (filename) =>
              textFile(await guarded(project.root, filename, { write: true })),
            apply: (updates) =>
              this.#applyLocked(project, updates, 'saved', authorize),
          })
        await this.#pruneTerminalFolders(
          project,
          manifest,
          transition,
          manifest.runId,
        )
        return receive(project, changes)
      })
    const publish = async () => {
      let plan
      try {
        const project = this.requireEditor(manifest.projectId, actor)
        const signal = AbortSignal.timeout(5000)
        const files = await this.#walk(project.root, {
          limit: MAX_FILES + 1,
          signal,
        })
        plan = await prepareTerminalReferenceUpdates({
          transition,
          moves,
          files,
          signal,
          readFile: async (filename) =>
            textFile(await guarded(project.root, filename, { write: true })),
          isProtected: (filename) =>
            filename.split('/').some((part) => CONFIGURATION_FILES.has(part)),
        })
      } catch {
        plan = { updates: [], skippedFiles: 1 }
      }
      return commit(plan)
    }
    let published
    try {
      published = moves.length
        ? await this.referenceUpdateAdmission.run(
            manifest.projectId,
            actor,
            publish,
          )
        : await commit()
    } catch (error) {
      if (error.status === 429 && moves.length) {
        onReferenceWarning?.(
          'File reference updates are busy. This terminal will retry automatically; its edits stay in the private copy until they can be published.',
        )
        fail(
          'Terminal reference updates are waiting for capacity.',
          503,
          'TERMINAL_SOURCE_CHANGED',
        )
      }
      throw error
    }
    await receiveIdentities()
    if (moves.length || uncertainMove)
      onReferenceWarning?.(
        referenceResult?.warning ||
          (uncertainMove
            ? 'Some terminal file moves could not be identified safely. Review imports and file links that use the old paths.'
            : ''),
      )
    onUnpublished?.([...unpublished])
    return published
  }

  markTerminalFinalizing(snapshot) {
    const active = this.terminalCopies.get(snapshot?.runId)
    if (active) active.phase = 'finalizing'
  }

  async #pruneTerminalFolders(project, manifest, changes, originRunId) {
    const folders = new Set()
    for (const change of changes) {
      if (change.after !== null) continue
      let folder = path.posix.dirname(change.path)
      while (folder !== '.') {
        folders.add(folder)
        folder = path.posix.dirname(folder)
      }
    }
    const removed = []
    for (const folder of [...folders].sort(
      (a, b) => b.split('/').length - a.split('/').length,
    )) {
      try {
        // Keep intentionally empty folders and all nonempty shared folders.
        // Only remove a parent that also disappeared from the private copy.
        if (await exists(await guarded(manifest.root, folder, { write: true })))
          continue
        const parent = await writeParent(project.root, folder, {
          create: false,
        })
        try {
          await fs.rmdir(`${parent.anchor}/${parent.name}`)
          removed.push(folder)
        } finally {
          await parent.handle.close()
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code))
          this.#saveDiagnostic(project.id, error, 'terminal folder cleanup')
      }
    }
    if (removed.length)
      this.#changed(project.id, removed, 'files', removed, [], originRunId)
  }

  async retainTerminalSnapshot(snapshot, message, { active = false } = {}) {
    const runId = validateId(snapshot?.runId, 'terminal')
    return this.#locked(`\0terminal-copy\0${runId}`, () =>
      this.#retainTerminalSnapshot(snapshot, message, { active }),
    )
  }

  async #retainTerminalSnapshot(snapshot, message, { active }) {
    const { manifest, container } = await this.#manifest(snapshot)
    if (manifest.purpose !== 'terminal')
      fail('Invalid private terminal copy.', 403)
    if (!active) {
      // Recovery ZIPs contain project files, not dependency mounts. Once the
      // worker has stopped, retaining a copy must not retain the shared project.
      await this.#releaseTerminalDependencies(manifest.root)
      const state = this.terminalCopies.get(manifest.runId)?.reconciliation
      await recoverTerminalBackups({
        state,
        manifest,
        container,
        openParent: writeParent,
      })
    }
    const receipt = {
      runId: manifest.runId,
      projectId: manifest.projectId,
      actor: manifest.actor,
      ...(manifest.projectName ? { projectName: manifest.projectName } : {}),
      createdAt: manifest.createdAt,
      status: active ? 'active' : 'ready',
      message:
        typeof message === 'string'
          ? message.slice(0, 2000)
          : 'Download your private terminal copy to recover its files.',
    }
    const destination = path.join(container, 'terminal-recovery.json')
    const temporary = destination + '-' + randomUUID()
    await fs.writeFile(temporary, JSON.stringify(receipt), { mode: 0o600 })
    await fs.rename(temporary, destination)
    if (active) this.terminalCopies.get(manifest.runId).phase = 'active'
    else this.terminalCopies.delete(manifest.runId)
    return receipt
  }

  async #terminalRecoveryReceipts(actor, id, { includeActive = false } = {}) {
    const receipts = []
    for (const runId of await fs.readdir(this.snapshotsDir)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(runId)) continue
      if (!includeActive && this.terminalCopies.has(runId)) continue
      const receipt = await storedManifest(
        this.snapshotsDir,
        runId,
        'terminal-recovery.json',
      )
      if (
        !receipt ||
        (id !== undefined && receipt.projectId !== id) ||
        receipt.actor !== actor ||
        receipt.runId !== runId
      )
        continue
      receipts.push({
        projectId: receipt.projectId,
        ...(receipt.projectName ? { projectName: receipt.projectName } : {}),
        runId,
        createdAt: receipt.createdAt,
        status: receipt.status === 'active' ? 'interrupted' : 'ready',
        message: receipt.message,
      })
    }
    return receipts.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async terminalRecoveries(id, actor) {
    validateId(id)
    validateOwner(actor)
    return this.#terminalRecoveryReceipts(actor, id)
  }

  async personalTerminalRecoveries(actor) {
    validateOwner(actor)
    this.assertActorActive?.(actor)
    const receipts = await this.#terminalRecoveryReceipts(actor)
    this.assertActorActive?.(actor)
    return receipts
  }

  async terminalRecovery(id, actor, runId) {
    validateId(id)
    validateId(runId, 'terminal')
    validateOwner(actor)
    this.assertActorActive?.(actor)
    const active = this.terminalCopies.get(runId)
    if (active) {
      if (active.actor !== actor || active.projectId !== id)
        fail('Private terminal recovery not found.', 404)
      fail(
        'This terminal is open or finishing its file updates. Wait for it to close before recovering or discarding its private copy.',
        409,
      )
    }
    return this.#locked(`\0terminal-copy\0${runId}`, () =>
      this.#terminalRecovery(id, actor, runId),
    )
  }

  async #terminalRecovery(id, actor, runId) {
    validateId(id)
    validateId(runId, 'terminal')
    validateOwner(actor)
    this.assertActorActive?.(actor)
    const root = path.join(this.snapshotsDir, runId, 'workspace')
    let manifest, container
    try {
      ;({ manifest, container } = await this.#manifest({ root, runId }))
    } catch {
      fail('Private terminal recovery not found.', 404)
    }
    if (
      manifest.purpose !== 'terminal' ||
      manifest.projectId !== id ||
      manifest.actor !== actor
    )
      fail('Private terminal recovery not found.', 404)
    if (this.terminalCopies.has(runId))
      fail(
        'This terminal is open or finishing its file updates. Wait for it to close before recovering or discarding its private copy.',
        409,
      )
    this.#assertTerminalStopped(root)
    await recoverTerminalBackups({
      manifest,
      container,
      openParent: writeParent,
    })
    this.assertActorActive?.(actor)
    return {
      ...manifest,
      id,
      name: manifest.projectName
        ? `${manifest.projectName} terminal files`
        : 'Terminal recovery',
    }
  }

  async deleteTerminalRecovery(id, actor, runId) {
    const snapshot = await this.terminalRecovery(id, actor, runId)
    await this.cleanupTerminalSnapshot(snapshot)
    return { removed: true, runId }
  }

  async readTerminalRecoveryFile(id, actor, runId, filename, options = {}) {
    const snapshot = await this.terminalRecovery(id, actor, runId)
    return workspaceFileBytes(await guarded(snapshot.root, filename), {
      tooLargeMessage:
        'This recovery file exceeds the 32 MiB download limit. Ask the server administrator to recover it from this private copy.',
      ...options,
      requireUnchanged: true,
    })
  }

  async cleanupTerminalSnapshot(snapshot, { finalize = false } = {}) {
    const runId = validateId(snapshot?.runId, 'terminal')
    return this.#locked(`\0terminal-copy\0${runId}`, () =>
      this.#cleanupTerminalSnapshot(snapshot, { finalize }),
    )
  }

  async #cleanupTerminalSnapshot(snapshot, { finalize }) {
    const { manifest, container } = await this.#manifest(snapshot)
    if (manifest.purpose !== 'terminal')
      fail('Invalid private terminal copy.', 403)
    if (!finalize && this.terminalCopies.has(manifest.runId))
      fail(
        'This terminal is open or finishing its file updates. Wait for it to close before discarding its private copy.',
        409,
      )
    await this.#releaseTerminalDependencies(manifest.root)
    // Remove the public recovery name atomically before walking/deleting files.
    // A scan can never mistake a partially removed copy for intended deletions.
    const discarded = path.join(
      this.snapshotsDir,
      `.terminal-discard-${randomUUID()}`,
    )
    await fs.rename(container, discarded)
    try {
      await removeDisposableTree(discarded)
    } catch (error) {
      await fs.rename(discarded, container).catch(() => {})
      throw error
    }
    this.terminalCopies.delete(manifest.runId)
  }

  #assertTerminalStopped(root) {
    if (
      this.runtime.isActive?.(root) ||
      [...(this.runtime.children || [])].some(
        (child) => child.workspaceRoot === root,
      )
    )
      fail('The terminal worker is still stopping. Try again shortly.', 409)
  }

  async #releaseTerminalDependencies(root) {
    this.#assertTerminalStopped(root)
    try {
      await this.runtime.clearInheritedDependencies?.(root, { force: true })
    } catch (error) {
      throw Object.assign(
        new WorkspaceError(
          'The private terminal copy could not release its dependency cache. Retry, or ask the server administrator to check terminal storage.',
          503,
        ),
        { cause: error },
      )
    }
  }

  async withFileCheckWorkspace(id, actor, { signal, file }, check) {
    return this.fileCheckSlots.run(signal, async (holdThroughCleanup) => {
      const parent = path.join(this.dataDir, 'file-checks')
      await fs.mkdir(parent, { recursive: true, mode: 0o700 })
      if ((await fs.realpath(parent)) !== parent)
        fail('Invalid file check directory.', 403)
      const root = await fs.mkdtemp(path.join(parent, 'check-'))
      let claimed = false,
        workerReleased,
        captured,
        copied,
        changed = false
      const stopWatching = this.watchSourceChanges(id, () => {
        changed = true
      })
      const maxBytes = Math.min(
        this.storage?.allocationBytes ?? Infinity,
        128 * 1024 ** 2,
      )
      try {
        await this.runtime.claimTemporaryWorkspace?.(root)
        claimed = true
        // Writers own this lock only while files and dependency bindings are
        // copied. Participants can save throughout the Lean run.
        await this.#locked(id, async () => {
          signal?.throwIfAborted()
          const project = this.get(id, actor)
          this.#ready(project)
          copied = await copyWorkspace(project.root, root, {
            signal,
            checkSourceBytes: maxBytes,
          })
          await this.runtime.inheritDependencies?.(project.root, root)
          captured = project
          changed = false
        })
        const fingerprint = await sourceFingerprint(root, { signal })
        signal?.throwIfAborted()
        this.get(id, actor)
        if (
          file &&
          !changed &&
          captured.kind !== 'single-file' &&
          copied.leanSources > 1 &&
          copied.bytes < maxBytes &&
          this.runtime.seedFileCheck
        ) {
          const seeded = await this.runtime.seedFileCheck(
            captured.root,
            root,
            file,
            { signal, maxBytes: maxBytes - copied.bytes },
          )
          if (
            seeded &&
            (fingerprint !==
              (await this.checkFingerprint(id, actor, { signal })) ||
              changed)
          )
            for (const packageDir of seeded)
              await removeDisposableTree(
                path.join(root, packageDir, '.lake/build'),
              )
          signal?.throwIfAborted()
          this.get(id, actor)
        }
        return await check(root, fingerprint, (child) => {
          workerReleased = child.workerReleased
        })
      } catch (error) {
        if (error !== unsupportedFileCheckCopy) throw error
      } finally {
        stopWatching()
        if (claimed && this.runtime.releaseTemporaryWorkspace) {
          const removed = await this.runtime.releaseTemporaryWorkspace(root)
          if (removed === false && workerReleased)
            holdThroughCleanup(
              workerReleased.then(() =>
                this.runtime.releaseTemporaryWorkspace(root),
              ),
            )
        } else await removeDisposableTree(root)
      }
      // Keep the existing whole-project freshness guard for inputs we cannot
      // copy completely within the source and storage limits.
      signal?.throwIfAborted()
      return check(this.get(id, actor).root)
    })
  }

  async checkFingerprint(id, owner, options = {}) {
    const { signal } = options
    signal?.throwIfAborted()
    const project = this.get(id, owner)
    if (options.timeoutMs !== undefined)
      return this.#locked(id, () =>
        sourceFingerprint(this.get(id, owner).root, options),
      )
    // A save or access change enqueues a different lock tail immediately. Only
    // readers in this exact position can use the same scan, and all must have
    // requested it before traversal starts, including post-check verification.
    let read = this.fingerprintReads.get(this.locks.get(id))
    if (!read?.active) {
      let lock
      read = new SharedSourceRead((scanSignal) =>
        this.#locked(id, () => {
          this.fingerprintReads.delete(lock)
          return sourceFingerprint(project.root, { signal: scanSignal })
        }),
      )
      lock = this.locks.get(id)
      this.fingerprintReads.set(lock, read)
    }
    const digest = await read.wait(signal)
    this.get(id, owner)
    return digest
  }

  async #cleanupIncompleteCapture(project, runId, actor, createdContainer) {
    // Exclusive mkdir identifies our container even if its first marker
    // write failed. Never clean an existing run or a replaced directory.
    const container = path.join(this.snapshotsDir, runId)
    const root = path.join(container, 'workspace')
    if (await exists(path.join(container, 'manifest.json'))) return
    const current = await exists(container)
    if (
      current?.isDirectory() &&
      !current.isSymbolicLink() &&
      current.dev === createdContainer.dev &&
      current.ino === createdContainer.ino &&
      (await fs.realpath(container)) === container
    ) {
      const claim = await storedManifest(
        this.snapshotsDir,
        runId,
        'ownership.json',
      )
      if (
        claim?.projectId === project.id &&
        claim.owner === project.owner &&
        claim.actor === actor &&
        claim.runId === runId &&
        claim.root === root
      ) {
        if (await exists(root)) await this.#releaseTerminalDependencies(root)
        await removeDisposableTree(container)
      } else if (!claim && !(await exists(root))) {
        // A failed marker write precedes all workspace content. Remove
        // only its partial file, then require the container to be empty.
        await fs.rm(path.join(container, 'ownership.json'), {
          force: true,
        })
        await fs.rmdir(container)
      }
    }
  }

  async #capture(project, runId, actor = project.owner, options = {}) {
    const capture = () => {
      const current = this.requireEditor(project.id, actor)
      this.#ready(current, options.allowUnprepared === true)
      return this.#captureAllocated(current, runId, actor, options)
    }
    return this.storage
      ? this.storage.withReservation({ signal: options.signal }, capture)
      : capture()
  }

  async #captureAllocated(
    project,
    runId,
    actor = project.owner,
    { purpose, sourceRunId, signal, onClaimed } = {},
  ) {
    signal?.throwIfAborted()
    const { id, owner } = project
    const container = path.join(this.snapshotsDir, runId)
    await fs
      .mkdir(container, { recursive: false, mode: 0o700 })
      .catch((error) => {
        if (error.code === 'EEXIST')
          fail('A candidate workspace already exists for this run', 409)
        throw error
      })
    const createdContainer = await fs.lstat(container)
    try {
      onClaimed?.(createdContainer)
      const root = path.join(container, 'workspace')
      // This server-owned marker precedes every source copy and dependency bind.
      // An interrupted capture remains attributable even without its manifest.
      await fs.writeFile(
        path.join(container, 'ownership.json'),
        JSON.stringify({
          projectId: id,
          owner,
          actor,
          runId,
          root,
          ...(purpose ? { purpose } : {}),
          ...(sourceRunId ? { sourceRunId } : {}),
        }),
        { mode: 0o600, flag: 'wx' },
      )
      const inherit = typeof this.runtime.inheritDependencies === 'function'
      const reusableDependencies =
        project.status === 'ready' ||
        !!this.runtime.verifiedDependencyRoot?.(project.root)
      // When dependencies are mounted separately, a busy build is optional.
      // Capture the sources without reading any in-progress Lake outputs.
      const omitDependencies = inherit || !reusableDependencies
      await withBuildCacheRead(
        project.root,
        signal,
        (clean) =>
          copyWorkspace(project.root, root, {
            omitDependencies,
            omitBuilds: !clean,
            signal,
          }),
        { skipBusy: omitDependencies },
      )
      signal?.throwIfAborted()
      if (inherit && reusableDependencies)
        await this.runtime.inheritDependencies(project.root, root)
      signal?.throwIfAborted()
      const files = []
      const links = []
      for (const entry of await this.#walk(root, {
        includeLinks: true,
        limit: Infinity,
        signal,
      })) {
        signal?.throwIfAborted()
        if (entry.link !== undefined)
          links.push({ path: entry.path, target: entry.link })
        else
          files.push({
            path: entry.path,
            hash: await fileHash(await guarded(root, entry.path), signal),
          })
      }
      let sourceRevision = project.sourceRevision || null
      if (await exists(path.join(this.repositoryRoot(project), '.git'))) {
        try {
          sourceRevision = (
            await this.#command(
              project,
              [...GIT_ARGS, 'rev-parse', 'HEAD'],
              30000,
              'none',
              {},
              { signal, queue: false },
            )
          ).stdout.trim()
        } catch {
          signal?.throwIfAborted()
          /* Commit metadata is optional; file hashes still bind this copy. */
        }
      }
      signal?.throwIfAborted()
      const snapshot = {
        root,
        files,
        links,
        sourceRevision,
        projectId: id,
        owner,
        actor,
        runId,
        ...(purpose ? { purpose } : {}),
        ...(sourceRunId ? { sourceRunId } : {}),
        ...(purpose === 'terminal' ? { projectName: project.name } : {}),
        createdAt: new Date().toISOString(),
      }
      // Record original content outside the writable candidate. It is needed for
      // review and allows recovery after the server restarts.
      const baseline = path.join(container, 'baseline')
      await fs.mkdir(baseline, { mode: 0o700 })
      for (const file of files) {
        signal?.throwIfAborted()
        const destination = path.join(baseline, file.path)
        await fs.mkdir(path.dirname(destination), {
          recursive: true,
          mode: 0o700,
        })
        await fs.copyFile(
          path.join(root, file.path),
          destination,
          constants.COPYFILE_FICLONE,
        )
      }
      signal?.throwIfAborted()
      await fs.writeFile(
        path.join(container, 'manifest.json'),
        JSON.stringify(snapshot),
        { mode: 0o600, flag: 'wx' },
      )
      this.#event(
        project,
        'snapshot',
        `Created candidate workspace for run ${runId}.\n`,
      )
      return snapshot
    } catch (error) {
      await this.#cleanupIncompleteCapture(
        project,
        runId,
        actor,
        createdContainer,
      ).catch((cleanupError) => {
        error.captureCleanupError = cleanupError
      })
      throw error
    }
  }

  async #manifest(snapshot) {
    if (!snapshot || typeof snapshot !== 'object')
      fail('Invalid candidate workspace')
    const runId = validateId(
      snapshot.runId || path.basename(path.dirname(snapshot.root || '')),
      'run',
    )
    const container = path.join(this.snapshotsDir, runId)
    const root = path.join(container, 'workspace')
    if (
      snapshot.root !== root ||
      (await fs.realpath(container)) !== container ||
      (await fs.realpath(root)) !== root
    )
      fail('Invalid candidate workspace', 403)
    const manifest = JSON.parse(
      await fs.readFile(path.join(container, 'manifest.json'), 'utf8'),
    )
    if (manifest.root !== root || manifest.runId !== runId)
      fail('Invalid candidate manifest', 403)
    return { manifest, container }
  }

  async changes(
    snapshot,
    { skipNoneditable = false, onSkipped, ignoredPaths = new Set() } = {},
  ) {
    const { manifest, container } = await this.#manifest(snapshot)
    const base = new Map(manifest.files.map((file) => [file.path, file]))
    const entries = await this.#walk(manifest.root, {
      includeLinks: true,
      limit: MAX_FILES + 1,
    })
    if (entries.length > MAX_FILES)
      fail(
        'The private copy contains too many files. Remove generated output or download the copy for recovery.',
        413,
      )
    this.#checkLinks(manifest, entries, 'Candidate symbolic links changed')
    const current = new Map(
      entries
        .filter((file) => file.link === undefined)
        .map((file) => [file.path, file]),
    )
    const ignored = (filename) => {
      for (
        let candidate = filename;
        candidate !== '.';
        candidate = path.posix.dirname(candidate)
      )
        if (ignoredPaths.has(candidate)) return true
      return false
    }
    const changes = []
    for (const filename of [
      ...new Set([...base.keys(), ...current.keys()]),
    ].sort()) {
      if (ignored(filename)) continue
      const original = base.get(filename)
      if (
        original &&
        current.has(filename) &&
        (await fileHash(await guarded(manifest.root, filename))) ===
          original.hash
      )
        continue
      let before = null
      let after = null
      if (original) {
        try {
          before = (
            await textFile(
              await guarded(path.join(container, 'baseline'), filename),
            )
          ).content
        } catch (error) {
          if (!(error instanceof WorkspaceError)) throw error
          if (skipNoneditable && [413, 415].includes(error.status)) {
            onSkipped?.(filename)
            continue
          }
          fail(`Candidate changed a noneditable file: ${filename}`, 409)
        }
      }
      if (current.has(filename)) {
        try {
          after = (await textFile(await guarded(manifest.root, filename)))
            .content
        } catch (error) {
          if (
            skipNoneditable &&
            (error.code === 'SOURCE_CHANGED' || error.status === 404)
          )
            throw error
          if (!(error instanceof WorkspaceError)) throw error
          if (skipNoneditable && [413, 415].includes(error.status)) {
            onSkipped?.(filename)
            continue
          }
          fail(`Candidate changed a noneditable file: ${filename}`, 409)
        }
      } else {
        // A symlink replacing a source file is an error, not an implicit deletion.
        const target = await exists(path.join(manifest.root, filename))
        if (target)
          fail(`Candidate file ${filename} is not a regular editable file`, 409)
      }
      if (before !== after)
        changes.push({
          path: filename,
          before,
          after,
          beforeHash: original?.hash || null,
        })
    }
    return changes
  }

  async readSnapshotFile(snapshot, filename) {
    const { manifest } = await this.#manifest(snapshot)
    return textFile(await guarded(manifest.root, filename, { write: true }))
  }

  async stageSnapshotPaperLink(
    snapshot,
    projectId,
    actor,
    input,
    { signal } = {},
  ) {
    const { manifest, container } = await this.#manifest(snapshot)
    const assertAuthorized = () => {
      signal?.throwIfAborted()
      const project = this.requireEditor(projectId, actor)
      if (
        manifest.projectId !== projectId ||
        manifest.owner !== project.owner ||
        (manifest.actor || manifest.owner) !== actor ||
        manifest.purpose !== undefined
      )
        fail('This paper link belongs to a different assistant run.', 403)
    }
    return this.#locked(`\0paper-links\0${manifest.runId}`, async () => {
      assertAuthorized()
      const destination = await guarded(manifest.root, PAPER_LINKS_FILE, {
        write: true,
      })
      const before = await textFile(destination, true)
      const link = await makePaperLink(input, {
        signal,
        readText: async (filename) =>
          textFile(await guarded(manifest.root, filename, { write: true })),
        readPdf: async (filename) => {
          const { content } = await workspaceFileBytes(
            await guarded(manifest.root, filename, { write: true }),
            {
              byteLimit: MAX_PDF_FILE_BYTES,
              signal,
              requireUnchanged: true,
              tooLargeMessage: pdfSizeError,
            },
          )
          return { content: validatePdfBytes(filename, content) }
        },
      })
      const content = upsertPaperLink(before?.content, link)
      assertAuthorized()
      if (before?.content !== content) {
        const parent = await writeParent(manifest.root, PAPER_LINKS_FILE)
        let stagingParent
        try {
          // Live diffs scan the candidate. Keep the staging file beside it.
          stagingParent = await writeParent(container, PAPER_LINKS_FILE)
          await durableSourceWrite({
            parent,
            stagingParent,
            destination,
            content,
            mode: before?.mode ?? 0o600,
            authorize: async () => {
              const current = await textFile(destination, true)
              if (current?.hash !== before?.hash)
                fail(
                  'Paper links changed during saving. Retry the tool call.',
                  409,
                )
              assertAuthorized()
            },
          })
        } finally {
          await Promise.all([
            parent.handle.close(),
            stagingParent?.handle.close(),
          ])
        }
      }
      return link
    })
  }

  #checkLinks(manifest, entries, message) {
    const expected = new Map(
      (manifest.links || []).map((link) => [link.path, link.target]),
    )
    const current = entries.filter((entry) => entry.link !== undefined)
    if (
      current.length !== expected.size ||
      current.some((link) => expected.get(link.path) !== link.link)
    )
      fail(message, 409)
  }

  async #assertCurrent(manifest, project, liveChanges = [], { signal } = {}) {
    if (manifest.projectId !== project.id || manifest.owner !== project.owner)
      fail('Candidate belongs to another project', 403)
    const entries = await this.#walk(project.root, {
      includeLinks: true,
      limit: Infinity,
      signal,
    })
    this.#checkLinks(
      manifest,
      entries,
      'Project symbolic links changed during the assistant run. Start a new run from the current project.',
    )
    const current = entries.filter((entry) => entry.link === undefined)
    const base = new Map(manifest.files.map((file) => [file.path, file.hash]))
    for (const change of liveChanges) {
      if (change.after === null) base.delete(change.path)
      else base.set(change.path, sha(change.after))
    }
    if (current.length !== base.size)
      fail(
        'Project files changed during the assistant run. Start a new run from the current project.',
        409,
      )
    for (const entry of current) {
      signal?.throwIfAborted()
      if (
        base.get(entry.path) !==
        (await fileHash(await guarded(project.root, entry.path), signal))
      )
        fail(
          `Project changed during the assistant run: ${entry.path}. Start a new run from the current project.`,
          409,
        )
    }
    return true
  }

  async #assertLiveCurrent(
    manifest,
    project,
    previous,
    next = [],
    { signal } = {},
  ) {
    if (manifest.projectId !== project.id || manifest.owner !== project.owner)
      fail('Candidate belongs to another project', 403)
    const entries = await this.#walk(project.root, {
      includeLinks: true,
      limit: Infinity,
      signal,
    })
    this.#checkLinks(
      manifest,
      entries,
      'Project symbolic links changed during the assistant run. Start a new run from the current project.',
    )
    const paper = await this.#livePaperTransition(project.root, previous, next)
    const base = new Map(manifest.files.map((file) => [file.path, file.hash]))
    for (const change of previous) {
      if (change.after === null) base.delete(change.path)
      else base.set(change.path, sha(change.after))
    }
    const current = new Map(
      entries
        .filter((entry) => entry.link === undefined)
        .map((entry) => [entry.path, entry]),
    )
    const touched = new Set([...previous, ...next].map((change) => change.path))
    const configuration = new Set([
      'lean-toolchain',
      'lakefile.lean',
      'lakefile.toml',
      'lake-manifest.json',
    ])
    const protectedPath = (filename) =>
      configuration.has(path.posix.basename(filename)) || touched.has(filename)
    for (const filename of new Set([...base.keys(), ...current.keys()])) {
      signal?.throwIfAborted()
      if (!protectedPath(filename) || (paper && filename === PAPER_LINKS_FILE))
        continue
      const expected = base.get(filename) ?? null
      const actual = current.has(filename)
        ? await fileHash(await guarded(project.root, filename), signal)
        : null
      if (expected !== actual)
        fail(
          `Project changed during the assistant run: ${filename}. Start a new run from the current project.`,
          409,
        )
    }
    return paper
  }

  async #assertTouched(manifest, project, live) {
    if (manifest.projectId !== project.id || manifest.owner !== project.owner)
      fail('Candidate belongs to another project', 403)
    const paper = await this.#livePaperTransition(project.root, live, [])
    for (const change of live) {
      if (paper && change.path === PAPER_LINKS_FILE) continue
      const actual = await textFile(
        await guarded(project.root, change.path, { write: true }),
        true,
      )
      if (
        (actual?.hash ?? null) !==
        (change.after === null ? null : sha(change.after))
      )
        fail(
          `Project changed during the assistant run: ${change.path}. Undo cannot overwrite your saved changes.`,
          409,
        )
    }
    return paper
  }

  async assertSnapshotCurrent(snapshot) {
    const { manifest } = await this.#manifest(snapshot)
    const project = this.requireEditor(
      manifest.projectId,
      manifest.actor || manifest.owner,
    )
    return this.#locked(project.id, () =>
      this.#assertCurrent(
        manifest,
        this.requireEditor(project.id, manifest.actor || manifest.owner),
      ),
    )
  }

  async #candidateChanges(
    manifest,
    container,
    changes,
    {
      allowProjectFiles = false,
      allowProjectConfiguration = false,
      signal,
    } = {},
  ) {
    if (!Array.isArray(changes) || changes.length > 1000)
      fail('Invalid assistant change set')
    const original = new Map(
      manifest.files.map((file) => [file.path, file.hash]),
    )
    const seen = new Set(),
      result = []
    for (const change of changes) {
      signal?.throwIfAborted()
      if (!change || typeof change !== 'object')
        fail('Invalid assistant change')
      const filename = relativeFile(change.path, { write: true })
      const configuration =
        allowProjectConfiguration && CONFIGURATION_FILES.has(filename)
      if (
        !allowProjectConfiguration &&
        filename.split('/').some((part) => CONFIGURATION_FILES.has(part))
      )
        fail('Assistant edits cannot change project configuration', 409)
      if (
        !configuration &&
        !allowProjectFiles &&
        (!filename.endsWith('.lean') ||
          path.posix.basename(filename) === 'lakefile.lean')
      )
        fail('Live assistant edits may change Lean source files only', 409)
      if (seen.has(filename))
        fail('An assistant change set contains duplicate paths')
      seen.add(filename)
      if (
        !((configuration || allowProjectFiles) && change.after === null) &&
        (typeof change.after !== 'string' ||
          Buffer.byteLength(change.after) > sourceFileByteLimit(filename) ||
          change.after.includes('\0'))
      )
        fail(
          allowProjectFiles
            ? 'Assistant edits require editable project text'
            : 'Live assistant edits require editable Lean text and cannot delete files',
          409,
        )
      const beforeHash = original.get(filename) ?? null
      if (beforeHash !== change.beforeHash)
        fail(`Original baseline does not match ${filename}`, 409)
      let before = null
      if (beforeHash !== null) {
        const baseline = await textFile(
          await guarded(path.join(container, 'baseline'), filename),
        )
        if (baseline.hash !== beforeHash)
          fail('The protected assistant baseline changed', 409)
        before = baseline.content
      }
      if (change.before !== undefined && change.before !== before)
        fail(`Original baseline content does not match ${filename}`, 409)
      if (change.after !== before)
        result.push({ path: filename, before, after: change.after, beforeHash })
    }
    return result
  }

  async #livePaperTransition(root, previous, next) {
    const old = previous.find((change) => change.path === PAPER_LINKS_FILE)
    const desired = next.find((change) => change.path === PAPER_LINKS_FILE)
    if (!old && !desired) return
    const baseline = (old || desired).before
    const current = await textFile(
      await guarded(root, PAPER_LINKS_FILE, { write: true }),
      true,
    )
    const before = current?.content ?? null
    const after = mergePaperLinkChanges({
      baseline,
      before: old ? old.after : baseline,
      after: desired ? desired.after : baseline,
      current: before,
    })
    if (after !== undefined)
      return {
        path: PAPER_LINKS_FILE,
        before,
        after,
        beforeHash: current?.hash ?? null,
      }
  }

  #liveTransition(previous, next, paper) {
    const old = new Map(previous.map((change) => [change.path, change]))
    const desired = new Map(next.map((change) => [change.path, change]))
    const transition = []
    for (const filename of [
      ...new Set([...old.keys(), ...desired.keys()]),
    ].sort()) {
      if (paper && filename === PAPER_LINKS_FILE) {
        if (paper.before !== paper.after) transition.push(paper)
        continue
      }
      const original = old.get(filename) || desired.get(filename)
      const before = old.has(filename)
        ? old.get(filename).after
        : original.before
      const after = desired.has(filename)
        ? desired.get(filename).after
        : original.before
      if (before !== after)
        transition.push({
          path: filename,
          before,
          after,
          beforeHash: before === null ? null : sha(before),
        })
    }
    return transition
  }

  async syncLive(snapshot, changes, previousChanges = [], options = {}) {
    const { manifest, container } = await this.#manifest(snapshot)
    const initial = this.requireEditor(
      manifest.projectId,
      manifest.actor || manifest.owner,
    )
    return this.#locked(initial.id, async () => {
      const project = this.requireEditor(
        initial.id,
        manifest.actor || manifest.owner,
      )
      this.#ready(project, options.allowProjectConfiguration === true)
      const previous = await this.#candidateChanges(
        manifest,
        container,
        previousChanges,
        options,
      )
      const next = await this.#candidateChanges(
        manifest,
        container,
        changes,
        options,
      )
      const paper = await this.#assertLiveCurrent(
        manifest,
        project,
        previous,
        next,
        options,
      )
      const transition = this.#liveTransition(previous, next, paper)
      if (transition.some((change) => CONFIGURATION_FILES.has(change.path)))
        this.assertConfigurationIdle?.(
          project.id,
          manifest.actor || manifest.owner,
          {
            agentRunId: options.agentRunId,
          },
        )
      options.signal?.throwIfAborted()
      await this.#applyLocked(
        project,
        transition,
        'live',
        () => this.requireEditor(project.id, manifest.actor || manifest.owner),
        { detectMoves: true },
      )
      return next
    })
  }

  async assertLive(snapshot, liveChanges = [], options = {}) {
    const { manifest, container } = await this.#manifest(snapshot)
    const initial = this.requireEditor(
      manifest.projectId,
      manifest.actor || manifest.owner,
    )
    return this.#locked(initial.id, async () => {
      const project = this.requireEditor(
        initial.id,
        manifest.actor || manifest.owner,
      )
      this.#ready(project, options.allowProjectConfiguration === true)
      const live = await this.#candidateChanges(
        manifest,
        container,
        liveChanges,
        options,
      )
      await this.#assertLiveCurrent(manifest, project, live, live, options)
      return true
    })
  }

  async undoLive(snapshot, liveChanges, options = {}) {
    const { manifest, container } = await this.#manifest(snapshot)
    const initial = this.requireEditor(
      manifest.projectId,
      manifest.actor || manifest.owner,
    )
    return this.#locked(initial.id, async () => {
      const project = this.requireEditor(
        initial.id,
        manifest.actor || manifest.owner,
      )
      this.#ready(project, true)
      const live = await this.#candidateChanges(
        manifest,
        container,
        liveChanges,
        options,
      )
      const paper = await this.#assertTouched(manifest, project, live)
      const transition = this.#liveTransition(live, [], paper)
      if (transition.some((change) => CONFIGURATION_FILES.has(change.path)))
        this.assertConfigurationIdle?.(
          project.id,
          manifest.actor || manifest.owner,
        )
      return this.#applyLocked(project, transition, 'undo', () =>
        this.requireEditor(project.id, manifest.actor || manifest.owner),
      )
    })
  }

  async cleanupVerificationCopy(snapshot, { stopWorkers = false } = {}) {
    if (snapshot?.purpose !== 'verification')
      fail('Invalid verification workspace.', 403)
    const runId = validateId(
      snapshot?.runId || path.basename(path.dirname(snapshot?.root || '')),
      'run',
    )
    const container = path.join(this.snapshotsDir, runId)
    const root = path.join(container, 'workspace')
    if (snapshot?.root !== root) fail('Invalid verification workspace.', 403)
    return this.#locked(`\0verification-cleanup\0${runId}`, () =>
      this.#cleanupVerificationCopy(
        snapshot,
        runId,
        container,
        root,
        stopWorkers,
      ),
    )
  }

  async #cleanupVerificationCopy(
    snapshot,
    runId,
    container,
    root,
    stopWorkers,
  ) {
    const current = await exists(container)
    if (!current) return
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      (await fs.realpath(container)) !== container
    )
      fail('Invalid verification workspace.', 403)
    const manifest = await storedManifest(this.snapshotsDir, runId)
    const ownership = await storedManifest(
      this.snapshotsDir,
      runId,
      'ownership.json',
    )
    const records = [manifest, ownership].filter((record) => record !== null)
    const originalId = validateId(snapshot.sourceRunId, 'run')
    const original = await storedManifest(this.snapshotsDir, originalId)
    if (
      !records.length ||
      !original ||
      original.purpose === 'terminal' ||
      original.purpose === 'verification' ||
      originalId === runId ||
      original.runId !== originalId ||
      original.root !== path.join(this.snapshotsDir, originalId, 'workspace') ||
      original.projectId !== snapshot.projectId ||
      (original.actor || original.owner) !== snapshot.actor ||
      records.some(
        (record) =>
          record.purpose !== 'verification' ||
          record.sourceRunId !== originalId ||
          record.runId !== runId ||
          record.root !== root ||
          record.projectId !== original.projectId ||
          record.owner !== original.owner ||
          (record.actor || record.owner) !== (original.actor || original.owner),
      )
    )
      fail(
        'This copy is not a disposable verification workspace for this run.',
        403,
      )
    if (stopWorkers) await this.runtime.stopProject?.(root)
    if (
      this.runtime.isActive?.(root) ||
      [...(this.runtime.children || [])].some(
        (child) => child.workspaceRoot === root,
      ) ||
      (this.runtime.queue || []).some((job) => path.resolve(job.root) === root)
    )
      fail(
        'The independent check is still stopping. Retry cleanup shortly.',
        409,
      )
    if (this.runtime.releaseVerificationWorkspace)
      await this.runtime.releaseVerificationWorkspace(root)
    else await this.runtime.clearInheritedDependencies?.(root, { force: true })
    // Keep the server-owned claims until all disposable payload is removed,
    // so a failed removal can be validated and retried without losing attribution.
    for (const name of ['workspace', 'baseline', 'reverted'])
      await removeDisposableTree(path.join(container, name))
    const remaining = await fs.readdir(container)
    if (
      remaining.some(
        (name) => !['manifest.json', 'ownership.json'].includes(name),
      )
    )
      fail(
        'The verification copy contains unexpected recovery files. Ask the administrator to inspect it.',
        409,
      )
    await fs.rm(path.join(container, 'manifest.json'), { force: true })
    await fs.rm(path.join(container, 'ownership.json'), { force: true })
    await fs.rmdir(container)
  }

  async verificationCopy(snapshot, changes, options = {}) {
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted()
      try {
        return await this.#verificationCopyOnce(snapshot, changes, options)
      } catch (error) {
        if (!error.verificationCaptureChanged || attempt >= 2) throw error
      }
    }
  }

  async #verificationCopyOnce(snapshot, changes, options = {}) {
    const { liveChanges = [], signal } = options
    signal?.throwIfAborted()
    const { manifest, container } = await this.#manifest(snapshot)
    const initial = this.requireEditor(
      manifest.projectId,
      manifest.actor || manifest.owner,
    )
    const project = initial
    this.#ready(project, options.allowProjectConfiguration === true)
    if (!Array.isArray(changes) || changes.length > 1000)
      fail('Invalid verification change set')
    return (async () => {
      const currentProject = this.requireEditor(
        project.id,
        manifest.actor || manifest.owner,
      )
      this.#ready(currentProject, options.allowProjectConfiguration === true)
      signal?.throwIfAborted()
      const previous = await this.#candidateChanges(
        manifest,
        container,
        liveChanges,
        {
          allowProjectFiles: options.allowProjectFiles === true,
          allowProjectConfiguration: options.allowProjectConfiguration === true,
          signal,
        },
      )
      const proposed = await this.#candidateChanges(
        manifest,
        container,
        changes,
        {
          allowProjectFiles: options.allowProjectFiles === true,
          allowProjectConfiguration: options.allowProjectConfiguration === true,
          signal,
        },
      )
      const live = Object.hasOwn(options, 'liveChanges')
      const paper = live
        ? await this.#assertLiveCurrent(
            manifest,
            currentProject,
            previous,
            proposed,
            { signal },
          )
        : undefined
      if (!live)
        await this.#assertCurrent(manifest, currentProject, [], { signal })
      // Live runs intentionally retain unrelated collaborator edits. Bind the
      // copy to that current context; review-first runs stay bound to their
      // original snapshot. Neither path can accept edits raced into the copy.
      let expected = new Map(
        manifest.files.map((file) => [file.path, file.hash]),
      )
      for (const change of previous) {
        if (change.after === null) expected.delete(change.path)
        else expected.set(change.path, sha(change.after))
      }
      if (live) {
        const entries = await this.#walk(currentProject.root, {
          includeLinks: true,
          limit: Infinity,
          signal,
        })
        const capturedContext = new Map()
        for (const entry of entries) {
          signal?.throwIfAborted()
          if (entry.link !== undefined) continue
          capturedContext.set(
            entry.path,
            await fileHash(
              await guarded(currentProject.root, entry.path),
              signal,
            ),
          )
        }
        const protectedPaths = new Set([
          ...CONFIGURATION_FILES,
          ...previous.map((change) => change.path),
          ...proposed.map((change) => change.path),
        ])
        if (paper) protectedPaths.delete(PAPER_LINKS_FILE)
        for (const filename of protectedPaths) {
          if (
            (capturedContext.get(filename) ?? null) !==
            (expected.get(filename) ?? null)
          )
            fail(
              `Project changed while preparing verification: ${filename}. Retry from the current project.`,
              409,
            )
        }
        expected = capturedContext
      }
      // The independent copy has its own worker HOME and build artifacts.
      const verified = await this.#capture(
        currentProject,
        randomUUID(),
        manifest.actor || manifest.owner,
        {
          signal,
          purpose: 'verification',
          sourceRunId: manifest.runId,
          allowUnprepared: options.allowProjectConfiguration === true,
        },
      )
      try {
        options.onCaptured?.(verified)
        const sameLinks =
          JSON.stringify(
            [...verified.links].sort((a, b) => a.path.localeCompare(b.path)),
          ) ===
          JSON.stringify(
            [...(manifest.links || [])].sort((a, b) =>
              a.path.localeCompare(b.path),
            ),
          )
        if (
          !sameLinks ||
          verified.files.length !== expected.size ||
          verified.files.some((file) => expected.get(file.path) !== file.hash)
        ) {
          throw Object.assign(
            new WorkspaceError(
              'Project context changed while preparing verification. Retry the check from the current project.',
              409,
            ),
            { verificationCaptureChanged: true },
          )
        }
        this.requireEditor(project.id, manifest.actor || manifest.owner)
        const verifiedPaper = paper
          ? await this.#livePaperTransition(verified.root, previous, proposed)
          : undefined
        if (paper && !verifiedPaper)
          fail(
            'Paper links changed while preparing verification. Retry from the current project.',
            409,
          )
        const transitions = this.#liveTransition(
          previous,
          proposed,
          verifiedPaper,
        )
        for (const change of transitions) {
          signal?.throwIfAborted()
          const destination = await guarded(verified.root, change.path, {
            write: true,
          })
          const before = await textFile(destination, true)
          if ((before?.hash ?? null) !== change.beforeHash)
            fail(`Verification baseline changed for ${change.path}`, 409)
          const parent = await writeParent(verified.root, change.path)
          const temporary = `${parent.anchor}/.lemex-write-${randomUUID()}`
          try {
            if (change.after === null) {
              const reverted = path.join(
                path.dirname(verified.root),
                'reverted',
              )
              await fs.mkdir(reverted, { recursive: true, mode: 0o700 })
              await fs.rename(
                `${parent.anchor}/${parent.name}`,
                path.join(reverted, randomUUID()),
              )
            } else {
              await fs.writeFile(temporary, change.after, {
                flag: 'wx',
                mode: before?.mode ?? 0o600,
              })
              await fs.rename(temporary, `${parent.anchor}/${parent.name}`)
            }
          } finally {
            await fs.rm(temporary, { force: true })
            await parent.handle.close()
          }
        }
        return {
          ...verified,
          sourceRevision: manifest.sourceRevision,
          purpose: 'verification',
          sourceRunId: manifest.runId,
        }
      } catch (error) {
        await this.cleanupVerificationCopy(verified).catch((cleanupError) => {
          error.verificationCleanupError = cleanupError
          // Retain this exact copy for the caller's cleanup retry instead of
          // replacing its attribution with another verification attempt.
          error.verificationCaptureChanged = false
        })
        throw error
      }
    })()
  }

  async prepareVerificationConfiguration(snapshot, changes, { signal } = {}) {
    const { manifest } = await this.#manifest(snapshot)
    if (manifest.purpose !== 'verification')
      fail('Invalid verification workspace.', 403)
    const project = this.requireEditor(
      manifest.projectId,
      manifest.actor || manifest.owner,
    )
    // Notes and other non-Lean edits do not need a working Lean environment.
    if (
      !changes.some(
        (change) =>
          change.path.endsWith('.lean') ||
          CONFIGURATION_FILES.has(change.path.split('/').at(-1)),
      )
    )
      return
    const root = manifest.root
    const readyDependencies =
      project.status === 'ready' ||
      !!this.runtime.verifiedDependencyRoot?.(project.root)
    if (
      readyDependencies &&
      !changes.some((change) => CONFIGURATION_FILES.has(change.path))
    )
      return
    // A library/target edit can reuse the existing pinned dependencies. An
    // explicitly changed toolchain or lockfile needs its own prepared inputs.
    if (
      readyDependencies &&
      !changes.some((change) =>
        ['lean-toolchain', 'lake-manifest.json'].includes(change.path),
      )
    ) {
      await this.runtime.inheritDependencies?.(project.root, root)
      return
    }
    const pinned = await textFile(await guarded(root, 'lean-toolchain'), true)
    if (!pinned)
      fail(
        'Add a pinned lean-toolchain file before checking the project configuration.',
        409,
      )
    const toolchain = validateToolchain(pinned.content.trim())
    await this.#prepareToolchain(toolchain, { signal })
    signal?.throwIfAborted()
    await this.runtime.clearInheritedDependencies?.(root, { force: true })
    await this.#validateDependencyRepositories({ ...project, root })
    const shared = await this.#sharedDependencies(
      { ...project, root, toolchain },
      signal,
    )
    if (!shared)
      await preparePrivateSetupDependencies(this.runtime, root, {
        toolchain,
        signal,
        timeoutMs: this.setupBuildTimeoutMs,
      })
  }

  async #prepareToolchain(toolchain, { signal, onOutput } = {}) {
    signal?.throwIfAborted()
    // Installation can be shared by other projects. Cancel this wait without
    // interrupting their download or holding up the stopped agent's cleanup.
    let abort
    try {
      return await Promise.race([
        this.runtime.prepareToolchain(toolchain, { onOutput }),
        new Promise((_, reject) => {
          abort = () => reject(signal.reason)
          signal?.addEventListener('abort', abort, { once: true })
          if (signal?.aborted) abort()
        }),
      ])
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  async writeFiles(id, owner, files, { assertConfigurationIdle } = {}) {
    this.requireEditor(id, owner)
    if (!Array.isArray(files) || !files.length || files.length > 1000)
      fail('Save between 1 and 1000 files at once.')
    let bytes = 0
    const changes = files.map((file) => {
      if (
        !file ||
        typeof file !== 'object' ||
        typeof file.content !== 'string' ||
        typeof file.expectedHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(file.expectedHash)
      )
        fail('Every saved file requires its content and original hash.')
      bytes += Buffer.byteLength(file.content)
      if (bytes > MAX_SOURCE_BATCH_BYTES)
        fail('Saved files must total at most 32 MiB.', 413)
      return {
        path: relativeFile(file.path, { write: true }),
        after: file.content,
        beforeHash: file.expectedHash,
      }
    })
    return this.#locked(id, () => {
      if (this.jobs.has(id))
        fail('Wait for project preparation to finish before saving.', 409)
      if (changes.some((change) => CONFIGURATION_FILES.has(change.path))) {
        assertConfigurationIdle?.()
        this.assertConfigurationIdle?.(id, owner)
      }
      return this.#applyLocked(
        this.requireEditor(id, owner),
        changes,
        'saved',
        () => this.requireEditor(id, owner),
        { allowExactSaveRetries: true },
      )
    })
  }

  async applyChanges(
    id,
    owner,
    changes,
    {
      snapshot,
      agentRunId,
      setupRepair = false,
      liveEdits = false,
      signal,
      onTransactionPrepared,
    } = {},
  ) {
    this.requireEditor(id, owner)
    if (!Array.isArray(changes) || changes.length > 1000)
      fail('Invalid change set')
    return this.#locked(id, async () => {
      const project = this.requireEditor(id, owner)
      this.#ready(project, true)
      if (changes.some((change) => CONFIGURATION_FILES.has(change?.path)))
        this.assertConfigurationIdle?.(id, owner, { agentRunId })
      if (snapshot) {
        const { manifest } = await this.#manifest(snapshot)
        await this.#assertCurrent(manifest, project, [], { signal })
      }
      if (setupRepair && changes.length) {
        const configuration = await this.#dependencyConfiguration(project)
        for (const change of changes) {
          if (
            !CONFIGURATION_FILES.has(change?.path) ||
            (change.after !== null && typeof change.after !== 'string')
          )
            fail(
              'Setup help can apply only the four root Lean configuration files.',
              400,
            )
          if (change.after === null) delete configuration[change.path]
          else configuration[change.path] = change.after
        }
        project.repairedConfiguration = true
        project.repairedConfigurationDigest = configurationDigest(configuration)
        this.#save(project)
      }
      return this.#applyLocked(
        project,
        changes,
        liveEdits ? 'live' : 'applied',
        () => {
          signal?.throwIfAborted()
          this.requireEditor(id, owner)
        },
        { detectMoves: true, onTransactionPrepared },
      )
    })
  }

  paperSaveState(projectId, receipt) {
    return this.transactions.publicationState(validateId(projectId), receipt)
  }

  async #applyLocked(
    project,
    changes,
    reason = 'applied',
    authorize,
    {
      detectMoves = false,
      moves,
      originRunId,
      allowExactSaveRetries = false,
      onTransactionPrepared,
    } = {},
  ) {
    authorize?.()
    project = this.#record(project.id)
    if (project.archivedAt) fail('Project not found', 404)
    this.#ready(project, true)
    const { id } = project
    const filenames = changes.map((change) => {
      if (!change || typeof change !== 'object') fail('Invalid file change')
      return relativeFile(change.path, { write: true })
    })
    assertTransactionPaths(filenames)
    const seen = new Set()
    const prepared = []
    const unchanged = []
    for (const [index, change] of changes.entries()) {
      const filename = filenames[index]
      this.#assertPlaygroundFile(project, filename)
      if (seen.has(filename)) fail('A change set contains duplicate paths')
      seen.add(filename)
      const creatingUpload = reason === 'uploaded' && change.beforeHash === null
      const assetUpload =
        creatingUpload &&
        isBinaryAssetFile(filename) &&
        Buffer.isBuffer(change.after)
      if (assetUpload) validateBinaryAsset(filename, change.after)
      else if (isBinaryAssetFile(filename))
        fail(
          'Binary assets are read only. Upload a new file with a different name.',
          415,
        )
      else if (
        change.after !== null &&
        (typeof change.after !== 'string' ||
          Buffer.byteLength(change.after) >
            (creatingUpload
              ? uploadFileByteLimit(filename)
              : sourceFileByteLimit(filename)) ||
          change.after.includes('\0'))
      )
        fail('Invalid changed file content')
      if (
        change.beforeHash !== null &&
        (typeof change.beforeHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(change.beforeHash))
      )
        fail('Every change requires its original file hash')
      const destination = await guarded(project.root, filename, { write: true })
      if (assetUpload && (await exists(destination)))
        fail(
          `A file named ${filename} already exists. Rename the asset before uploading.`,
          409,
        )
      const before = assetUpload ? null : await textFile(destination, true)
      const exactSave =
        allowExactSaveRetries && before?.content === change.after
      if ((before?.hash ?? null) !== change.beforeHash && !exactSave) {
        if (originRunId)
          fail(
            `The saved version of ${filename} changed before this terminal could publish its group of edits.`,
            409,
          )
        fail(
          reason === 'saved'
            ? `Cannot save: ${filename} changed since it was opened. Reload it before saving.`
            : `Cannot apply: ${filename} changed since the assistant run started.`,
          409,
        )
      }
      if (exactSave) {
        unchanged.push({
          path: filename,
          destination,
          content: before.content,
          hash: before.hash,
        })
        continue
      }
      prepared.push({
        ...change,
        path: filename,
        destination,
        existed: !!before,
        mode: before?.mode ?? 0o600,
        before: before?.content ?? null,
      })
    }
    // A response can be lost after a complete batch commits. Confirm exact
    // saved bytes without journaling or replacing them again. Fsync also covers
    // a same-text retry following an uncertain single-file acknowledgement.
    for (const file of unchanged) {
      const parent = await writeParent(project.root, file.path, {
        create: false,
      })
      try {
        await durableSourceWrite({
          parent,
          destination: file.destination,
          content: file.content,
          unchanged: true,
          authorize: async () => {
            authorize?.()
            const current = await textFile(file.destination, true)
            if (current?.hash !== file.hash)
              fail(
                `Cannot save: ${file.path} changed during saving. Reload it before saving.`,
                409,
              )
            authorize?.()
          },
        })
      } finally {
        await parent.handle
          .close()
          .catch((error) => this.#saveDiagnostic(id, error, 'close'))
      }
    }
    authorize?.()
    const committedHashes = new Map(
      unchanged.map((file) => [file.path, file.hash]),
    )
    const savedFiles = () =>
      filenames.map((filename) => ({
        path: filename,
        hash: committedHashes.get(filename),
      }))
    let requiresPreparation =
      unchanged.some((file) => CONFIGURATION_FILES.has(file.path)) &&
      project.needsPreparation === true
    if (!prepared.length)
      return allowExactSaveRetries
        ? { applied: 0, requiresPreparation, files: savedFiles() }
        : { applied: 0, files: [] }
    let transaction
    try {
      transaction = await this.transactions.apply(project, prepared, {
        authorize,
        onPrepared: onTransactionPrepared,
        onCommitted: (current, committed) => {
          for (const change of committed)
            committedHashes.set(change.path, change.afterHash)
          requiresPreparation =
            this.#transactionConfiguration(current, committed) ||
            requiresPreparation
        },
      })
    } catch (error) {
      if (error.projectRecovery) this.#changed(id, [], 'project')
      throw error
    }
    const action =
      reason === 'live'
        ? `Saved ${prepared.length} live assistant edits`
        : reason === 'saved'
          ? `Saved ${prepared.length} files`
          : reason === 'undo'
            ? `Undid ${prepared.length} live assistant edits`
            : `Applied ${prepared.length} reviewed changes`
    this.#optionalEvent(
      project,
      reason,
      `${action}. Backup: ${path.relative(this.dataDir, transaction)}\n`,
    )
    this.#changed(
      id,
      prepared.map((change) => change.path),
      'files',
      prepared
        .filter((change) => change.after === null)
        .map((change) => change.path),
      moves ??
        (detectMoves
          ? unchangedFileMoves(
              prepared.filter(
                (change) => !CONFIGURATION_FILES.has(change.path),
              ),
            )
          : []),
      originRunId,
    )
    return {
      applied: prepared.length,
      requiresPreparation,
      files: savedFiles(),
    }
  }

  #transactionConfiguration(project, changes) {
    let requiresPreparation = false
    for (const change of changes)
      requiresPreparation =
        this.#invalidateConfiguration(
          project,
          change.path,
          change.beforeHash !== change.afterHash,
        ) || requiresPreparation
    return requiresPreparation
  }
}
