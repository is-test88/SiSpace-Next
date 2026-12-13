import * as oidc from 'openid-client'

export type OidcConfig = Readonly<{
  issuer: string
  clientId: string
  clientSecret: string
  redirectUri: string
}>

const lifetime = 300_000
const allowedParams = new Set(['code', 'state', 'iss', 'session_state', 'client_id'])
type Attempt = { state: string; nonce: string; verifier: string; expires: number }

function reject(): never {
  // 不向调用方透传 IdP 回包、授权码、凭据或第三方异常。
  throw new Error('企业登录未完成，请重新登录。')
}

function endpoint(raw: unknown): URL {
  if (typeof raw !== 'string' || !URL.canParse(raw)) reject()
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(raw) ||
      (url.href !== raw && url.origin !== raw)) reject()
  return url
}

function callback(raw: string, config: OidcConfig, state: string): URL {
  if (typeof raw !== 'string' || raw.length > 8192 || !raw.startsWith(config.redirectUri + '?') ||
      /[#\r\n\t]/.test(raw)) reject()
  const url = new URL(raw)
  const params = url.searchParams
  for (const [key, value] of params) {
    if (!allowedParams.has(key) || params.getAll(key).length !== 1 ||
        !value.trim() || /[\x00-\x1f\x7f]/.test(value)) reject()
  }
  if (!params.has('code') || params.get('state') !== state ||
      (params.has('iss') && params.get('iss') !== config.issuer) ||
      (params.has('client_id') && params.get('client_id') !== config.clientId)) reject()
  return url
}

async function discover(settings: OidcConfig) {
  const { issuer, clientId, clientSecret } = settings
  const config = await oidc.discovery(new URL(issuer), clientId,
    { id_token_signed_response_alg: 'RS256' }, oidc.ClientSecretBasic(clientSecret),
    { timeout: 10, execute: [oidc.enableNonRepudiationChecks] })
  const metadata = config.serverMetadata()
  if (metadata.issuer !== issuer || !metadata.supportsPKCE('S256') ||
      !metadata.response_types_supported?.includes('code') ||
      !metadata.id_token_signing_alg_values_supported?.includes('RS256') ||
      (metadata.token_endpoint_auth_methods_supported &&
       !metadata.token_endpoint_auth_methods_supported.includes('client_secret_basic'))) reject()
  endpoint(metadata.authorization_endpoint)
  endpoint(metadata.token_endpoint)
  endpoint(metadata.jwks_uri)
  return config
}

/** 仅处理一个受信签发方的协议交换。目录授权和本地会话均由调用方处理。 */
export class OidcBroker {
  #settings: OidcConfig
  #configuration?: Promise<oidc.Configuration>
  #attempts = new Map<string, Attempt>()

  constructor(config: OidcConfig) {
    const issuer = endpoint(config.issuer)
    const redirect = endpoint(config.redirectUri)
    if (issuer.pathname.includes('/.well-known/') || redirect.pathname !== '/auth/callback' ||
        typeof config.clientId !== 'string' || !config.clientId.trim() ||
        typeof config.clientSecret !== 'string' || !config.clientSecret.trim()) reject()
    this.#settings = Object.freeze({ ...config })
  }

  async begin(): Promise<{ url: string; binding: string }> {
    try {
      this.#configuration ??= discover(this.#settings).catch(() => {
        this.#configuration = undefined
        reject()
      })
      const config = await this.#configuration
      const verifier = oidc.randomPKCECodeVerifier()
      const challenge = await oidc.calculatePKCECodeChallenge(verifier)
      const state = oidc.randomState()
      const nonce = oidc.randomNonce()
      const url = oidc.buildAuthorizationUrl(config, {
        response_type: 'code', scope: 'openid', redirect_uri: this.#settings.redirectUri,
        code_challenge_method: 'S256', code_challenge: challenge, state, nonce,
      })

      const now = Date.now()
      for (const [key, entry] of this.#attempts) {
        if (entry.expires <= now) this.#attempts.delete(key)
      }
      if (this.#attempts.size >= 2048) reject()
      // 绑定值由 httpOnly Cookie 保存，与重定向 URL 中的 state 相互独立。
      const binding = oidc.randomState()
      this.#attempts.set(binding, { state, nonce, verifier, expires: now + lifetime })
      return { url: url.href, binding }
    } catch { return reject() }
  }

  async finish(callbackUrl: string, binding: string): Promise<{ issuer: string; subject: string }> {
    const attempt = this.#attempts.get(binding)
    // 第一次回调立即消费。并发、失败或超时的回调均不得重复兑换。
    this.#attempts.delete(binding)
    if (!attempt || attempt.expires <= Date.now() || !this.#configuration) reject()
    try {
      const current = callback(callbackUrl, this.#settings, attempt.state)
      const tokens = await oidc.authorizationCodeGrant(await this.#configuration, current, {
        expectedState: attempt.state, expectedNonce: attempt.nonce,
        pkceCodeVerifier: attempt.verifier, idTokenExpected: true,
      })
      const claims = tokens.claims()
      const { issuer, clientId } = this.#settings
      const now = Date.now()
      if (!claims || attempt.expires <= now || claims.iss !== issuer || claims.nonce !== attempt.nonce ||
          !Number.isFinite(claims.exp) || claims.exp <= now / 1000 ||
          !Number.isFinite(claims.iat) || claims.iat > now / 1000 + 30 ||
          claims.iat < (attempt.expires - lifetime) / 1000 - 30 ||
          (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now / 1000)) ||
          (claims.azp !== undefined && claims.azp !== clientId) ||
          typeof claims.sub !== 'string' || !/^[\x20-\x7e]{1,255}$/.test(claims.sub) || !claims.sub.trim()) reject()
      const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
      if (audience.length !== 1 || audience[0] !== clientId) reject()
      return { issuer, subject: claims.sub }
    } catch { return reject() }
  }
}
