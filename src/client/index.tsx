import type { DshClientContext } from '../dsh-compat.d.js'
import { NS, en, zh } from './locales.js'
import { createWranglerRpcClient } from './rpc-client.js'
import { WranglerSettingsSection } from './WranglerSettingsSection.js'

export { NS }
export const inject = ['slots', 'locale', 'connection'] as const

export function apply(ctx: DshClientContext): void {
  ctx.effect(
    () => ctx.locale.register(NS, { zh, en }),
    'dsh-agent-wrangler: locale dictionaries',
  )

  const t = ctx.locale.bind(NS)
  const rpc = createWranglerRpcClient(ctx.connection.rpc)
  const injected = () => ({ rpc, t })

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'agent-wrangler',
        order: 20,
        label: () => t('nav'),
        locale: NS,
        inject: injected,
      },
      WranglerSettingsSection,
    ),
  )
}
