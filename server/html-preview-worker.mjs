import { htmlText, sanitizedHtmlPreview } from './html-preview.mjs'

// The server reads each asset after checking workspace access. The renderer
// receives bytes only and never resolves project files on its own.
function readAsset(name, byteLimit) {
  return new Promise((resolve, reject) => {
    process.once('message', ({ content, error }) => {
      if (error) reject(Object.assign(new Error(error.message), error))
      else resolve({ content })
    })
    process.send({ type: 'asset', name, byteLimit })
  })
}

const { content, filename } = await new Promise((resolve) =>
  process.once('message', resolve),
)
try {
  const html = await sanitizedHtmlPreview(
    htmlText(content),
    filename,
    readAsset,
  )
  process.send({ type: 'html', html })
} catch (error) {
  if (!error.status) throw error
  process.send({
    type: 'error',
    message: error.message,
    status: error.status,
  })
}
