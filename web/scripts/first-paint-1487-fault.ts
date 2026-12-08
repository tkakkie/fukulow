import type { ProxyRequest, StartupInjection } from './first-paint-startup-fault.ts'

export const conditions1487 = ['natural', 'list-first', 'list-delayed', 'superseded'] as const
export type Condition1487 = typeof conditions1487[number]

export function fault1487(condition: Condition1487, navigation: {
  injections: StartupInjection[]; proxyRequests: ProxyRequest[]
}, target: 'list' | 'timeline' | 'replacement' | null): Pick<StartupInjection, 'fault' | 'bodyOnly'> | undefined {
  const [first, replacement] = navigation.injections
  if (!first) {
    if (condition === 'list-first' && target === 'timeline') return { fault: { kind: 'delay', ms: 300 }, bodyOnly: true }
    if (condition === 'list-delayed' && target === 'list') return { fault: { kind: 'delay', ms: 300 } }
    if (condition === 'superseded' && target === 'list') return { fault: { kind: 'hang' } }
  } else if (condition === 'superseded' && !replacement && navigation.proxyRequests[first.requestIndex].outcome === 'client-abort' &&
      target === 'replacement') {
    return { fault: { kind: 'delay', ms: 350 } }
  }
}
