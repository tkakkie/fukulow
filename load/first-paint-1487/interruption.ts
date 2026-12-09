import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createStack, remainingResources, removeOwnedProject } from './stack.ts'

export async function checkInterruptedCleanup(image: string, output: string, projects: Set<string>, signal: AbortSignal, label?: string) {
  const project = `fp1487-${randomUUID()}-parent`
  const directory = join(output, 'interruption-check')
  mkdirSync(directory)
  if (remainingResources(project).length) throw new Error('Interruption check project already exists')
  projects.add(project)
  const child = fork(new URL(import.meta.url), [project, image, directory, ...(label ? [label] : [])])
  const done = once(child, 'exit')
  let signalled = false
  const stop = () => {
    if (signalled) return
    signalled = true
    child.kill('SIGTERM')
  }
  signal.addEventListener('abort', stop, { once: true })
  child.on('message', message => { if (message === 'stack-started') stop() })
  try {
    if (signal.aborted) stop()
    const [code, interrupted] = await done
    if (remainingResources(project).length) throw new Error('Interrupted stack left Compose resources')
    projects.delete(project)
    signal.throwIfAborted()
    if (code !== 42 || interrupted) throw new Error('Interrupted cleanup check failed')
    return project
  } finally {
    signal.removeEventListener('abort', stop)
    if (projects.has(project)) {
      removeOwnedProject(project)
      projects.delete(project)
    }
  }
}

if (import.meta.main) {
  const [project, image, output, label] = process.argv.slice(2)
  if (!process.send || !project || !image || !output) throw new Error('Expected a rehearsal interruption check child')
  process.channel?.ref()
  const signal = once(process, 'SIGTERM')
  const stack = createStack(project, image, output, label)
  try {
    stack.start()
    process.send('stack-started')
    await signal
  } finally {
    stack.stop()
  }
  process.exitCode = 42
  process.disconnect?.()
}
