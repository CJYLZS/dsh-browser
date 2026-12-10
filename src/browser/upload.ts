/**
 * Local files, resolved and read the way each upload mode needs them.
 *
 * The three ways a page takes a file have nothing in common below this module
 * and everything in common above it: a caller names local paths, and each of
 * them is checked once, before the page is touched, so a missing file or a
 * directory is refused by name rather than reported as an upload that did
 * nothing. What differs is how the bytes travel:
 *
 * - `input` and `chooser` hand Chromium a path, and it reads the file itself —
 *   no bytes cross this process, so there is no size limit;
 * - `paste` reads the file here and sends it through the page, because a
 *   `ClipboardEvent`'s `DataTransfer` has to be built inside the page and there
 *   is no path a page can open. That is a base64 copy over the protocol, which
 *   is why only that mode has a size limit.
 *
 * Nothing here knows about a site, a framework, or an editor: an extension maps
 * to a media type, and the page does the rest.
 */
import { readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, resolve } from 'node:path'

/** The ways `browser_upload` can put a local file into a page. */
export const UPLOAD_MODES = ['input', 'chooser', 'paste'] as const

/** One of {@link UPLOAD_MODES}. */
export type UploadMode = (typeof UPLOAD_MODES)[number]

/**
 * How large one file may be in `paste` mode, in bytes.
 *
 * A paste crosses the protocol as base64, so the page holds the decoded bytes
 * and the string they were decoded from at the same time — roughly twice the
 * file, inside a renderer. The two path-based modes have no such cost and no
 * such limit; this one refuses with the advice that says which to use instead.
 */
export const PASTE_FILE_MAX_BYTES = 25 * 1024 * 1024

/**
 * Media types by extension, for the modes that have to name one.
 *
 * A `File` carries its type, and an editor decides whether it has an image by
 * reading it. The list is deliberately ordinary rather than exhaustive: the
 * fallback is a real media type, not a guess that a page might act on.
 */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/**
 * The media type a file name implies.
 * @param name - the file's name, or its path; only the extension is read.
 * @returns the media type, or `application/octet-stream` when the extension says nothing.
 */
export function mimeOf(name: string): string {
  return MIME_BY_EXTENSION[extname(name).toLowerCase()] ?? 'application/octet-stream'
}

/** One local file an upload named, as the report describes it. */
export interface UploadFile {
  /** The base name, which is what the page's `File` is called. */
  readonly name: string
  /** The absolute path the caller named, resolved. */
  readonly path: string
  /** The media type the extension implies. */
  readonly mime: string
  /** The size the file had when the call validated it, in bytes. */
  readonly bytes: number
}

/**
 * Resolve and check the files a call named, before anything touches the page.
 *
 * A relative entry is relative to the session's workspace, which is where the
 * caller's own file tools work; a deployment with no workspace falls back to the
 * process's directory, which is the same place those tools would start from.
 * Every entry is `stat`ed here, so a name that is missing or is a directory is
 * one error naming that path rather than a browser call that half-succeeded.
 * @param entries - the paths the caller named, absolute or relative.
 * @param baseDir - the directory a relative entry is resolved against.
 * @returns the files, in the order the caller named them.
 * @throws {Error} when no file was named, an entry is empty, or one is missing
 * or is not a regular file.
 */
export async function resolveUploadFiles(
  entries: readonly string[],
  baseDir: string = process.cwd(),
): Promise<UploadFile[]> {
  if (entries.length === 0) {
    throw new Error('dsh-browser: browser_upload needs at least one file; nothing was uploaded')
  }
  const files: UploadFile[] = []
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error('dsh-browser: browser_upload was given an empty file path; nothing was uploaded')
    }
    const path = isAbsolute(entry) ? entry : resolve(baseDir, entry)
    const info = await stat(path).catch(() => undefined)
    if (info === undefined) {
      throw new Error(
        `dsh-browser: ${path} does not exist, so nothing was uploaded; check the path, `
        + 'which is absolute or relative to the session workspace',
      )
    }
    if (!info.isFile()) {
      throw new Error(
        `dsh-browser: ${path} is not a regular file (it is a directory or another kind of entry), `
        + 'so nothing was uploaded; name the file itself',
      )
    }
    files.push({ name: basename(path), path, mime: mimeOf(path), bytes: info.size })
  }
  return files
}

/** One file as the page's `paste` handler receives it. */
export interface PastePayload {
  /** What the page's `File` is called. */
  readonly name: string
  /** The media type the `File` carries. */
  readonly mime: string
  /** The file's bytes, base64-encoded because the protocol carries JSON. */
  readonly base64: string
}

/**
 * Read the bytes a `paste` needs, after checking the path-mode limit.
 *
 * The limit is per file and is checked against the `stat` size before anything
 * is read, so an oversized file is refused without loading it. The buffer is
 * checked again afterwards, because a file can grow between the two reads.
 * @param files - the files {@link resolveUploadFiles} returned.
 * @returns the payloads, in the order the caller named them.
 * @throws {Error} when one file is larger than {@link PASTE_FILE_MAX_BYTES}.
 */
export async function readPastePayloads(files: readonly UploadFile[]): Promise<PastePayload[]> {
  const limit = `${String(PASTE_FILE_MAX_BYTES / (1024 * 1024))} MiB`
  for (const file of files) {
    if (file.bytes > PASTE_FILE_MAX_BYTES) {
      throw new Error(
        `dsh-browser: ${file.path} is ${describeBytes(file.bytes)}, over the ${limit} limit for `
        + 'mode: "paste", which sends the bytes through the page; use mode: "input" or '
        + 'mode: "chooser" instead, where the browser reads the file from its path',
      )
    }
  }
  const payloads: PastePayload[] = []
  for (const file of files) {
    const bytes = await readFile(file.path)
    if (bytes.length > PASTE_FILE_MAX_BYTES) {
      throw new Error(
        `dsh-browser: ${file.path} grew past the ${limit} limit for mode: "paste" while it was read; `
        + 'use mode: "input" or mode: "chooser" instead',
      )
    }
    payloads.push({ name: file.name, mime: file.mime, base64: bytes.toString('base64') })
  }
  return payloads
}

/**
 * A byte count as the shortest form that still says the size.
 * @param bytes - the count.
 * @returns the count in bytes, KiB, or MiB.
 */
export function describeBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}
