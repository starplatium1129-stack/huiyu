import { tUtilsCompanionLazy } from '../i18n/utilsCompanionLazy.ts'
/** Text protocol copied to the external Muse client. It must not depend on the UI locale. */
export function museInboxInstructions(tailscale: boolean): string {
  const inbox = tailscale ? '/desktop/pending' : '/api/muse/desktop/inbox'
  const reply = tailscale ? '/desktop/replies' : '/api/muse/desktop/reply'
  const connection = tailscale ? tUtilsCompanionLazy('museConnTailscale') : tUtilsCompanionLazy('museConnRemoteToken')
  return [
    tUtilsCompanionLazy('museInstHeader', { connection }),
    tUtilsCompanionLazy('museInstStep1', { inbox }),
    tUtilsCompanionLazy('museInstStep2', { reply }),
    tUtilsCompanionLazy('museInstStep3'),
  ].join('\n')
}
