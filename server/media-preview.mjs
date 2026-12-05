import { fork } from 'node:child_process'
import { finished } from 'node:stream/promises'
import compression from 'compression'
import {
  MAX_IMAGE_FILE_BYTES,
  MAX_HTML_PREVIEW_BYTES,
  MAX_SVG_PREVIEW_BYTES,
  imageMimeType,
  isHtmlFile,
  isPdfFile,
  isSvgFile,
} from '../shared/file-previews.mjs'
import { validateImageBytes } from './image-preview.mjs'
import { pdfDisposition } from './pdf-preview.mjs'
import { downloadDisposition } from './project-downloads.mjs'
import { validateWorkspaceFilePath } from './workspaces.mjs'

export const HTML_PREVIEW_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox"
const IMAGE_PREVIEW_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox"
const fail = (message, status = 415) => {
  throw Object.assign(new Error(message), { status })
}
const previewFailure = () =>
  Object.assign(
    new Error(
      'The HTML preview could not finish. Try reloading or download the original.',
    ),
    { status: 503 },
  )

async function renderHtml(content, filename, readAsset, signal) {
  const deadline = AbortSignal.timeout(20_000)
  const rendering = signal ? AbortSignal.any([signal, deadline]) : deadline
  rendering.throwIfAborted()
  const worker = fork(
    new URL('./html-preview-worker.mjs', import.meta.url),
    [],
    {
      execArgv: ['--max-old-space-size=384'],
      env: {},
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    },
  )
  const closed = new Promise((resolve) => worker.once('close', resolve))
  let abort
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(rendering.reason)
      rendering.addEventListener('abort', abort, { once: true })
      const send = (reply) =>
        worker.send(reply, (error) => {
          if (error) reject(previewFailure())
        })
      worker.on('message', async (message) => {
        if (rendering.aborted) return
        if (message.type === 'html') return resolve(message.html)
        if (message.type === 'error')
          return reject(
            Object.assign(new Error(message.message), {
              status: message.status,
            }),
          )
        if (message.type !== 'asset') return reject(previewFailure())
        let reply
        try {
          const asset = await readAsset(
            message.name,
            message.byteLimit,
            rendering,
          )
          reply = { content: asset.content }
        } catch (error) {
          reply = { error: { message: error.message, status: error.status } }
        }
        if (!rendering.aborted && worker.connected) send(reply)
      })
      worker.once('error', () => reject(previewFailure()))
      worker.once('exit', (_code, exitSignal) => {
        reject(
          exitSignal === 'SIGABRT'
            ? Object.assign(
                new Error(
                  'This HTML preview ran out of memory. Split it into smaller pages or download the original.',
                ),
                { status: 413 },
              )
            : previewFailure(),
        )
      })
      send({ content, filename })
    })
  } catch (error) {
    if (deadline.aborted && error === deadline.reason)
      fail(
        'This HTML document took too long to preview. Split it into smaller pages or download the original.',
        408,
      )
    throw error
  } finally {
    rendering.removeEventListener('abort', abort)
    if (worker.exitCode === null && worker.signalCode === null)
      worker.kill('SIGKILL')
    await closed
  }
}

export async function readMediaPreview(
  workspaces,
  id,
  actor,
  filename,
  { signal } = {},
) {
  workspaces.get(id, actor)
  validateWorkspaceFilePath(filename)
  const type = imageMimeType(filename)
  const html = isHtmlFile(filename)
  if (!type && !html) fail('Choose an image, HTML, or PDF file to preview.')
  const limit = html
    ? MAX_HTML_PREVIEW_BYTES
    : isSvgFile(filename)
      ? MAX_SVG_PREVIEW_BYTES
      : MAX_IMAGE_FILE_BYTES
  let file
  try {
    file = await workspaces.readDownloadFile(id, actor, filename, {
      byteLimit: limit,
      signal,
    })
  } catch (error) {
    if (error.status === 413)
      fail(
        `This ${html ? 'HTML document' : isSvgFile(filename) ? 'SVG' : 'image'} exceeds the ${limit / (1024 * 1024)} MiB preview limit. ${html ? 'Split it into smaller pages or download the original.' : 'Reduce it or download the original file.'}`,
        413,
      )
    throw error
  }
  workspaces.get(id, actor)
  let content
  if (type) content = validateImageBytes(filename, file.content)
  else
    content = await renderHtml(
      file.content,
      file.path,
      async (name, byteLimit, assetSignal) => {
        const asset = await workspaces.readDownloadFile(id, actor, name, {
          byteLimit,
          signal: assetSignal,
        })
        workspaces.get(id, actor)
        return asset
      },
      signal,
    )
  workspaces.get(id, actor)
  return { path: file.path, content, type: type || 'text/html; charset=utf-8' }
}

export function sendMediaPreview(res, preview) {
  res.setHeader('Content-Type', preview.type)
  res.setHeader(
    'Content-Disposition',
    downloadDisposition(preview.path).replace(/^attachment/, 'inline'),
  )
  res.setHeader(
    'Content-Security-Policy',
    preview.type.startsWith('text/html') ? HTML_PREVIEW_CSP : IMAGE_PREVIEW_CSP,
  )
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.send(preview.content)
}

export function installFilePreviewRoute(app, workspaces) {
  let activeHtml = 0
  app.get(
    '/api/projects/:id/file-preview',
    compression({
      filter: (req, res) =>
        isHtmlFile(req.query.path) && compression.filter(req, res),
    }),
    async (req, res) => {
      const { id } = req.params
      const filename = req.query.path
      const actor = req.user.id
      const html = isHtmlFile(filename)
      if (html) {
        workspaces.get(id, actor)
        if (activeHtml >= 2) {
          res.setHeader('Retry-After', '1')
          return res
            .status(429)
            .json({ error: 'HTML previews are busy. Try again in a moment.' })
        }
        activeHtml++
      }
      const controller = new AbortController()
      const disconnected = () => controller.abort()
      res.once('close', disconnected)
      const options = { signal: controller.signal }
      try {
        if (isPdfFile(filename)) {
          const preview = await workspaces.readPdfPreview(
            id,
            actor,
            filename,
            options,
          )
          if (res.destroyed) return
          res.setHeader('Content-Type', 'application/pdf')
          res.setHeader('Content-Disposition', pdfDisposition(preview.path))
          return res.send(preview.content)
        }
        const preview = await readMediaPreview(
          workspaces,
          id,
          actor,
          filename,
          options,
        )
        if (res.destroyed) return
        sendMediaPreview(res, preview)
        if (html) await finished(res, { cleanup: true })
      } catch (error) {
        if (!controller.signal.aborted) throw error
      } finally {
        res.off('close', disconnected)
        if (html) activeHtml--
      }
    },
  )
}
