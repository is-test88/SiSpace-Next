// Only imported by tests. Resolve reserved synthetic URLs to the local SSE
// fixture without changing application settings or requiring a public API.
const send = globalThis.fetch
globalThis.fetch = (input, options) => {
  if (input instanceof URL && input.protocol === 'https:' && input.port) {
    const loopback = '//127.0.0.1:' + input.port + input.pathname
    if (input.hostname === 'synthetic-http.example.test') return send('http:' + loopback, options)
    if (input.hostname === 'synthetic-tls.example.test') return send('https:' + loopback, options)
  }
  return send(input, options)
}
