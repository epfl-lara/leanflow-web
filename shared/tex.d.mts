export const TEX_ENGINES: readonly string[]
export const TEX_SOURCE_MAX_BYTES: number
export const TEX_SOURCE_MAX_FILES: number
export const TEX_FILE_MAX_BYTES: number
export const TEX_ROOT_MAX_BYTES: number
export const TEX_PDF_MAX_BYTES: number
export function isTexFile(filename: unknown): boolean
export function safeTexPath(value: unknown): string
export function isTexInputFile(filename: string): boolean
