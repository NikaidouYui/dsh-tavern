import { spawn, spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import installationState from './installation-state.cjs'
import { createUpdateState } from './update-state.mjs'

const DEFAULT_DELAY_MS = 800
const STOP_TIMEOUT_MS = 15_000
const STARTUP_TIMEOUT_MS = 60_000

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function runCommand(command, args, { cwd, env = process.env, allowFailure = false, timeout = 10 * 60 * 1000 } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  })
  if (result.error && !allowFailure) {
    throw new Error(`执行 ${command} ${args.join(' ')} 失败：${result.error.message}`)
  }
  if (result.status !== 0 && !allowFailure) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim()
    throw new Error(`执行 ${command} ${args.join(' ')} 失败（退出码 ${result.status ?? 'unknown'}）${detail ? `：${detail.slice(-800)}` : ''}`)
  }
  return result
}

export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

// 从原生 dsh 启动参数中提取监听地址与端口，供重启后端口就绪探测使用
export function extractListenEndpoint(argv = []) {
  let host = '127.0.0.1'
  let port = 3081
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '')
    if (arg === '--host' && i + 1 < argv.length) {
      host = String(argv[++i])
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length)
    } else if (arg === '--port' && i + 1 < argv.length) {
      const parsed = Number(argv[++i])
      if (Number.isInteger(parsed) && parsed > 0) port = parsed
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length))
      if (Number.isInteger(parsed) && parsed > 0) port = parsed
    }
  }
  return { host, port }
}

// 判断本次提交差异是否涉及依赖清单变化
export function needsDependencyInstall(changedFiles = []) {
  return changedFiles.some(file => {
    const normalized = String(file || '').replaceAll('\\', '/')
    return normalized === 'package.json'
      || normalized === 'pnpm-lock.yaml'
      || normalized === 'tavern-plugin/package.json'
      || /^tavern-plugin\/packages\/[^/]+\/package\.json$/.test(normalized)
  })
}

export function probeTcpPort(host, port, timeoutMs = 1000) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = ok => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}

async function stopProcess(pid, timeoutMs = STOP_TIMEOUT_MS) {
  if (!processIsAlive(pid)) return
  try { process.kill(pid, 'SIGTERM') } catch {}
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processIsAlive(pid)) return
    await sleep(200)
  }
  try { process.kill(pid, 'SIGKILL') } catch {}
  const killDeadline = Date.now() + 3000
  while (Date.now() < killDeadline) {
    if (!processIsAlive(pid)) return
    await sleep(150)
  }
  if (processIsAlive(pid)) {
    throw new Error(`旧酒馆进程（PID ${pid}）未能正常退出`)
  }
}

async function startServiceProcess({ execPath, argv, cwd, env, logFile, host, port, startupTimeoutMs = STARTUP_TIMEOUT_MS }) {
  let outFd = null
  let stdio = 'ignore'
  if (logFile) {
    mkdirSync(path.dirname(logFile), { recursive: true })
    if (existsSync(logFile)) {
      try { copyFileSync(logFile, `${logFile}.prev`) } catch {}
    }
    outFd = openSync(logFile, 'w', 0o644)
    stdio = ['ignore', outFd, outFd]
  }
  let child
  try {
    child = spawn(execPath, argv, {
      cwd,
      env,
      detached: true,
      windowsHide: true,
      stdio,
    })
  } finally {
    if (outFd !== null) closeSync(outFd)
  }

  let exited = false
  let exitCode = null
  let exitSignal = null
  child.once('exit', (code, signal) => {
    exited = true
    exitCode = code
    exitSignal = signal
  })
  child.unref()

  if (!port || port <= 0) {
    await sleep(800)
    if (exited) throw new Error(`新版酒馆服务启动后立即退出（退出码 ${exitCode ?? exitSignal ?? 'unknown'}）`)
    return child.pid
  }

  const deadline = Date.now() + startupTimeoutMs
  while (Date.now() < deadline) {
    if (exited || (child.pid && !processIsAlive(child.pid))) {
      throw new Error(`新版酒馆服务启动失败并提前退出（退出码 ${exitCode ?? exitSignal ?? 'unknown'}）`)
    }
    if (await probeTcpPort(host, port, 600)) {
      return child.pid
    }
    await sleep(300)
  }

  // 启动超时：清理无响应子进程，交由上层回滚
  if (child.pid && processIsAlive(child.pid)) {
    try { process.kill(child.pid, 'SIGTERM') } catch {}
    await sleep(500)
    if (processIsAlive(child.pid)) {
      try { process.kill(child.pid, 'SIGKILL') } catch {}
    }
  }
  throw new Error(`新版酒馆服务在 ${Math.round(startupTimeoutMs / 1000)} 秒内未监听 ${host}:${port}`)
}

function resolvePnpmCommand(env = process.env) {
  const candidates = [
    env.DSH_TAVERN_PNPM_BIN,
    '/root/.local/bin/pnpm',
    '/root/.dsh/node24/bin/pnpm',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
}

// 同步仓库随带的内置酒馆插件到 dataRoot/plugins；动态加载刚合并后的模块，确保能识别本次更新新增的内置插件
export async function syncBundledPluginsForGitUpdate({ sourceRoot, dshHome, logger = console } = {}) {
  if (!sourceRoot || !dshHome) return []
  const modulePath = path.join(sourceRoot, 'bin', 'bundled-tavern-plugins.mjs')
  if (!existsSync(modulePath)) return []
  const dataRoot = path.join(dshHome, 'profile-data', 'tavern', 'data')
  const profileDir = path.join(dshHome, 'profiles', 'tavern')
  const moduleUrl = `${pathToFileURL(modulePath).href}?gitSelfUpdate=${Date.now()}`
  const { installBundledTavernPlugins } = await import(moduleUrl)
  if (typeof installBundledTavernPlugins !== 'function') return []
  return installBundledTavernPlugins({ sourceRoot, dataRoot, profileDir, logger })
}

export function parseGitSelfUpdateArgs(argv = []) {
  const parsed = {
    sourceRoot: '',
    dshHome: '',
    statusFile: '',
    attemptId: '',
    targetCommit: '',
    branch: 'main',
    remote: 'origin',
    parentPid: 0,
    delay: DEFAULT_DELAY_MS,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--source-root') parsed.sourceRoot = argv[++i] || ''
    else if (arg === '--dsh-home') parsed.dshHome = argv[++i] || ''
    else if (arg === '--status-file') parsed.statusFile = argv[++i] || ''
    else if (arg === '--attempt-id') parsed.attemptId = argv[++i] || ''
    else if (arg === '--target-commit') parsed.targetCommit = argv[++i] || ''
    else if (arg === '--branch') parsed.branch = argv[++i] || 'main'
    else if (arg === '--remote') parsed.remote = argv[++i] || 'origin'
    else if (arg === '--parent-pid') parsed.parentPid = Number(argv[++i]) || 0
    else if (arg === '--delay') parsed.delay = Number(argv[++i]) || 0
    else if (arg.startsWith('--delay=')) parsed.delay = Number(arg.slice('--delay='.length)) || 0
  }
  return parsed
}

export async function runGitSelfUpdate(options = {}) {
  const sourceRoot = path.resolve(options.sourceRoot || '')
  const dshHome = path.resolve(options.dshHome || '')
  const statusFile = options.statusFile ? path.resolve(options.statusFile) : ''
  const attemptId = String(options.attemptId || '')
  const branch = String(options.branch || 'main')
  const remote = String(options.remote || 'origin')
  const parentPid = Number(options.parentPid) || 0
  const delay = Math.max(0, Number(options.delay) || 0)
  const env = options.env || process.env

  const restartExec = options.restartExec || env.DSH_TAVERN_RESTART_EXEC || process.execPath
  const restartArgv = Array.isArray(options.restartArgv)
    ? options.restartArgv
    : (() => {
        try { return JSON.parse(env.DSH_TAVERN_RESTART_ARGV || '[]') } catch { return [] }
      })()
  const restartCwd = options.restartCwd || env.DSH_TAVERN_RESTART_CWD || dshHome
  const logFile = options.logFile !== undefined ? options.logFile : (env.DSH_TAVERN_LOG_FILE || '')
  const startupTimeoutMs = Number(options.startupTimeoutMs) || STARTUP_TIMEOUT_MS
  const skipRestart = options.skipRestart === true

  if (!sourceRoot || !existsSync(path.join(sourceRoot, '.git'))) {
    throw new Error(`目标目录不是有效的 Git 仓库：${sourceRoot}`)
  }

  const lease = installationState.acquireInstallation({
    dshHome,
    sourceRoot,
    statusFile,
    attemptId,
    adopt: Boolean(attemptId),
    supervised: false,
  })
  const state = createUpdateState(statusFile, dshHome)
  const writeStatus = value => state.write(value, { attemptId })
  const reportStage = stage => {
    try { lease.update({ stage, progressAt: Date.now() }) } catch {}
  }

  const startedAt = Date.now()
  let prevCommit = ''
  let codeUpdated = false
  let stoppedParent = false

  try {
    lease.update({ state: 'running', stage: '准备 Git 自更新', progressAt: Date.now() })
    await writeStatus({
      phase: 'running',
      attemptId,
      host: 'cli',
      startedAt,
      pid: process.pid,
      supervisorReady: true,
      cancellable: false,
      stage: '准备 Git 自更新',
      ...(options.targetCommit ? { targetCommit: options.targetCommit } : {}),
    })

    if (delay > 0) await sleep(delay)

    // 步骤 1：记录当前提交并检查工作区是否干净
    reportStage('检查本地 Git 工作区')
    prevCommit = runCommand('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], { cwd: dshHome, env }).stdout.trim()
    const dirty = runCommand('git', ['-C', sourceRoot, 'status', '--porcelain', '--untracked-files=no'], { cwd: dshHome, env }).stdout.trim()
    if (dirty !== '') {
      throw new Error(`检测到本地仓库存在未提交改动，已拒绝自动更新以避免覆盖：\n${dirty.split(/\r?\n/).slice(0, 8).join('\n')}`)
    }

    // 步骤 2：拉取远端并快进到最新提交
    reportStage('拉取 Git 远端更新')
    runCommand('git', ['-C', sourceRoot, 'fetch', '--no-tags', remote, branch], { cwd: dshHome, env })
    const remoteRef = `${remote}/${branch}`
    const remoteCommit = runCommand('git', ['-C', sourceRoot, 'rev-parse', remoteRef], { cwd: dshHome, env }).stdout.trim()

    reportStage('合并最新代码')
    runCommand('git', ['-C', sourceRoot, 'merge', '--ff-only', remoteRef], { cwd: dshHome, env })
    const newCommit = runCommand('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], { cwd: dshHome, env }).stdout.trim()
    codeUpdated = newCommit !== prevCommit

    // 步骤 3：仅在依赖清单变化时更新插件依赖，且保持受跟踪 lockfile 不变
    if (codeUpdated) {
      const diffOut = runCommand('git', ['-C', sourceRoot, 'diff', '--name-only', `${prevCommit}..${newCommit}`], { cwd: dshHome, env }).stdout.trim()
      const changedFiles = diffOut ? diffOut.split(/\r?\n/).filter(Boolean) : []
      const pluginDir = path.join(sourceRoot, 'tavern-plugin')
      if (needsDependencyInstall(changedFiles) && existsSync(path.join(pluginDir, 'package.json'))) {
        reportStage('同步插件依赖')
        const pnpmBin = resolvePnpmCommand(env)
        runCommand(pnpmBin, ['--dir', pluginDir, 'install', '--no-lockfile'], { cwd: dshHome, env })
        // 保证受跟踪的 pnpm-lock.yaml 不因安装残留脏改动
        runCommand('git', ['-C', sourceRoot, 'checkout', '--', 'pnpm-lock.yaml'], { cwd: dshHome, env, allowFailure: true })
      }
    }

    // 步骤 3.5：同步随酒馆发行的内置插件（如剧情罗盘、命运之骰、侧边导演等）到 profile-data/tavern/data/plugins
    reportStage('同步内置酒馆插件')
    let bundledPlugins = []
    try {
      bundledPlugins = await syncBundledPluginsForGitUpdate({ sourceRoot, dshHome, logger: console })
    } catch (error) {
      console.warn('[git-self-update] 同步内置酒馆插件失败（不影响主服务重启）：', error?.message || error)
    }

    // 步骤 4：按原参数平滑重启原生 DSH 服务并验证端口就绪
    let restartedPid = 0
    if (!skipRestart && restartArgv.length > 0) {
      const { host, port } = extractListenEndpoint(restartArgv)
      if (parentPid > 1 && parentPid !== process.pid && processIsAlive(parentPid)) {
        reportStage('停止旧版酒馆服务')
        await stopProcess(parentPid)
        stoppedParent = true
      }

      reportStage('启动新版酒馆服务')
      const serviceEnv = { ...env }
      delete serviceEnv.DSH_TAVERN_RESTART_EXEC
      delete serviceEnv.DSH_TAVERN_RESTART_ARGV
      delete serviceEnv.DSH_TAVERN_RESTART_CWD
      restartedPid = await startServiceProcess({
        execPath: restartExec,
        argv: restartArgv,
        cwd: restartCwd,
        env: serviceEnv,
        logFile,
        host,
        port,
        startupTimeoutMs,
      })
    }

    await writeStatus({
      phase: 'completed',
      attemptId,
      host: 'cli',
      completedAt: Date.now(),
      requiresRestart: false,
      targetCommit: newCommit || remoteCommit,
    })

    return {
      ok: true,
      previousCommit: prevCommit,
      currentCommit: newCommit,
      restartedPid,
      bundledPlugins,
    }
  } catch (error) {
    let rollbackNote = ''
    if (codeUpdated && prevCommit) {
      try {
        runCommand('git', ['-C', sourceRoot, 'reset', '--hard', prevCommit], { cwd: dshHome, env })
        try {
          await syncBundledPluginsForGitUpdate({ sourceRoot, dshHome, logger: console })
        } catch {}
        rollbackNote = '（已自动回滚至更新前版本）'
      } catch (rollbackError) {
        rollbackNote = `（回滚失败：${rollbackError.message}）`
      }
    }
    let rollbackPid = 0
    if (stoppedParent && !skipRestart && restartArgv.length > 0) {
      try {
        const { host, port } = extractListenEndpoint(restartArgv)
        const serviceEnv = { ...env }
        delete serviceEnv.DSH_TAVERN_RESTART_EXEC
        delete serviceEnv.DSH_TAVERN_RESTART_ARGV
        delete serviceEnv.DSH_TAVERN_RESTART_CWD
        rollbackPid = await startServiceProcess({
          execPath: restartExec,
          argv: restartArgv,
          cwd: restartCwd,
          env: serviceEnv,
          logFile,
          host,
          port,
          startupTimeoutMs,
        })
        rollbackNote += '并已恢复原版酒馆服务'
      } catch (restartError) {
        rollbackNote += `；恢复原版服务失败：${restartError.message}`
      }
    }
    const finalMessage = `${String(error?.message || error)}${rollbackNote}`
    await writeStatus({
      phase: 'failed',
      attemptId,
      host: 'cli',
      failedAt: Date.now(),
      error: finalMessage,
      ...(options.targetCommit ? { targetCommit: options.targetCommit } : {}),
    })
    throw Object.assign(new Error(finalMessage), rollbackPid ? { rollbackPid } : {})
  } finally {
    try { lease.release() } catch {}
  }
}

const isEntrypoint = process.argv[1] && existsSync(process.argv[1]) && (() => {
  try { return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url } catch { return false }
})()

if (isEntrypoint) {
  const cli = parseGitSelfUpdateArgs(process.argv.slice(2))
  runGitSelfUpdate(cli).catch(error => {
    console.error('[git-self-update]', error?.message || error)
    process.exitCode = 1
  })
}
