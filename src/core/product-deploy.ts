import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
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
): ProductDeployResult {
  const authority = ownerBasis(actor, basis, 'деплой продукта')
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

    const result = spawnSync(command, {
      cwd: productPath,
      shell: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        BOARD_PRODUCT: product.id,
        BOARD_TAG: tag,
        BOARD_VERSION: version,
        BOARD_ROOT: checkout,
        BOARD_PRODUCT_PATH: productPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Сборка или docker легко дают больше мегабайта лога; дефолтный лимит
      // 1 МБ убивал бы уже успешную выкатку.
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    })
    const stdout = result.stdout ?? ''
    const stderr = result.stderr ?? ''
    const detail = tail(stderr || stdout)

    if (result.error || result.status !== 0) {
      const code = result.status === null ? 'нет' : String(result.status)
      appendEvent(db, {
        type: 'product.deploy.failed',
        actor,
        subject: product.id,
        after: { tag, version, commit, code: result.status, command },
        note: detail || result.error?.message,
        basis: authority,
      })
      const reason = result.error?.message ?? detail
      throw new UserError(
        2,
        `деплой ${product.id} из ${tag} завершился с кодом ${code}` +
          (reason ? `: ${reason}` : ''),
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
