import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PI_AI_DEVELOPER_ROLE_MARKER, patchPiAiDeveloperRoleSource } from '../tavern-plugin/lib/domain/pi-ai-developer-role.js'
import { patchPiAiDeveloperRole } from '../bin/pi-ai-developer-role-patch.mjs'

const detectCompatFixture = `function detectCompat(model) {
    const provider = model.provider;
    const baseUrl = model.baseUrl;
    const isOpenRouter = provider === "openrouter" || baseUrl.includes("openrouter.ai");
    const isNonStandard = false;
    const isOpenRouterDeveloperRoleModel = isOpenRouter && (model.id.startsWith("anthropic/") || model.id.startsWith("openai/"));
    return {
        supportsStore: !isNonStandard,
        supportsDeveloperRole: isOpenRouterDeveloperRoleModel || (!isNonStandard && !isOpenRouter),
    };
}
function getCompat(model) {
    const detected = detectCompat(model);
    if (!model.compat) return detected;
    return {
        supportsDeveloperRole: model.compat.supportsDeveloperRole ?? detected.supportsDeveloperRole,
    };
}
`

test('自定义反代默认关闭 supportsDeveloperRole，仅 OpenAI/Azure 与 OpenRouter 特定模型保持开启', () => {
  const res = patchPiAiDeveloperRoleSource(detectCompatFixture)
  assert.equal(res.status, 'applied')
  assert.ok(res.text.includes(PI_AI_DEVELOPER_ROLE_MARKER))

  const getCompat = new Function(`${res.text}\nreturn getCompat;`)()

  assert.equal(getCompat({ provider: 'gg', baseUrl: 'https://gcli.ggchan.dev/v1', id: '假流式-pg-gemini-4-argon' }).supportsDeveloperRole, false)
  assert.equal(getCompat({ provider: 'openai', baseUrl: 'https://my-proxy.example.com/v1', id: 'custom-model' }).supportsDeveloperRole, false)
  assert.equal(getCompat({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', id: 'o3' }).supportsDeveloperRole, true)
  assert.equal(getCompat({ provider: 'azure', baseUrl: 'https://demo.openai.azure.com/openai/v1', id: 'o3' }).supportsDeveloperRole, true)
  assert.equal(getCompat({ provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', id: 'openai/o3' }).supportsDeveloperRole, true)
  assert.equal(getCompat({ provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', id: 'google/gemini-2.5-pro' }).supportsDeveloperRole, false)
  assert.equal(getCompat({ provider: 'gg', baseUrl: 'https://gcli.ggchan.dev/v1', id: 'custom', compat: { supportsDeveloperRole: true } }).supportsDeveloperRole, true)
})

test('pi-ai developer role 安装补丁具备幂等性与漂移保护', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-ai-dev-role-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sdkDirectory = path.join(root, 'pi-ai')
  await mkdir(path.join(sdkDirectory, 'dist', 'api'), { recursive: true })
  await writeFile(path.join(sdkDirectory, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-ai' }))
  const apiFile = path.join(sdkDirectory, 'dist', 'api', 'openai-completions.js')
  await writeFile(apiFile, detectCompatFixture)

  assert.equal(patchPiAiDeveloperRole({ sdkDirectory }), true)
  assert.equal(patchPiAiDeveloperRole({ sdkDirectory }), false)
  assert.match(await readFile(apiFile, 'utf8'), /api\.openai\.com/)

  const drifted = detectCompatFixture.replace('!isNonStandard && !isOpenRouter', '!isNonStandard')
  await writeFile(apiFile, drifted)
  assert.equal(patchPiAiDeveloperRole({ sdkDirectory }), null)
  assert.equal(await readFile(apiFile, 'utf8'), drifted)
})
