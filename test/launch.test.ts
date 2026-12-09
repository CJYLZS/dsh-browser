/**
 * What a configuration turns into on the browser's command line.
 *
 * The argument list is the only place a launch setting becomes real: the
 * settings page promises that changing one restarts the browser onto the new
 * value, and nothing else here can show that the value reached the process.
 * `launchArgs` is that decision on its own, so it is asserted without starting
 * Chrome.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config, plainConfig, type BrowserConfig } from '../src/config.ts'
import { AUTOPLAY_POLICIES, launchArgs, type LaunchConfig } from '../src/browser/launch.ts'

/**
 * Resolve a partial configuration the way the plugin does at load.
 * @param input - overrides on top of the schema defaults.
 * @returns the configuration a launch would receive, with a port.
 */
function launchConfig(input: Partial<BrowserConfig> = {}): LaunchConfig {
  return { ...plainConfig(Config(input)), debugPort: 9334 }
}

/** The autoplay policy an argument list names, or `undefined` when it names none. */
function autoplayPolicy(args: readonly string[]): string | undefined {
  return args.find(arg => arg.startsWith('--autoplay-policy='))?.slice('--autoplay-policy='.length)
}

/** Whether an argument list carries the autoplay switch this plugin means. */
function hasAutoplayFlag(args: readonly string[]): boolean {
  return autoplayPolicy(args) === 'document-user-activation-required'
}

test('video autoplay is blocked on the command line by default', () => {
  // The default has to be the safe one: a page that starts a video by itself is
  // unusual for a person reading it, and this plugin is the thing opening it.
  assert.equal(hasAutoplayFlag(launchArgs(launchConfig())), true)
})

test('turning the autoplay switch off leaves the flag out entirely', () => {
  // Not `--autoplay-policy=no-user-gesture-required`: Chrome's own default is
  // what "allowed" means, and naming it would override a deployment's own
  // `extraArgs` with a value this plugin invented.
  const args = launchArgs(launchConfig({ blockAutoplay: false }))
  assert.equal(hasAutoplayFlag(args), false)
  assert.equal(args.some(arg => arg.startsWith('--autoplay-policy=')), false)
})

test('blocking autoplay never mutes the page', () => {
  // The switch was asked for as "no autoplay", explicitly not "no sound": a
  // video a person does press play on is theirs to hear.
  for (const blockAutoplay of [true, false]) {
    const args = launchArgs(launchConfig({ blockAutoplay }))
    assert.equal(args.includes('--mute-audio'), false)
    assert.equal(args.some(arg => arg.startsWith('--mute-audio=')), false)
  }
})

test('the autoplay policy is one Chromium accepts', () => {
  // Chromium parses this switch as a closed enum and CHECKs on anything else, so
  // a plausible-looking misspelling crashes the browser instead of being
  // ignored: `document-user-gesture-required` took Chrome 158 down at launch
  // with 0x80000003. The four spellings below are the enum from
  // media/base/media_switches.cc, written out here so neither the emitted
  // argument nor the exported list can drift onto a value Chromium rejects.
  const chromiumPolicies = [
    'document-user-activation-required',
    'user-gesture-required',
    'no-user-gesture-required',
    'user-gesture-required-for-cross-origin',
  ]
  assert.deepEqual([...AUTOPLAY_POLICIES], chromiumPolicies)
  const emitted = autoplayPolicy(launchArgs(launchConfig()))
  assert.ok(emitted !== undefined, 'blocking autoplay emitted no policy')
  assert.equal(chromiumPolicies.includes(emitted), true, `--autoplay-policy=${emitted} is not one Chromium accepts`)
})

test('the autoplay flag sits beside the launch flags it is grouped with', () => {
  const args = launchArgs(launchConfig({ headless: false }))
  // The decisions this plugin makes are its own neighbours; the caller's
  // `extraArgs` stays in front of them, where it has always been.
  assert.deepEqual(args, [
    '--remote-debugging-port=9334',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--autoplay-policy=document-user-activation-required',
    '--disable-features=CalculateNativeWinOcclusion',
  ])
})

test('a deployment that adds its own arguments keeps them, and the flags follow', () => {
  const args = launchArgs(launchConfig({ extraArgs: ['--lang=en-US'], blockAutoplay: true }))
  assert.equal(args.indexOf('--lang=en-US') < args.indexOf('--autoplay-policy=document-user-activation-required'), true)
})

test('stealth off drops its flag and keeps the port, so one field does not disturb the rest', () => {
  const args = launchArgs(launchConfig({ stealth: false }))
  assert.equal(args.includes('--disable-blink-features=AutomationControlled'), false)
  assert.equal(args.includes('--remote-debugging-port=9334'), true)
  assert.equal(hasAutoplayFlag(args), true)
})
