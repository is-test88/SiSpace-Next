// Entrypoint for one built-in worker. JSON-RPC uses stdio 0 and 1.
// The private response and request pipes use descriptors 3 and 4.
import { Socket } from 'node:net'
import { Readable } from 'node:stream'
import { serveText } from '../runtime/official/serve.mjs'

const response = new Socket({ fd: 3, readable: true, writable: false })
const request = new Socket({ fd: 4, readable: false, writable: true })
request.on('error', () => process.exit(1))
// The SDK cancels its Web stream after message_stop, which can race pipe EOF.
// The parent still requires a valid completed turn and clean RPC shutdown.
response.on('error', error => { if (error.name !== 'AbortError') process.exit(1) })

/** @type {typeof fetch} */
const viaParent = async (_url, init) => {
  if (typeof init?.body !== 'string') throw Error('Expected an approved request')
  request.end(init.body)
  return new Response(/** @type {ReadableStream<Uint8Array>} */ (Readable.toWeb(response)), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
}

// A syntactic adapter origin only. No TCP socket is opened by viaParent.
await serveText(process.argv[2], viaParent)
