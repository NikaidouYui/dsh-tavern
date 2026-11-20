import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { patchPiAiDeveloperRoleSource } from '../tavern-plugin/lib/domain/pi-ai-developer-role.js'

/** 改写完成返回 true，已打过补丁返回 false，宿主形状不符返回 null。 */
export function patchPiAiDeveloperRole({ sdkDirectory }) {
  const apiFile = path.join(sdkDirectory, 'dist', 'api', 'openai-completions.js')
  let api
  try {
    const sdkManifest = JSON.parse(readFileSync(path.join(sdkDirectory, 'package.json'), 'utf8'))
    if (sdkManifest.name !== '@earendil-works/pi-ai') return null
    api = readFileSync(apiFile, 'utf8')
  } catch {
    return null
  }
  const result = patchPiAiDeveloperRoleSource(api)
  if (result.status === 'unmatched') return null
  if (result.status === 'applied') {
    writeFileSync(apiFile, result.text)
    return true
  }
  return false
}
