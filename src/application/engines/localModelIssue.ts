/** Display hint for older gateways which only supply a human-readable reason.
 * Never use this to authorize an install or decide whether a job can run. */
export function localModelIssue(reason?: string | null) {
  if (/校验未通过|损坏|不完整|校验失败/.test(reason ?? '')) return '文件需修复'
  if (/版本不匹配|版本不符/.test(reason ?? '')) return '版本不匹配'
  if (/扩展/.test(reason ?? '')) return '扩展待修复'
  if (/运行库|运行环境|解释器|Python|CUDA/i.test(reason ?? '')) return '环境待检查'
  if (/缺少|未安装|不存在/.test(reason ?? '')) return '缺少文件'
  return '待检查'
}
