import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:https'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import type { TestContext } from 'node:test'
import { OidcBroker } from '../identity/oidc.ts'
const random = () => randomBytes(32).toString('base64url')
const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

// 临时 HTTPS 回环服务和独立的 ID Token 签名密钥。只在本测试进程信任临时证书。
export function testCertificate() {
  const tlsKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    .export({ type: 'pkcs8', format: 'pem' })
  const cert = execFileSync('sh', ['-c',
    'cat | openssl req -x509 -key /dev/stdin -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1',
  ], { input: tlsKey, encoding: 'utf8' })
  return { key: tlsKey, cert }
}

export async function provider(t: TestContext) {
  const { cert, key: tlsKey } = testCertificate()
  const original = getCACertificates()
  setDefaultCACertificates([cert])
  t.after(() => setDefaultCACertificates(original))
  const signer = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const forged = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  const jwk = { ...signer.publicKey.export({ format: 'jwk' }), kid: 'demo', use: 'sig', alg: 'RS256' }
  const codes = new Map<string, { challenge: string; nonce: string }>()
  const stats = { grants: 0, pkceFailures: 0, keys: 0 }
  const control = { metadata: {} as Record<string, unknown>, claims: {} as Record<string, unknown>,
    forge: false, omitToken: false }
  const clientId = 'test-client'
  const clientSecret = random()
  const redirectUri = 'https://portal.example.org/auth/callback'
  const server = createServer({ key: tlsKey, cert }, async (req, res) => {
    const url = new URL(req.url!, issuer)
    const json = (value: object, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    if (url.pathname === '/.well-known/openid-configuration') {
      return json({
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/keys', code_challenge_methods_supported: ['S256'],
        response_types_supported: ['code'], subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'], authorization_response_iss_parameter_supported: true,
        token_endpoint_auth_methods_supported: ['client_secret_basic'], ...control.metadata,
      })
    }
    if (url.pathname === '/keys') {
      stats.keys++
      return json({ keys: [jwk] })
    }
    if (url.pathname === '/authorize') {
      const p = url.searchParams
      if (p.get('client_id') !== clientId || p.get('redirect_uri') !== redirectUri ||
          p.get('response_type') !== 'code' || p.get('scope') !== 'openid' || !p.get('state') ||
          p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge') || !p.get('nonce')) {
        return json({ error: 'invalid_request' }, 400)
      }
      const code = random()
      codes.set(code, { challenge: p.get('code_challenge')!, nonce: p.get('nonce')! })
      const query = new URLSearchParams({ code, state: p.get('state')!, iss: issuer })
      res.writeHead(302, { location: redirectUri + '?' + query })
      return res.end()
    }
    if (url.pathname !== '/token') return json({}, 404)
    stats.grants++
    let form = ''
    for await (const chunk of req) form += chunk
    const fields = new URLSearchParams(form)
    const code = fields.get('code') ?? ''
    const issuance = codes.get(code)
    codes.delete(code)
    const basic = req.headers.authorization?.match(/^Basic (.+)$/)?.[1] ?? ''
    const credentials = Buffer.from(basic, 'base64').toString().split(':')
      .map(value => new URLSearchParams('v=' + value).get('v'))
    if (req.method !== 'POST' || credentials.length !== 2 ||
        credentials[0] !== clientId || credentials[1] !== clientSecret ||
        fields.get('redirect_uri') !== redirectUri || fields.get('grant_type') !== 'authorization_code' ||
        !issuance) return json({ error: 'invalid_grant' }, 400)
    const digest = createHash('sha256').update(fields.get('code_verifier') ?? '').digest('base64url')
    if (digest !== issuance.challenge) {
      stats.pkceFailures++
      return json({ error: 'invalid_grant' }, 400)
    }
    const now = Math.floor(Date.now() / 1000)
    const claims = { iss: issuer, sub: 'member-1', aud: clientId, nonce: issuance.nonce,
      iat: now, exp: now + 120, email: 'untrusted@example.invalid', ...control.claims }
    const input = encoded({ alg: 'RS256', kid: jwk.kid }) + '.' + encoded(claims)
    const signature = sign('sha256', Buffer.from(input), control.forge ? forged : signer.privateKey)
    return json({ access_token: random(), token_type: 'Bearer',
      id_token: control.omitToken ? undefined : input + '.' + signature.toString('base64url') })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const issuer = 'https://127.0.0.1:' + address.port
  const settings = { issuer, redirectUri, clientId, clientSecret }
  const broker = new OidcBroker(settings)
  async function authorize() {
    const { url, binding } = await broker.begin()
    assert.equal(new URL(url).origin, issuer)
    assert.ok(!url.includes(binding) && !url.includes(clientSecret) && !url.includes('code_verifier'))
    const response = await fetch(url, { redirect: 'manual' })
    assert.equal(response.status, 302)
    return { binding, callback: new URL(response.headers.get('location')!), url: new URL(url) }
  }
  return { cert, tlsKey, settings, broker, authorize, stats, control }
}
