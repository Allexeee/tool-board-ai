import { existsSync, readFileSync } from 'node:fs'
import { runSession, type SessionContext } from '../../core/session.ts'
import { join } from 'node:path'
import {
  addProduct,
  lastProductVersion,
  listProducts,
  productsMissingHint,
  removeProduct,
} from '../../core/products.ts'
import { stringFlag, type ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

const USAGE =
  'board product add <id> --path <dir> [--version-file <file>] [--tag-prefix <prefix>] [--deploy "<cmd>"] | board product list | board product remove <id>'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const project = ctx.project

  if (args.sub === 'add') {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, USAGE)
    const path = stringFlag(args, 'path')
    if (!path) throw new UserError(3, 'product add: нужен --path <dir>')
    const product = addProduct(project.root, {
      id,
      path,
      versionFile: stringFlag(args, 'version-file'),
      tagPrefix: stringFlag(args, 'tag-prefix'),
      deploy: stringFlag(args, 'deploy'),
    })
    ok(product, `${product.id} · ${product.path} · ${product.tagPrefix}`)
    return 0
  }

  if (args.sub === 'remove') {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, USAGE)
    const product = removeProduct(project.root, id)
    ok(product, `${product.id} удалён из products.json`)
    return 0
  }

  if (args.sub === 'list') {
    const products = listProducts(project.root).map((product) => {
      const file = join(project.root, product.versionFile)
      let version = '—'
      if (existsSync(file)) {
        try {
          version = (JSON.parse(readFileSync(file, 'utf8')) as { version?: string }).version ?? '—'
        } catch {
          version = '—'
        }
      }
      return {
        ...product,
        version,
        lastTag: lastTag(project.root, product.tagPrefix),
      }
    })
    const hint = productsMissingHint(project.root)
    ok(
      products,
      products.length === 0
        ? `продуктов нет${hint ? `\n${hint}` : ''}`
        : products
            .map(
              (product) =>
                `  ${product.id.padEnd(12)} ${product.path.padEnd(24)} ${product.version.padEnd(10)} ${product.lastTag ?? '—'}`,
            )
            .join('\n'),
    )
    return 0
  }

  throw new UserError(3, USAGE)
}

function lastTag(root: string, prefix: string): string | null {
  const version = lastProductVersion(root, prefix)
  return version === null ? null : `${prefix}${version}`
}
