import { vi } from 'vitest'
import { createViewportController } from './viewport-controller'

class ViewportTestElement extends EventTarget {
  scrollTop = 200
  scrollHeight = 1000
  clientHeight = 200
  offsetWidth = 319
  clientWidth = 300
  clientLeft = 2
  clientTop = 2
  offsetTop = 0
  isConnected = true
  isContentEditable = false
  inert = false
  overflowY = 'visible'
  borderWidth = '2px'
  children: ViewportTestElement[] = []
  dataset: Record<string, string> = {}

  constructor(readonly ownerDocument: ViewportTestDocument) { super() }
  readonly scrollTo = vi.fn(({ top }: { top: number }) => {
    this.scrollTop = Math.max(0, Math.min(top, this.scrollHeight - this.clientHeight))
  })
  readonly focus = vi.fn(() => { this.ownerDocument.activeElement = this })
  closest(selector: string) { return this.inert && selector === '[inert]' ? this : null }
  contains(node: ViewportTestElement) { return node === this || this.children.includes(node) }
  getBoundingClientRect() {
    return { left: 10, top: 20, right: 10 + this.offsetWidth, bottom: 20 + this.clientHeight + 4 }
  }
  querySelector() { return null }
  querySelectorAll() { return [] }
}

class ViewportTestDocument {
  readonly defaultView = new EventTarget()
  readonly body = new ViewportTestElement(this)
  readonly documentElement = new ViewportTestElement(this)
  activeElement = this.body
}

export function viewportFixture(cancel: (id: number) => void = clearTimeout) {
  const doc = new ViewportTestDocument()
  const root = new ViewportTestElement(doc)
  const element = root as unknown as HTMLElement
  vi.stubGlobal('HTMLElement', ViewportTestElement)
  vi.stubGlobal('getComputedStyle', (node: ViewportTestElement) => ({
    borderLeftWidth: node.borderWidth,
    borderRightWidth: node.borderWidth,
    borderTopWidth: node.borderWidth,
    overflowY: node.overflowY,
  }))
  vi.stubGlobal('CSS', { escape: (value: string) => value })
  const onGeometry = vi.fn()
  const requestFrame = vi.fn((callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 16) as unknown as number)
  const cancelFrame = vi.fn(cancel)
  const controller = createViewportController({ requestFrame, cancelFrame, onGeometry })
  const visit = Symbol('search')
  controller.setVisit(visit, 'target')
  const detach = controller.attach(element)
  function emit(type: string, { defaultPrevented = false, ...props }: Record<string, unknown> = {}, path: EventTarget[] = [root]) {
    const event = new Event(type, { cancelable: true })
    Object.assign(event, props)
    if (defaultPrevented) event.preventDefault()
    Object.defineProperty(event, 'target', { value: path[0] })
    event.composedPath = () => path
    if (type === 'pointerdown') doc.defaultView.dispatchEvent(event)
    root.dispatchEvent(event)
  }
  function wheel(deltaY = -0.5) { emit('wheel', { deltaX: 0, deltaY }) }
  function pointer(clientX: number, clientY = 60) { emit('pointerdown', { clientX, clientY, isPrimary: true, button: 0 }) }
  function addChild() {
    const node = new ViewportTestElement(doc)
    root.children.push(node)
    return node
  }
  return { controller, visit, doc, root, element, detach, onGeometry, requestFrame, cancelFrame, emit, wheel, pointer, addChild }
}
