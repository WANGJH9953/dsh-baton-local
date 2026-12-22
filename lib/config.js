// Shared settings between the plugin's host half and its tools.
// Only DSH_BATON_LOCAL_* variables are read, so the old dsh-baton-host plugin
// and this one can run side by side without steering each other.
import os from 'node:os'
import path from 'node:path'

export function setting(name, env = process.env) {
  return env[`DSH_BATON_LOCAL_${name}`]
}

export function batonHome(env = process.env, home = os.homedir()) {
  return setting('HOME', env) || path.join(home, '.dsh-baton-local')
}
