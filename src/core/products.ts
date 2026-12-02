import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { UserError } from '../cli/errors.ts'

/** Продукт — папка проекта и его релизные настройки. */
export interface Product {
  id: string
  path: string
  versionFile: string
  tagPrefix: string
  deploy: string | null
}

export interface NewProductInput {
  id: string
  path: string
  versionFile?: string
  tagPrefix?: string
  deploy?: string | null
}

export const PRODUCTS_FILE = 'products.json'

const ID = /^[a-z0-9][a-z0-9._-]*$/i
const TAG_PREFIX = /^[A-Za-z0-9._/-]+$/

export function productsPath(root: string): string {
  return join(root, PRODUCTS_FILE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizePath(value: string, label: string): string {
  const normalized = value.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (
    normalized === '' ||
    normalized === '.' ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    throw new UserError(3, `${label}: нужен относительный путь внутри проекта без ..`)
  }
  const parts = normalized.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new UserError(3, `${label}: нужен относительный путь внутри проекта без ..`)
  }
  return parts.join('/')
}

function normalizeProductPath(value: string): string {
  const path = normalizePath(value, 'product.path')
  if (path === PRODUCTS_FILE) {
    throw new UserError(3, 'product.path: укажите папку продукта, а не products.json')
  }
  return path
}

function normalizeVersionFile(value: string, path: string): string {
  const file = normalizePath(value, 'product.versionFile')
  if (!file.startsWith(`${path}/`)) {
    throw new UserError(3, `product.versionFile: файл должен лежать внутри ${path}`)
  }
  return file
}

function normalizeTagPrefix(value: string): string {
  const prefix = value.trim()
  if (prefix === '' || !TAG_PREFIX.test(prefix)) {
    throw new UserError(3, 'product.tagPrefix: допустимы латиница, цифры, точка, дефис, подчёркивание и /')
  }
  return prefix
}

function isPrefix(parent: string, child: string): boolean {
  return parent === child || child.startsWith(`${parent}/`)
}

function normalizeStored(raw: unknown, index: number): Product {
  const label = `${PRODUCTS_FILE}: продукт #${index + 1}`
  if (!isRecord(raw)) throw new UserError(3, `${label}: ожидался объект`)
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!ID.test(id)) throw new UserError(3, `${label}: неверный id`)
  const path = typeof raw.path === 'string' ? raw.path : ''
  const versionFile = typeof raw.versionFile === 'string' ? raw.versionFile : ''
  const tagPrefix = typeof raw.tagPrefix === 'string' ? raw.tagPrefix : ''
  const deploy =
    raw.deploy === null || raw.deploy === undefined
      ? null
      : typeof raw.deploy === 'string'
        ? raw.deploy.trim() || null
        : null
  return {
    id,
    path: normalizeProductPath(path),
    versionFile: normalizeVersionFile(versionFile, normalizeProductPath(path)),
    tagPrefix: normalizeTagPrefix(tagPrefix),
    deploy,
  }
}

/** Читает и валидирует products.json; пустой или отсутствующий файл — пустой реестр. */
export function readProducts(root: string): Product[] {
  const file = productsPath(root)
  if (!existsSync(file)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new UserError(3, `${PRODUCTS_FILE}: невалидный JSON`)
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.products)) {
    throw new UserError(3, `${PRODUCTS_FILE}: ожидался { version: 1, products: [...] }`)
  }
  return parsed.products.map((item, index) => normalizeStored(item, index))
}

export function listProducts(root: string): Product[] {
  return [...readProducts(root)].sort((left, right) => left.id.localeCompare(right.id))
}

function writeProducts(root: string, products: Product[]): void {
  const file = productsPath(root)
  const sorted = [...products].sort((left, right) => left.id.localeCompare(right.id))
  const content = `${JSON.stringify({ version: 1, products: sorted }, null, 2)}\n`
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temp, content, 'utf8')
    renameSync(temp, file)
  } catch {
    writeFileSync(file, content, 'utf8')
  }
}

export function addProduct(root: string, input: NewProductInput): Product {
  const id = input.id.trim()
  if (!ID.test(id)) {
    throw new UserError(3, 'product.id: одно слово из латиницы, цифр, точки, дефиса или подчёркивания')
  }
  const path = normalizeProductPath(input.path)
  const versionFile = normalizeVersionFile(input.versionFile ?? `${path}/package.json`, path)
  const tagPrefix = normalizeTagPrefix(input.tagPrefix ?? `${id}-v`)
  const deploy = input.deploy?.trim() || null

  const products = readProducts(root)
  if (products.some((product) => product.id === id)) {
    throw new UserError(3, `продукт ${id} уже есть в ${PRODUCTS_FILE}`)
  }
  const overlap = products.find(
    (product) => isPrefix(product.path, path) || isPrefix(path, product.path),
  )
  if (overlap) {
    throw new UserError(
      3,
      `product.path ${path} пересекается с ${overlap.id}: вложенные продукты не поддерживаются`,
    )
  }
  if (products.some((product) => product.tagPrefix === tagPrefix)) {
    throw new UserError(3, `product.tagPrefix ${tagPrefix} уже занят`)
  }

  const product: Product = { id, path, versionFile, tagPrefix, deploy }
  writeProducts(root, [...products, product])
  return product
}

export function removeProduct(root: string, id: string): Product {
  const products = readProducts(root)
  const product = products.find((item) => item.id === id)
  if (!product) throw new UserError(3, `продукт ${id} не найден в ${PRODUCTS_FILE}`)
  writeProducts(
    root,
    products.filter((item) => item.id !== id),
  )
  return product
}
