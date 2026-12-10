/**
 * Local files as the upload tool resolves them.
 *
 * The browser half is in `session-browser.test.ts`; what is here is the part
 * that happens before a page is touched, because a mistake there is reported as
 * an upload that half-ran rather than as a bad path. Two refusals carry the
 * weight: a name that is missing or is a directory, and a file too large to send
 * through a paste.
 */
import assert from 'node:assert/strict'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  PASTE_FILE_MAX_BYTES,
  describeBytes,
  mimeOf,
  readPastePayloads,
  resolveUploadFiles,
} from '../src/browser/upload.ts'

/** A temporary directory, removed by the test that made it. */
async function fixtureDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'dsh-browser-upload-'))
}

test('a media type comes from the extension, and an unknown one is still a real type', () => {
  assert.equal(mimeOf('pixel.png'), 'image/png')
  assert.equal(mimeOf('PIXEL.PNG'), 'image/png')
  assert.equal(mimeOf('photo.jpeg'), 'image/jpeg')
  assert.equal(mimeOf('photo.jpg'), 'image/jpeg')
  assert.equal(mimeOf('animation.webp'), 'image/webp')
  assert.equal(mimeOf('page.svg'), 'image/svg+xml')
  assert.equal(mimeOf('still.avif'), 'image/avif')
  assert.equal(mimeOf('doc.pdf'), 'application/pdf')
  assert.equal(mimeOf('notes.txt'), 'text/plain')
  assert.equal(mimeOf('clip.mp4'), 'video/mp4')
  assert.equal(mimeOf('archive.unknown-extension'), 'application/octet-stream')
  assert.equal(mimeOf('no-extension'), 'application/octet-stream')
})

test('a file is resolved against the workspace, in the order it was named', async () => {
  const dir = await fixtureDir()
  try {
    await writeFile(join(dir, 'a.png'), Buffer.from([1, 2, 3]))
    await writeFile(join(dir, 'b.jpg'), Buffer.from([4, 5]))
    const files = await resolveUploadFiles(['a.png', 'b.jpg'], dir)
    assert.deepEqual(files.map(file => file.name), ['a.png', 'b.jpg'])
    assert.deepEqual(files.map(file => file.path), [join(dir, 'a.png'), join(dir, 'b.jpg')])
    assert.deepEqual(files.map(file => file.mime), ['image/png', 'image/jpeg'])
    assert.deepEqual(files.map(file => file.bytes), [3, 2])
    // An absolute path wins over the base directory, which is what lets a
    // caller mix the two forms in one call.
    const absolute = await resolveUploadFiles([join(dir, 'b.jpg')], '/somewhere/else')
    assert.equal(absolute[0]?.path, join(dir, 'b.jpg'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a name that does not exist is refused before anything is read', async () => {
  const dir = await fixtureDir()
  try {
    await assert.rejects(
      () => resolveUploadFiles(['nothing-here.png'], dir),
      new RegExp(`nothing-here\\.png does not exist`, 'u'),
    )
    // A directory is a different refusal: the path exists, so "does not exist"
    // would send the caller to check a name that is already right.
    await assert.rejects(() => resolveUploadFiles([dir], dir), /is not a regular file/)
    await assert.rejects(() => resolveUploadFiles([], dir), /needs at least one file/)
    await assert.rejects(() => resolveUploadFiles(['  '], dir), /empty file path/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a paste reads the bytes and keeps them exact', async () => {
  const dir = await fixtureDir()
  try {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
    await writeFile(join(dir, 'pixel.png'), bytes)
    const files = await resolveUploadFiles(['pixel.png'], dir)
    const payloads = await readPastePayloads(files)
    assert.equal(payloads.length, 1)
    assert.equal(payloads[0]?.name, 'pixel.png')
    assert.equal(payloads[0]?.mime, 'image/png')
    assert.deepEqual(Buffer.from(String(payloads[0]?.base64), 'base64'), bytes)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a paste refuses a file over the limit and points at the modes that do not carry it', async () => {
  const dir = await fixtureDir()
  const big = join(dir, 'big.bin')
  try {
    // Sparse: the guard reads the size first, and allocating the limit itself
    // would make the test pay for the thing it is checking.
    const handle = await open(big, 'w')
    await handle.truncate(PASTE_FILE_MAX_BYTES + 1)
    await handle.close()
    const files = await resolveUploadFiles([big], dir)
    await assert.rejects(
      () => readPastePayloads(files),
      /over the 25 MiB limit for mode: "paste"[\s\S]*mode: "input" or mode: "chooser"/,
    )
    // Exactly at the limit is allowed: the limit is a bound, not a suggestion
    // with an off-by-one.
    const atLimit = join(dir, 'at-limit.bin')
    const second = await open(atLimit, 'w')
    await second.truncate(PASTE_FILE_MAX_BYTES)
    await second.close()
    const allowed = await resolveUploadFiles([atLimit], dir)
    assert.equal(allowed[0]?.bytes, PASTE_FILE_MAX_BYTES)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a byte count reads in the unit a person would use', () => {
  assert.equal(describeBytes(0), '0 B')
  assert.equal(describeBytes(1023), '1023 B')
  assert.equal(describeBytes(1024), '1.0 KiB')
  assert.equal(describeBytes(1024 * 1024), '1.0 MiB')
  assert.equal(describeBytes(25 * 1024 * 1024), '25.0 MiB')
})
