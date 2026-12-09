import type { Access, RawWranglerConfig, RoleConfig } from './types.js'

export interface RoleDescriptionParts {
  useFor: string
  avoid?: string
  precondition?: string
  output?: string
}

export interface RoleEditPatch {
  tool?: string
  access?: Access
  sessionSlot?: string
  description?: string
}

export interface SlotOwner {
  sessionSlot: string
  tool: string
  access: Access
  roleName: string
}

function normalizeClause(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, ' ')
  if (!collapsed) return ''
  if (/[.!?。！？]$/.test(collapsed)) {
    return collapsed
  }
  return `${collapsed}.`
}

/**
 * Compose a structured, lintDescriptions()-friendly routing description:
 * `Use for: ... Avoid: ... Precondition: ... Output: ...`
 */
export function composeRoleDescription(parts: RoleDescriptionParts): string {
  const useFor = normalizeClause(parts.useFor)
  if (!useFor) {
    throw new Error('Role description "Use for" must be a non-empty string.')
  }

  const segments: string[] = [`Use for: ${useFor}`]
  const avoid = parts.avoid ? normalizeClause(parts.avoid) : ''
  const precondition = parts.precondition ? normalizeClause(parts.precondition) : ''
  const output = parts.output ? normalizeClause(parts.output) : ''

  if (avoid) segments.push(`Avoid: ${avoid}`)
  if (precondition) segments.push(`Precondition: ${precondition}`)
  if (output) segments.push(`Output: ${output}`)

  return segments.join(' ')
}

/**
 * Return the first existing role owning `sessionSlot` (optionally excluding one role being edited).
 */
export function findSlotOwner(
  raw: Pick<RawWranglerConfig, 'roles'>,
  sessionSlot: string,
  excludeRoleName?: string,
): SlotOwner | undefined {
  const target = sessionSlot.trim()
  if (!target) return undefined
  for (const role of raw.roles) {
    if (excludeRoleName && role.name === excludeRoleName) continue
    if (role.sessionSlot === target) {
      return {
        sessionSlot: role.sessionSlot,
        tool: role.tool,
        access: role.access,
        roleName: role.name,
      }
    }
  }
  return undefined
}

/**
 * Return existing unique `sessionSlot` names compatible with `(tool, access)`.
 */
export function findCompatibleSlots(
  raw: Pick<RawWranglerConfig, 'roles'>,
  tool: string,
  access: Access,
  excludeRoleName?: string,
): string[] {
  const targetTool = tool.trim()
  const compatible: string[] = []
  const seen = new Set<string>()
  for (const role of raw.roles) {
    if (excludeRoleName && role.name === excludeRoleName) continue
    if (role.tool !== targetTool || role.access !== access) continue
    if (seen.has(role.sessionSlot)) continue
    // Ensure no conflicting role also shares this slot
    const conflicting = raw.roles.some(
      (other) =>
        (!excludeRoleName || other.name !== excludeRoleName) &&
        other.sessionSlot === role.sessionSlot &&
        (other.tool !== targetTool || other.access !== access),
    )
    if (!conflicting) {
      seen.add(role.sessionSlot)
      compatible.push(role.sessionSlot)
    }
  }
  return compatible
}

function assertValidAccess(access: unknown): asserts access is Access {
  if (access !== 'readonly' && access !== 'write') {
    throw new Error(`Invalid access "${String(access)}". Expected "readonly" or "write".`)
  }
}

export function assertSlotCompatible(
  roles: readonly RoleConfig[],
  candidate: Pick<RoleConfig, 'tool' | 'access' | 'sessionSlot'>,
  excludeRoleName?: string,
): void {
  const owner = findSlotOwner({ roles: [...roles] }, candidate.sessionSlot, excludeRoleName)
  if (owner && (owner.tool !== candidate.tool || owner.access !== candidate.access)) {
    throw new Error(
      `Slot "${candidate.sessionSlot}" is already bound by role "${owner.roleName}" to (${owner.tool}, ${owner.access}); cannot bind to (${candidate.tool}, ${candidate.access}).`,
    )
  }
}

/**
 * Immutably add a validated role to a raw config object.
 */
export function addRoleToConfig(raw: RawWranglerConfig, role: RoleConfig): RawWranglerConfig {
  const name = role.name.trim()
  const tool = role.tool.trim()
  const sessionSlot = role.sessionSlot.trim()
  const description = role.description.trim()

  if (!name) throw new Error('Role name must be a non-empty string.')
  if (!tool) throw new Error('Role tool must be a non-empty string.')
  if (!sessionSlot) throw new Error('Role sessionSlot must be a non-empty string.')
  if (!description) throw new Error('Role description must be a non-empty string.')
  assertValidAccess(role.access)

  if (!raw.tools.some((t) => t.name === tool)) {
    throw new Error(
      `Unknown tool "${tool}". Configured tools: ${raw.tools.map((t) => t.name).join(', ') || '(none)'}.`,
    )
  }

  if (raw.roles.some((r) => r.name === name)) {
    throw new Error(`Role "${name}" already exists.`)
  }

  const nextRole: RoleConfig = {
    name,
    tool,
    sessionSlot,
    access: role.access,
    description,
  }

  assertSlotCompatible(raw.roles, nextRole)

  const nextRaw = structuredClone(raw)
  nextRaw.roles.push(nextRole)
  return nextRaw
}

/**
 * Immutably edit an existing role in a raw config object.
 */
export function editRoleInConfig(
  raw: RawWranglerConfig,
  roleName: string,
  patch: RoleEditPatch,
): RawWranglerConfig {
  const targetName = roleName.trim()
  const idx = raw.roles.findIndex((r) => r.name === targetName)
  if (idx === -1) {
    throw new Error(
      `Role "${roleName}" not found. Configured roles: ${raw.roles.map((r) => r.name).join(', ') || '(none)'}.`,
    )
  }

  const existing = raw.roles[idx]!
  const tool = patch.tool !== undefined ? patch.tool.trim() : existing.tool
  const sessionSlot = patch.sessionSlot !== undefined ? patch.sessionSlot.trim() : existing.sessionSlot
  const description = patch.description !== undefined ? patch.description.trim() : existing.description
  const access = patch.access !== undefined ? patch.access : existing.access

  if (!tool) throw new Error('Role tool must be a non-empty string.')
  if (!sessionSlot) throw new Error('Role sessionSlot must be a non-empty string.')
  if (!description) throw new Error('Role description must be a non-empty string.')
  assertValidAccess(access)

  if (!raw.tools.some((t) => t.name === tool)) {
    throw new Error(
      `Unknown tool "${tool}". Configured tools: ${raw.tools.map((t) => t.name).join(', ') || '(none)'}.`,
    )
  }

  const updated: RoleConfig = {
    name: existing.name,
    tool,
    sessionSlot,
    access,
    description,
  }

  assertSlotCompatible(raw.roles, updated, existing.name)

  const nextRaw = structuredClone(raw)
  nextRaw.roles[idx] = updated
  return nextRaw
}

/**
 * Immutably remove an existing role from a raw config object, enforcing `roles.length >= 1`.
 */
export function removeRoleFromConfig(raw: RawWranglerConfig, roleName: string): RawWranglerConfig {
  const targetName = roleName.trim()
  const idx = raw.roles.findIndex((r) => r.name === targetName)
  if (idx === -1) {
    throw new Error(
      `Role "${roleName}" not found. Configured roles: ${raw.roles.map((r) => r.name).join(', ') || '(none)'}.`,
    )
  }

  if (raw.roles.length <= 1) {
    throw new Error(
      `Cannot remove the last remaining role "${raw.roles[idx]!.name}". At least one role is required.`,
    )
  }

  const nextRaw = structuredClone(raw)
  nextRaw.roles.splice(idx, 1)
  return nextRaw
}
