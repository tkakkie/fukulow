import { docker } from '../first-paint-1487/docker.ts';

export const projectLabel = 'io.fukulow.edit-delete-287';
export class CleanupUnconfirmed extends Error {}
const kinds = ['container', 'network', 'volume'] as const;

export function ownedProject(owner: string, run = docker) {
  if (!/^[a-f0-9-]{36}$/.test(owner)) throw new Error('Invalid project owner');
  const label = `${projectLabel}=${owner}`;
  const ids = (kind: typeof kinds[number]) => run([kind, 'ls', '-q',
    ...(kind === 'container' ? ['-a', '--no-trunc'] : []), '--filter', `label=${label}`]).split('\n').filter(Boolean);
  return {
    label, ids,
    foreignRunningContainers() {
      const owned = new Set(ids('container'));
      return run(['ps', '--no-trunc', '-q']).split('\n').filter(id => id && !owned.has(id));
    },
    assertEmpty() {
      if (kinds.some(kind => ids(kind).length)) throw new Error(`Project resources remain for ${label}`);
    },
    async run<T>(action: () => Promise<T>) {
      this.assertEmpty();
      try { return await action(); }
      finally {
        const errors: unknown[] = [];
        for (const kind of kinds) {
          try {
            const owned = ids(kind);
            if (owned.length) run([kind, 'rm', ...(kind === 'container' ? ['-fv'] : []), ...owned]);
          } catch (error) { errors.push(error); }
        }
        try { this.assertEmpty(); }
        catch (error) { throw new CleanupUnconfirmed(`Cleanup could not be confirmed for ${label}`, {cause: error}); }
        if (errors.length) throw new AggregateError(errors, 'Project cleanup encountered errors');
      }
    },
  };
}
