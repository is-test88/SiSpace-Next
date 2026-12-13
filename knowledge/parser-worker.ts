import { parentPort, workerData } from 'node:worker_threads'
import { Problem } from '../platform/validation.ts'
import { parseDocument } from './import.ts'

try {
  const result = parseDocument(workerData.filename, workerData.base64)
  parentPort!.postMessage({ result })
} catch (error) {
  if (error instanceof Problem) {
    const { status, code, message } = error
    parentPort!.postMessage({ error: { status, code, message } })
  } else parentPort!.postMessage({})
}
