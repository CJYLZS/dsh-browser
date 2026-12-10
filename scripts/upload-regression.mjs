/**
 * The real-browser half of the upload and rich-text pair.
 *
 * `test/` asserts the shape of the protocol calls against a recording session:
 * which CDP command an upload makes, what a paste event is built from, what the
 * report says. None of that can prove the thing the feature exists for — that
 * Chrome accepts the files, that a hidden input still receives them, that a
 * chooser is caught, and that a strict Content-Security-Policy page receives a
 * paste without a single request or violation. Those are checked here, through
 * the same `SessionBrowser` the tools use, on a real headless Chrome.
 *
 * Three fixtures are used: a page with hidden/single/text/shadow file inputs, a
 * page whose button creates an input in memory and clicks it, and a page served
 * with `Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'`
 * whose only job is to receive a file paste and say what it got. The server
 * counts requests, so "zero network requests" is a measurement and not a claim.
 *
 * Usage: node scripts/upload-regression.mjs [--headful]
 *
 * Artifacts land in `.prove/upload-regression/`; the run exits non-zero if any
 * check failed, so it can gate a release the way the other regressions do.
 */
import { createServer } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config, plainConfig } from '../src/config.ts'
import { BrowserPool } from '../src/browser/pool.ts'
import { launchBrowser } from '../src/browser/launch.ts'

/** Whether to run with a window, which is worth doing once by hand. */
const HEADFUL = process.argv.includes('--headful')
/** Where this script writes its evidence, when the checkout allows it. */
const PROVE_DIR = join(process.cwd(), '.prove', 'upload-regression')
/** Progress log, written step by step so a killed run still explains itself. */
let LOG_FILE = join(PROVE_DIR, 'run.log')
/** The directory this run actually wrote to. */
let OUT_DIR = PROVE_DIR

/** Every claim this run measured, in order. */
const results = []
/** Progress lines, mirrored to the log file. */
let logText = ''

/**
 * Write one line to stdout and the run log.
 * @param {string} message - the line.
 */
function log(message) {
  logText += `${message}\n`
  console.log(message)
}

/**
 * Record one measured claim.
 * @param {string} name - claim under test.
 * @param {boolean} passed - whether the measurement agreed.
 * @param {unknown} [detail] - evidence shown beside the verdict.
 */
function check(name, passed, detail = '') {
  const shown = typeof detail === 'string' ? detail : JSON.stringify(detail)
  results.push({ name, passed, detail: shown })
  log(`  ${passed ? 'PASS' : 'FAIL'}  ${name}${shown === '' ? '' : `  — ${shown}`}`)
}

/**
 * Run one step under a deadline.
 * @param {string} label - step name used in the log and the timeout error.
 * @param {number} ms - budget before failing.
 * @param {() => Promise<unknown>} fn - the step.
 * @returns the step's value.
 */
async function step(label, ms, fn) {
  log(`start  ${label}`)
  const started = Date.now()
  let timer
  try {
    const value = await Promise.race([
      fn(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms)
      }),
    ])
    log(`done   ${label} (${Date.now() - started}ms)`)
    return value
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Run one action that is expected to fail, and report what it said.
 * @param {() => Promise<unknown>} fn - the action.
 * @returns the error message, or a note that nothing was thrown.
 */
async function refusal(fn) {
  try {
    await fn()
    return 'no error was raised'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** A page with every shape of file input, hidden and shadowed included. */
const INPUT_FIXTURE = `<!doctype html><meta charset="utf-8"><title>upload inputs</title>
<input id="multi" type="file" multiple style="display:none"
  onchange="globalThis.__multi = Array.from(this.files).map(f => ({ name: f.name, type: f.type, size: f.size }))">
<input id="single" type="file" style="display:none">
<input id="plain" type="text" value="not a file input">
<upload-host></upload-host>
<script>
  const root = document.querySelector('upload-host').attachShadow({ mode: 'open' })
  root.innerHTML = '<input id="shadow-file" type="file" onchange="globalThis.__shadow = Array.from(this.files).map(f => f.name)">'
</script>`

/** A page whose button creates an input in memory and opens the chooser. */
const CHOOSER_FIXTURE = `<!doctype html><meta charset="utf-8"><title>chooser</title>
<button id="pick">Pick a file</button>
<script>
  document.getElementById('pick').addEventListener('click', () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.addEventListener('change', () => {
      globalThis.__chosen = Array.from(input.files).map(f => f.name)
    })
    // Never attached to the document: this is the Medium-shaped case, where the
    // element exists only for the duration of the gesture.
    input.click()
  })
</script>`

/** A page whose paste handler records the file it received. */
const CSP_FIXTURE = `<!doctype html><meta charset="utf-8"><title>csp paste</title>
<link rel="icon" href="data:,">
<div id="ed" contenteditable="true">start</div>
<script>
  globalThis.__pastes = []
  globalThis.__violations = []
  document.addEventListener('securitypolicyviolation', event => {
    globalThis.__violations.push(event.violatedDirective)
  })
  document.getElementById('ed').addEventListener('paste', event => {
    const file = event.clipboardData.files[0]
    const record = {
      count: event.clipboardData.files.length,
      name: file ? file.name : null,
      type: file ? file.type : null,
      size: file ? file.size : 0,
      bytes: [],
    }
    globalThis.__pastes.push(record)
    if (file === undefined) return
    const reader = new FileReader()
    reader.onload = () => { record.bytes = Array.from(new Uint8Array(reader.result)) }
    reader.readAsArrayBuffer(file)
  })
</script>`

/** A plain contenteditable for consecutive pastes, and one that reads markup. */
const TEXT_FIXTURE = `<!doctype html><meta charset="utf-8"><title>paste text</title>
<div id="ed" contenteditable="true"></div>
<div id="sink" contenteditable="true"></div>
<script>
  globalThis.__markup = []
  document.getElementById('sink').addEventListener('paste', event => {
    event.preventDefault()
    globalThis.__markup.push({
      html: event.clipboardData.getData('text/html'),
      text: event.clipboardData.getData('text/plain'),
      files: event.clipboardData.files.length,
    })
  })
</script>`

/** The bytes of the PNG this run pastes; the page's record is compared to them. */
const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]
/** The bytes of the JPEG this run uploads through the two path-based modes. */
const JPG_BYTES = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]

async function main() {
  // A sandboxed or ACL-restricted checkout can refuse `.prove/`; the run still
  // has to produce its evidence, so it falls back to the temporary directory
  // and says which one it used rather than dying before it measures anything.
  try {
    mkdirSync(OUT_DIR, { recursive: true })
  } catch {
    OUT_DIR = join(tmpdir(), 'dsh-browser-upload-regression')
    LOG_FILE = join(OUT_DIR, 'run.log')
    mkdirSync(OUT_DIR, { recursive: true })
  }
  logText = ''
  log(`node ${process.version} on ${process.platform}; ${HEADFUL ? 'headful' : 'headless'}`)
  log(`artifacts: ${OUT_DIR}`)

  const filesDir = await mkdtemp(join(tmpdir(), 'dsh-browser-upload-fixtures-'))
  const png = join(filesDir, 'cover.png')
  const jpg = join(filesDir, 'photo.jpg')
  await writeFile(png, Buffer.from(PNG_BYTES))
  await writeFile(jpg, Buffer.from(JPG_BYTES))

  // The CSP page is served rather than loaded from a data: URL because the
  // header is the thing under test, and because the server can count requests.
  let requests = 0
  const server = createServer((request, response) => {
    requests += 1
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'",
    })
    response.end(CSP_FIXTURE)
  })
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const cspUrl = `http://127.0.0.1:${String(address.port)}/csp`

  const userDataDir = await mkdtemp(join(tmpdir(), 'dsh-browser-upload-regression-'))
  const config = plainConfig(Config({
    headless: !HEADFUL,
    stealth: true,
    viewportWidth: 1280,
    viewportHeight: 800,
    userDataDir: '',
  }))
  const browser = new BrowserPool(
    config,
    {
      info: message => { log(`browser: ${message}`) },
      warn: error => { log(`browser warn: ${error.message}`) },
    },
    launchBrowser,
  ).get('session-upload-regression')

  /**
   * Ask the page one expression until it satisfies a predicate.
   * @param {string} expression - what to evaluate.
   * @param {(value: unknown) => boolean} predicate - when the answer is ready.
   * @param {number} [timeoutMs] - how long to keep asking.
   * @returns the last answer.
   */
  async function poll(expression, predicate, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs
    let value
    do {
      value = await browser.evaluate(expression)
      if (predicate(value)) return value
      await new Promise(resolve => { setTimeout(resolve, 100) })
    } while (Date.now() < deadline)
    return value
  }

  try {
    log('\n[1] a hidden multiple input receives two files in the order named')
    await step('navigate to the input fixture', 30_000,
      () => browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(INPUT_FIXTURE)}`))
    const multiReport = await step('upload two files into the hidden input', 30_000,
      () => browser.upload([png, jpg], { mode: 'input', target: { selector: '#multi' } }))
    const received = await poll('globalThis.__multi ?? null', value => Array.isArray(value) && value.length === 2)
    check('the hidden input really holds both files', Array.isArray(received) && received.length === 2,
      JSON.stringify(received))
    check('the order is the order the caller named',
      received?.[0]?.name === 'cover.png' && received?.[1]?.name === 'photo.jpg',
      JSON.stringify(received?.map(file => file?.name) ?? null))
    check('the page sees the media types and sizes',
      received?.[0]?.type === 'image/png' && received?.[0]?.size === PNG_BYTES.length
      && received?.[1]?.type === 'image/jpeg' && received?.[1]?.size === JPG_BYTES.length,
      JSON.stringify(received))
    check('the report names the mode and the resolved files',
      multiReport.mode === 'input' && multiReport.files?.length === 2
      && multiReport.files[1]?.path === jpg && multiReport.files[1]?.mime === 'image/jpeg',
      JSON.stringify(multiReport.files))

    log('\n[2] a one-file input refuses two files instead of dropping one silently')
    const singleRefusal = await step('try two files on the single input', 30_000,
      () => refusal(() => browser.upload([png, jpg], { mode: 'input', target: { selector: '#single' } })))
    check('the refusal names the input and the reason',
      /does not accept more than one file/.test(singleRefusal), singleRefusal.slice(0, 200))
    const singleHeld = await step('read what the single input holds', 30_000,
      () => browser.evaluate('document.querySelector("#single").files.length'))
    check('nothing was put in the single input', singleHeld === 0, String(singleHeld))

    log('\n[3] a control that is not a file input is refused by what it is')
    const textRefusal = await step('try the text input', 30_000,
      () => refusal(() => browser.upload([png], { mode: 'input', target: { selector: '#plain' } })))
    check('the refusal says what the element is', /not an <input type="file">/.test(textRefusal),
      textRefusal.slice(0, 200))

    log('\n[4] a file input inside a shadow root is reached through >>>')
    const shadowReport = await step('upload through the shadow boundary', 30_000,
      () => browser.upload([png], { mode: 'input', target: { selector: 'upload-host >>> #shadow-file' } }))
    const shadowHeld = await poll('globalThis.__shadow ?? null', value => Array.isArray(value) && value.length === 1)
    check('the shadowed input received the file',
      Array.isArray(shadowHeld) && shadowHeld[0] === 'cover.png', JSON.stringify(shadowHeld))
    check('the report says which mode ran', shadowReport.mode === 'input', shadowReport.mode)

    log('\n[5] a missing file is refused by name, before the page is touched')
    const missingRefusal = await step('upload a path that is not there', 30_000,
      () => refusal(() => browser.upload([join(filesDir, 'missing.png')], {
        mode: 'input',
        target: { selector: '#multi' },
      })))
    check('the refusal names the path and says nothing was uploaded',
      /does not exist/.test(missingRefusal) && /nothing was uploaded/.test(missingRefusal),
      missingRefusal.slice(0, 200))

    log('\n[6] a chooser a press opens is caught, including for an input never in the DOM')
    await step('navigate to the chooser fixture', 30_000,
      () => browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(CHOOSER_FIXTURE)}`))
    const chooserReport = await step('press the button and catch the chooser', 30_000,
      () => browser.upload([png], { mode: 'chooser', target: { selector: '#pick' }, timeoutMs: 5_000 }))
    const chosen = await poll('globalThis.__chosen ?? null', value => Array.isArray(value) && value.length === 1)
    check('the in-memory input received the file through the chooser',
      Array.isArray(chosen) && chosen[0] === 'cover.png', JSON.stringify(chosen))
    check('the chooser report says which mode ran and what the file is',
      chooserReport.mode === 'chooser' && chooserReport.files[0]?.mime === 'image/png',
      JSON.stringify(chooserReport.files))

    log('\n[7] a strict CSP page receives a pasted file with no request and no violation')
    await step('navigate to the CSP page', 30_000, () => browser.navigate(cspUrl))
    check('the page\'s own violation listener is installed, so a violation would be seen',
      (await step('read whether the listener is there', 30_000,
        () => browser.evaluate('Array.isArray(globalThis.__violations)'))) === true,
      'inline script ran under the policy')
    await step('clear the page\'s evidence and the server\'s count', 30_000, async () => {
      await browser.evaluate('globalThis.__violations = []; globalThis.__pastes = []; 0')
      requests = 0
    })
    const pasteReport = await step('paste the file at the editor', 30_000,
      () => browser.upload([png], { mode: 'paste', target: { selector: '#ed' } }))
    const pasted = await poll(
      'globalThis.__pastes[0] ?? null',
      value => value !== null && Array.isArray(value.bytes) && value.bytes.length === PNG_BYTES.length,
    )
    check('the page\'s paste listener received exactly one file', pasted?.count === 1,
      JSON.stringify({ count: pasted?.count ?? null }))
    check('the file carries the name the caller gave it', pasted?.name === 'cover.png',
      JSON.stringify(pasted?.name ?? null))
    check('the file carries the media type the extension implies', pasted?.type === 'image/png',
      JSON.stringify(pasted?.type ?? null))
    check('the bytes arrived intact, not re-encoded',
      JSON.stringify(pasted?.bytes) === JSON.stringify(PNG_BYTES),
      JSON.stringify(pasted?.bytes ?? null))
    const violations = await step('read the CSP violations', 30_000,
      () => browser.evaluate('globalThis.__violations'))
    check('no security policy violation was raised', Array.isArray(violations) && violations.length === 0,
      JSON.stringify(violations))
    // The server counts every request it answers. The page load was counted
    // before the reset; anything after it is the paste reaching out, which is
    // exactly what the old loopback-server workaround had to do.
    check('zero network requests were made for the paste', requests === 0, `${String(requests)} request(s)`)
    check('the paste report names the file it sent', pasteReport.mode === 'paste'
      && pasteReport.files[0]?.name === 'cover.png', JSON.stringify(pasteReport.files))

    log('\n[8] consecutive pastes keep the earlier text, and an explicit clear replaces it')
    await step('navigate to the text fixture', 30_000,
      () => browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(TEXT_FIXTURE)}`))
    await step('paste the first segment', 30_000,
      () => browser.type({ selector: '#ed' }, 'first', { mode: 'paste' }))
    await step('paste the second segment without clear', 30_000,
      () => browser.type({ selector: '#ed' }, ' second', { mode: 'paste' }))
    const kept = await step('read what the editor holds', 30_000,
      () => browser.evaluate('document.querySelector("#ed").innerText'))
    check('the first segment survived the second paste',
      typeof kept === 'string' && kept.includes('first') && kept.includes('second'), JSON.stringify(kept))
    await step('paste with clear: true', 30_000,
      () => browser.type({ selector: '#ed' }, 'third', { mode: 'paste', clear: true }))
    const cleared = await step('read the editor after the clear', 30_000,
      () => browser.evaluate('document.querySelector("#ed").innerText'))
    check('an explicit clear leaves only the new segment', cleared === 'third', JSON.stringify(cleared))

    log('\n[9] html arrives beside plain text, and is refused outside a paste')
    const markup = '<h2>Title</h2><p><strong>bold</strong></p>'
    await step('paste markup at the editor that reads it', 30_000,
      () => browser.type({ selector: '#sink' }, '', { mode: 'paste', html: markup }))
    const delivered = await poll(
      'globalThis.__markup[0] ?? null',
      value => value !== null && typeof value.html === 'string' && value.html.length > 0,
    )
    check('the page received the markup on text/html', delivered?.html === markup,
      JSON.stringify(delivered?.html ?? null))
    check('the page received a plain-text rendering beside it',
      typeof delivered?.text === 'string' && delivered.text.includes('Title') && delivered.text.includes('bold')
      && !delivered.text.includes('<'), JSON.stringify(delivered?.text ?? null))
    check('no file was smuggled onto the text paste', delivered?.files === 0, String(delivered?.files ?? null))
    const htmlRefusal = await step('ask for html without a paste', 30_000,
      () => refusal(() => browser.type({ selector: '#sink' }, 'x', { html: markup })))
    check('the refusal says html needs mode: "paste"', /html without mode: "paste"/.test(htmlRefusal),
      htmlRefusal.slice(0, 200))

  } finally {
    // `close()` only makes this conversation let go of the browser; the Chrome
    // process keeps running and keeps this Node process alive with it. `stop()`
    // is the one that closes the process, which is what a one-shot run needs.
    await browser.stop().catch(() => {})
    // Chrome keeps an HTTP keep-alive socket to the fixture server, and
    // `server.close()` resolves only after every connection is gone: without
    // this the run finishes its checks and then hangs in the finally block.
    const closed = new Promise(resolve => { server.close(resolve) })
    server.closeAllConnections?.()
    server.closeIdleConnections?.()
    await closed
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
    await rm(filesDir, { recursive: true, force: true }).catch(() => {})
  }

  const failed = results.filter(entry => !entry.passed)
  const report = [
    '# dsh-browser upload and rich-text regression',
    '',
    `run: ${new Date().toISOString()}`,
    `mode: ${HEADFUL ? 'headful' : 'headless'}`,
    '',
    ...results.map(entry =>
      `- ${entry.passed ? 'PASS' : 'FAIL'} — ${entry.name}${entry.detail === '' ? '' : ` (${entry.detail})`}`),
    '',
    `${String(results.length - failed.length)}/${String(results.length)} passed`,
    '',
  ].join('\n')
  writeFileSync(join(OUT_DIR, 'report.md'), report)
  writeFileSync(LOG_FILE, logText)
  log(`\n${String(results.length - failed.length)}/${String(results.length)} checks passed; artifacts in ${OUT_DIR}`)
  if (failed.length > 0) process.exitCode = 1
}

await main().catch((error) => {
  log(`\nupload regression aborted: ${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}`)
  try { writeFileSync(LOG_FILE, logText) } catch {}
  process.exitCode = 1
})
