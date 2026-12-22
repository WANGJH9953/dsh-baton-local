#!/usr/bin/env node
// Merge a newer dsh-baton release into this fork with a 3-way merge.
//
//   node scripts/sync-upstream.mjs --ref v0.7.2
//   node scripts/sync-upstream.mjs --ref main --dry-run
//   node scripts/sync-upstream.mjs --upstream-dir /path/to/dsh-baton --ref v0.7.2
//
// The baseline of the last merged upstream version is kept under upstream/base/.
// For every upstream-derived file, `git merge-file` combines:
//   base (the upstream version we last merged) -> upstream (the new one)
// into our current lib file. Changes upstream makes inside blocks we removed
// (the socket, MCP registration, etc.) are therefore ignored.
//
// A clean merge updates lib/, upstream/base/ and upstream/meta.json. On a
// conflict nothing is overwritten; the marked result is written next to the
// file as <file>.conflict and the command exits 1.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const META_FILE = path.join(ROOT, 'upstream', 'meta.json')
const REPO = 'JialaoLiu/dsh-baton'
const API = `https://api.github.com/repos/${REPO}`

const args = process.argv.slice(2)
function option(name, fallback = undefined) {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  const value = args[i + 1]
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`)
  return value
}
const ref = option('--ref', 'main')
const upstreamDir = option('--upstream-dir')
const dryRun = args.includes('--dry-run')

function run(cmd, cmdArgs, options = {}) {
  const result = spawnSync(cmd, cmdArgs, { encoding: 'utf8', ...options })
  if (result.error) throw result.error
  return result
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'dsh-baton-local-sync' } })
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${await res.text()}`)
  return res.json()
}

async function readUpstream(file, refName = ref) {
  if (upstreamDir) {
    return fs.readFileSync(path.join(upstreamDir, file))
  }
  const data = await fetchJson(`${API}/contents/${file}?ref=${encodeURIComponent(refName)}`)
  if (data.encoding !== 'base64' || typeof data.content !== 'string') {
    throw new Error(`unexpected GitHub response for ${file} (is it a file?)`)
  }
  return Buffer.from(data.content.replace(/\n/g, ''), 'base64')
}

function checkSyntax() {
  const files = fs.readdirSync(path.join(ROOT, 'lib')).filter((n) => /\.(?:m?js)$/.test(n))
  for (const name of files) {
    const r = run(process.execPath, ['--check', path.join(ROOT, 'lib', name)])
    if (r.status !== 0) return { ok: false, output: r.stderr || r.stdout }
  }
  return { ok: true, output: '' }
}

async function main() {
  if (!fs.existsSync(META_FILE)) throw new Error(`Missing ${META_FILE}`)
  const meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8'))
  const newMeta = { ...meta, ref, synced_at: new Date().toISOString().slice(0, 10) }

  // Read the new upstream version and commit (when available), so the baseline
  // records exactly what was merged.
  try {
    const pkg = JSON.parse((await readUpstream('host/package.json')).toString('utf8'))
    if (pkg.version) newMeta.version = pkg.version
  } catch (error) {
    console.warn(`warning: could not read host/package.json from ${ref}: ${error.message}`)
  }
  if (!upstreamDir) {
    try {
      const commit = await fetchJson(`${API}/commits/${encodeURIComponent(ref)}`)
      if (commit.sha) newMeta.commit = commit.sha
    } catch { /* optional metadata */ }
  } else {
    const r = run('git', ['-C', upstreamDir, 'rev-parse', 'HEAD'])
    if (r.status === 0) newMeta.commit = r.stdout.trim()
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-baton-sync-'))
  const results = []
  try {
    for (const item of meta.files) {
      const current = path.join(ROOT, item.local)
      const base = path.join(ROOT, item.base)
      if (!fs.existsSync(current) || !fs.existsSync(base)) {
        throw new Error(`missing local or baseline file for ${item.upstream}: ${item.local} / ${item.base}`)
      }
      const incoming = await readUpstream(item.upstream)
      const upstreamFile = path.join(tmp, `upstream-${path.basename(item.local)}`)
      fs.writeFileSync(upstreamFile, incoming)
      const merge = run('git', [
        'merge-file', '-p', '--diff3',
        '-L', `current (${newMeta.version})`, '-L', `base (${meta.version})`, '-L', `upstream (${ref})`,
        current, base, upstreamFile,
      ])
      if (merge.status === 0) {
        results.push({ item, clean: true, conflicts: 0 })
        if (!dryRun) fs.writeFileSync(current, merge.stdout)
      } else if (merge.status > 0) {
        results.push({ item, clean: false, conflicts: merge.status })
        if (!dryRun) fs.writeFileSync(`${current}.conflict`, merge.stdout)
      } else {
        throw new Error(`git merge-file failed for ${item.local}: ${merge.stderr || merge.stdout}`)
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  let failed = false
  for (const { item, clean, conflicts } of results) {
    if (clean) console.log(`ok        ${item.upstream} -> ${item.local}`)
    else {
      failed = true
      console.log(`CONFLICT  ${item.upstream} -> ${item.local}${dryRun ? '' : ` (see ${item.local}.conflict)`}: ${conflicts} conflicted region(s)`)
    }
  }

  if (failed) {
    console.log('')
    console.log('Nothing was overwritten. Resolve the marked regions by hand, copy the result over the')
    console.log('local file, then update upstream/base/ and upstream/meta.json (or re-run after fixing) and')
    console.log('run `node --check` on lib/. The usual manual step: core.mjs must import ./local-harness.mjs,')
    console.log('and any new upstream helper files imported by index.js/client.js may need copying into lib/.')
    process.exitCode = 1
    return
  }

  if (dryRun) {
    console.log(`\nDry run: ${meta.files.length} file(s) would merge cleanly from ${ref} (version ${newMeta.version}).`)
    return
  }

  for (const { item } of results) {
    fs.mkdirSync(path.dirname(path.join(ROOT, item.base)), { recursive: true })
    fs.writeFileSync(path.join(ROOT, item.base), await readUpstream(item.upstream))
  }
  fs.writeFileSync(META_FILE, JSON.stringify(newMeta, null, 2) + '\n')
  const syntax = checkSyntax()
  if (!syntax.ok) {
    console.error('\nMerged, but syntax check failed:\n' + syntax.output)
    process.exitCode = 1
    return
  }
  console.log(`\nMerged ${ref} (version ${newMeta.version}) cleanly. Baseline updated to this version.`)
  console.log('Next: review `git diff`, reload the plugin (Plugins toggle or plugin_manager set_plugin),')
  console.log('and run a smoke test: dsh_list_models, dsh_send to a throwaway conversation, dsh_wait.')
}

main().catch((error) => {
  console.error(error?.stack ?? String(error))
  process.exitCode = 1
})
