const LATEST = 'https://api.github.com/repos/cre8/nefolio/releases/latest'

/**
 * The number of the latest build, when it is newer than this one. A build from a computer has no number, so there is nothing
 * to compare. `apps/extension/update.js` does the same, as the extension can't use this package.
 */
export async function findNewerBuild(build: number | undefined): Promise<number | null> {
  if (!build) return null
  const response = await fetch(LATEST)
  if (!response.ok) throw new Error(`GitHub answered with ${response.status}`)
  const { tag_name } = (await response.json()) as { tag_name?: string }
  // The tag is set in `.github/workflows/android.yml`
  const latest = Number(/^build-(\d+)$/.exec(tag_name ?? '')?.[1])
  return latest > build ? latest : null
}
