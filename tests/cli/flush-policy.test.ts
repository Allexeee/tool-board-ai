import test from 'node:test'
import assert from 'node:assert/strict'
import { parseArgs } from '../../src/cli/args.ts'
import { isReadOnlyCommand } from '../../src/cli/flush-policy.ts'

const readOnly = (argv: string[]): boolean => isReadOnlyCommand(parseArgs(argv))

test('чтение доски не пересобирает бэклог', () => {
  for (const argv of [
    ['now'],
    ['doctor'],
    ['export'],
    ['backup'],
    ['bump', 'patch'],
    ['card', 'list'],
    ['card', 'show', 'CORE-1'],
    ['card', 'step', 'list', 'CORE-1'],
    ['card', 'ref', 'list', 'CORE-1'],
    ['card', 'dep', 'list', 'CORE-1'],
    ['card', 'tag', 'list', 'CORE-1'],
    ['run', 'list'],
    ['review', 'list'],
    ['review', 'package'],
    ['tag', 'list'],
    ['executor', 'list'],
    ['group', 'list'],
    ['acceptance', 'check', 'CORE-1'],
    ['acceptance', 'rule', 'list'],
    ['term', 'list'],
    ['term', 'show', 'Очередь'],
    ['command', 'list'],
    ['setup', '--show'],
  ]) {
    assert.equal(readOnly(argv), true, argv.join(' '))
  }
})

test('меняющие команды пересобирают бэклог', () => {
  for (const argv of [
    ['card', 'add', '--group', 'CORE', '--title', 'x'],
    ['card', 'edit', 'CORE-1'],
    ['card', 'step', 'add', 'CORE-1', 'text'],
    ['card', 'accept', 'CORE-1'],
    ['run', 'start', '--as', 'developer'],
    ['review', 'submit', 'CORE-1', '--verdict', 'done'],
    ['review', 'package', '--verdict', 'done', '--reviewer', 'r'],
    ['tag', 'add', 'review'],
    ['executor', 'add', 'developer'],
    ['group', 'add', 'CORE'],
    ['acceptance', 'rule', 'add', 'docs'],
    ['setup', '--defaults'],
    ['release', '--as', 'owner'],
    ['sync', 'pull'],
  ]) {
    assert.equal(readOnly(argv), false, argv.join(' '))
  }
})
