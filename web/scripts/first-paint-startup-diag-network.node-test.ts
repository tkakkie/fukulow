import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { CDPSession } from '@playwright/test'
import { observeDiagnosticNetwork } from './first-paint-startup-diag-network.ts'
import { joinOccurrences } from './first-paint-startup-diag-join.ts'

test('CDP extra-info is allowlisted in either event order and payloads never leave the collector', () => {
  const origin = 'https://localhost:4242'
  const cdp = new EventEmitter()
  const trace = observeDiagnosticNetwork(cdp as unknown as CDPSession, origin)
  cdp.emit('Network.requestWillBeSentExtraInfo', { requestId: 'one', headers: {
    Cookie: 'secret-cookie', Authorization: 'secret-auth', 'Proxy-Authorization': 'secret-proxy',
    Referer: origin + '/?password=secret-query', 'Accept-Encoding': 'gzip, br', Accept: '*/*',
  } })
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'one', timestamp: 1, wallTime: 4, request: {
      url: origin + '/api/v1/me?token=secret-query', method: 'GET', headers: {}, postData: 'secret-body',
    },
  })
  cdp.emit('Network.responseReceived', { requestId: 'one', timestamp: 2, hasExtraInfo: true, response: {
    status: 200, protocol: 'h2', connectionId: 78, connectionReused: false, headers: { 'Content-Type': 'application/json' },
  } })
  cdp.emit('Network.responseReceivedExtraInfo', { requestId: 'one', headers: {
    'Set-Cookie': 'secret-set-cookie', 'Content-Encoding': 'br',
  } })
  cdp.emit('Network.loadingFinished', { requestId: 'one', timestamp: 3, encodedDataLength: 314 })
  cdp.emit('Network.webSocketCreated', { requestId: 'ws', url: origin + '/?token=secret-ws' })
  cdp.emit('Network.webSocketFrameReceived', { requestId: 'ws', timestamp: 4, response: { opcode: 1, payloadData: 'secret-frame' } })
  const [read] = trace.reads
  assert.equal(read.path, '/api/v1/me')
  assert.equal(read.connection, 1)
  assert.deepEqual(read.requestHeaders, { referer: '<origin>/', 'accept-encoding': 'gzip, br', accept: '*/*' })
  assert.deepEqual(read.responseHeaders, { 'content-type': 'application/json', 'content-encoding': 'br' })
  const artifact = JSON.stringify({ reads: trace.reads, sockets: trace.sockets })
  assert.doesNotMatch(artifact, /secret|cookie|auth|postData|payloadData/)
  assert.equal(read.bytes, 314)
})

test('repeated identical paths join by occurrence or report ambiguity', () => {
  const request = (start: number, end: number | null, path = '/api/v1/me') => ({ start, end, path, method: 'GET' })
  const browser = [request(1, 2), request(3, 4), request(5, 6, '/api/v1/orgs/example/me')]
  const proxy = [request(20, 30), request(50, 60)]
  assert.deepEqual(joinOccurrences(browser, proxy).map(join => join.coverage), ['measured', 'measured', 'unavailable'])
  assert.deepEqual(joinOccurrences(browser, [request(20, 70), proxy[1]]).map(join => join.coverage), ['ambiguous', 'unavailable'])
  assert.equal(joinOccurrences(browser, [proxy[1]])[0].coverage, 'ambiguous')
})
