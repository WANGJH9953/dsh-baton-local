// Native DeepSeek Harness tools for dsh-baton-local.
//
// These replace dsh-baton's external MCP server: a model in any Harness
// conversation calls dsh_send / dsh_wait directly, the host methods of this
// same plugin run in-process, and the target conversation opens as an ordinary
// Harness conversation in the sidebar.
import path from 'node:path'
import * as core from './core.mjs'
import { setHostHandlers, setting } from './local-harness.mjs'

const str = (description) => ({ type: 'string', description })
const int = (description, d) => ({ type: 'integer', description, default: d })

// How long one dsh_wait call waits in total. No tool timeout is declared, so
// this is the only bound; after it the model calls dsh_wait again.
const WAIT_TOTAL_S = () => Math.max(30, Math.floor(Number(setting('WAIT_S'))) || 3600)
const WAIT_CHUNK_S = 10
const MULTI_CHUNK_S = 5
const TOGETHER_MS = 200
const FOLLOW_MAX_S = 900
const FOLLOW_CHUNK_S = 30

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const isAbort = (signal) => !!signal?.aborted
const abortError = (signal) => (signal?.reason instanceof Error ? signal.reason : new Error('Aborted'))

const NO_POLL = 'While waiting, do not check how the run is going: no dsh_status, dsh_session_activity or dsh_read_session, and no looking for its output or logs. Work the user asked you to do meanwhile is different and allowed: reading, reviewing or analysing the project, the target folder included, while dsh_wait runs, without editing files the run may change. If the user adds to or changes the request while you wait, send it at once with dsh_send mode steer and the same session_id (it joins the running turn), then dsh_wait the new run_id instead of the old one: both end together with one result.'
const PARALLEL_HINT = 'If you are sending several parts in parallel, send them all first, then wait for them together: one dsh_wait with run_ids set to all their run_ids, never one run after another.'
const GOAL_WAIT_HINT = (how) => `In a session with a Harness goal (a message starting with /goal sets one) the wait goes on until the goal stops; add ${how} only when the user asked for progress reports.`
const QUEUE_HINT = 'While this message waits in the session\'s queue behind a running turn, you can change it: dsh_call {name: "dsh_update_queued", arguments: {run_id, action: "edit" (with message) | "remove" | "steer"}}.'
const ARCHIVED = 'Sessions not in dsh_list_sessions are archived or gone: do not look for them on disk.'

// Long event texts are cut in results: the client rarely needs them whole (dsh_read_session has them).
const clip = (st) => (Array.isArray(st?.recent_events)
  ? { ...st, recent_events: st.recent_events.map((e) => Object.fromEntries(Object.entries(e).map(([k, v]) => [k, typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…` : v]))) }
  : st)

function within(folder, conversation) {
  const rel = path.relative(conversation, folder)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// --- waiting ----------------------------------------------------------------

async function waitInChunks(run_id, signal) {
  const total = WAIT_TOTAL_S()
  const started = Date.now()
  const deadline = started + total * 1000
  for (;;) {
    if (isAbort(signal)) return { run_id, cancelled: true }
    const left = Math.ceil((deadline - Date.now()) / 1000)
    const t0 = Date.now()
    const st = await core.api.wait({ run_id, timeout_s: Math.max(1, Math.min(WAIT_CHUNK_S, left)) })
    if (st.needs_input || !st.timed_out) return core.waitResult(st)
    // Never spin: a chunk that came back early still takes a moment before the next one.
    if (Date.now() - t0 < 500) await sleep(500)
    if (Date.now() >= deadline) {
      if (st.harness_down) return { run_id, state: st.state, timed_out: true, harness_down: true, hint: core.HARNESS_DOWN_HINT }
      return {
        run_id, state: st.state, timed_out: true,
        ...(st.waiting_on ? { waiting_on: st.waiting_on } : {}),
        hint: st.state === 'waiting'
          ? 'The run is still waiting for a person (see dsh_status for its question). Ask the user and submit their answer with dsh_answer; then call dsh_wait again.'
          : `Still ${st.state}. Call dsh_wait again with the same run_id, with no progress check or progress note in between (work the user asked you to do meanwhile is fine).`,
      }
    }
  }
}

const isDone = (st) => !!st.needs_input || !st.timed_out
// A chunk's wait for another run can answer after the multi-run wait has returned. The host
// reports a question only once, so such an answer is kept here and given to the next wait.
const late = new Map()
const takeLate = (run_id) => { const st = late.get(run_id); late.delete(run_id); return st }

async function waitAnyInChunks(run_ids, signal) {
  const total = WAIT_TOTAL_S()
  const started = Date.now()
  const deadline = started + total * 1000
  for (;;) {
    if (isAbort(signal)) return { run_ids, cancelled: true }
    const left = Math.ceil((deadline - Date.now()) / 1000)
    const t0 = Date.now()
    const timeout_s = Math.max(1, Math.min(MULTI_CHUNK_S, left))
    const answers = new Map()
    const asks = run_ids.map((run_id) => (late.has(run_id)
      ? Promise.resolve(takeLate(run_id))
      : core.api.wait({ run_id, timeout_s }).then((st) => ({ run_id, ...st }), (error) => ({ run_id, state: 'unknown', error: error?.message ?? String(error) })))
      .then((st) => { answers.set(run_id, st); return st }))
    await new Promise((resolve) => {
      let n = 0
      for (const ask of asks) ask.then((st) => { n += 1; if (isDone(st) || n === asks.length) resolve() })
    })
    if (answers.size < asks.length) await sleep(TOGETHER_MS)
    const done = [...answers.values()].filter(isDone)
    if (done.length) {
      run_ids.forEach((run_id, i) => {
        if (!answers.has(run_id)) asks[i].then((st) => { if (isDone(st)) late.set(run_id, st) })
      })
      const running = run_ids.filter((run_id) => !done.some((st) => st.run_id === run_id)).map((run_id) => {
        const st = answers.get(run_id) ?? { run_id, state: 'running' }
        return { run_id, state: st.state, ...(st.session_id ? { session_id: st.session_id } : {}) }
      })
      return { done, running }
    }
    const running = [...answers.values()].map((st) => ({ run_id: st.run_id, state: st.state, ...(st.session_id ? { session_id: st.session_id } : {}) }))
    if (Date.now() - t0 < 500) await sleep(500)
    if (Date.now() >= deadline) {
      const asking = running.filter((r) => r.state === 'waiting').map((r) => r.run_id)
      if ([...answers.values()].some((st) => st.harness_down)) return { run_ids, timed_out: true, harness_down: true, still_running: running, hint: core.harnessDownHint('call dsh_wait again with the same run_ids') }
      return {
        run_ids, timed_out: true, still_running: running,
        hint: `None of these runs has ended yet. Call dsh_wait again with the same run_ids, with no progress check or progress note in between (work the user asked you to do meanwhile is fine).${asking.length ? ` ${asking.join(', ')} still wait${asking.length === 1 ? 's' : ''} for a person (see dsh_status for the question): answer with dsh_answer if you may, or tell the user.` : ''}`,
      }
    }
  }
}

function anyResult({ done, running }) {
  const ended = done.map((st) => {
    const res = st.state === 'unknown' ? { ...st, hint: 'This run_id is not known here (only the latest 100 runs are kept); leave it out of the next dsh_wait.' } : core.waitResult(st)
    return core.goalGoesOn(res)
      ? { ...res, hint: `${res.hint} Its Harness goal goes on after this round: once the other runs are dealt with, follow it on its own with dsh_wait session_id ${res.session_id}.` }
      : res
  })
  const ids = running.map((r) => r.run_id)
  // Stopped by the user, cancelled or cut off by a Harness restart: not work to send back.
  const stopped = ended.filter((r) => r.stopped_by_user || r.state === 'interrupted' || r.state === 'cancelled').map((r) => r.run_id)
  const leave = stopped.length ? ` ${stopped.join(', ')} did not end by ${stopped.length === 1 ? 'its' : 'their'} own work (stopped by the user, cancelled or cut off by a Harness restart, see ${stopped.length === 1 ? 'its' : 'each'} hint): send ${stopped.length === 1 ? 'it' : 'them'} nothing more on your own and leave ${stopped.length === 1 ? 'it' : 'them'} out of the next wait.` : ''
  const next = ids.length
    ? `Then call dsh_wait again with run_ids: the ones still running (${ids.join(', ')}) plus the run_id of every fix you sent, so whichever ends next comes back first. Do not wait for one run on its own while others are going.`
    : 'None of these runs is still going.'
  return {
    ended, still_running: running,
    hint: `${ended.length} of the runs ${ended.length === 1 ? 'has' : 'have'} ended or stopped to ask (ended; each has its own hint). Deal with ${ended.length === 1 ? 'it' : 'them'} now: review against what you asked, and send any fixes with dsh_send to the same session_id right away, or answer a question.${leave} ${next}`,
  }
}

async function followInChunks({ session_id, until = 'goal', cursor, every_minutes = 10, since_ms, max_s = FOLLOW_MAX_S }, signal) {
  const total = Math.min(WAIT_TOTAL_S(), FOLLOW_MAX_S, max_s)
  const started = Date.now()
  const deadline = started + total * 1000
  const every_s = Math.max(1, Number(every_minutes) || 10) * 60
  const st = await core.followThrough({ session_id, until, cursor, since_ms, every_s }, {
    total_s: Math.max(1, Math.ceil((deadline - Date.now()) / 1000)), chunk_s: FOLLOW_CHUNK_S, signal,
  })
  return st.cancelled ? st : core.followResult(st)
}

async function waitRun(a, signal) {
  const started = Date.now()
  const result = await waitInChunks(a.run_id, signal)
  if (result.cancelled || result.timed_out) return result
  // A Harness goal goes on after the run's own round: so does the wait, in the same call while it has time.
  const left = WAIT_TOTAL_S() - Math.round((Date.now() - started) / 1000)
  if (core.goalGoesOn(result) && left >= 5) {
    const forChecks = result.evidence?.checks?.length ? Math.min(180, Math.floor(left / 4)) : 0
    const f = await followInChunks({
      session_id: result.session_id, until: a.until, every_minutes: a.every_minutes,
      ...(a.cursor ? { cursor: a.cursor } : { since_ms: Date.parse(result.started_at) || started }),
      max_s: left - forChecks,
    }, signal)
    if (f.cancelled) return f
    const budget_ms = (WAIT_TOTAL_S() - Math.round((Date.now() - started) / 1000) - 5) * 1000
    return core.throughGoal(result, f, { budget_ms })
  }
  return result
}

// --- source conversation ------------------------------------------------------

// The instruction label the target conversation shows ("From conversation «…»").
// The token is base64url JSON carried in the prompt's request id: the client
// half decodes it, so no extra state is needed and the label survives reloads.
async function sourceInfo(agent) {
  const sid = agent?.id ?? null
  let title = null
  let cwd = null
  if (sid) {
    try {
      const rows = await core.api.list_sessions({ query: String(sid), limit: 10 })
      const row = Array.isArray(rows) ? rows.find((r) => r.session_id === sid) : null
      if (row) { title = row.title || null; cwd = row.cwd || null }
    } catch { /* a missing title or folder only weakens the label/default */ }
  }
  const token = Buffer.from(JSON.stringify({ t: title ?? '', s: sid ?? '' }), 'utf8').toString('base64url')
  return { id: sid, token, title, cwd }
}

// Sessions a source conversation sent to, so a new task for the same folder
// continues the session it used there before when that one is idle, rather
// than starting a session per task. Same behaviour as dsh-baton's MCP layer:
// kept per source conversation, in memory only, and a busy session is never
// reused (parts sent in parallel still get a session each).
const usedSessions = new Map() // source session id -> Map(target session id -> { folder, at })
const folderId = (p) => {
  const r = core.normalizePath(p)
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r
}
const folderKey = (a) => (a.workspace_id ? `workspace:${a.workspace_id}` : a.cwd ? `folder:${folderId(a.cwd)}` : null)
function rememberSession(sourceId, sessionId, folder) {
  if (!sessionId || !sourceId) return
  if (!usedSessions.has(sourceId)) usedSessions.set(sourceId, new Map())
  const mine = usedSessions.get(sourceId)
  const known = mine.get(sessionId)
  if (folder || known) mine.set(sessionId, { folder: folder ?? known.folder, at: Date.now() })
}
async function idleSessionFor(sourceId, folder) {
  const mine = usedSessions.get(sourceId)
  if (!mine || !folder) return null
  const candidates = [...mine].filter(([, v]) => v.folder === folder).sort((x, y) => y[1].at - x[1].at)
  for (const [sid] of candidates) {
    const st = await core.api.status({ session_id: sid }).catch((error) => {
      if (error.message === `Unknown session: ${sid}`) return null
      throw error
    })
    if (!st || st.archived) { mine.delete(sid); continue }
    if (st.busy || st.turn_running || st.bridge_runs?.length || st.needs_input || st.goal?.phase === 'active') continue
    return sid
  }
  return null
}

// --- tools --------------------------------------------------------------------

const TOOLS = [
  {
    name: 'dsh_list_workspaces',
    outputSchema: { type: 'array' },
    description: 'List the DeepSeek Harness workspaces (project folders): id, path, title and session_count. The id is the workspace_id for dsh_send. Read-only.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_, exec) => core.api.workspaces({ signal: exec.signal }),
  },
  {
    name: 'dsh_create_workspace',
    hidden: true,
    outputSchema: { type: 'object' },
    description: 'Register a folder as a Harness workspace without starting a conversation (dsh_send with cwd does this too). Creates the folder unless create_dir is false; an already registered folder returns its workspace. Returns id, path, title and created.',
    inputSchema: { type: 'object', required: ['path'], properties: { path: str('Absolute folder path (~ allowed)'), title: str('Sidebar title; defaults to the folder name'), create_dir: { type: 'boolean', description: 'Create the folder if missing', default: true } } },
    run: async (a, exec) => core.api.create_workspace(a, { signal: exec.signal }),
  },
  {
    name: 'dsh_list_sessions',
    outputSchema: { type: 'array' },
    description: `List Harness conversations, newest first, to find a session_id: session_id, title, cwd, updated_at, running, bridge_runs and model. No paging: raise limit or narrow it with cwd or query. Read-only. ${ARCHIVED}`,
    inputSchema: { type: 'object', properties: { cwd: str('Only conversations of this workspace folder'), query: str('Case-insensitive text to match in title, folder or session id'), limit: int('Max sessions returned', 20), include_subagents: { type: 'boolean', description: 'Also list sub-agent sessions', default: false } } },
    run: async (a) => core.api.list_sessions(a),
  },
  {
    name: 'dsh_list_models',
    outputSchema: { type: 'object' },
    description: 'List the models this DeepSeek Harness can run (provider, model id, name, reasoning efforts) and its default model, to check a name before passing model to dsh_send. Read-only.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_, exec) => core.api.models({ signal: exec.signal }),
  },
  {
    name: 'dsh_read_session',
    outputSchema: { type: 'object' },
    description: 'Read the last messages of a conversation (role, time, text and the names of tools called; no tool output), to catch up before continuing it. Read-only.',
    inputSchema: { type: 'object', required: ['session_id'], properties: { session_id: str('Session id from dsh_list_sessions, e.g. session-…'), last: int('How many of the most recent messages to return; total_messages tells how many there are', 10) } },
    run: async (a) => core.api.read_session(a),
  },
  {
    name: 'dsh_send',
    outputSchema: { type: 'object' },
    description: 'Hand a task to another conversation in this DeepSeek Harness, or continue one: returns at once with a run_id and a hint saying how to wait for the reply; follow it. Call it directly, no need to list anything first. A new conversation starts in the folder this conversation works in, or in cwd or workspace_id (a new cwd is registered first) and opens in the Harness sidebar; session_id continues that conversation. Without session_id, a task for a folder where this conversation already has an idle Harness conversation continues that conversation, so it keeps the earlier context (continued_session in the result says so; new_session: true starts a fresh one); a busy conversation is never reused, so parts sent in parallel still get a conversation each. The instruction arrives as a user message labelled as coming from this conversation, and the target conversation does not see this conversation\'s history: make the message self-contained, in the user\'s language, the full explicit spec, asking for tests that cover each requirement. Keep a leading /goal (it sets a Harness goal) and the user\'s goal text as written. For a large task, write a concrete spec (goal, modules and the files each owns, level of detail, acceptance criteria) rather than passing the user\'s words on, and send independent parts to separate conversations in parallel, each owning its own files; wait for them together as each send\'s hint says, review each as it returns and send its fixes at once. With checks, a sub-agent review table is requested by default. To a busy conversation, mode followup queues the message and steer adds it to the running turn; left out, the Harness setting decides.',
    inputSchema: { type: 'object', required: ['message'], properties: { message: str('The task or reply to send'), session_id: str('Existing conversation to continue'), new_session: { type: 'boolean', description: 'Start a new conversation even though this conversation has an idle one in that folder: only for an unrelated task, or one that must not see the earlier work' }, cwd: str('Workspace folder for a new conversation; leave out to use the folder this conversation works in'), workspace_id: str('Harness workspace for a new conversation (from dsh_list_workspaces)'), mode: { type: 'string', enum: ['followup', 'steer'], description: "followup queues after the current turn; steer injects into a running turn. Omit to follow Harness's busy-send setting" }, model: str('Only when the user names a model for this run (e.g. "DeepSeek-V4 Pro"); else the conversation keeps its own; a new one takes the plugin page\'s default. Matched ignoring case, spaces, hyphens and a leading DeepSeek; no match or several fails the send with the list (provider/model picks one). Sets this conversation only'), team: { type: 'boolean', description: 'Only when the user asks for Agent Teams: true turns them on for this session, false off' }, reasoning_effort: str('Only when the user names a reasoning effort, e.g. high; one of the efforts dsh_list_models shows for the model'), checks: { type: 'array', items: { type: 'string' }, description: 'The project\'s own test commands, e.g. npm test, or python -m pytest (a bare pytest is often not on PATH, on Windows especially); never check scripts you write yourself. the plugin runs them in the folder when the run ends and returns exit codes and the last output lines as evidence.' } } },
    run: async (a, exec) => {
      const { new_session: fresh, ...given } = a
      const source = await sourceInfo(exec.agent)
      const args = { ...given, sender: source.token }
      if (!args.session_id && !args.workspace_id) {
        if (!args.cwd && source.cwd) args.cwd = source.cwd
        if (source.cwd) args.conversation_folder = source.cwd
      }
      const outside = !args.session_id && args.cwd && source.cwd && !args.workspace_id && !within(args.cwd, source.cwd)
      const folderOf = args.session_id ? null : folderKey(args)
      const sourceKey = source.id || 'this'
      const idleSession = args.session_id || fresh ? null : () => idleSessionFor(sourceKey, folderOf)
      const sent = await core.api.send(args, { signal: exec.signal, idleSession })
      const reused = sent.continued_session
      rememberSession(sourceKey, sent.session_id, folderOf)
      const continued = reused ? { session_note: `Continued session ${reused}, which this conversation used for this folder before and which is idle now, so Harness keeps that context. For an unrelated task that must not see the earlier work, send with new_session: true.` } : {}
      const behind = (args.session_id || reused) && sent.state === 'queued' && sent.mode === 'followup' && (sent.queued_behind || sent.other_active_runs?.length)
      const st = {
        ...sent,
        ...continued,
        ...(outside ? { folder_note: `This conversation works in ${source.cwd}; the task runs in ${args.cwd} as asked. If that was not intended, cancel it and send again without cwd.` } : {}),
        ...(behind ? { queue_hint: QUEUE_HINT } : {}),
      }
      return {
        ...st,
        hint: `Run started in conversation ${sent.session_id} (watch it in the Harness sidebar). Call dsh_wait with this run_id; it returns when the run ends or stops to ask the user something. ${PARALLEL_HINT} ${GOAL_WAIT_HINT('until turn and every_minutes')} ${NO_POLL}`,
      }
    },
  },
  {
    name: 'dsh_status',
    outputSchema: { type: 'object' },
    description: 'Look once at a run or a conversation without waiting. A run (run_id): state, recent events, final reply, waiting_on (sub-agents or jobs still working) and human_interjections. A conversation (session_id): busy, activity, its Harness goal (phase, rounds, whether Harness goes on with it), needs_input, and its last turn\'s reply. Never a way to wait: use dsh_wait.',
    inputSchema: { type: 'object', properties: { run_id: str('Run id from dsh_send'), session_id: str('Session id, when you have no run_id (for example to look at a conversation whose goal you follow)'), tail: int('How many recent events of a run', 5) } },
    run: async (a) => {
      const st = clip(await core.api.status({ tail: 5, ...a }))
      return a.run_id && st?.state === 'queued' ? { ...st, queue_hint: QUEUE_HINT } : st
    },
  },
  {
    name: 'dsh_wait',
    outputSchema: { type: 'object' },
    description: () => `Wait for a run sent with dsh_send to end and return its state, final reply and evidence (changed files, check output). It also returns at once when the run stops to ask a person: needs_input answer (reply with dsh_answer) or harness-ui (an approval in the Harness window). Each call waits up to ${WAIT_TOTAL_S()} s; if it returns timed_out: true, call dsh_wait again with the same run_id, without a progress note. Parallel runs: all ids in run_ids, never one by one; returns once any ends or asks (ended; the rest in still_running); then wait again with the rest plus your fixes. A run in a conversation with a Harness goal is followed on until the goal stops, with every round since the run began. With session_id instead of run_id it follows that conversation's Harness goal (see until) without sending anything; it also returns when Harness needs a person or will not go on by itself. Pass back the cursor each result gives. ${NO_POLL}`,
    inputSchema: {
      type: 'object', properties: {
        run_id: str('Run id from dsh_send'),
        run_ids: { type: 'array', items: { type: 'string' }, description: 'Several run ids, to wait for whichever ends first' },
        session_id: str('Follow this conversation\'s Harness goal instead of waiting for a run (no message is sent)'),
        until: { type: 'string', enum: ['goal', 'turn'], description: 'Harness goal: goal (default) reports once when it stops; turn (only if the user asked for progress reports) at a round end once every_minutes passed since the last report, with every round since' },
        cursor: str('The cursor from the previous result (nothing is reported twice or missed)'),
        every_minutes: int('With until turn: least minutes between reports', 10),
      },
    },
    run: async (a, exec) => {
      const ids = [...new Set([...(Array.isArray(a.run_ids) ? a.run_ids : []), ...(a.run_id ? [a.run_id] : [])].filter((id) => typeof id === 'string' && id))]
      if (ids.length > 1) {
        const r = await waitAnyInChunks(ids, exec.signal)
        if (r.cancelled || r.timed_out) return r
        return anyResult(r)
      }
      if (ids.length === 1) a = { ...a, run_id: ids[0] }
      if (!a.run_id && a.session_id) return followInChunks(a, exec.signal)
      if (!a.run_id) throw new Error('run_id is required (or session_id, to follow a conversation\'s goal)')
      return waitRun(a, exec.signal)
    },
  },
  {
    name: 'dsh_answer',
    outputSchema: { type: 'object' },
    description: `Submit the user's answer to the questions a waiting run asked (needs_input in dsh_wait or dsh_status). ${core.ASKED} Per question: choose (option numbers or labels), text (an answer in words), or skip. It reaches Harness once every question has an answer (submitted: true; remaining lists the rest); then wait again. If the user already answered in Harness, it says there is no open question.`,
    inputSchema: {
      type: 'object', required: ['answers'], properties: {
        run_id: str('Run id that is waiting (needs_input: answer)'),
        session_id: str('Instead of run_id: the conversation a follow wait (dsh_wait with session_id) reported the question for'),
        answers: {
          type: 'array', description: 'One entry per question answered now', items: {
            type: 'object', properties: {
              id: str('Question id from question.questions[].id; may be left out when there is one question'),
              choose: { type: 'array', items: { type: ['integer', 'string'] }, description: 'Option numbers (1 = first) or labels; one for a single-choice question' },
              text: str('An answer in words'),
              skip: { type: 'boolean', description: 'Skip this question' },
            },
          },
        },
      },
    },
    run: async (a, exec) => {
      const st = await core.api.answer(a, { signal: exec.signal })
      if (st.submitted === false && st.hint) return st
      return { ...st, hint: a.run_id ? 'Then wait for the run again.' : 'Then call dsh_wait again as before (the same run_id or session_id), with the same until and the last cursor.' }
    },
  },
  {
    name: 'dsh_card',
    hidden: true,
    outputSchema: { type: 'object' },
    description: 'Act on the card a Harness reply offered (card in dsh_wait or dsh_status, from Harness\'s Personalized recommendations): what its button in the Harness window does. Only on the user\'s answer. choice: create (build the proposed page in the background; minutes and many tokens), enable (turn the proposed Harness plugin on), not_now (dismiss), cancel (stop a page being built), undo (remove a created page), restore (bring an undone page back). Returns status (accepted: work started; settled; refused with reason) and the card as it is now.',
    inputSchema: {
      type: 'object', required: ['choice'], properties: {
        run_id: str('Run whose reply offered the card'),
        session_id: str('Instead of run_id: the conversation; acts on its newest card unless call_id is given'),
        call_id: str('card.call_id, for an older card of the conversation'),
        choice: { type: 'string', enum: ['create', 'enable', 'not_now', 'cancel', 'undo', 'restore'], description: 'One of card.choices' },
        slot: { type: 'string', enum: ['sidebar-left', 'sidebar-right', 'page'], description: 'For create: where the page goes, when the user picks another place than card.details.slot' },
        custom_location: str('For create: the user\'s own words for where the page goes, instead of slot'),
      },
    },
    run: async (a, exec) => core.api.card(a, { signal: exec.signal }),
  },
  {
    name: 'dsh_rename_session',
    hidden: true,
    outputSchema: { type: 'object' },
    description: 'Set the title of a Harness conversation; nothing else changes. Returns session_id and title.',
    inputSchema: { type: 'object', required: ['session_id', 'title'], properties: { session_id: str('Session id from dsh_list_sessions'), title: str('New title; surrounding spaces are trimmed and it must not be empty') } },
    run: async (a, exec) => core.api.rename_session(a, { signal: exec.signal }),
  },
  {
    name: 'dsh_rename_workspace',
    hidden: true,
    outputSchema: { type: 'object' },
    description: 'Set the sidebar title of a workspace, by workspace_id or path; the folder is not renamed. Returns id, path and title.',
    inputSchema: { type: 'object', required: ['title'], properties: { workspace_id: str('Workspace id from dsh_list_workspaces'), path: str('Workspace folder, used when workspace_id is not given'), title: str('New title; surrounding spaces are trimmed and it must not be empty') } },
    run: async (a, exec) => core.api.rename_workspace(a, { signal: exec.signal }),
  },
  {
    name: 'dsh_session_activity',
    hidden: true,
    outputSchema: { type: 'object' },
    description: 'What a conversation is doing now: busy, activity (running turn, sub-agents, background jobs, reminders) and bridge_runs. Read-only. Check it before dsh_send to a busy conversation or before dsh_cancel.',
    inputSchema: { type: 'object', required: ['session_id'], properties: { session_id: str('Session id from dsh_list_sessions') } },
    run: async (a) => core.api.activity(a),
  },
  {
    name: 'dsh_cancel',
    outputSchema: { type: 'object' },
    description: 'Stop everything a conversation is doing (turn, sub-agents, background jobs, reminders), by run_id or session_id; the conversation is kept. Messages queued in it are dropped too (removed_from_queue); to drop one queued message use dsh_update_queued via dsh_call. Safe to repeat. Returns still_busy, activity and removed_from_queue.',
    inputSchema: { type: 'object', properties: { run_id: str('Run id from dsh_send; stops the conversation that run belongs to'), session_id: str('Session id, to stop work this plugin did not start') } },
    run: async (a, exec) => core.api.cancel(a, { signal: exec.signal }),
  },
  {
    name: 'dsh_update_queued',
    hidden: true,
    outputSchema: { type: 'object' },
    description: 'Change a dsh_send message still queued behind a running turn: edit replaces its text, remove deletes it, steer sends it into the running turn now. Only while its run is queued.',
    inputSchema: { type: 'object', required: ['run_id', 'action'], properties: { run_id: str('Run id from dsh_send of the queued message'), action: { type: 'string', enum: ['edit', 'remove', 'steer'], description: 'edit replaces the text, remove deletes the message, steer sends it into the running turn now' }, message: str('New text for action edit (plain text, not empty)') } },
    run: async (a, exec) => core.api.update_queued(a, { signal: exec.signal }),
  },
  {
    name: 'dsh_list_runs',
    hidden: true,
    outputSchema: { type: 'array' },
    description: 'List the runs sent with dsh_send, newest first (the last 100 are kept), to recover a run_id: run_id, session_id, state, times, message_preview, final_text and error. Read-only.',
    inputSchema: { type: 'object', properties: { session_id: str('Only runs sent to this conversation'), limit: int('Max runs returned', 10) } },
    run: async (a) => core.api.list_runs(a),
  },
]

const firstSentence = (text) => text.split(/(?<=\.)\s/)[0]
const catalog = () => TOOLS.map((t) => ({
  name: t.name,
  description: firstSentence(typeof t.description === 'function' ? t.description() : t.description),
  inputSchema: t.inputSchema,
}))
TOOLS.push({
  name: 'dsh_call',
  outputSchema: { oneOf: [{ type: 'object' }, { type: 'array' }, { type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] },
  description: 'Call a dsh_* tool this conversation does not list, by name: dsh_update_queued (change a queued message), dsh_list_runs, dsh_session_activity, dsh_create_workspace, dsh_rename_session, dsh_rename_workspace, dsh_card, or one an update added. Same code as a direct call. An unknown name changes nothing and lists every tool with its schema.',
  inputSchema: {
    type: 'object', required: ['name'], properties: {
      name: str('Tool name'),
      arguments: { type: 'object', description: 'Arguments for that tool, as its input schema describes them (see the list returned for an unknown name)', default: {} },
    },
  },
  run: async (a, exec) => {
    const tool = TOOLS.find((t) => t.name === a.name && t.name !== 'dsh_call')
    if (!tool) throw new Error(`No dsh tool named ${JSON.stringify(a.name ?? null)}. Available tools (call them with dsh_call {name, arguments} if this conversation does not show them):\n${JSON.stringify(catalog(), null, 2)}`)
    return tool.run(a.arguments && typeof a.arguments === 'object' ? a.arguments : {}, exec)
  },
})

// --- registration -------------------------------------------------------------

function toDefinition(tool) {
  return {
    name: tool.name,
    description: typeof tool.description === 'function' ? tool.description() : tool.description,
    parameters: tool.inputSchema,
    host: 'independent',
    output: {
      schema: tool.outputSchema ?? { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    isConcurrencySafe: () => ['dsh_list_workspaces', 'dsh_list_sessions', 'dsh_list_models', 'dsh_read_session', 'dsh_status', 'dsh_session_activity', 'dsh_list_runs', 'dsh_wait'].includes(tool.name),
    async execute(args, exec) {
      const value = await tool.run(args && typeof args === 'object' ? args : {}, exec)
      return value === undefined ? null : value
    },
  }
}

export function registerNativeTools(ctx, methods) {
  if (methods && typeof methods === 'object') setHostHandlers(methods)
  if (typeof ctx?.inject !== 'function') return
  ctx.inject(['tools'], (child) => {
    for (const tool of TOOLS.filter((t) => !t.hidden)) {
      const def = toDefinition(tool)
      child.effect(() => child.tools.register(def), `dsh-baton-local tool ${tool.name}`)
    }
  })
}
