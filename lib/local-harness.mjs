// Local stand-in for dsh-baton's ./harness.mjs: instead of talking to a
// dsh-baton-host plugin over a socket, core.mjs calls the host methods of THIS
// plugin in-process. The tools register the method table with setHostHandlers().
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { batonHome, setting } from './config.js'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
export const IS_WIN = process.platform === 'win32'

export const config = {
  batonHome: batonHome(),
  dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  // Kept so callers that read them do not see undefined.
  home: batonHome(),
}

export const hostVersion = VERSION
export const hostFeatures = ['team']

let handlers = null
export function setHostHandlers(table) {
  handlers = table
}

const asError = (error) => (error instanceof Error ? error : new Error(String(error)))

export async function hostCall(method, params = {}, options = {}) {
  if (!handlers) throw new Error('dsh-baton-local: the host plugin is not ready yet')
  const fn = handlers[method]
  if (typeof fn !== 'function') throw new Error(`Unknown method: ${method}`)
  const signal = options?.signal
  const run = Promise.resolve().then(() => fn(params ?? {}))
  if (!signal) return run
  if (signal.aborted) throw asError(signal.reason ?? new Error('Aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(asError(signal.reason ?? new Error('Aborted')))
    signal.addEventListener('abort', onAbort, { once: true })
    run.then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

export const hostAvailable = async () => true
export const useHost = async () => true
export const hostSocket = () => null
export const hostVersionSeen = () => VERSION
export const socketEndpoint = (p) => p
export const versionWarning = () => null

export const isHostRun = (runId) => typeof runId === 'string' && runId.startsWith('hrun-')

export function normalizePath(p) {
  const abs = path.resolve(String(p).replace(/^~(?=$|[\\/])/, os.homedir()))
  try { return fs.realpathSync.native(abs) } catch { return abs }
}

export function dshBin() {
  throw new Error('dsh-baton-local runs inside DeepSeek Harness and does not start a headless CLI')
}
export function dshCommand() {
  throw new Error('dsh-baton-local runs inside DeepSeek Harness and does not start a headless CLI')
}
export const patchArgs = () => []
export function stopProcess(pid) {
  try { process.kill(pid) } catch { /* already gone */ }
}
export function senderOf() {
  return 'dsh'
}

export { batonHome, setting }
