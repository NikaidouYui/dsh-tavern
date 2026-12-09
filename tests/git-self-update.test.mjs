import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractListenEndpoint, needsDependencyInstall, parseGitSelfUpdateArgs, processIsAlive, runGitSelfUpdate } from '../bin/git-self-update.mjs'
import { createApplicationUpdater } from '../tavern-plugin/lib/application-updater.js'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

test('extractListenEndpoint 与 needsDependencyInstall 准确识别监听参数和依赖变更', () => {
  assert.deepEqual(
    extractListenEndpoint(['/dsh/bin.js', '--profile', 'tavern', '--host', '192.168.6.140', '--port', '3081', '--no-open']),
    { host: '192.168.6.140', port: 3081 },
  )
  assert.deepEqual(extractListenEndpoint(['--host=10.0.0.2', '--port=4000']), { host: '10.0.0.2', port: 4000 })
  assert.equal(needsDependencyInstall(['README.md', 'tavern-plugin/lib/index.js']), false)
  assert.equal(needsDependencyInstall(['tavern-plugin/package.json']), true)
  assert.equal(needsDependencyInstall(['tavern-plugin/packages/dsh-tavern-stage/package.json']), true)

  const cli = parseGitSelfUpdateArgs(['--source-root', '/repo', '--dsh-home', '/home', '--parent-pid', '1234', '--delay=500'])
  assert.equal(cli.sourceRoot, '/repo')
  assert.equal(cli.dshHome, '/home')
  assert.equal(cli.parentPid, 1234)
  assert.equal(cli.delay, 500)
})

test('application-updater 在未开启开关时继续阻止 Git 仓库更新，开启后派发 git-self-update.mjs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-git-updater-dispatch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceRoot = path.join(root, 'repo')
  const dshHome = path.join(root, 'dsh')
  const dataRoot = path.join(dshHome, 'profile-data', 'tavern', 'data')
  await mkdir(path.join(sourceRoot, '.git'), { recursive: true })
  await mkdir(dataRoot, { recursive: true })
  await writeFile(path.join(sourceRoot, 'package.json'), JSON.stringify({ name: 'dsh-profile-tavern', version: '3.5.0' }), 'utf8')

  const baseCommit = 'a'.repeat(40)
  const latestCommit = 'b'.repeat(40)
  const manifest = {
    schemaVersion: 2,
    revision: latestCommit,
    releaseSequence: 100,
    version: '3.5.1',
    files: [{ path: 'package.json', sha256: '0'.repeat(64), size: 10 }],
  }

  // 1) 未开启 gitSelfUpdate 时仍抛出原提示
  const blocked = createApplicationUpdater({
    sourceRoot,
    dshHome,
    dataRoot,
    runtimeHost: 'cli',
    gitSelfUpdate: false,
    readLocalIdentity: async () => ({ currentVersion: '3.5.0', currentCommit: baseCommit }),
  })
  await assert.rejects(() => blocked.start(), /此酒馆从 Git 仓库运行/)

  // 2) 开启 gitSelfUpdate 后派发 bin/git-self-update.mjs 并透传原启动参数
  let spawned = null
  const enabled = createApplicationUpdater({
    sourceRoot,
    dshHome,
    dataRoot,
    runtimeHost: 'cli',
    gitSelfUpdate: true,
    parentPid: 4321,
    restartArgv: ['/dsh/bin.js', '--profile', 'tavern', '--host', '192.168.6.140', '--port', '3081'],
    restartCwd: '/root',
    readLocalIdentity: async () => ({ currentVersion: '3.5.0', currentCommit: baseCommit }),
    fetchGithubManifest: async () => manifest,
    compareCommits: async () => 'ahead',
    spawnProcess: (cmd, args, opts) => {
      spawned = { cmd, args, opts }
      return {
        pid: process.pid,
        once(event, cb) { if (event === 'spawn') queueMicrotask(cb) },
        unref() {},
      }
    },
  })

  const status = await enabled.start()
  assert.equal(status.phase, 'running')
  assert.ok(spawned, '应当派发独立自更新子进程')
  assert.equal(spawned.args[0], path.join(sourceRoot, 'bin', 'git-self-update.mjs'))
  assert.ok(spawned.args.includes('--parent-pid'))
  assert.ok(spawned.args.includes('4321'))
  assert.equal(spawned.opts.env.DSH_TAVERN_GIT_SELF_UPDATE, '1')
  assert.deepEqual(JSON.parse(spawned.opts.env.DSH_TAVERN_RESTART_ARGV), ['/dsh/bin.js', '--profile', 'tavern', '--host', '192.168.6.140', '--port', '3081'])
})

test('runGitSelfUpdate 端到端：拉取快进、平滑重启监听服务、脏工作区拒绝、新版启动失败自动回滚恢复旧服务', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-git-self-update-e2e-'))
  const launchedPids = []
  t.after(async () => {
    for (const pid of launchedPids) {
      if (processIsAlive(pid)) {
        try { process.kill(pid, 'SIGKILL') } catch {}
      }
    }
    for (let i = 0; i < 20 && launchedPids.some(processIsAlive); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  })

  const remoteRepo = path.join(root, 'remote.git')
  const workRepo = path.join(root, 'work')
  const localRepo = path.join(root, 'local')
  const dshHome = path.join(root, 'dsh')
  const dataRoot = path.join(dshHome, 'profile-data', 'tavern', 'data')
  const statusFile = path.join(dataRoot, 'update-status.json')
  const logFile = path.join(dshHome, 'logs', 'tavern.log')
  await mkdir(dataRoot, { recursive: true })

  git(root, 'init', '--bare', remoteRepo)
  git(root, 'clone', remoteRepo, workRepo)
  git(workRepo, 'checkout', '-B', 'main')
  git(workRepo, 'config', 'user.name', 'Test')
  git(workRepo, 'config', 'user.email', 'test@example.com')

  const serverScript = path.join(localRepo, 'server.mjs')
  const makeServerSource = (version, crash = false) => crash
    ? `process.stderr.write('broken build ${version}\\n'); process.exit(2)\n`
    : `import net from 'node:net'
const portArg = process.argv.indexOf('--port')
const port = Number(process.argv[portArg + 1])
const srv = net.createServer()
srv.listen(port, '127.0.0.1', () => console.log('ready:${version}:' + port))
process.on('SIGTERM', () => srv.close(() => process.exit(0)))
`
  await writeFile(path.join(workRepo, 'server.mjs'), makeServerSource('v1'), 'utf8')
  git(workRepo, 'add', 'server.mjs')
  git(workRepo, 'commit', '-m', 'init v1')
  git(workRepo, 'push', '-u', 'origin', 'main')
  git(remoteRepo, 'symbolic-ref', 'HEAD', 'refs/heads/main')

  git(root, 'clone', remoteRepo, localRepo)
  const v1Commit = git(localRepo, 'rev-parse', 'HEAD')

  // 1) 推送正常 v2，验证快进更新并平滑重启模拟服务
  await writeFile(path.join(workRepo, 'server.mjs'), makeServerSource('v2'), 'utf8')
  git(workRepo, 'add', 'server.mjs')
  git(workRepo, 'commit', '-m', 'feat: v2')
  git(workRepo, 'push', 'origin', 'main')
  const v2Commit = git(workRepo, 'rev-parse', 'HEAD')

  const port = await getFreePort()
  const oldServer = spawn(process.execPath, [serverScript, '--host', '127.0.0.1', '--port', String(port)], { stdio: 'ignore', windowsHide: true })
  launchedPids.push(oldServer.pid)
  await new Promise(resolve => setTimeout(resolve, 400))

  const res = await runGitSelfUpdate({
    sourceRoot: localRepo,
    dshHome,
    statusFile,
    attemptId: 'attempt-ok',
    parentPid: oldServer.pid,
    delay: 0,
    restartExec: process.execPath,
    restartArgv: [serverScript, '--host', '127.0.0.1', '--port', String(port)],
    restartCwd: localRepo,
    logFile,
    startupTimeoutMs: 10_000,
  })
  launchedPids.push(res.restartedPid)
  assert.equal(res.ok, true)
  assert.equal(res.previousCommit, v1Commit)
  assert.equal(res.currentCommit, v2Commit)
  assert.equal(git(localRepo, 'rev-parse', 'HEAD'), v2Commit)
  assert.equal(processIsAlive(oldServer.pid), false, '旧服务进程应已优雅停止')
  assert.equal(processIsAlive(res.restartedPid), true, '新服务进程应已启动并存活')
  const completedStatus = JSON.parse(await readFile(statusFile, 'utf8'))
  assert.equal(completedStatus.phase, 'completed')
  assert.equal(completedStatus.targetCommit, v2Commit)

  // 2) 脏工作区保护：存在未提交修改时拒绝更新
  await writeFile(serverScript, makeServerSource('dirty'), 'utf8')
  await assert.rejects(
    () => runGitSelfUpdate({
      sourceRoot: localRepo,
      dshHome,
      statusFile,
      attemptId: 'attempt-dirty',
      delay: 0,
      skipRestart: true,
    }),
    /未提交改动/,
  )
  git(localRepo, 'checkout', '--', 'server.mjs')

  // 3) 推送会崩溃的 v3，验证新版启动失败后自动回滚回 v2 并重新拉起旧服务
  await writeFile(path.join(workRepo, 'server.mjs'), makeServerSource('v3-broken', true), 'utf8')
  git(workRepo, 'add', 'server.mjs')
  git(workRepo, 'commit', '-m', 'broken v3')
  git(workRepo, 'push', 'origin', 'main')

  await assert.rejects(
    async () => {
      try {
        await runGitSelfUpdate({
          sourceRoot: localRepo,
          dshHome,
          statusFile,
          attemptId: 'attempt-rollback',
          parentPid: res.restartedPid,
          delay: 0,
          restartExec: process.execPath,
          restartArgv: [serverScript, '--host', '127.0.0.1', '--port', String(port)],
          restartCwd: localRepo,
          logFile,
          startupTimeoutMs: 5000,
        })
      } catch (err) {
        if (err?.rollbackPid) launchedPids.push(err.rollbackPid)
        throw err
      }
    },
    /已自动回滚至更新前版本/,
  )
  assert.equal(git(localRepo, 'rev-parse', 'HEAD'), v2Commit, '失败后应自动回滚到 v2')
  const failedStatus = JSON.parse(await readFile(statusFile, 'utf8'))
  assert.equal(failedStatus.phase, 'failed')
  assert.match(await readFile(logFile, 'utf8'), /ready:v2:/)
})

test('runGitSelfUpdate 合并代码后自动同步随仓库发行的内置酒馆插件', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-git-self-update-bundled-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }))

  const remoteRepo = path.join(root, 'remote.git')
  const workRepo = path.join(root, 'work')
  const localRepo = path.join(root, 'local')
  const dshHome = path.join(root, 'dsh')
  const dataRoot = path.join(dshHome, 'profile-data', 'tavern', 'data')
  const statusFile = path.join(dataRoot, 'update-status.json')
  await mkdir(dataRoot, { recursive: true })

  git(root, 'init', '--bare', remoteRepo)
  git(root, 'clone', remoteRepo, workRepo)
  git(workRepo, 'checkout', '-B', 'main')
  git(workRepo, 'config', 'user.name', 'Test')
  git(workRepo, 'config', 'user.email', 'test@example.com')

  // 构造最小化的内置插件安装模块，模拟真实 bin/bundled-tavern-plugins.mjs
  const writeBundledModule = async version => {
    await mkdir(path.join(workRepo, 'bin'), { recursive: true })
    await writeFile(
      path.join(workRepo, 'bin', 'bundled-tavern-plugins.mjs'),
      `import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
export function installBundledTavernPlugins({ dataRoot }) {
  const target = path.join(dataRoot, 'plugins', 'dsh-tavern-plot-compass')
  mkdirSync(target, { recursive: true })
  writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: 'dsh-tavern-plot-compass', version: '${version}' }), 'utf8')
  return [{ action: 'installed', packageName: 'dsh-tavern-plot-compass', version: '${version}', target }]
}
`,
      'utf8',
    )
  }

  await writeBundledModule('1.0.0')
  git(workRepo, 'add', 'bin/bundled-tavern-plugins.mjs')
  git(workRepo, 'commit', '-m', 'init bundled v1')
  git(workRepo, 'push', '-u', 'origin', 'main')
  git(remoteRepo, 'symbolic-ref', 'HEAD', 'refs/heads/main')

  git(root, 'clone', remoteRepo, localRepo)

  // 远端推进到 v2，触发自更新并验证动态加载了新版内置插件清单并写入 data/plugins
  await writeBundledModule('2.0.0')
  git(workRepo, 'add', 'bin/bundled-tavern-plugins.mjs')
  git(workRepo, 'commit', '-m', 'upgrade bundled v2')
  git(workRepo, 'push', 'origin', 'main')

  const res = await runGitSelfUpdate({
    sourceRoot: localRepo,
    dshHome,
    statusFile,
    attemptId: 'attempt-bundled',
    delay: 0,
    skipRestart: true,
  })

  assert.equal(res.ok, true)
  assert.equal(res.bundledPlugins.length, 1)
  assert.equal(res.bundledPlugins[0].packageName, 'dsh-tavern-plot-compass')
  assert.equal(res.bundledPlugins[0].version, '2.0.0')
  const installedPkg = JSON.parse(
    await readFile(path.join(dataRoot, 'plugins', 'dsh-tavern-plot-compass', 'package.json'), 'utf8'),
  )
  assert.equal(installedPkg.version, '2.0.0')
})
