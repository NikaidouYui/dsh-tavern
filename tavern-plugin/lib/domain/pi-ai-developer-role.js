// pi-ai 默认将所有未列入 isNonStandard 的 OpenAI 兼容端点视为支持 developer role，
// 当模型启用 reasoning 时会把 system 提示词改写为 role: "developer"。
// 绝大多数第三方反代与非 OpenAI 模型仅兼容传统 system 槽位，因此仅对 OpenAI/Azure 官方端点
// 及 OpenRouter 上明确支持的模型家族默认开启 developer role，其余端点默认使用 system。
export const PI_AI_DEVELOPER_ROLE_MARKER = '/* dsh-tavern:pi-ai-developer-role */'

const TARGET_PATTERN = /^([ \t]*)supportsDeveloperRole:\s*isOpenRouterDeveloperRoleModel\s*\|\|\s*\(!isNonStandard\s*&&\s*!isOpenRouter\),$/m

/** 将 pi-ai openai-completions.js 中自定义反代默认的 supportsDeveloperRole 收敛为 false。 */
export function patchPiAiDeveloperRoleSource(source) {
  const text = String(source)
  if (text.includes(PI_AI_DEVELOPER_ROLE_MARKER)) return { status: 'patched', text }
  const matches = text.match(new RegExp(TARGET_PATTERN.source, 'gm'))
  if (!matches || matches.length !== 1) return { status: 'unmatched', text }
  const patched = text.replace(
    TARGET_PATTERN,
    (_full, indent) =>
      `${indent}${PI_AI_DEVELOPER_ROLE_MARKER}\n${indent}supportsDeveloperRole: isOpenRouterDeveloperRoleModel || ((String(baseUrl || "").toLowerCase().includes("api.openai.com") || String(baseUrl || "").toLowerCase().includes("azure.com")) && !isNonStandard && !isOpenRouter),`
  )
  return patched === text ? { status: 'unmatched', text } : { status: 'applied', text: patched }
}
