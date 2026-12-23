import { tAppEngines } from '../../i18n/appEngines.ts'

/** Display hint for older gateways which only supply a human-readable reason.
 * Never use this to authorize an install or decide whether a job can run. */
export function localModelIssue(reason?: string | null) {
  if (/校验未通过|损坏|不完整|校验失败/.test(reason ?? '')) return tAppEngines('issueRepairFile')
  if (/版本不匹配|版本不符/.test(reason ?? '')) return tAppEngines('issueVersionMismatch')
  if (/扩展/.test(reason ?? '')) return tAppEngines('issueRepairExt')
  if (/运行库|运行环境|解释器|Python|CUDA/i.test(reason ?? '')) return tAppEngines('issueCheckEnv')
  if (/缺少|未安装|不存在/.test(reason ?? '')) return tAppEngines('issueMissingFile')
  return tAppEngines('issuePendingCheck')
}
