import { runGit } from './git.ts'

/** Файлы, которые изменил коммит (для merge-коммита — относительно первого родителя). */
export function changedFiles(root: string, commit: string): string[] {
  return runGit(root, ['diff', '--name-only', `${commit}^1`, commit])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** Файл лежит в папке продукта: ровно path или path/... по сегментам. */
export function pathContains(path: string, file: string): boolean {
  return file === path || file.startsWith(`${path}/`)
}

/** Затрагивает ли коммит папку продукта по фактическим изменениям. */
export function cardTouchesPath(root: string, commit: string, path: string): boolean {
  return changedFiles(root, commit).some((file) => pathContains(path, file))
}
