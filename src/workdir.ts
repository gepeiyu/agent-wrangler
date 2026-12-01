import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

export function normalizePathForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  const resolved = pathImpl.resolve(p)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isPathWithinRoot(
  targetPath: string,
  rootPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  const normTarget = normalizePathForCompare(targetPath, platform)
  const normRoot = normalizePathForCompare(rootPath, platform)
  if (normTarget === normRoot) return true
  const rootWithSep = normRoot.endsWith(pathImpl.sep) ? normRoot : normRoot + pathImpl.sep
  return normTarget.startsWith(rootWithSep)
}

export async function canonicalizeExistingDir(dirPath: string, fieldLabel = 'directory'): Promise<string> {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    throw new Error(`${fieldLabel} must be a non-empty absolute path`)
  }
  if (!path.isAbsolute(dirPath)) {
    throw new Error(`${fieldLabel} must be an absolute path: ${dirPath}`)
  }

  let canonical: string
  try {
    canonical = await realpath(dirPath)
  } catch (error) {
    throw new Error(`${fieldLabel} does not exist or cannot be accessed: ${dirPath}`, { cause: error })
  }

  let stats
  try {
    stats = await stat(canonical)
  } catch (error) {
    throw new Error(`${fieldLabel} cannot be inspected: ${dirPath}`, { cause: error })
  }

  if (!stats.isDirectory()) {
    throw new Error(`${fieldLabel} is not a directory: ${dirPath}`)
  }

  return canonical
}

export async function resolveWorkdir(
  rawWorkdir: string,
  allowedRoots: readonly string[],
): Promise<string> {
  if (allowedRoots.length === 0) {
    throw new Error('security.allowedRoots is empty; no workdir is permitted')
  }

  const canonicalTarget = await canonicalizeExistingDir(rawWorkdir, 'workdir')

  const canonicalRoots: string[] = []
  for (const root of allowedRoots) {
    try {
      canonicalRoots.push(await realpath(root))
    } catch {
      // Skip roots that became unavailable at runtime; remaining roots still govern access.
    }
  }

  const allowed = canonicalRoots.some((root) => isPathWithinRoot(canonicalTarget, root))
  if (!allowed) {
    throw new Error(
      `workdir "${canonicalTarget}" is outside security.allowedRoots (${allowedRoots.join(', ')})`,
    )
  }

  return canonicalTarget
}
