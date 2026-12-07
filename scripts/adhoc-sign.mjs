/**
 * electron-builder `afterPack` hook.
 *
 * electron-builder does NOT ad-hoc sign for you, and repacking the Electron
 * binary invalidates the ad-hoc signature Electron shipped with. On Apple
 * Silicon the kernel *refuses to execute* a binary with no/invalid signature
 * (it is not merely a Gatekeeper warning), so this step is mandatory even for
 * a purely local, never-distributed app.
 */
import { execFileSync } from 'node:child_process'
import path from 'node:path'

export default async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return

  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`
  )

  console.log(`[adhoc-sign] codesign --force --deep --sign - "${appPath}"`)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], {
    stdio: 'inherit',
  })

  // Fail the build loudly if the signature did not stick.
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], {
    stdio: 'inherit',
  })
  console.log('[adhoc-sign] ad-hoc signature verified')
}
