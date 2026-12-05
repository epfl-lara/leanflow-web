import path from 'node:path'
import { defaultTreeAdapter, Parser, serialize } from 'parse5'
import {
  MAX_HTML_PREVIEW_BYTES,
  MAX_IMAGE_FILE_BYTES,
  MAX_SVG_PREVIEW_BYTES,
  imageMimeType,
  isSvgFile,
} from '../shared/file-previews.mjs'
import { validateImageBytes } from './image-preview.mjs'

const MAX_ASSET_BYTES = 24 * 1024 * 1024
const MAX_ASSETS = 32
const MAX_HTML_NODES = 150_000
const MAX_HTML_DEPTH = 128
const MAX_RENDERED_BYTES = MAX_HTML_PREVIEW_BYTES + MAX_ASSET_BYTES
const PARSE_CHUNK_CHARS = 1024 * 1024
const allowedTags = new Set(
  `html head body title style p div span article section main aside header footer nav h1 h2 h3 h4 h5 h6 br hr a img picture figure figcaption ul ol li dl dt dd table thead tbody tfoot tr th td caption colgroup col pre code blockquote b strong i em u s del ins small sub sup mark q abbr time address details summary math mrow mi mn mo msup msub msubsup mfrac msqrt mroot mtable mtr mtd mtext munderover mover munder semantics annotation svg g path circle ellipse rect line polygon polyline text tspan defs marker linearGradient radialGradient stop clipPath mask pattern use desc`.split(
    ' ',
  ),
)
const allowedAttributes = new Set(
  `id class style title lang dir width height alt loading colspan rowspan scope start reversed value type open datetime role aria-label aria-hidden viewBox preserveAspectRatio d x y x1 y1 x2 y2 cx cy r rx ry points fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset stroke-opacity opacity transform font-size font-family font-weight text-anchor dominant-baseline dx dy offset stop-color stop-opacity gradientUnits gradientTransform markerWidth markerHeight refX refY orient marker-start marker-mid marker-end clip-path clipPathUnits maskUnits patternUnits patternContentUnits patternTransform xmlns display mathvariant encoding`.split(
    ' ',
  ),
)
const fail = (message, status = 415) => {
  throw Object.assign(new Error(message), { status })
}
const tooComplex = () =>
  fail(
    'This HTML document is too complex to preview. Split it into smaller pages or download the original.',
    413,
  )

export function htmlText(bytes) {
  if (bytes.includes(0)) fail('This preview requires a UTF-8 text document.')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    fail('This preview requires a UTF-8 text document.')
  }
}

function parseDocument(source) {
  let nodes = 0
  const count = () => {
    if (++nodes > MAX_HTML_NODES) tooComplex()
  }
  // Count elements even when the sanitizer will discard them. Otherwise a
  // short input could build a very large tree before the preview checks it.
  const parser = new Parser({
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(...args) {
        count()
        return defaultTreeAdapter.createElement(...args)
      },
      createCommentNode(...args) {
        count()
        return defaultTreeAdapter.createCommentNode(...args)
      },
    },
  })
  const compact = (token, fields) => {
    for (const field of fields) {
      const value = token?.[field]
      if (typeof value === 'string' && value.length >= PARSE_CHUNK_CHARS)
        token[field] = Buffer.from(value).toString('utf8')
    }
  }
  // parse5 appends characters to unfinished tokens one at a time. Compact
  // those strings between chunks to bound memory for long text and data URLs.
  const { tokenizer } = parser
  for (let start = 0; ; start += PARSE_CHUNK_CHARS) {
    const end = start + PARSE_CHUNK_CHARS
    tokenizer.write(source.slice(start, end), end >= source.length)
    if (end >= source.length) return parser.document
    compact(tokenizer.currentCharacterToken, ['chars'])
    compact(tokenizer.currentToken, [
      'data',
      'tagName',
      'name',
      'publicId',
      'systemId',
    ])
    compact(tokenizer.currentAttr, ['name', 'value'])
  }
}

function localAsset(base, value) {
  if (!value || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(value)) return null
  let decoded
  try {
    decoded = decodeURIComponent(value.split(/[?#]/)[0])
  } catch {
    return null
  }
  if (
    !decoded ||
    decoded.includes('\\') ||
    [...decoded].some((character) => character.charCodeAt(0) < 32)
  )
    return null
  const joined = path.posix.normalize(
    decoded.startsWith('/')
      ? decoded.slice(1)
      : path.posix.join(path.posix.dirname(base), decoded),
  )
  if (joined === '..' || joined.startsWith('../')) return null
  return joined
}

function dataImage(value) {
  const match =
    /^data:(image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|svg\+xml));base64,([A-Za-z0-9+/]*={0,2})$/i.exec(
      value,
    )
  if (!match || match[2].length > Math.ceil(MAX_IMAGE_FILE_BYTES / 3) * 4)
    return null
  const bytes = Buffer.from(match[2], 'base64')
  if (bytes.toString('base64') !== match[2]) return null
  const extension = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/bmp': 'bmp',
    'image/x-icon': 'ico',
    'image/svg+xml': 'svg',
  }[match[1].toLowerCase()]
  let normalized
  try {
    normalized = validateImageBytes(`inline.${extension}`, bytes)
  } catch {
    return null
  }
  return `data:${match[1].toLowerCase()};base64,${normalized.toString('base64')}`
}

// Render static project documents without granting their contents an origin or
// network access. Local assets are embedded so sandboxed previews need no cookie.
export async function sanitizedHtmlPreview(source, filename, readAsset) {
  const document = parseDocument(source)
  let assets = 0,
    assetBytes = 0,
    attempts = 0
  const cache = new Map()
  const reserveBytes = (bytes) => {
    if (assetBytes + bytes > MAX_ASSET_BYTES) return false
    assetBytes += bytes
    return true
  }
  const reserve = (bytes) => ++assets <= MAX_ASSETS && reserveBytes(bytes)
  const image = async (base, value) => {
    if (value.startsWith('data:')) {
      const embedded = dataImage(value)
      return embedded && reserve(embedded.length) ? embedded : null
    }
    const name = localAsset(base, value)
    if (!name || !imageMimeType(name)) return null
    if (cache.has(name)) {
      const uri = cache.get(name)
      return uri && reserveBytes(uri.length) ? uri : null
    }
    if (++attempts > MAX_ASSETS || assets >= MAX_ASSETS) return null
    let uri = null
    try {
      const file = await readAsset(
        name,
        isSvgFile(name) ? MAX_SVG_PREVIEW_BYTES : MAX_IMAGE_FILE_BYTES,
      )
      const normalized = validateImageBytes(name, file.content)
      const embedded = `data:${imageMimeType(name)};base64,${normalized.toString('base64')}`
      if (reserve(embedded.length)) uri = embedded
    } catch (error) {
      // Permission changes abort the whole preview; a missing optional asset
      // simply keeps the document's alt text visible.
      if ([401, 403].includes(error.status)) throw error
    }
    cache.set(name, uri)
    return uri
  }
  const css = async (content, base) => {
    let result = '',
      offset = 0
    const expression = /url\(\s*(?:(["'])([\s\S]*?)\1|([^)]*))\s*\)/gi
    for (const match of content.matchAll(expression)) {
      result += content.slice(offset, match.index)
      const value = (match[2] ?? match[3]).trim()
      const uri =
        value.startsWith('#') && /^#[\w:.-]+$/.test(value)
          ? value
          : await image(base, value)
      result += uri ? `url("${uri}")` : 'none'
      offset = match.index + match[0].length
    }
    // Escaping '<' prevents a stylesheet file from closing its HTML style tag.
    return (result + content.slice(offset)).replace(/</g, '\\3c ')
  }
  const walk = async (node, depth = 0) => {
    if (depth > MAX_HTML_DEPTH) tooComplex()
    if (!node.childNodes) return
    const children = []
    for (const child of node.childNodes) {
      if (child.nodeName === '#text') {
        children.push(child)
        continue
      }
      const tag = child.tagName
      if (tag === 'link') {
        const attrs = Object.fromEntries(
          child.attrs.map(({ name, value }) => [name, value]),
        )
        const name =
          attrs.rel?.toLowerCase() === 'stylesheet' &&
          localAsset(filename, attrs.href)
        if (
          name &&
          /\.css$/i.test(name) &&
          assets < MAX_ASSETS &&
          ++attempts <= MAX_ASSETS
        ) {
          try {
            const file = await readAsset(name, 1024 * 1024)
            if (reserve(file.content.length)) {
              child.tagName = 'style'
              child.nodeName = 'style'
              child.attrs = []
              child.childNodes = [
                {
                  nodeName: '#text',
                  value: await css(htmlText(file.content), name),
                  parentNode: child,
                },
              ]
              children.push(child)
            }
          } catch (error) {
            if ([401, 403].includes(error.status)) throw error
          }
        }
        continue
      }
      if (!allowedTags.has(tag)) continue
      const attrs = []
      for (const attribute of child.attrs || []) {
        const { name, value } = attribute
        if (name === 'src' && tag === 'img') {
          const uri = await image(filename, value)
          if (uri) attrs.push({ ...attribute, value: uri })
        } else if (name === 'href' && ['a', 'use'].includes(tag)) {
          if (/^#[\w:.-]+$/.test(value)) attrs.push(attribute)
        } else if (allowedAttributes.has(name)) {
          if (name === 'style')
            attrs.push({ ...attribute, value: await css(value, filename) })
          else if (
            !/url\s*\(/i.test(value) ||
            /^url\(\s*["']?#[\w:.-]+["']?\s*\)$/i.test(value)
          )
            attrs.push(attribute)
        }
      }
      child.attrs = attrs
      if (tag === 'style') {
        child.childNodes = [
          {
            nodeName: '#text',
            value: await css(
              child.childNodes.map((part) => part.value || '').join(''),
              filename,
            ),
            parentNode: child,
          },
        ]
      } else await walk(child, depth + 1)
      children.push(child)
    }
    node.childNodes = children
  }
  await walk(document)
  const html = '<!doctype html>' + serialize(document)
  if (
    html.length > MAX_RENDERED_BYTES ||
    Buffer.byteLength(html) > MAX_RENDERED_BYTES
  )
    tooComplex()
  return html
}
