import type { Captured } from './capture.ts';

export function replay(capture: Captured) {
  const statements = capture.queries.map(({ sql, args }, index) => {
    const name = 'layout_' + (index + 1);
    if (!args.every(arg => /^[0-9a-f-]+$/.test(arg))) throw new Error('Unexpected captured parameter');
    return {
      prepare: `PREPARE ${name} AS\n${sql};`,
      execute: `EXECUTE ${name}(${args.map(arg => "'" + arg + "'").join(', ')});`,
    };
  });
  const prepare = statements.map(s => s.prepare).join('\n');
  const begin = capture.begin + ';', end = capture.rollback + ';';
  const plain = [begin, ...statements.map(s => s.execute), end];
  const explain = [begin, ...statements.map(s => 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + s.execute), end];
  // Native pgbench substitution would give repeated $n references separate parameter slots.
  const bench = ['\\if :first', prepare, '\\set first 0', '\\endif', ...plain, ''].join('\n');
  return { prepare, plain, explain, bench, bindings: ['-D', 'first=1'] };
}

export function serialScript(script: ReturnType<typeof replay>, runs: number) {
  const block = (name: string, statements: string[]) => [`\\echo ${name}`, ...statements, '\\echo END'].join('\n');
  const planned = [script.explain[0], ...script.explain.slice(1, -1).map(query => block('PLAN', [query])), script.explain.at(-1)!];
  return [script.prepare, block('WARM', script.plain), '\\timing on',
    ...Array.from({ length: runs }, () => block('PLAIN', script.plain)),
    ...Array.from({ length: runs }, () => planned.join('\n')), '\\timing off',
    block('PREPARED', ["SELECT json_agg(p ORDER BY p.name) FROM pg_prepared_statements p WHERE name LIKE 'layout_%';"]), ''].join('\n');
}
