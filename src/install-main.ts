import { installFailures, stableVersion } from './protocol.ts'
import { InstallProblem, insist } from './install-shared.ts'
import { applyRelease } from './install-orca.ts'
import { pluginVersion } from './version.ts'

// Bundled once with the current release. No downloaded scripts are executed
// during staging, and no credentials, error text or paths are sent to the UI.
try {
  const [flag, current, tag, commit] = process.argv.slice(2)
  const latest = stableVersion(tag)
  insist(flag === '--confirmed' && current === pluginVersion && latest, 'invalid')
  applyRelease({ current, latest, tag, commit })
} catch (e) {
  process.exitCode = 10 + installFailures.indexOf(e instanceof InstallProblem ? e.reason : 'host')
}
