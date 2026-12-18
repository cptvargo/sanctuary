import { describe, it, expect, afterEach } from 'vitest'
import http from 'http'
import gistApi from '../../electron/gistApi.js'

// Regression test: a multi-byte character (curly apostrophe, accent) split across two network chunks
// used to turn into garbage. The server below deliberately splits the bytes in the middle of one.
let server
afterEach(() => new Promise((r) => (server ? server.close(r) : r())))

function serve(bodyObj) {
  const body = Buffer.from(JSON.stringify(bodyObj), 'utf8')
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      // split inside the first 3-byte sequence (0xE2 ...), forcing two separate 'data' events
      const first = body.indexOf(0xe2)
      const cut = first > 0 ? first + 1 : Math.floor(body.length / 2)
      res.write(body.subarray(0, cut))
      setTimeout(() => res.end(body.subarray(cut)), 30)
    })
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

describe('reading a cloud response', () => {
  it('keeps a curly apostrophe intact even when its bytes are split across chunks', async () => {
    const port = await serve({ text: 'I’m clean, there’s joy in the house of the Lord', accent: 'café é ñ' })
    const res = await gistApi._request({ host: '127.0.0.1', port, path: '/x', token: 't', transport: http })
    expect(res.body.text).toBe('I’m clean, there’s joy in the house of the Lord')
    expect(res.body.accent).toBe('café é ñ')
    expect(JSON.stringify(res.body)).not.toContain('�')
  })

  it('handles a large body with thousands of multi-byte characters', async () => {
    const text = 'it’s the goodness of God — café. '.repeat(4000)
    const port = await serve({ text })
    const res = await gistApi._request({ host: '127.0.0.1', port, path: '/x', token: 't', transport: http })
    expect(res.body.text).toBe(text)
  })
})
