import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bumpVersion } from '../../src/core/version.ts'

test('bump minor обновляет package.json, lock и CHANGELOG', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-bump-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.4.7' }, null, 2))
  writeFileSync(
    join(dir, 'package-lock.json'),
    JSON.stringify({ name: 'x', version: '1.4.7', packages: { '': { version: '1.4.7' } } }, null, 2),
  )
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## v1.4.7 — 25.11.2026\n\n- старое\n')

  const result = bumpVersion(dir, 'minor')
  assert.deepEqual(result, { from: '1.4.7', to: '1.5.0' })
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version, '1.5.0')
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'))
  assert.equal(lock.version, '1.5.0')
  assert.equal(lock.packages[''].version, '1.5.0')
  const changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')
  assert.match(changelog, /## v1\.5\.0 — \d{2}\.\d{2}\.\d{4}/)
})

test('bump вложенного package.json и [Unreleased]', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-bump-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'app'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '9.9.9' }, null, 2))
  writeFileSync(
    join(dir, 'app', 'package.json'),
    JSON.stringify({ name: 'app', version: '1.0.0' }, null, 2),
  )
  writeFileSync(
    join(dir, 'app', 'package-lock.json'),
    JSON.stringify({ name: 'app', version: '1.0.0', packages: { '': { version: '1.0.0' } } }, null, 2),
  )
  writeFileSync(
    join(dir, 'app', 'CHANGELOG.md'),
    '# Changelog\n\n## [Unreleased]\n\n- новая функция\n\n## v1.0.0 — 01.01.2026\n\n- старое\n',
  )
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Root\n\n## v9.9.9 — 01.01.2026\n')

  const result = bumpVersion(dir, 'minor', 'app/package.json')
  assert.deepEqual(result, { from: '1.0.0', to: '1.1.0' })
  assert.equal(JSON.parse(readFileSync(join(dir, 'app', 'package.json'), 'utf8')).version, '1.1.0')
  assert.equal(
    JSON.parse(readFileSync(join(dir, 'app', 'package-lock.json'), 'utf8')).version,
    '1.1.0',
  )
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version, '9.9.9')
  const changelog = readFileSync(join(dir, 'app', 'CHANGELOG.md'), 'utf8')
  assert.match(
    changelog,
    /## \[Unreleased\]\n\n## v1\.1\.0 — \d{2}\.\d{2}\.\d{4}\n\n- новая функция/,
  )
  assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), '# Root\n\n## v9.9.9 — 01.01.2026\n')
})

test('bump: пустой [Unreleased] отделяет новый заголовок пустой строкой', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-bump-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0' }, null, 2))
  writeFileSync(
    join(dir, 'CHANGELOG.md'),
    '# Changelog\n\n## [Unreleased]\n## v1.0.0 — 01.01.2026\n\n- старое\n',
  )

  bumpVersion(dir, 'patch')
  const changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')
  assert.match(
    changelog,
    /## \[Unreleased\]\n\n## v1\.0\.1 — \d{2}\.\d{2}\.\d{4}\n\n## v1\.0\.0 — 01\.01\.2026/,
  )
})

test('bump: вложенный package без CHANGELOG рядом берёт корневой', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-bump-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'app'), { recursive: true })
  writeFileSync(
    join(dir, 'app', 'package.json'),
    JSON.stringify({ name: 'app', version: '1.0.0' }, null, 2),
  )
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Root\n\n## v1.0.0 — 01.01.2026\n\n- старое\n')

  bumpVersion(dir, 'patch', 'app/package.json')
  assert.equal(existsSync(join(dir, 'app', 'CHANGELOG.md')), false)
  assert.match(
    readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'),
    /## v1\.0\.1 — \d{2}\.\d{2}\.\d{4}/,
  )
})

test('bump отвергает не-semver', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-bump-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.4' }))
  assert.throws(() => bumpVersion(dir, 'patch'), /semver/)
})
