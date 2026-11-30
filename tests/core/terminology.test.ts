import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  addOwnerCommand,
  addTerm,
  ensureTerminology,
  listOwnerCommands,
  listTerms,
  showTerm,
} from '../../src/core/terminology.ts'
import { makeBoard } from '../helpers/board.ts'

test('initProject создаёт проектную и досковую терминологию', (t) => {
  const board = makeBoard()
  t.after(board.close)

  const project = join(board.root, 'docs', 'board', 'terminology.md')
  const global = join(board.root, 'docs', 'board', 'board-terminology.md')
  assert.ok(existsSync(project))
  assert.ok(existsSync(global))
  const projectText = readFileSync(project, 'utf8')
  assert.match(projectText, /# Терминология/)
  assert.match(projectText, /## Термины/)
  assert.doesNotMatch(projectText, /## Команды владельца/)
  const boardText = readFileSync(global, 'utf8')
  assert.match(boardText, /# Терминология доски/)
  assert.match(boardText, /Версия доски/)
  assert.match(boardText, /## Команды владельца/)
})

test('ensureTerminology идемпотентна и не перезаписывает существующий файл', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const path = join(board.root, 'docs', 'board', 'terminology.md')

  writeFileSync(path, '# Моя терминология\nсвои заметки\n')
  ensureTerminology(board.root)

  assert.equal(readFileSync(path, 'utf8'), '# Моя терминология\nсвои заметки\n')
})

test('addTerm добавляет строку, дубликат предупреждает, команды только owner', (t) => {
  const board = makeBoard()
  t.after(board.close)

  ensureTerminology(board.root)
  assert.equal(
    addTerm(board.root, { term: 'забег', definition: 'сессия 1–3 карточек', author: 'developer' })
      .added,
    true,
  )
  assert.equal(
    addTerm(board.root, { term: 'забег', definition: 'другое', author: 'marketer' }).duplicate,
    true,
  )
  assert.equal(listTerms(board.root).length, 2)

  assert.throws(
    () => addOwnerCommand(board.root, { command: 'RUN', action: 'запуск', author: 'owner' }),
    /board-terminology|доской/,
  )
  assert.ok(listOwnerCommands(board.root).some((item) => item.command === 'Ран'))
})

test('миграция сохраняет проектные термины и посторонний текст', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const path = join(board.root, 'docs', 'board', 'terminology.md')
  writeFileSync(
    path,
    [
      '# Терминология проекта',
      '',
      '## Термины',
      '',
      '| Термин | Значение | Пример | Автор | Дата |',
      '|---|---|---|---|---|',
      '| Критерий приёмки | Проверяемое утверждение, по которому принимается результат. | «Вход работает» | owner | 2026-01-01 |',
      '| Клиент | Тот, кто пользуется продуктом. | «Клиент А» | owner | 2026-01-02 |',
      '',
      '## Соглашения',
      '',
      'Наши правила.',
      '',
      '## Команды владельца',
      '',
      '| Команда | Что делает агент |',
      '|---|---|',
      '| Старое | Удалить. |',
      '',
    ].join('\n'),
  )

  ensureTerminology(board.root)
  const text = readFileSync(path, 'utf8')
  assert.match(text, /# Терминология проекта/)
  assert.match(text, /Клиент/)
  assert.match(text, /## Соглашения/)
  assert.match(text, /Наши правила/)
  assert.doesNotMatch(text, /Критерий приёмки/)
  assert.doesNotMatch(text, /## Команды владельца/)

  ensureTerminology(board.root)
  assert.equal(readFileSync(path, 'utf8'), text)
})

test('showTerm находит термин доски, addTerm не трогает досковый файл', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const boardPath = join(board.root, 'docs', 'board', 'board-terminology.md')
  const before = readFileSync(boardPath, 'utf8')

  assert.equal(showTerm(board.root, 'Очередь')?.definition.includes('порядок'), true)
  addTerm(board.root, { term: 'Клиент', definition: 'Пользователь', author: 'owner' })

  assert.equal(readFileSync(boardPath, 'utf8'), before)
})

test('addTerm сохраняет чужие строки файла', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const path = join(board.root, 'docs', 'board', 'terminology.md')

  const withNote = readFileSync(path, 'utf8').replace(
    '# Терминология\n',
    '# Терминология\n\nмоя заметка\n',
  )
  writeFileSync(path, withNote)

  addTerm(board.root, { term: 'спринт', definition: 'неделя работы', author: 'owner' })

  const after = readFileSync(path, 'utf8')
  assert.match(after, /моя заметка/)
  assert.match(after, /спринт/)
  assert.equal(listTerms(board.root).length, 1)
})

test('showTerm ищет точное совпадение', (t) => {
  const board = makeBoard()
  t.after(board.close)

  addTerm(board.root, { term: 'забег', definition: 'сессия', author: 'owner' })

  assert.equal(showTerm(board.root, 'забег')?.definition, 'сессия')
  assert.equal(showTerm(board.root, 'заб'), null)
})

test('command list без доскового файла пересоздаёт его', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const path = join(board.root, 'docs', 'board', 'board-terminology.md')
  rmSync(path, { force: true })

  const commands = listOwnerCommands(board.root)
  assert.ok(commands.some((item) => item.command === 'Ран'))
  assert.ok(existsSync(path))
})

test('занятый lock приводит к таймауту', (t) => {
  const board = makeBoard()
  t.after(board.close)

  const lock = join(board.root, '.board', 'terminology.lock')
  writeFileSync(lock, '')

  assert.throws(
    () => addTerm(board.root, { term: 'забег', definition: 'сессия', author: 'developer' }),
    /таймаут|timeout|занят/,
  )
})
