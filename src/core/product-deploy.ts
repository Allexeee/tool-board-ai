import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { ownerBasis } from './authority.ts'
import { appendEvent } from './events.ts'
import type { Basis } from './events.ts'
import { isAncestor, isRepo, resolveBranches, runGit } from './git.ts'
import { lastProductVersion, productsMissingHint } from './products.ts'
import { readProducts, type Product } from './products.ts'

interface DeployOutcome {
  status: number | null
  signal: string | null
  stdout: string
  stderr: string
  timedOut: boolean
  error: { code?: string; message?: string } | null
}

export interface ProductDeployResult {
  product: Product
  tag: string
  version: string
  commit: string
  stdout: string
  stderr: string
}

function branchExists(root: string, name: string): boolean {
  try {
    runGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])
    return true
  } catch {
    return false
  }
}

/**
 * Детерминированный путь временного checkout: один и тот же проект и продукт
 * дают один путь, поэтому остаток прерванного запуска снимается следующим.
 */
export function deployCheckoutPath(root: string, productId: string): string {
  const hash = createHash('sha1').update(resolve(root)).digest('hex').slice(0, 8)
  return join(tmpdir(), `board-deploy-${productId}-${hash}`, 'checkout')
}

/**
 * Уборка не должна менять исходный результат деплоя: заблокированный файл на
 * Windows или живой дочерний процесс не превращают успех в ошибку. Остаток
 * снимет следующий запуск — путь детерминированный.
 */
function removeCheckout(root: string, checkout: string): void {
  try {
    runGit(root, ['worktree', 'remove', '--force', checkout])
  } catch {
    // worktree не зарегистрирован или уже удалён
  }
  try {
    rmSync(dirname(checkout), { recursive: true, force: true })
  } catch {
    /* каталог занят — остаток снимется при следующем деплое */
  }
  try {
    // Регистрация без каталога остаётся после падения процесса — чистим.
    runGit(root, ['worktree', 'prune'])
  } catch {
    /* prune не критичен для деплоя */
  }
}

function tail(text: string, limit = 1200): string {
  const trimmed = text.trim()
  if (trimmed === '') return ''
  return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed
}

/**
 * Обёртка команды deploy: таймаут должен убивать всё дерево процессов (на
 * Windows taskkill /T), иначе дочерний процесс держит каталог checkout и
 * уборка не может его удалить.
 */
const DEPLOY_WRAPPER = `
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const cfg = JSON.parse(process.env.BOARD_DEPLOY_WRAPPER || '{}')
const resultFile = cfg.resultFile
const child = spawn(cfg.command, [], {
  shell: true,
  cwd: process.cwd(),
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
  detached: process.platform !== 'win32',
})
let out = ''
let err = ''
let done = false
let timedOut = false
let errorInfo = null
function finish(status, signal) {
  if (done) return
  done = true
  try {
    fs.writeFileSync(resultFile, JSON.stringify({ status, signal, stdout: out, stderr: err, timedOut, error: errorInfo }))
  } catch (e) {}
  process.exit(0)
}
child.stdout.on('data', function (d) { out += d.toString() })
child.stderr.on('data', function (d) { err += d.toString() })
child.on('error', function (e) { errorInfo = { code: e.code || 'spawn', message: e.message }; finish(null, null) })
child.on('close', function (code, signal) { finish(code, signal) })
if (cfg.timeoutMs > 0) {
  setTimeout(function () {
    if (done) return
    timedOut = true
    if (child.pid) {
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch (e) {}
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch (e) {}
      }
    }
    setTimeout(function () { finish(null, 'SIGKILL') }, 300)
  }, cfg.timeoutMs)
}
`

/**
 * Выкатывает последний выпущенный тег продукта. Код и файлы берутся из тега,
 * команда deploy и путь продукта — из products.json рабочего дерева. Корень
 * проекта не переключается: checkout живёт во временном worktree.
 */
export function deployProduct(
  db: DatabaseSync,
  root: string,
  actor: string,
  productId: string,
  basis?: Basis | null,
  timeoutSec = 900,
): ProductDeployResult {
  const authority = ownerBasis(actor, basis, 'деплой продукта')
  if (!Number.isFinite(timeoutSec) || !Number.isInteger(timeoutSec) || timeoutSec < 0) {
    throw new UserError(3, '--timeout: нужно целое число секунд >= 0')
  }
  if (timeoutSec > 2_147_483) {
    throw new UserError(3, '--timeout: не больше 2147483 секунд')
  }
  if (!isRepo(root)) throw new UserError(3, `деплой требует git-репозиторий: ${root}`)

  const product = readProducts(root).find((item) => item.id === productId)
  if (!product) {
    const hint = productsMissingHint(root)
    throw new UserError(
      3,
      `продукт ${productId} не найден в products.json${hint ? `. ${hint}` : ''}`,
    )
  }

  // Остаток прерванного запуска снимаем до проверок тега и команды: даже
  // неудачная попытка не должна оставлять чужой checkout.
  const checkout = deployCheckoutPath(root, product.id)
  removeCheckout(root, checkout)

  const command = product.deploy?.trim() ?? ''
  if (command === '') {
    throw new UserError(
      3,
      `у продукта ${product.id} не задана команда deploy в products.json`,
    )
  }

  const { main } = resolveBranches(root)
  if (!branchExists(root, main)) {
    throw new UserError(3, `ветки ${main} нет: деплой возможен только из выпущенного тега`)
  }
  const version = lastProductVersion(root, product.tagPrefix)
  if (version === null) {
    throw new UserError(
      2,
      `продукт ${product.id} ещё не выпускался: нет тега ${product.tagPrefix}*`,
    )
  }
  const tag = `${product.tagPrefix}${version}`
  const commit = runGit(root, ['rev-parse', `${tag}^{commit}`])
  if (!isAncestor(root, commit, main)) {
    throw new UserError(
      2,
      `тег ${tag} не в истории ${main}: деплой только из выпущенного тега`,
    )
  }

  try {
    mkdirSync(dirname(checkout), { recursive: true })
    runGit(root, ['worktree', 'add', '--detach', checkout, tag])

    const productPath = join(checkout, product.path)
    if (!existsSync(productPath)) {
      throw new UserError(2, `в теге ${tag} нет папки ${product.path}`)
    }

    const timeoutMs = timeoutSec === 0 ? undefined : timeoutSec * 1000
    const resultFile = join(dirname(checkout), 'deploy-result.json')
    rmSync(resultFile, { force: true })
    const outerTimeoutMs = timeoutMs === undefined ? undefined : timeoutMs + 10_000
    const wrapper = spawnSync(process.execPath, ['-e', DEPLOY_WRAPPER], {
      cwd: productPath,
      encoding: 'utf8',
      env: {
        ...process.env,
        BOARD_PRODUCT: product.id,
        BOARD_TAG: tag,
        BOARD_VERSION: version,
        BOARD_ROOT: checkout,
        BOARD_PRODUCT_PATH: productPath,
        BOARD_DEPLOY_WRAPPER: JSON.stringify({
          command,
          timeoutMs: timeoutMs ?? 0,
          resultFile,
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      ...(outerTimeoutMs === undefined ? {} : { timeout: outerTimeoutMs }),
    })
    let outcome: DeployOutcome | null = null
    try {
      outcome = JSON.parse(readFileSync(resultFile, 'utf8')) as DeployOutcome
    } catch {
      outcome = null
    }
    const outerError = wrapper.error as (NodeJS.ErrnoException & { message?: string }) | undefined
    const stdout = outcome?.stdout ?? wrapper.stdout ?? ''
    const stderr = outcome?.stderr ?? wrapper.stderr ?? ''
    const detail = tail(stderr || stdout)
    const timedOut =
      outcome?.timedOut === true ||
      (timeoutMs !== undefined && outerError?.code === 'ETIMEDOUT')
    const failure =
      outcome?.error ??
      (outerError && !timedOut
        ? { code: outerError.code ?? 'spawn', message: outerError.message }
        : !outcome
          ? {
              code: 'no-result',
              message: detail || wrapper.stderr?.trim() || 'обёртка деплоя не вернула результат',
            }
          : null)
    const status = outcome?.status ?? null
    const signal = outcome?.signal ?? null

    if (timedOut) {
      appendEvent(db, {
        type: 'product.deploy.failed',
        actor,
        subject: product.id,
        after: {
          tag,
          version,
          commit,
          code: null,
          started: true,
          reason: 'timeout',
          timeoutSec,
          command,
        },
        note: detail || outerError?.message || undefined,
        basis: authority,
      })
      const reason = detail || outerError?.message
      throw new UserError(
        2,
        `деплой ${product.id} из ${tag} прерван по таймауту ${timeoutSec} с` +
          (reason ? `: ${reason}` : ''),
      )
    }

    if (failure) {
      const reason = failure.code ?? 'spawn'
      const message = detail || failure.message || 'неизвестная ошибка запуска'
      appendEvent(db, {
        type: 'product.deploy.failed',
        actor,
        subject: product.id,
        after: {
          tag,
          version,
          commit,
          code: null,
          started: false,
          reason,
          command,
        },
        note: message,
        basis: authority,
      })
      throw new UserError(2, `деплой ${product.id} из ${tag} не запустился: ${message}`)
    }

    if (status === null && signal !== null) {
      appendEvent(db, {
        type: 'product.deploy.failed',
        actor,
        subject: product.id,
        after: {
          tag,
          version,
          commit,
          code: null,
          started: true,
          reason: 'signal',
          signal,
          command,
        },
        note: detail || undefined,
        basis: authority,
      })
      throw new UserError(
        2,
        `деплой ${product.id} из ${tag} прерван сигналом ${signal}` +
          (detail ? `: ${detail}` : ''),
      )
    }

    if (status === null) {
      const message = detail || 'процесс не вернул код завершения'
      appendEvent(db, {
        type: 'product.deploy.failed',
        actor,
        subject: product.id,
        after: {
          tag,
          version,
          commit,
          code: null,
          started: false,
          reason: 'no-result',
          command,
        },
        note: message,
        basis: authority,
      })
      throw new UserError(2, `деплой ${product.id} из ${tag} не дал результата: ${message}`)
    }

    if (status !== 0) {
      appendEvent(db, {
        type: 'product.deploy.failed',
        actor,
        subject: product.id,
        after: {
          tag,
          version,
          commit,
          code: status,
          started: true,
          reason: 'exit',
          command,
        },
        note: detail || undefined,
        basis: authority,
      })
      throw new UserError(
        2,
        `деплой ${product.id} из ${tag} завершился с кодом ${status}` +
          (detail ? `: ${detail}` : ''),
      )
    }

    appendEvent(db, {
      type: 'product.deployed',
      actor,
      subject: product.id,
      after: { tag, version, commit },
      note: tag,
      basis: authority,
    })

    return { product, tag, version, commit, stdout, stderr }
  } finally {
    removeCheckout(root, checkout)
  }
}
