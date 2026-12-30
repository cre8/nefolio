const LATEST = 'https://api.github.com/repos/cre8/nefolio/releases/latest'

/**
 * The number of the latest build, when it is newer than this one. `scripts/pack-extension.sh` adds the number as the fourth
 * part of the version, so the extension from the repository has none. A failed check is the same as no update.
 *
 * @param {string} version
 * @returns {Promise<number | undefined>}
 */
export async function findNewerBuild(version) {
  const build = Number(version.split('.')[3])
  if (!build) return
  try {
    const { tag_name } = await (await fetch(LATEST)).json()
    // The tag is set in `.github/workflows/android.yml`
    const latest = Number(/^build-(\d+)$/.exec(tag_name)?.[1])
    return latest > build ? latest : undefined
  } catch {
    // Offline, for example
  }
}
