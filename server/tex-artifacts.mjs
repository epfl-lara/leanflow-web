import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { TEX_PDF_MAX_BYTES } from '../shared/tex.mjs'
import { TEX_SYNCTEX_MAX_BYTES } from './tex-synctex.mjs'

const limits = new Map([
  ['result.json', 1024 * 1024],
  ['document.pdf', TEX_PDF_MAX_BYTES],
  ['document.txt', 512 * 1024],
  ['synctex.json', TEX_SYNCTEX_MAX_BYTES],
])
const manifestPrefix = 'LEANFLOW_TEX_ARTIFACTS:'
const chunkPrefix = 'LEANFLOW_TEX_ARTIFACT_CHUNK:'
const chunkBytes = 64 * 1024
const maxChunkFrame = Math.ceil(chunkBytes / 3) * 4 + 128
// Older compiler images put all artifacts in a single base64 JSON record.
const maxManifestFrame = 26 * 1024 * 1024
const maxLog = 256 * 1024
const invalid = () =>
  Object.assign(
    new Error(
      'The LaTeX worker returned invalid or oversized output. Retry or contact the server administrator.',
    ),
    { status: 502 },
  )

function decodeArtifact(encoded, limit) {
  if (
    typeof encoded !== 'string' ||
    encoded.length > Math.ceil(limit / 3) * 4 ||
    encoded.length % 4
  )
    throw invalid()
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > limit || bytes.toString('base64') !== encoded)
    throw invalid()
  return bytes
}

export function createTexArtifactReceiver(token, onOutput, onFailure) {
  const manifestHeader = `${manifestPrefix}${token}:`
  const chunkHeader = `${chunkPrefix}${token}:`
  const received = new Map()
  let log = '',
    line = '',
    mode = 'prefix',
    stderrSize = 0,
    manifest,
    error
  const fail = () => {
    if (!error) {
      error = invalid()
      onFailure(error)
    }
  }
  const display = (value) => {
    const accepted = value.slice(0, maxLog - log.length)
    log += accepted
    if (accepted) {
      try {
        onOutput?.(accepted, 'stdout')
      } catch {
        fail()
      }
    }
  }
  const receiveChunk = (record) => {
    if (manifest || !record.startsWith(chunkHeader)) throw invalid()
    const separator = record.indexOf(':', chunkHeader.length)
    const name = record.slice(chunkHeader.length, separator)
    const limit = limits.get(name)
    if (separator < 0 || !limit) throw invalid()
    const entry = received.get(name) || { size: 0, chunks: [] }
    if (entry.chunks.length && entry.chunks.at(-1).length !== chunkBytes)
      throw invalid()
    const bytes = decodeArtifact(
      record.slice(separator + 1),
      Math.min(chunkBytes, limit - entry.size),
    )
    if (!bytes.length) throw invalid()
    entry.size += bytes.length
    entry.chunks.push(bytes)
    received.set(name, entry)
  }
  const receiveManifest = (record) => {
    if (manifest || !record.startsWith(manifestHeader)) throw invalid()
    const frame = JSON.parse(record.slice(manifestHeader.length))
    if (
      !frame ||
      typeof frame !== 'object' ||
      Array.isArray(frame) ||
      Object.keys(frame).length !== 1 ||
      !frame.artifacts ||
      typeof frame.artifacts !== 'object' ||
      Array.isArray(frame.artifacts) ||
      !Object.hasOwn(frame.artifacts, 'result.json')
    )
      throw invalid()
    manifest = frame.artifacts
  }
  const endLine = () => {
    try {
      const record = line.endsWith('\n') ? line.slice(0, -1) : line
      if (mode === 'chunk') receiveChunk(record)
      else if (mode === 'manifest') receiveManifest(record)
      else if (mode === 'prefix') display(line)
    } catch {
      fail()
    }
    line = ''
    mode = 'prefix'
  }
  return {
    append(text, stream) {
      if (error) return
      if (stream === 'stderr') {
        stderrSize += text.length
        if (stderrSize > maxLog) fail()
        return
      }
      if (stream !== 'stdout') return
      if (text.length > maxManifestFrame + maxLog) {
        fail()
        return
      }
      for (const part of text.split(/(?<=\n)/)) {
        if (!part) continue
        if (mode === 'log') display(part)
        else {
          line += part
          if (mode === 'prefix') {
            if (line.startsWith(chunkPrefix)) mode = 'chunk'
            else if (line.startsWith(manifestPrefix)) mode = 'manifest'
            else if (
              !chunkPrefix.startsWith(line) &&
              !manifestPrefix.startsWith(line)
            ) {
              display(line)
              mode = 'log'
              line = ''
            }
          }
        }
        if (line.length > (mode === 'chunk' ? maxChunkFrame : maxManifestFrame))
          fail()
        if (error) return
        if (part.endsWith('\n')) endLine()
        if (error) return
      }
    },
    async publish(directory) {
      if (!error && line) endLine()
      if (error) throw error
      if (
        !manifest ||
        [...received.keys()].some((name) => !Object.hasOwn(manifest, name))
      )
        throw invalid()
      const entries = Object.entries(manifest)
      const legacy =
        !received.size &&
        entries.every(([, value]) => typeof value === 'string')
      const artifacts = entries.map(([name, value]) => {
        const limit = limits.get(name)
        if (!limit) throw invalid()
        if (legacy) return [name, [decodeArtifact(value, limit)]]
        const entry = received.get(name)
        if (!Number.isSafeInteger(value) || value !== (entry?.size ?? 0))
          throw invalid()
        return [name, entry?.chunks ?? []]
      })
      const parent = await fs.open(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
      try {
        if (
          (await fs.realpath(`/proc/self/fd/${parent.fd}`)) !==
          path.resolve(directory)
        )
          throw invalid()
        for (const [name, chunks] of artifacts) {
          const file = await fs.open(
            `/proc/self/fd/${parent.fd}/${name}`,
            constants.O_WRONLY |
              constants.O_CREAT |
              constants.O_EXCL |
              constants.O_NOFOLLOW,
            0o600,
          )
          try {
            await file.writeFile(chunks)
          } finally {
            await file.close()
          }
        }
      } finally {
        await parent.close()
      }
      return log
    },
  }
}
