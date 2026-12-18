// GitHub Gist transport for the worship setlist and song library.
// Plain Node (no Electron) so it can be tested directly. Never logs or returns the token.
// Only the two Declare files are ever written; any other file in the Gist is left alone, and
// nothing is ever deleted.
const https = require('https')

const SETLIST_FILE = 'declare-setlist.json'
const LIBRARY_FILE = 'declare-library.json'
const DESCRIPTION = 'Declare worship setlist'

class GistError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.code = code
    Object.assign(this, extra)
  }
}

const NETWORK_CODES = new Set(['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH', 'ETIMEDOUT', 'EHOSTUNREACH', 'ECONNABORTED'])

function requestOnce({ method = 'GET', host = 'api.github.com', path, token, body, etag, timeoutMs = 15000, transport = https, port }) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null
    const headers = {
      'User-Agent': 'Declare-App',
      Authorization: `token ${token}`,
      Accept: 'application/vnd.github.v3+json',
      ...(etag ? { 'If-None-Match': etag } : {}),
      ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
    }
    const req = transport.request({ hostname: host, ...(port ? { port } : {}), path, method, headers }, (res) => {
      // Decode as UTF-8 properly. Appending raw chunks would garble any multi-byte character
      // (a curly apostrophe, an accent) that happens to straddle two network chunks.
      res.setEncoding('utf8')
      let raw = ''
      res.on('data', (c) => (raw += c))
      res.on('end', () => {
        let parsed = raw
        try { parsed = raw ? JSON.parse(raw) : null } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw })
      })
      res.on('error', (e) => reject(toNetworkError(e)))
    })
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' })))
    req.on('error', (e) => reject(toNetworkError(e)))
    if (data) req.write(data)
    req.end()
  })
}

// Reads are retried once after a short pause, since a connection occasionally drops mid-request.
// Writes are never repeated automatically.
async function request(opts) {
  try {
    return await requestOnce(opts)
  } catch (e) {
    if ((opts.method || 'GET') !== 'GET' || !(e instanceof GistError) || e.code !== 'offline') throw e
    await new Promise((r) => setTimeout(r, 1000))
    return requestOnce(opts)
  }
}

function toNetworkError(e) {
  if (e instanceof GistError) return e
  if (NETWORK_CODES.has(e.code)) return new GistError('offline', 'No internet connection')
  return new GistError('offline', e.message || 'Network error')
}

// Turn an unexpected HTTP status into a GistError with a plain-language message.
function httpError(res, what) {
  const { status } = res
  if (status === 401) return new GistError('token', 'GitHub rejected the token. It may have expired or been revoked.')
  if (status === 403 || status === 429) {
    const limited = res.headers['x-ratelimit-remaining'] === '0'
    return new GistError(limited ? 'rate' : 'forbidden', limited ? 'GitHub rate limit reached. It will retry shortly.' : 'The token does not have permission to use Gists.')
  }
  if (status === 404) return new GistError('notfound', `${what} was not found on GitHub.`)
  if (status === 422) return new GistError('rejected', 'GitHub refused the update.')
  return new GistError('server', `GitHub returned an error (${status}).`)
}

// Find the user's setlist Gist, so a second computer only needs the token. Returns an id or null.
// Only a Gist that already holds the setlist file counts; the old whole-service Gist is never used or touched.
async function findGist(token) {
  for (let page = 1; page <= 3; page++) {
    const res = await request({ path: `/gists?per_page=100&page=${page}`, token })
    if (res.status !== 200) throw httpError(res, 'Your Gist list')
    if (!Array.isArray(res.body) || res.body.length === 0) break
    for (const g of res.body) {
      if (g.files && g.files[SETLIST_FILE]) return g.id
    }
    if (res.body.length < 100) break
  }
  return null
}

function validSetlist(x) {
  return Boolean(x) && x.format === 1 && Number.isInteger(x.rev) && Array.isArray(x.songs)
}
function validLibrary(x) {
  return Boolean(x) && x.format === 1 && Array.isArray(x.songs)
}

async function readFile(file, token, what, validate) {
  if (!file) return null
  let text = file.content
  if (file.truncated) {
    // GitHub only inlines the first 1 MB. Fetch the full file instead of reading a cut-off copy.
    const u = new URL(file.raw_url)
    const raw = await request({ host: u.hostname, path: u.pathname, token })
    if (raw.status !== 200) throw httpError(raw, what)
    text = raw.raw
  }
  let parsed
  try { parsed = JSON.parse(text) } catch (_) { throw new GistError('corrupt', `The cloud ${what} could not be read.`) }
  if (!validate(parsed)) throw new GistError('corrupt', `The cloud ${what} is in an unknown format.`)
  return parsed
}

// Fetch the cloud state. Returns { status: 'notModified' }
// or { status: 'ok', etag, setlist, library } (either may be null if not saved yet).
async function fetchState({ token, gistId, etag }) {
  const res = await request({ path: `/gists/${gistId}`, token, etag })
  if (res.status === 304) return { status: 'notModified' }
  if (res.status !== 200) throw httpError(res, 'The setlist Gist')
  const files = res.body.files || {}
  const setlist = await readFile(files[SETLIST_FILE], token, 'setlist', validSetlist)
  const library = await readFile(files[LIBRARY_FILE], token, 'song library', validLibrary)
  return { status: 'ok', etag: res.headers.etag || null, setlist, library }
}

// Save the given file(s): { setlist?, library? }. If expectRev is given and the cloud setlist has
// moved on, nothing is written and { stale: true, setlist } comes back so the caller can decide again.
// gistId may be null, which creates a new private Gist.
async function pushState({ token, gistId, setlist, library, expectRev, force = false }) {
  const files = {}
  if (setlist) files[SETLIST_FILE] = { content: JSON.stringify(setlist) }
  if (library) files[LIBRARY_FILE] = { content: JSON.stringify(library) }
  if (Object.keys(files).length === 0) throw new GistError('rejected', 'Nothing to save.')
  if (!gistId) {
    const res = await request({ method: 'POST', path: '/gists', token, body: { description: DESCRIPTION, public: false, files } })
    if (res.status !== 201) throw httpError(res, 'The setlist Gist')
    return { gistId: res.body.id, created: true }
  }
  if (!force && setlist && typeof expectRev === 'number') {
    const current = await fetchState({ token, gistId })
    if (current.setlist && current.setlist.rev !== expectRev) return { stale: true, setlist: current.setlist }
  }
  const res = await request({ method: 'PATCH', path: `/gists/${gistId}`, token, body: { files } })
  if (res.status !== 200) throw httpError(res, 'The setlist Gist')
  return { gistId, created: false }
}

// Check the token works and what it can do.
async function checkToken(token) {
  const res = await request({ path: '/user', token })
  if (res.status !== 200) throw httpError(res, 'Your GitHub account')
  return { login: res.body.login, scopes: res.headers['x-oauth-scopes'] || '' }
}

// Used only by tests to remove their own throwaway Gist.
async function deleteGist({ token, gistId }) {
  const res = await request({ method: 'DELETE', path: `/gists/${gistId}`, token })
  if (res.status !== 204) throw httpError(res, 'The Gist')
}

module.exports = { _request: request, SETLIST_FILE, LIBRARY_FILE, GistError, findGist, fetchState, pushState, checkToken, deleteGist }
