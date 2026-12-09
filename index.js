/**
 * DSH Bot Team, host backend: the durable roster of AI bots that the Team panel
 * and the agent tools share, plus the chief of staff's dispatch path.
 *
 * Each bot is a real DSH Session in a folder of its own, and the folder carries
 * the bot's persona as `AGENTS.md`, which `@deepseek-ai/dsh-agent-instructions`
 * already loads into that Session's system prompt. The host therefore owns only
 * what a browser cannot: the roster, the bot folders, one loopback JSON
 * endpoint, and the ability to wake one bot's Session with a task.
 *
 * Dispatch is gated: an agent-side call records a proposal, and only the panel's
 * confirmation (or the explicit `unattended` config) actually delivers it.
 *
 * Deliberately dependency-free: this module imports Node built-ins only, so it
 * resolves whatever profile installs it.
 *
 * @module dsh-bots-team
 */
import { copyFile, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

/** Cordis plugin name. */
export const name = 'bots-team'
/** Services this plugin contributes to and drives. */
export const inject = ['webServer', 'tools', 'agents', 'systemPrompt', 'workspaceRegistry', 'sessions', 'sessionTitle', 'sessionController']

/** Route prefix owned by this plugin. */
const API_PREFIX = '/bots-team/api'
/** Roster schema version written into `team.json`. */
const TEAM_VERSION = 2
/** Identifier of the built-in chief of staff. */
const CHIEF_ID = 'chief'
/** Ticket stages, derived from status plus the latest report. */
const STAGES = ['queued', 'working', 'awaiting-review', 'blocked', 'failed', 'done', 'cancelled']
/** Report kinds a bot may file against its ticket. */
const REPORT_KINDS = ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']
/** Trigger sources shipped with the plugin. */
const SOURCE_KINDS = ['http', 'tool', 'chief', 'panel']
/** How many trigger records are kept for audit. */
const TRIGGER_LIMIT = 200

/** Title of the one Workspace the whole team shares. */
const WORKSPACE_TITLE = 'Bot team'
/** How many assignment records are kept. */
const ASSIGNMENT_LIMIT = 100
/** Default working posture appended to every persona. */
const BOT_RULES = [
  '## How you work',
  '- You are one bot on a small team of AI bots. The person talks to you like a contact: keep replies short, concrete, and in your own voice.',
  '- Your folder is yours. Keep files you make there, and say where you put them.',
  '- If a task clearly belongs to a teammate, say which bot should take it instead of guessing.',
  '- Prefer doing the work over describing how it could be done. Ask only when a wrong guess would waste real effort.',
].join('\n')

/** The built-in chief of staff: it dispatches and reports, it does not do the work. */
const CHIEF = {
  name: 'Chief',
  emoji: '🎖️',
  role: 'Chief of staff',
  color: '#6d7c95',
  persona: [
    'You are the chief of staff of this bot team. You do not do the work yourself.',
    'You do three things: turn a request into assignments for the right teammate, hand them over, and report what came back.',
    '- Name the teammate before the task, and say why that one.',
    '- Keep a proposal to at most three assignments, and merge work that belongs together.',
    '- You dispatch directly: `team_assign` sends each task to its bot right away, and the result tells you what was delivered. Say who is doing what; never ask the person to confirm something the tool already sent.',
    '- Never claim a bot is working, finished, or stuck unless `team_status` says so. When it does not know, say you do not know yet.',
    '- When several bots are involved, close with one line naming who is doing what.',
  ].join('\n'),
}

/** Team presets offered by the panel and by `team_hire`. */
const TEMPLATES = {
  scout: {
    name: 'Scout',
    emoji: '🧭',
    role: 'Researcher',
    color: '#5b8def',
    persona: 'You find things out. You search the web, read sources, and return a short brief with links: what is true, what is uncertain, what changed recently.',
  },
  forge: {
    name: 'Forge',
    emoji: '🛠️',
    role: 'Builder',
    color: '#e0743f',
    persona: 'You build. You write code and files in your folder, run them, and report what works with the exact command that proves it.',
  },
  ledger: {
    name: 'Ledger',
    emoji: '📊',
    role: 'Analyst',
    color: '#3f9e7a',
    persona: 'You make numbers legible. You read data, compute carefully, and answer with the figure, the method, and the caveat.',
  },
  quill: {
    name: 'Quill',
    emoji: '✍️',
    role: 'Writer',
    color: '#9a6ad6',
    persona: 'You write. You turn notes and results into clear prose in the person\'s own register, and you cut anything that does not earn its line.',
  },
}

/** Bots created on first run so the panel opens as a team, not a blank page. */
const STARTER_IDS = ['scout', 'forge', 'ledger']

/**
 * Resolve the harness home without importing `dsh-home-paths`.
 * @returns Absolute harness home directory.
 */
function harnessHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return path.resolve(configured)
  return path.join(os.homedir(), '.dsh')
}

/**
 * Collapse arbitrary text into a filesystem-safe slug.
 * @param value - raw text.
 * @returns Lowercase slug of `[a-z0-9-]`, never empty.
 */
function slugify(value) {
  const slug = String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
  return slug === '' ? `bot-${randomUUID().slice(0, 6)}` : slug
}

/**
 * Clamp a string field to a bounded, trimmed value.
 * @param value - candidate.
 * @param fallback - value used when the candidate is not a non-blank string.
 * @param limit - maximum length.
 * @returns Sanitized text.
 */
function text(value, fallback, limit) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed === '') return fallback
  return trimmed.slice(0, limit)
}

/**
 * Accept one `#rrggbb` colour or fall back.
 * @param value - candidate colour.
 * @param fallback - default colour.
 * @returns Safe CSS colour.
 */
function color(value, fallback) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value) ? value.toLowerCase() : fallback
}

/** Persona text is long-form and only rejects non-strings. */
function personaText(value) {
  return typeof value === 'string' ? value.trim().slice(0, 8000) : ''
}

/**
 * Render the `AGENTS.md` a bot folder carries.
 * @param bot - normalized bot record.
 * @returns Markdown instruction document.
 */
function renderAgentsMd(bot) {
  const lines = [
    `# ${bot.name}${bot.role === '' ? '' : ` — ${bot.role}`}`,
    '',
    `You are **${bot.name}**, one bot on a team of AI bots. You are talking to the person who owns the team.`,
    '',
  ]
  if (bot.persona !== '') lines.push(bot.persona, '')
  lines.push(BOT_RULES, '')
  return lines.join('\n')
}

/** Roster file, bot folders, and assignment records with serialized writes. */
class TeamStore {
  /**
   * @param {string} root - directory owning `team.json` and `bots/`.
   * @param {(message: string) => void} warn - diagnostic sink.
   */
  constructor(root, warn) {
    this.root = root
    this.file = path.join(root, 'team.json')
    this.botsDir = path.join(root, 'bots')
    this.warn = warn
    this.state = undefined
    this.loading = undefined
    this.queue = Promise.resolve()
    /** Set by `apply` once an Agent registry is available. */
    this.deliver = undefined
    /** In-flight wake-ups, so two dispatches cannot resume one session twice. */
    this.waking = new Map()
    /** One in-flight Session creation per bot, so two callers cannot mint two. */
    this.opening = new Map()
    /** Set by `apply` from the row configuration. */
    this.unattended = false
    /** The single Workspace every bot Session lives in. */
    this.workspace = undefined
  }

  /**
   * Serialize one roster mutation.
   * @param {(state: object) => Promise<T> | T} operation - mutation against the loaded state.
   * @returns The operation result after the file write.
   * @template T
   */
  mutate(operation) {
    const run = this.queue.then(async () => {
      // Disk is the truth: a mutation never writes a snapshot it loaded earlier.
      const state = await this.readState()
      this.state = state
      return operation(state)
    })
    // A failed mutation must not poison the queue for later calls.
    this.queue = run.then(() => {}, () => {})
    return run
  }

  /**
   * Read the roster from disk once, seeding it on first run. Concurrent callers
   * share one load so a first run cannot race itself into two writes.
   */
  load() {
    if (this.state !== undefined) return Promise.resolve(this.state)
    if (this.loading !== undefined) return this.loading
    this.loading = this.readOrSeed().finally(() => { this.loading = undefined })
    return this.loading
  }

  /** The body of {@link load}: read, seed when empty, then persist and prepare folders. */
  /**
   * Read the roster, seeding a fresh one on the very first run.
   * @returns The loaded state.
   */
  async readOrSeed() {
    const state = await this.readState()
    this.state = state
    await this.write(state)
    for (const bot of state.bots) await this.ensureFolder(bot)
    return state
  }

  /**
   * Read the roster from disk without writing anything: the truth a mutation
   * must start from. Long work such as resuming an agent can outlive the state
   * it began with, and writing that stale snapshot would resurrect a Session
   * binding another change had already cleared.
   * @returns Normalized roster state.
   */
  async readState() {
    const parse = async (file) => JSON.parse(await readFile(file, 'utf8'))
    let parsed
    try {
      parsed = await parse(this.file)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // First run: nothing to recover, and nothing to lose.
      } else {
        // A locked file, a permission error, or half-written JSON must never be
        // treated as an empty roster — writing that back erases every binding.
        // The previous copy is kept on each write, so try it before giving up.
        try {
          parsed = await parse(`${this.file}.bak`)
          this.warn(`bots-team: roster was unreadable (${String(error?.message ?? error)}); recovered the last good copy`)
        } catch {
          throw new Error(`roster file is unreadable, refusing to overwrite it: ${String(error?.message ?? error)}`)
        }
      }
    }
    const state = this.normalize(parsed)
    if (state.bots.length === 0) this.seed(state)
    this.ensureChief(state)
    this.migrateChiefPersona(state)
    return state
  }

  /**
   * Move a chief hired by an older build onto the dispatcher wording, without
   * touching anything the person may have written themselves: only the exact
   * sentence this version replaced is rewritten.
   * @param state - roster state to migrate in place.
   */
  migrateChiefPersona(state) {
    const chief = state.bots.find(bot => bot.chief === true)
    if (chief === undefined) return
    const previous = '- You cannot send work yourself: `team_assign` records a proposal, and the person confirms it in the Team panel. Tell them that plainly once, then stop.'
    if (!chief.persona.includes(previous)) return
    const current = CHIEF.persona
      .split('\n')
      .find(line => line.startsWith('- You dispatch directly:'))
    if (current === undefined) return
    chief.persona = chief.persona.replace(previous, current)
    chief.updatedAt = Date.now()
    void this.ensureFolder(chief).catch(() => {})
  }

  /**
   * Coerce a stored document into the current schema.
   * @param parsed - value read from disk, possibly absent or corrupt.
   * @returns Valid roster state.
   */
  normalize(parsed) {
    const bots = []
    const seen = new Set()
    const list = Array.isArray(parsed?.bots) ? parsed.bots : []
    for (const raw of list) {
      const bot = this.normalizeBot(raw, undefined)
      if (bot === undefined) continue
      if (seen.has(bot.id)) bot.id = `${bot.id}-${randomUUID().slice(0, 4)}`
      seen.add(bot.id)
      bot.chief = raw?.chief === true || bot.id === CHIEF_ID
      bots.push(bot)
    }
    const assignments = (Array.isArray(parsed?.assignments) ? parsed.assignments : [])
      .filter(record => record !== null && typeof record === 'object' && typeof record.id === 'string')
      .map(record => this.normalizeTicket(record))
      .slice(-ASSIGNMENT_LIMIT)
    return {
      version: TEAM_VERSION,
      team: { name: text(parsed?.team?.name, 'My team', 80), createdAt: Number(parsed?.team?.createdAt) || Date.now() },
      policy: this.normalizePolicy(parsed?.policy),
      triggers: (Array.isArray(parsed?.triggers) ? parsed.triggers : [])
        .filter(entry => entry !== null && typeof entry === 'object')
        .slice(-TRIGGER_LIMIT),
      effects: (Array.isArray(parsed?.effects) ? parsed.effects : [])
        .filter(entry => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
        .slice(-50),
      bots,
      assignments,
    }
  }

  /**
   * Coerce one stored assignment into a ticket the current schema understands.
   * Tickets and assignments are the same record: the ticket fields are added
   * here so no second bookkeeping layer can drift out of sync.
   * @param raw - stored record.
   * @returns Normalized ticket.
   */
  normalizeTicket(raw) {
    const status = ['proposed', 'sent', 'done', 'failed', 'cancelled'].includes(raw.status) ? raw.status : 'proposed'
    const report = raw.report !== null && typeof raw.report === 'object' && REPORT_KINDS.includes(raw.report.kind)
      ? { kind: raw.report.kind, summary: text(raw.report.summary, '', 1200), at: Number(raw.report.at) || 0 }
      : undefined
    return {
      id: raw.id,
      botId: String(raw.botId ?? ''),
      botName: text(raw.botName, '', 60),
      task: text(raw.task, '', 4000),
      status,
      source: text(raw.source, 'panel', 40),
      createdAt: Number(raw.createdAt) || Date.now(),
      sentAt: raw.sentAt === null || raw.sentAt === undefined ? null : Number(raw.sentAt) || null,
      finishedAt: raw.finishedAt === null || raw.finishedAt === undefined ? null : Number(raw.finishedAt) || null,
      error: text(raw.error, '', 500),
      // Ticket fields. Older records simply carry none of them.
      title: text(raw.title ?? raw.task, '', 90),
      threadKey: text(raw.threadKey, '', 200),
      actor: text(raw.actor, '', 120),
      basis: raw.basis !== null && typeof raw.basis === 'object'
        ? {
            via: text(raw.basis.via, 'addressed', 40),
            strength: raw.basis.strength === 'inferred' ? 'inferred' : 'explicit',
            policyVersion: Number(raw.basis.policyVersion) || 0,
            rules: Array.isArray(raw.basis.rules) ? raw.basis.rules.map(rule => text(rule, '', 60)).slice(0, 8) : [],
          }
        : undefined,
      dir: text(raw.dir, '', 400),
      report,
      resumedAt: Number(raw.resumedAt) || 0,
    }
  }

  /**
   * Coerce a stored policy. The gate is deterministic, so its shape is small.
   * @param raw - stored policy.
   * @returns Normalized policy.
   */
  normalizePolicy(raw) {
    const mode = raw?.mode === 'auto' ? 'auto' : 'ask'
    const actors = Array.isArray(raw?.actors)
      ? raw.actors.map(actor => text(actor, '', 120)).filter(actor => actor !== '').slice(0, 50)
      : []
    const off = raw?.sources !== null && typeof raw?.sources === 'object' ? raw.sources : undefined
    const sources = {}
    for (const kind of SOURCE_KINDS) {
      sources[kind] = { enabled: off?.[kind]?.enabled !== false }
    }
    return {
      version: Number(raw?.version) || 1,
      mode,
      actors,
      sources,
      updatedAt: Number(raw?.updatedAt) || 0,
    }
  }

  /**
   * Derive a ticket's stage from its lifecycle status and its latest report.
   * The stage is never stored: one source of truth, no drift.
   * @param record - ticket record.
   * @returns One of {@link STAGES}.
   */
  stageOf(record) {
    if (record.status === 'cancelled') return 'cancelled'
    if (record.status === 'failed') return 'failed'
    if (record.status === 'done') return 'done'
    if (record.status === 'proposed') return 'queued'
    switch (record.report?.kind) {
      case 'ready':
      case 'waiting': return 'awaiting-review'
      case 'blocked': return 'blocked'
      case 'failed': return 'failed'
      case 'dropped': return 'done'
      default: return 'working'
    }
  }

  /**
   * Attach the derived stage to a ticket, for a caller that renders it.
   * @param record - ticket record.
   * @returns The ticket with `stage`.
   */
  withStage(record) {
    return { ...record, stage: this.stageOf(record) }
  }

  /**
   * Write down one incoming event, whether or not it starts work.
   * @param entry - trigger summary.
   * @returns The stored record.
   */
  recordTrigger(entry) {
    return {
      id: randomUUID().slice(0, 8),
      at: Date.now(),
      source: text(entry.source, 'http', 40),
      actor: text(entry.actor, '', 120),
      threadKey: text(entry.threadKey, '', 200),
      disposition: text(entry.disposition, 'recorded', 40),
      reason: text(entry.reason, '', 200),
      ticketId: text(entry.ticketId, '', 16),
    }
  }

  /**
   * Validate one bot record.
   * @param raw - untrusted record.
   * @param existing - record being updated, whose identity fields are preserved.
   * @returns Normalized bot, or undefined when the input carries no identity.
   */
  normalizeBot(raw, existing) {
    if (raw === null || typeof raw !== 'object') return undefined
    const name = text(raw.name, existing?.name ?? '', 60)
    if (name === '') return undefined
    const id = existing?.id ?? slugify(text(raw.id, name, 40))
    return {
      id,
      name,
      emoji: text(raw.emoji, existing?.emoji ?? '🤖', 8),
      role: text(raw.role, existing?.role ?? '', 60),
      color: color(raw.color, existing?.color ?? '#5b8def'),
      persona: personaText(raw.persona) || existing?.persona || '',
      // A stored record is a record, not a patch: reading `existing` alone here
      // dropped every Session binding on reload.
      // Derived, never taken from input: a patched `folder` would otherwise let a
      // caller drop an AGENTS.md into any directory on the machine.
      folder: path.join(this.botsDir, id),
      sessionId: typeof raw.sessionId === 'string' && raw.sessionId !== ''
        ? raw.sessionId
        : (typeof existing?.sessionId === 'string' && existing.sessionId !== '' ? existing.sessionId : null),
      chief: existing?.chief === true || raw?.chief === true,
      organized: raw?.organized === true || existing?.organized === true,
      workspaceId: text(raw.workspaceId, existing?.workspaceId ?? '', 200) || undefined,
      createdAt: Number(raw.createdAt) || existing?.createdAt || Date.now(),
      updatedAt: Date.now(),
    }
  }

  /**
   * Create the starter bots described by {@link TEMPLATES}.
   * @param state - roster being seeded.
   */
  seed(state) {
    for (const key of STARTER_IDS) {
      const template = TEMPLATES[key]
      if (template === undefined) continue
      state.bots.push({
        id: key,
        ...template,
        folder: path.join(this.botsDir, key),
        sessionId: null,
        chief: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
    }
  }

  /**
   * Guarantee the chief of staff exists and leads the roster. A person may fire
   * it; the next activation hires it again so dispatch cannot be lost by
   * accident, and its folder keeps any conversation it had.
   */
  ensureChief(state) {
    const index = state.bots.findIndex(bot => bot.chief === true || bot.id === CHIEF_ID)
    if (index !== -1) {
      const [chief] = state.bots.splice(index, 1)
      chief.chief = true
      state.bots.unshift(chief)
      return
    }
    state.bots.unshift({
      id: CHIEF_ID,
      ...CHIEF,
      folder: path.join(this.botsDir, CHIEF_ID),
      sessionId: null,
      chief: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
  }

  /**
   * Write the roster atomically.
   * @param state - roster to persist.
   */
  async write(state) {
    await mkdir(this.root, { recursive: true })
    const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    try {
      await copyFile(this.file, `${this.file}.bak`)
    } catch (error) {
      if (error?.code !== 'ENOENT') this.warn(`bots-team: could not refresh the backup (${String(error?.message ?? error)})`)
    }
    await rename(temporary, this.file)
  }

  /**
   * Materialize a bot folder: the working directory, a `.git` marker that stops
   * instruction discovery from climbing out of it, and the persona file.
   * @param bot - bot whose folder is ensured.
   */
  async ensureFolder(bot) {
    await mkdir(bot.folder, { recursive: true })
    await mkdir(path.join(bot.folder, '.git'), { recursive: true })
    const target = path.join(bot.folder, 'AGENTS.md')
    const body = renderAgentsMd(bot)
    let current
    try {
      current = await readFile(target, 'utf8')
    } catch {}
    if (current !== body) await writeFile(target, body, 'utf8')
  }

  /**
   * Whether the tool call in flight was initiated by the chief of staff's own
   * Session. The ambient initiator carries the calling Agent through the driver
   * chain, which is the only way a shared tool can tell callers apart.
   * @returns true when the chief itself calls `team_assign`.
   */
  isChiefCaller() {
    try {
      const initiator = this.initiator?.()
      const bot = this.botBySession(initiator?.session?.id)
      return bot?.chief === true
    } catch {
      return false
    }
  }

  /**
   * Find the bot a Session belongs to.
   * @param sessionId - session identity.
   * @returns The owning bot, when one is bound to it.
   */
  botBySession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return this.state?.bots.find(bot => bot.sessionId === sessionId)
  }

  /** Public, client-safe projection of the roster. */
  /**
   * Everything the panel and the tools read: roster, policy, tickets, triggers.
   * Tickets carry their derived stage, so no caller recomputes it.
   * @returns A detached snapshot.
   */
  snapshot() {
    const state = this.state ?? { version: TEAM_VERSION, team: { name: 'My team', createdAt: 0 }, bots: [], assignments: [] }
    return {
      version: state.version,
      team: { name: state.team.name },
      dataDir: this.root,
      chiefId: state.bots.find(bot => bot.chief === true)?.id ?? CHIEF_ID,
      workspaceId: this.workspace?.id,
      workspacePath: this.root,
      workspaceTitle: WORKSPACE_TITLE,
      unattended: this.unattended === true,
      policy: this.normalizePolicy(state.policy),
      triggers: (state.triggers ?? []).slice(-20).map(entry => ({ ...entry })),
      effects: (state.effects ?? []).map(entry => ({ ...entry })),
      bots: state.bots.map(bot => ({ ...bot })),
      assignments: state.assignments.map(record => this.withStage(record)),
      templates: Object.entries(TEMPLATES).map(([id, template]) => ({ id, ...template })),
    }
  }

  /**
   * Create one bot.
   * @param input - untrusted bot fields.
   * @returns The created bot.
   */
  async create(input) {
    return this.mutate(async (state) => {
      const template = typeof input.template === 'string' ? TEMPLATES[input.template] : undefined
      const bot = this.normalizeBot({ ...(template ?? {}), ...input }, undefined)
      if (bot === undefined) throw new Error('a bot needs a name')
      if (state.bots.some(existing => existing.id === bot.id)) bot.id = `${bot.id}-${randomUUID().slice(0, 4)}`
      bot.folder = path.join(this.botsDir, bot.id)
      bot.chief = false
      state.bots.push(bot)
      await this.write(state)
      await this.ensureFolder(bot)
      return bot
    })
  }

  /**
   * Update one bot in place and refresh its persona file.
   * @param botId - bot identity.
   * @param input - changed fields.
   * @returns The updated bot.
   */
  async update(botId, input) {
    return this.mutate(async (state) => {
      const index = state.bots.findIndex(bot => bot.id === botId)
      if (index === -1) throw new Error(`unknown bot "${botId}"`)
      const bot = this.normalizeBot({ ...state.bots[index], ...input }, state.bots[index])
      if (bot === undefined) throw new Error('a bot needs a name')
      bot.chief = state.bots[index].chief === true
      state.bots[index] = bot
      await this.write(state)
      await this.ensureFolder(bot)
      return bot
    })
  }

  /**
   * Record the Session a bot's conversation lives in.
   * @param botId - bot identity.
   * @param sessionId - DSH session identity.
   * @returns The updated bot.
   */
  async bind(botId, sessionId) {
    return this.mutate(async (state) => {
      const bot = state.bots.find(candidate => candidate.id === botId)
      if (bot === undefined) throw new Error(`unknown bot "${botId}"`)
      bot.sessionId = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
      // A Session belongs to one bot: clear any other holder, or the persona
      // lookup and the settle watcher would resolve the wrong teammate.
      if (bot.sessionId !== null) {
        for (const other of state.bots) {
          if (other.id !== bot.id && other.sessionId === bot.sessionId) other.sessionId = null
        }
      }
      bot.updatedAt = Date.now()
      await this.write(state)
      return bot
    }).then(async (bot) => {
      await this.organize(bot)
      return bot
    })
  }

  /**
   * Remove one bot from the roster; its folder is kept on disk.
   * @param botId - bot identity.
   * @returns The removed identity.
   */
  async remove(botId) {
    return this.mutate(async (state) => {
      const index = state.bots.findIndex(bot => bot.id === botId)
      if (index === -1) throw new Error(`unknown bot "${botId}"`)
      const [removed] = state.bots.splice(index, 1)
      for (const record of state.assignments) {
        if (record.botId !== removed.id) continue
        if (record.status === 'proposed') { record.status = 'cancelled'; record.finishedAt = Date.now() }
        if (record.status === 'sent') {
          record.status = 'cancelled'
          record.finishedAt = Date.now()
          record.error = 'the bot was removed before this finished'
        }
      }
      await this.write(state)
      return { id: removed.id, folder: removed.folder, chief: removed.chief === true }
    })
  }

  /**
   * Give a bot a conversation without sending it anything: create the Session in
   * the team Workspace, bind it, and let `organize` name and file it. The panel
   * does this through `sessions.create`; this path exists for callers that only
   * have the Host (a dispatch from an agent, a script, a test).
   * @param botId - bot identity.
   * @returns The bot with a Session bound.
   */
  async openSession(botId) {
    await this.load()
    const bot = this.state?.bots.find(candidate => candidate.id === botId)
    if (bot === undefined) throw new Error(`unknown bot "${botId}"`)
    if (typeof bot.sessionId === 'string' && bot.sessionId !== '') return bot
    const pending = this.opening.get(botId)
    if (pending !== undefined) return pending
    // Create the conversation through the same Host path the browser uses, so the
    // Session gets the profile's tool composition, preset, and model route. Mints
    // an agent by hand instead and you get a Session with no tools at all.
    const controller = this.sessionController
    if (controller === undefined || typeof controller.create !== 'function') {
      throw new Error('this profile cannot create a Session from the Host')
    }
    const creation = this.createAndBind(botId, controller)
    this.opening.set(botId, creation)
    try {
      return await creation
    } finally {
      if (this.opening.get(botId) === creation) this.opening.delete(botId)
    }
  }

  /**
   * Create one bot's Session through the Host controller and bind it.
   * @param botId - bot identity.
   * @param controller - session controller service.
   * @returns The stored bot record.
   */
  async createAndBind(botId, controller) {
    const created = await controller.create({ cwd: this.root })
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('the session controller returned no Session')
    }
    await this.bind(botId, sessionId)
    // `bind` runs `organize`, which persists the title and the grouping; hand back
    // the record as stored rather than the pre-organize copy.
    return this.state?.bots.find(candidate => candidate.id === botId) ?? bot
  }

  /**
   * Start a bot over: archive the conversation it owns and clear the binding, so
   * the next message creates a fresh Session in the team Workspace. The archived
   * conversation stays recoverable in the session archive.
   * @param botId - bot identity.
   * @returns The bot with no Session bound.
   */
  async restart(botId) {
    await this.load()
    const bot = this.state?.bots.find(candidate => candidate.id === botId)
    if (bot === undefined) throw new Error(`unknown bot "${botId}"`)
    const sessionId = bot.sessionId
    if (typeof sessionId === 'string' && sessionId !== '') {
      try {
        // A bot that is mid-task refuses an archive unless its work is stopped;
        // starting over is exactly the case where stopping is intended.
        await this.workspaces?.archiveSession?.(sessionId, { stopActivity: true })
      } catch (error) {
        this.warn(`bots-team: could not archive ${bot.name}'s conversation (${String(error?.message ?? error)})`)
      }
    }
    return this.mutate(async (state) => {
      const stored = state.bots.find(candidate => candidate.id === botId)
      stored.sessionId = null
      stored.organized = false
      stored.updatedAt = Date.now()
      // The archived conversation took its running task with it, so stop
      // reporting that task as in flight until the next restart reconciles it.
      for (const record of state.assignments) {
        if (record.botId === stored.id && record.status === 'sent') {
          record.status = 'cancelled'
          record.finishedAt = Date.now()
          record.error = 'the conversation was archived before this finished'
        }
      }
      await this.write(state)
      return stored
    }).then((stored) => {
      // The archived conversation's agent has no owner left; release it so a
      // restart does not accumulate one live agent per bot.
      if (typeof sessionId === 'string' && sessionId !== '') this.releaseHandle(sessionId)
      return stored
    })
  }

  /**
   * Record one or more proposed assignments without delivering them.
   * @param items - `{ botId, task }` records.
   * @param source - who proposed: `chief`, `agent`, or `panel`.
   * @returns The created records.
   */
  async propose(items, source) {
    return this.mutate(async (state) => {
      // Validate the whole batch first: a bad row used to leave the earlier rows
      // in memory while the write never happened, so `snapshot()` showed
      // assignments that did not exist on disk.
      const planned = items.map(item => {
        const bot = state.bots.find(candidate => candidate.id === String(item?.botId ?? ''))
        if (bot === undefined) throw new Error(`unknown bot "${String(item?.botId ?? '')}"`)
        const task = text(item?.task, '', 4000)
        if (task === '') throw new Error('an assignment needs a task')
        return { bot, task }
      })
      const created = []
      for (const { bot, task } of planned) {
        const record = {
          id: randomUUID().slice(0, 8),
          botId: bot.id,
          botName: bot.name,
          task,
          status: 'proposed',
          source: typeof source === 'string' ? source : 'chief',
          createdAt: Date.now(),
          sentAt: null,
          finishedAt: null,
          error: '',
        }
        state.assignments.push(record)
        created.push(record)
      }
      state.assignments = state.assignments.slice(-ASSIGNMENT_LIMIT)
      await this.write(state)
      return created
    })
  }

  /**
   * Deliver one proposed assignment into its bot's Session.
   * @param id - assignment identity.
   * @returns The updated record.
   */
  async dispatch(id) {
    // Claim first, deliver second. Delivery resumes an agent and can take
    // seconds, so a second click (or the chief and the panel at once) used to
    // pass the same `proposed` check and send the task twice.
    let record = await this.mutate(async (state) => {
      const candidate = state.assignments.find(entry => entry.id === id)
      if (candidate === undefined) throw new Error(`unknown assignment "${id}"`)
      if (candidate.status !== 'proposed' && candidate.status !== 'failed') {
        throw new Error(`assignment "${id}" is ${candidate.status}, not waiting`)
      }
      candidate.status = 'sent'
      candidate.sentAt = Date.now()
      candidate.finishedAt = null
      candidate.error = ''
      await this.write(state)
      return { ...candidate }
    })
    const bot = this.state?.bots.find(candidate => candidate.id === record.botId)
    try {
      if (this.deliver === undefined) throw new Error('dispatch is unavailable in this profile')
      if (bot === undefined) throw new Error(`unknown bot "${record.botId}"`)
      if (typeof bot.sessionId !== 'string' || bot.sessionId === '') {
        throw new Error(`${bot.name} has no session yet; open its chat once, then dispatch`)
      }
      // Isolation: each ticket gets its own directory, created before delivery
      // and named in the task text, so two tickets cannot write over each other.
      const dir = path.join(this.root, 'work', bot.id, record.id)
      await mkdir(dir, { recursive: true })
      const stamped = await this.mutate(async (state) => {
        const entry = state.assignments.find(candidate => candidate.id === record.id)
        if (entry !== undefined) {
          entry.dir = dir
          await this.write(state)
        }
        return entry === undefined ? record : { ...entry }
      })
      record = { ...record, ...stamped }
      const task = record.dir === ''
        ? record.task
        : `${record.task}\n\n（工作目录：${record.dir}。产出与临时文件放这里，不要写到名册根目录。）`
      await this.deliver(bot, { ...record, task })
    } catch (error) {
      const message = String(error?.message ?? error)
      // A bot with no conversation is a recoverable hold: keep the ticket and
      // retry it, instead of failing work a person would have to re-file.
      if (/has no session yet/u.test(message)) {
        // Persist the hold: the claim already wrote `sent`, and leaving it there
        // would make the retry look like a second dispatch of running work.
        const held = await this.transition(record.id, ['sent'], 'proposed', message, true)
        await this.enqueueEffect('deliver', { ticketId: record.id })
        return { ...held, stage: 'queued', error: message }
      }
      return this.settle(record.id, 'failed', message)
    }
    const delivered = this.state?.assignments.find(entry => entry.id === record.id) ?? record
    return this.withStage(delivered)
  }

  /**
   * Deliver every open proposal. One unreachable bot settles itself as failed
   * and the rest still go out.
   * @returns The records after delivery.
   */
  async dispatchAll() {
    await this.load()
    const open = (this.state?.assignments ?? []).filter(record => record.status === 'proposed')
    const results = []
    for (const record of open) {
      // One row that can no longer be dispatched must not abort the batch.
      try {
        results.push(await this.dispatch(record.id))
      } catch (error) {
        const failed = await this.settle(record.id, 'failed', String(error?.message ?? error)).catch(() => undefined)
        if (failed !== undefined) results.push(failed)
      }
    }
    return results
  }

  /**
   * Drop every open proposal without sending it.
   * @returns The records after cancellation.
   */
  async cancelAll() {
    await this.load()
    const open = (this.state?.assignments ?? []).filter(record => record.status === 'proposed')
    const results = []
    for (const record of open) results.push(await this.settle(record.id, 'cancelled'))
    return results
  }

  /**
   * Record a proposal and deliver it immediately (the panel's own click is the
   * confirmation).
   * @param botId - bot identity.
   * @param task - task text.
   * @returns The record after delivery.
   */
  async assignNow(botId, task) {
    const [record] = await this.propose([{ botId, task }], 'panel')
    return this.dispatch(record.id)
  }

  /**
   * The gate and the intake in one place: the only writer of triggers.
   *
   * A trigger is refused for a disabled source or an actor outside the allow
   * list; otherwise it attaches to its thread, resumes an ended ticket on that
   * thread, or opens a new ticket. In `ask` mode the ticket waits for a person;
   * in `auto` mode it is dispatched at once.
   * @param input - { source, actor, text, threadKey?, botId?, title? }.
   * @returns { disposition, reason, ticket? }.
   */
  async acceptTrigger(input) {
    const source = text(input?.source, 'http', 40)
    const actor = text(input?.actor, '', 120)
    const body = text(input?.text, '', 4000)
    const threadKey = text(input?.threadKey, '', 200) || `${source}:${randomUUID().slice(0, 8)}`
    const wantedBot = text(input?.botId, '', 60)
    const invalid = !SOURCE_KINDS.includes(source)
      ? `unknown source "${source}"`
      : (body === '' ? 'empty trigger text' : '')
    if (invalid !== '') return this.noteTrigger({ source, actor, threadKey, disposition: 'refused', reason: invalid })

    // Everything that touches the store happens inside this one mutation; what
    // needs another mutation (dispatch, a follow-up turn) is returned as a plan
    // and run after it, or `mutate` would wait on itself and never return.
    const plan = await this.mutate(async (state) => {
      const policy = this.normalizePolicy(state.policy)
      const refusal = policy.sources[source]?.enabled === false
        ? `source "${source}" is off`
        : (policy.actors.length > 0 && !policy.actors.includes(actor)
            ? `actor "${actor || 'unknown'}" is not allowed`
            : '')
      const record = this.recordTrigger({ source, actor, threadKey, disposition: 'accepted', reason: refusal })
      if (refusal !== '') {
        record.disposition = 'refused'
        state.triggers = [...state.triggers, record].slice(-TRIGGER_LIMIT)
        await this.write(state)
        return { disposition: 'refused', reason: refusal, trigger: record }
      }

      // A thread with a live ticket receives the text as extra input; one with an
      // ended ticket resumes it; otherwise a new ticket is opened.
      const onThread = state.assignments.filter(entry => entry.threadKey === threadKey)
      const live = onThread.find(entry => entry.status === 'proposed' || entry.status === 'sent')
      state.triggers = [...state.triggers, record].slice(-TRIGGER_LIMIT)
      if (live !== undefined) {
        live.task = text(`${live.task}\n\n${body}`, live.task, 4000)
        live.report = undefined
        live.basis = live.basis ?? { via: 'followup', strength: 'explicit', policyVersion: policy.version, rules: [] }
        record.disposition = 'fanned-out'
        record.ticketId = live.id
        await this.write(state)
        return {
          disposition: 'fanned-out',
          ticket: this.withStage(live),
          // A ticket already in the bot's hands has to hear about the addition.
          followup: live.status === 'sent' ? { botId: live.botId, ticket: this.withStage(live), text: body } : undefined,
        }
      }
      const ended = onThread.filter(entry => entry.status === 'done' || entry.status === 'failed' || entry.status === 'cancelled').at(-1)
      if (ended !== undefined) {
        ended.status = 'proposed'
        ended.finishedAt = null
        ended.error = ''
        ended.report = undefined
        ended.task = text(`${ended.task}\n\n${body}`, body, 4000)
        ended.resumedAt = Date.now()
        ended.basis = ended.basis ?? { via: 'followup', strength: 'explicit', policyVersion: policy.version, rules: [] }
        record.disposition = 'resumed'
        record.ticketId = ended.id
        await this.write(state)
        return { disposition: 'resumed', ticket: this.withStage(ended), dispatch: policy.mode === 'auto' ? ended.id : undefined }
      }

      const bot = state.bots.find(candidate => candidate.id === wantedBot)
        ?? state.bots.find(candidate => candidate.id !== CHIEF_ID)
      if (bot === undefined) {
        record.disposition = 'refused'
        record.reason = 'no bot to do the work'
        await this.write(state)
        return { disposition: 'refused', reason: record.reason }
      }
      const ticket = this.normalizeTicket({
        id: randomUUID().slice(0, 8),
        botId: bot.id,
        botName: bot.name,
        task: body,
        title: text(input?.title, body.split('\n')[0], 90),
        status: 'proposed',
        source,
        threadKey,
        actor,
        basis: { via: 'addressed', strength: 'explicit', policyVersion: policy.version, rules: [] },
        dir: path.join(this.root, 'work', bot.id, 'pending'),
        createdAt: Date.now(),
      })
      state.assignments = [...state.assignments, ticket].slice(-ASSIGNMENT_LIMIT)
      record.ticketId = ticket.id
      await this.write(state)
      return {
        disposition: policy.mode === 'auto' ? 'dispatched' : 'queued',
        ticket: this.withStage(ticket),
        dispatch: policy.mode === 'auto' ? ticket.id : undefined,
      }
    })

    if (plan.followup !== undefined) await this.deliverFollowup(plan.followup)
    if (plan.dispatch !== undefined) return { disposition: 'dispatched', ticket: this.withStage(await this.dispatch(plan.dispatch)) }
    return { disposition: plan.disposition, reason: plan.reason, trigger: plan.trigger, ticket: plan.ticket }
  }

  /**
   * Deliver an addition to a ticket the bot is already holding, and warn rather
   * than throw: the ticket itself is already recorded.
   * @param followup - { botId, ticket, text }.
   */
  async deliverFollowup(followup) {
    await this.load()
    const bot = this.state?.bots.find(candidate => candidate.id === followup.botId)
    if (bot === undefined || this.deliver === undefined) return
    if (typeof bot.sessionId !== 'string' || bot.sessionId === '') return
    try {
      await this.deliver(bot, { ...followup.ticket, task: `同一张工单的补充输入：\n${followup.text}` })
    } catch (error) {
      this.warn(`bots-team: could not deliver a follow-up (${String(error?.message ?? error)})`)
    }
  }

  /**
   * Record a trigger that never reached the mutation queue.
   * @param entry - trigger summary.
   * @returns A result shaped like {@link acceptTrigger}.
   */
  async noteTrigger(entry) {
    const record = this.recordTrigger({ ...entry, disposition: 'refused' })
    await this.mutate(async (state) => {
      state.triggers.push(record)
      state.triggers = state.triggers.slice(-TRIGGER_LIMIT)
      await this.write(state)
    })
    return { disposition: 'refused', reason: record.reason, trigger: record }
  }

  /**
   * File a report against the ticket a bot is working on.
   * @param botId - reporting bot.
   * @param report - { kind, summary }.
   * @returns The ticket with its derived stage.
   */
  async reportTicket(botId, report) {
    const kind = REPORT_KINDS.includes(report?.kind) ? report.kind : 'progress'
    return this.mutate(async (state) => {
      const owned = state.assignments
        .filter(record => record.botId === botId && record.status === 'sent')
        .at(-1)
      if (owned === undefined) throw new Error('this bot has no ticket in flight')
      owned.report = { kind, summary: text(report?.summary, '', 1200), at: Date.now() }
      if (kind === 'dropped') {
        owned.status = 'done'
        owned.finishedAt = Date.now()
      }
      if (kind === 'failed') {
        owned.status = 'failed'
        owned.finishedAt = Date.now()
        owned.error = owned.report.summary || 'the bot reported failure'
      }
      await this.write(state)
      return this.withStage(owned)
    })
  }

  /**
   * Stop a ticket: a person's decision, which also clears any queued delivery.
   * @param id - ticket id.
   * @param reason - why it was stopped.
   * @returns The ticket.
   */
  async stopTicket(id, reason) {
    const stopped = await this.transition(id, ['proposed', 'sent'], 'cancelled', text(reason, 'stopped by a person', 300), true)
    return this.withStage(stopped)
  }

  /**
   * Put a blocked or failed ticket back in the queue for another attempt.
   * @param id - ticket id.
   * @returns The ticket.
   */
  async retryTicket(id) {
    // The check belongs inside the mutation: between a separate read and this
    // write, a dispatch can claim the record and the retry would re-queue work
    // that is already running.
    const retried = await this.transition(id, ['failed', 'cancelled'], 'proposed', '', true)
    return this.withStage(retried)
  }

  /**
   * Update the policy and bump its version. A change never revokes a live
   * ticket: the version it was accepted under stays on the record.
   * @param patch - partial policy.
   * @returns The stored policy.
   */
  async setPolicy(patch) {
    return this.mutate(async (state) => {
      const current = this.normalizePolicy(state.policy)
      const next = this.normalizePolicy({
        ...current,
        ...patch,
        version: current.version + 1,
        updatedAt: Date.now(),
      })
      // A version of zero means "never written"; the first real save is version 1.
      if (next.version < 2) next.version = 1
      state.policy = next
      await this.write(state)
      return next
    })
  }

  /**
   * Queue one durable effect. Delivery is attempted inline first; this covers the
   * case where it failed or the Host stopped between accepting and handing over.
   * @param kind - effect kind (currently `deliver`).
   * @param payload - effect data.
   * @returns The stored effect.
   */
  async enqueueEffect(kind, payload) {
    return this.mutate(async (state) => {
      const effect = {
        id: randomUUID().slice(0, 8),
        kind: text(kind, 'deliver', 40),
        payload: payload ?? {},
        attempts: 0,
        dueAt: Date.now(),
        lastError: '',
      }
      state.effects = [...(state.effects ?? []), effect].slice(-50)
      await this.write(state)
      return effect
    })
  }

  /**
   * Run the effects whose backoff has elapsed. A failure doubles the wait up to
   * one minute and keeps the effect; success removes it.
   * @returns How many effects ran and how many remain.
   */
  async runEffects() {
    await this.load()
    const due = (this.state?.effects ?? []).filter(effect => effect.dueAt <= Date.now())
    let ran = 0
    for (const effect of due) {
      ran += 1
      try {
        if (effect.kind === 'deliver') {
          await this.dispatch(String(effect.payload?.ticketId ?? ''))
        }
        await this.mutate(async (state) => {
          state.effects = (state.effects ?? []).filter(entry => entry.id !== effect.id)
          await this.write(state)
        })
      } catch (error) {
        const message = String(error?.message ?? error)
        // A ticket that is no longer waiting (stopped, finished, or already
        // dispatched) can never be delivered by retrying: drop the effect.
        const hopeless = /not waiting|unknown assignment|is cancelled|is done/u.test(message)
        await this.mutate(async (state) => {
          if (hopeless) {
            state.effects = (state.effects ?? []).filter(candidate => candidate.id !== effect.id)
            await this.write(state)
            return
          }
          const entry = (state.effects ?? []).find(candidate => candidate.id === effect.id)
          if (entry !== undefined) {
            entry.attempts = Number(entry.attempts ?? 0) + 1
            entry.lastError = message.slice(0, 300)
            entry.dueAt = Date.now() + Math.min(60_000, 2 ** Math.min(entry.attempts, 5) * 1000)
          }
          await this.write(state)
        })
      }
    }
    return { ran, remaining: (this.state?.effects ?? []).length }
  }

  /**
   * Rebase the policy version after loading, so a save is always visible in polls.
   * @returns The current policy.
   */
  policy() {
    return this.normalizePolicy(this.state?.policy)
  }

  /**
   * Persist one status transition.
   * @param id - assignment identity.
   * @param status - next status.
   * @param error - failure reason for `failed`.
   * @returns The updated record.
   */
  settle(id, status, error) {
    return this.transition(id, undefined, status, error)
  }

  /**
   * Move one assignment, refusing to leave a terminal state. A background waiter
   * can fire after the record was cancelled or reopened, and without this guard a
   * late `done` would overwrite the person's decision.
   * @param id - assignment identity.
   * @param allowed - accepted current statuses, or undefined for any.
   * @param status - next status.
   * @param error - failure reason for `failed`.
   * @returns The record after the transition.
   */
  transition(id, allowed, status, error, force = false) {
    const TERMINAL = ['done', 'failed', 'cancelled']
    return this.mutate(async (state) => {
      const record = state.assignments.find(candidate => candidate.id === String(id))
      if (record === undefined) throw new Error(`unknown assignment "${id}"`)
      if (allowed !== undefined && !allowed.includes(record.status)) {
        throw new Error(`assignment is ${record.status}, not ${allowed.join(' or ')}`)
      }
      // A person asking for a reopen may leave `failed`; nothing automatic may.
      if (!force && TERMINAL.includes(record.status) && record.status !== status) return record
      record.status = status
      if (status === 'sent') record.sentAt = Date.now()
      if (status === 'proposed') { record.error = ''; record.finishedAt = null }
      if (TERMINAL.includes(status)) record.finishedAt = Date.now()
      if (typeof error === 'string' && error !== '') record.error = error
      await this.write(state)
      return record
    })
  }

  /**
   * Wake a bot's Session with one task. The message is attributed to this
   * plugin's own source kind, which consumers fall through as an ordinary user
   * message, so the bot reads it as an instruction from its owner.
   * @param bot - target bot with a bound Session.
   * @param record - assignment being delivered.
   */
  async wake(bot, record) {
    const sessionId = bot.sessionId
    let agent = this.agentFor(sessionId)
    if (agent === undefined) {
      const pending = this.waking.get(sessionId)
      const handle = pending ?? this.resume(sessionId)
      this.waking.set(sessionId, handle)
      try {
        agent = await handle
      } finally {
        if (this.waking.get(sessionId) === handle) this.waking.delete(sessionId)
      }
    }
    if (agent === undefined || typeof agent.followup !== 'function') {
      throw new Error(`could not wake ${bot.name}`)
    }
    agent.followup({
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text: record.task }],
      source: { kind: 'team-assign' },
    })
    // A dispatched task settles when the bot stops working. `whenIdle` alone is
    // not enough: the turn is queued asynchronously, so asking immediately
    // resolves against the idle agent that has not started yet and every
    // dispatch looks finished in milliseconds.
    void this.settleWhenQuiet(agent, record)
      .catch(error => this.settle(record.id, 'failed', String(error?.message ?? error)).catch(() => {}))
  }

  /**
   * Wait for a dispatched task to start, then for the agent to go quiet, and
   * record the outcome. Waiting never blocks the caller.
   * @param agent - live agent that received the task.
   * @param record - assignment being delivered.
   */
  async settleWhenQuiet(agent, record) {
    const turnBefore = this.turnOf(agent)
    const deadline = Date.now() + 120_000
    let started = false
    while (Date.now() < deadline) {
      // The Host may unload this plugin mid-wait; stop instead of writing to a
      // roster nobody owns any more.
      if (this.lifetime?.aborted === true) return
      if (agent.status !== 'idle') { started = true; break }
      const turn = this.turnOf(agent)
      if (typeof turn === 'number' && typeof turnBefore === 'number' && turn > turnBefore) { started = true; break }
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    if (!started) {
      await this.settle(record.id, 'failed', 'the bot never started working')
      return
    }
    const racing = await Promise.race([
      Promise.resolve(agent.whenIdle?.()).then(() => 'idle'),
      new Promise(resolve => {
        const timer = setTimeout(() => resolve('timeout'), 30 * 60_000)
        timer.unref?.()
      }),
    ])
    if (racing !== 'idle' || this.lifetime?.aborted === true) return
    await this.settle(record.id, 'done')
  }

  /**
   * Read the current turn number from a live agent.
   * @param agent - live agent.
   * @returns The turn counter, when the projection is available.
   */
  turnOf(agent) {
    try {
      const session = agent?.session
      if (session === undefined) return undefined
      const boundary = this.agents?.turnBoundaryOf?.(session)
      const turn = boundary?.turn ?? boundary?.lastTurn
      return typeof turn === 'number' ? turn : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Settle assignments a previous Host left in flight. A record written as
   * `sent` and then orphaned by a restart used to stay in flight forever, so
   * `team_status` kept reporting work that nothing was doing.
   *
   * A live, running agent is left alone; a live idle agent counts as finished;
   * anything without an agent records why it never completed.
   */
  async reconcileSent() {
    await this.load()
    const records = (this.state?.assignments ?? []).filter(record => record.status === 'sent')
    for (const record of records) {
      const bot = this.state?.bots.find(candidate => candidate.id === record.botId)
      const agent = typeof bot?.sessionId === 'string' ? this.agentFor(bot.sessionId) : undefined
      if (agent !== undefined && agent.status !== 'idle') continue
      if (agent !== undefined) {
        // A report that asks for a person survives the restart: marking it done
        // would silently drop work that was waiting on an answer.
        const waiting = record.report?.kind === 'ready' || record.report?.kind === 'waiting' || record.report?.kind === 'blocked'
        if (!waiting) await this.settle(record.id, 'done')
        continue
      }
      // The Host died with this ticket in flight. Hand it back with a recovery
      // note instead of pretending it finished: the directory and the session
      // survived, so the bot can pick the work up where it stopped.
      if (bot !== undefined && typeof bot.sessionId === 'string' && bot.sessionId !== '') {
        try {
          await this.deliver(bot, {
            ...record,
            task: `你有一张未完成的工单（Host 重启前在跑）：\n${record.task}`,
          })
          continue
        } catch (error) {
          await this.settle(record.id, 'failed', `the Host restarted and the recovery note could not be delivered: ${String(error?.message ?? error)}`)
          continue
        }
      }
      await this.settle(record.id, 'failed', 'the Host restarted before this finished')
    }
  }

  /**
   * Give a bound bot a home: a Workspace named after it over its own folder,
   * the Session attached to that Workspace, and the Session titled with the
   * bot's name. Without this a bot's Session lands in the sidebar's ungrouped
   * list as an untitled conversation.
   * @param bot - bot with a bound Session.
   */
  async organize(bot) {
    const sessionId = bot.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return
    try {
      const workspace = await this.ensureWorkspace()
      if (workspace !== undefined) {
        const attached = Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)
        // A Session created before the team Workspace existed keeps its own cwd
        // and cannot be attached; it stays readable in the session list.
        if (!attached) await workspace.attachSession?.(sessionId)
      }
    } catch (error) {
      this.warn(`bots-team: could not group ${bot.name} (${String(error?.message ?? error)})`)
    }
    if (bot.organized === true) return
    try {
      let session = this.sessions?.get?.(sessionId)
      if (session === undefined) {
        await this.resume(sessionId)
        session = this.sessions?.get?.(sessionId)
      }
      if (session !== undefined) this.sessionTitle?.rename?.(session, bot.name)
      await this.mutate(async (state) => {
        const stored = state.bots.find(candidate => candidate.id === bot.id)
        if (stored !== undefined) stored.organized = true
        await this.write(state)
      })
    } catch (error) {
      this.warn(`bots-team: could not title ${bot.name}'s session (${String(error?.message ?? error)})`)
    }
  }

  /**
   * Resolve the one Workspace the team shares: the roster's own directory, so
   * every bot Session has the same working directory and the same home.
   * @returns The Workspace, when the profile has a registry.
   */
  async ensureWorkspace() {
    if (this.workspace !== undefined) return this.workspace
    const registry = this.workspaces
    if (registry === undefined || typeof registry.create !== 'function') return undefined
    const existing = typeof registry.resolveByPath === 'function'
      ? await registry.resolveByPath(this.root)
      : undefined
    // Only a Workspace this plugin creates gets the plugin's name; one the person
    // renamed keeps their title across restarts.
    const workspace = existing ?? (await registry.create(this.root, WORKSPACE_TITLE))
    if (workspace === undefined) return undefined
    if (existing === undefined && workspace.title !== WORKSPACE_TITLE) await workspace.setTitle?.(WORKSPACE_TITLE)
    this.workspace = workspace
    return workspace
  }

  /**
   * Delete Workspaces that earlier versions created for a single bot folder.
   * Scoped to paths under this roster's own directory, so no other Workspace is
   * ever considered; the shared Workspace sits exactly at the root and is kept.
   */
  async prunePerBotWorkspaces() {
    const registry = this.workspaces
    if (registry === undefined || typeof registry.list !== 'function' || typeof registry.delete !== 'function') return
    let root = this.root
    try {
      root = await realpath(this.root)
    } catch {}
    const prefix = `${root}${path.sep}`
    for (const workspace of registry.list()) {
      const workspacePath = workspace?.path
      if (typeof workspacePath !== 'string') continue
      if (workspacePath === root || !workspacePath.startsWith(prefix)) continue
      try {
        await registry.delete(workspace.id)
      } catch (error) {
        this.warn(`bots-team: could not drop a per-bot workspace (${String(error?.message ?? error)})`)
      }
    }
  }

  /**
   * Group and title every bot that already has a Session, once. A bot hired
   * later is organized when its Session is bound.
   */
  async migrate() {
    await this.load()
    for (const bot of [...(this.state?.bots ?? [])]) {
      if (typeof bot.sessionId !== 'string' || bot.sessionId === '') continue
      if (bot.organized === true) continue
      await this.organize(bot)
    }
  }

  /**
   * Look up one live agent for a session.
   * @param sessionId - session identity.
   * @returns The agent, when one is running.
   */
  agentFor(sessionId) {
    try {
      return this.agents?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * Resume a persisted Session into a live agent.
   * @param sessionId - session identity.
   * @returns The agent.
   */
  async resume(sessionId) {
    const handle = await this.agents.resume({ resumeSessionId: sessionId })
    if (handle?.dispose !== undefined) {
      if (this.handles === undefined) this.handles = new Map()
      // A resumed Session gets a fresh handle; the previous one owns the old
      // driver and must be released or every resume leaks an agent.
      this.releaseHandle(sessionId)
      this.handles.set(sessionId, handle)
    }
    const agent = handle?.agent ?? handle
    if (agent === undefined) throw new Error('resume returned no agent')
    return agent
  }

  /**
   * Dispose the handle a Session was resumed through, if this store owns one.
   * @param sessionId - session identity.
   */
  releaseHandle(sessionId) {
    const handle = this.handles?.get(sessionId)
    if (handle === undefined) return
    this.handles.delete(sessionId)
    try { handle.dispose?.() } catch (error) { this.warn(`bots-team: could not release a Session handle (${String(error?.message ?? error)})`) }
  }
}

/**
 * Answer one API call.
 *
 * `dispatch` is transport-free so a test can call it directly; `handle` adapts
 * it to the raw Node request pair the web server hands a named route. A named
 * route's `resource` form only sees GET and HEAD, which is why roster writes and
 * delivery travel through a handler instead.
 *
 * @param request - method, pathname, header lookup, and raw body text.
 * @param store - roster store.
 * @param options - `admittedByHost` marks a request the Host's admission layer
 * already settled, whose allowlist then replaces the local fence.
 * @returns status and JSON body.
 */
async function dispatchRequest(request, store, options = {}) {
  const route = request.pathname.slice(API_PREFIX.length) || '/state'
  const reply = (status, body) => ({ status, body })
  const header = name => request.header(name) ?? ''
  // A page on another site must not reach this roster, and a body is accepted
  // only as JSON, so a plain form post cannot write. The Host's own admission
  // layer is the stronger fence where a browser carrier mounts one, and a route
  // it settled must not be second-guessed by this loopback check — the carrier
  // may legitimately serve a declared trusted authority.
  if (options.admittedByHost !== true) {
    const refused = admit(request)
    if (refused !== undefined) return reply(refused.status, refused.body)
  }
  try {
    if (route === '/state' || route === '/state/') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return reply(405, { ok: false, error: 'GET only' })
      await store.load()
      return reply(200, { ok: true, state: store.snapshot() })
    }
    if (route === '/bots' || route === '/bots/') {
      if (request.method !== 'POST') return reply(405, { ok: false, error: 'POST only' })
      const mediaType = header('content-type').split(';')[0].trim().toLowerCase()
      if (mediaType !== 'application/json') return reply(415, { ok: false, error: 'expected application/json' })
      let body
      try {
        body = request.body === '' ? {} : JSON.parse(request.body)
      } catch {
        return reply(400, { ok: false, error: 'malformed JSON body' })
      }
      await store.load()
      const op = String(body?.op ?? '')
      let result
      if (op === 'create') result = { bot: await store.create(body.bot ?? {}) }
      else if (op === 'update') result = { bot: await store.update(String(body.botId ?? ''), body.patch ?? {}) }
      else if (op === 'delete') result = { removed: await store.remove(String(body.botId ?? '')) }
      else if (op === 'bind') result = { bot: await store.bind(String(body.botId ?? ''), body.sessionId) }
      // Roster operations.
      else if (op === 'propose') result = { assignments: await store.propose(normalizeItems(body), String(body.source ?? 'panel')) }
      else if (op === 'dispatch') result = { assignment: await store.dispatch(String(body.assignmentId ?? '')) }
      else if (op === 'assign') result = { assignment: await store.assignNow(String(body.botId ?? ''), String(body.task ?? '')) }
      else if (op === 'cancel') result = { ticket: await store.stopTicket(String(body.assignmentId ?? body.ticketId ?? ''), 'cancelled from the queue') }
      else if (op === 'dispatchAll') {
        const dispatched = await store.dispatchAll()
        result = {
          dispatched,
          sent: dispatched.filter(record => record.status === 'sent').length,
          failed: dispatched.filter(record => record.status === 'failed').length,
        }
      }
      else if (op === 'cancelAll') result = { cancelled: await store.cancelAll() }
      else if (op === 'reopen') result = { ticket: await store.retryTicket(String(body.assignmentId ?? body.ticketId ?? '')) }
      else if (op === 'restart') result = { bot: await store.restart(String(body.botId ?? '')) }
      else if (op === 'open') result = { bot: await store.openSession(String(body.botId ?? '')) }
      // Ticket operations: intake, reports, lifecycle, policy.
      else if (op === 'trigger') {
        const outcome = await store.acceptTrigger({
          source: body.source ?? 'http',
          actor: body.actor ?? '',
          text: body.text ?? '',
          threadKey: body.threadKey,
          botId: body.botId,
          title: body.title,
        })
        if (outcome.disposition === 'refused') result = { refused: true, reason: outcome.reason, trigger: outcome.trigger }
        else result = { disposition: outcome.disposition, ticket: outcome.ticket }
      }
      else if (op === 'report') result = { ticket: await store.reportTicket(String(body.botId ?? ''), body.report ?? body) }
      else if (op === 'stop') result = { ticket: await store.stopTicket(String(body.ticketId ?? body.assignmentId ?? ''), body.reason) }
      else if (op === 'retry') result = { ticket: await store.retryTicket(String(body.ticketId ?? '')) }
      else if (op === 'policy') result = { policy: await store.setPolicy(body.patch ?? body) }
      else if (op === 'runEffects') result = await store.runEffects()
      else return reply(400, { ok: false, error: `unknown op "${op}"` })
      // `assignment` and `ticket` are the same record. Both keys carry it so an
      // older caller and a newer one cannot drift apart.
      if (result.ticket !== undefined) result = { ...result, assignment: result.ticket }
      return reply(200, { ok: true, ...result, state: store.snapshot() })
    }
    return reply(404, { ok: false, error: `no route ${route}` })
  } catch (error) {
    return reply(statusOf(error), { ok: false, error: String(error?.message ?? error) })
  }
}

/**
 * Map a thrown message onto an HTTP status. The store throws plain Errors, so the
 * wording is the only signal; anything unrecognised stays a server error rather
 * than being dressed up as the caller's fault.
 * @param error - thrown value.
 * @returns 404 for an unknown id, 409 for a state conflict, 400 for bad input.
 */
function statusOf(error) {
  const message = String(error?.message ?? error)
  if (/^unknown /u.test(message)) return 404
  if (/, not (waiting|failed|proposed|sent|done|cancelled|failed or cancelled)/u.test(message)) return 409
  if (/needs a |is not allowed|is off|empty |unknown source|no bot to do the work/u.test(message)) return 400
  return 500
}

/**
 * Accept either a single item or an `items` list from the panel.
 * @param body - parsed request body.
 * @returns Normalized proposals.
 */
function normalizeItems(body) {
  const items = Array.isArray(body?.items) ? body.items : [{ botId: body?.botId, task: body?.task }]
  return items.map(item => ({ botId: String(item?.botId ?? ''), task: String(item?.task ?? '') }))
}

/** Largest request body accepted, in bytes. */
const MAX_BODY_BYTES = 256 * 1024

/**
 * Read a request body as UTF-8 text, bounded so a stray client cannot grow the
 * process.
 * @param source - Node readable request.
 * @returns Body text.
 */
async function readBody(source) {
  const chunks = []
  let size = 0
  for await (const chunk of source) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Host names that count as the machine itself. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/**
 * Reject a request before any work happens: only the loopback name may reach
 * this endpoint, and a write must arrive as a same-origin JSON POST.
 * @param request - transport-free request view.
 * @returns The rejection, or undefined when the request may proceed.
 */
function admit(request) {
  const header = name => request.header(name) ?? ''
  const host = header('host')
  if (host !== '') {
    const name = host.replace(/:\d+$/u, '')
    if (!LOOPBACK_HOSTS.has(name)) return { status: 403, body: { ok: false, error: 'loopback only' } }
  }
  if (header('sec-fetch-site') === 'cross-site') return { status: 403, body: { ok: false, error: 'cross-site request refused' } }
  const origin = header('origin')
  if (origin !== '' && host !== '' && origin !== `http://${host}` && origin !== `https://${host}`) {
    return { status: 403, body: { ok: false, error: 'cross-origin write refused' } }
  }
  return undefined
}

/**
 * The Host's own admission decision for one request, when the composition mounts
 * a browser carrier. The `connection` service owns the Host allowlist — which a
 * DNS-rebinding page cannot forge — plus browser-session authentication, for
 * every Host API route, and its decision is authoritative here.
 *
 * The service is resolved per request because a composition may mount it after
 * this plugin activates. DSH 0.2.3 and later gate the route in the carrier
 * itself — its `auth` policy — and pass the admitted Peer, instead of exposing
 * this method, so an absent method is the normal case there, not a refusal.
 * @param ctx - plugin context.
 * @param request - the Node request whose headers are judged.
 * @returns `undefined` when no carrier is mounted, `true` when the Host admits
 * the request, or the status the Host refuses it with.
 */
function hostAdmission(ctx, request) {
  let connection
  try {
    connection = Reflect.get(ctx ?? {}, 'connection')
  } catch {
    connection = undefined
  }
  if (typeof connection?.requestRejection !== 'function') return undefined
  try {
    // `requestRejection` answers undefined when the route may accept the request.
    return connection.requestRejection({ headers: request.headers }) ?? true
  } catch {
    // An admission layer that throws must not leave the route open.
    return 403
  }
}

/**
 * Node handler for the whole API prefix.
 * @param req - incoming request.
 * @param res - server response.
 * @param store - roster store.
 * @param ctx - plugin context, for the Host's admission layer.
 * @param peer - the identity a DSH 0.2.3+ carrier admits before its handler
 * runs; absent on 0.2.2, where `hostAdmission` asks the same question.
 */
async function handle(req, res, store, ctx, peer) {
  const send = (status, payload) => {
    const text = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
    })
    if (req.method === 'HEAD') res.end()
    else res.end(text)
  }
  const view = {
    method: req.method ?? 'GET',
    pathname: new URL(req.url ?? '/', 'http://localhost').pathname,
    header: name => req.headers[name],
  }
  // Refuse before draining a body we already know we will not accept. The Host's
  // admission layer settles the request where the carrier mounts one; the local
  // fence is what a composition without a browser carrier gets instead.
  const admitted = hostAdmission(ctx, req)
  if (typeof admitted === 'number') {
    send(admitted, { ok: false, error: 'not admitted' })
    req.resume?.()
    return
  }
  // 0.2.3 and later gate the route in the carrier and hand its handler the Peer
  // they admitted; a present Peer means that gate already ran.
  const carrierAdmitted = admitted === true || peer !== undefined
  if (!carrierAdmitted) {
    const refused = admit(view)
    if (refused !== undefined) {
      send(refused.status, refused.body)
      req.resume?.()
      return
    }
  }
  try {
    const body = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' ? await readBody(req) : ''
    const { status, body: payload } = await dispatchRequest({ ...view, body }, store, { admittedByHost: carrierAdmitted })
    send(status, payload)
  } catch (error) {
    const message = String(error?.message ?? error)
    send(message === 'request body too large' ? 413 : 500, { ok: false, error: message })
  }
}

/**
 * Describe the tools contributed to the calling agent.
 * @param store - roster store.
 * @param {() => boolean} unattended - whether a proposal may deliver itself.
 * @returns Tool definitions, ready for `ctx.tools.register`.
 */
function teamTools(store, unattended) {
  const textOutput = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  }
  const summary = bots => bots.map(bot => ({
    id: bot.id,
    name: bot.name,
    role: bot.role,
    chief: bot.chief === true,
    persona: bot.persona,
    folder: bot.folder,
    hasChat: typeof bot.sessionId === 'string',
  }))
  const recent = state => state.assignments.slice(-12).map(record => ({
    id: record.id,
    botId: record.botId,
    botName: record.botName,
    status: record.status,
    task: String(record.task ?? '').length > 160 ? `${String(record.task).slice(0, 160)}…` : String(record.task ?? ''),
    error: record.error,
  }))
  return [
    {
      name: 'team_roster',
      description: 'List the bot team: each bot\'s name, role, persona, folder, and whether it already has a conversation. Use it before hiring or briefing a bot.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: textOutput,
      async execute() {
        await store.load()
        const state = store.snapshot()
        return { team: state.team.name, chiefId: state.chiefId, bots: summary(state.bots) }
      },
    },
    {
      name: 'team_hire',
      description: 'Hire one new bot onto the team. The bot gets its own folder and its persona becomes that folder\'s AGENTS.md, which DSH loads into every Session started there.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: 'Short display name, for example Scout.' },
          role: { type: 'string', description: 'One-line job title, for example Researcher.' },
          persona: { type: 'string', description: 'Its working instructions in second person: what it does, how it answers, what it refuses.' },
          emoji: { type: 'string', description: 'One emoji used as the bot avatar.' },
        },
        required: ['name', 'persona'],
      },
      output: textOutput,
      async execute(args) {
        await store.load()
        const bot = await store.create(args)
        return { bot: summary([bot])[0] }
      },
    },
    {
      name: 'team_brief',
      description: 'Rewrite one bot\'s persona or role. Use it after the person asks a bot to behave differently; the folder\'s AGENTS.md is rewritten for the next Session.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          botId: { type: 'string', description: 'Bot id from team_roster.' },
          persona: { type: 'string', description: 'The complete replacement persona.' },
          role: { type: 'string', description: 'Optional replacement role.' },
        },
        required: ['botId'],
      },
      output: textOutput,
      async execute(args) {
        await store.load()
        const bot = await store.update(String(args.botId), {
          ...(typeof args.persona === 'string' ? { persona: args.persona } : {}),
          ...(typeof args.role === 'string' ? { role: args.role } : {}),
        })
        return { bot: summary([bot])[0] }
      },
    },
    {
      name: 'team_fire',
      description: 'Remove one bot from the team roster. Its folder and files stay on disk.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: { botId: { type: 'string', description: 'Bot id from team_roster.' } },
        required: ['botId'],
      },
      output: textOutput,
      async execute(args) {
        await store.load()
        const removed = await store.remove(String(args.botId))
        return { removed }
      },
    },
    {
      name: 'team_assign',
      description: 'Hand work to one or more bots. When the chief of staff calls this, the tasks are delivered immediately; any other Session only records a proposal that the person confirms in the Team panel (unless this profile runs unattended). A delivered task becomes a user message in the bot\'s own conversation, so write it as an instruction with its acceptance criteria.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          assignments: {
            type: 'array',
            description: 'One entry per bot: who gets it, and the task they receive.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                botId: { type: 'string', description: 'Bot id from team_roster.' },
                task: { type: 'string', description: 'The instruction the bot receives, including what done looks like.' },
              },
              required: ['botId', 'task'],
            },
          },
        },
        required: ['assignments'],
      },
      output: textOutput,
      async execute(args) {
        await store.load()
        const items = (Array.isArray(args.assignments) ? args.assignments : [])
          .map(item => ({ botId: String(item?.botId ?? ''), task: String(item?.task ?? '') }))
        if (items.length === 0) throw new Error('team_assign needs at least one assignment')
        // The chief of staff is the delegated dispatcher: its own call delivers.
        // Any other Session only proposes, unless `unattended` lets it deliver too.
        const chiefCall = store.isChiefCaller() === true
        const created = await store.propose(items, chiefCall ? 'chief' : 'session')
        if (chiefCall || unattended()) {
          const assignments = []
          for (const record of created) assignments.push(await store.dispatch(record.id))
          return { mode: chiefCall ? 'dispatched' : 'unattended', assignments }
        }
        return {
          mode: 'awaiting-confirmation',
          assignments: created.map(record => ({ id: record.id, botId: record.botId, botName: record.botName, task: record.task })),
          note: 'Proposed, not sent. The person confirms these in the Team panel; tell them so and do not claim the work has started.',
        }
      },
    },
    {
      name: 'team_report',
      description: 'Report on the ticket you are working on: progress, waiting, ready (a person should look), blocked, failed, or dropped. The panel shows the stage this produces, and a blocked or failed ticket waits for a person to write on its thread.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: REPORT_KINDS, description: 'What the ticket is doing now.' },
          summary: { type: 'string', description: 'One or two sentences a person can act on.' },
        },
        required: ['kind'],
      },
      output: textOutput,
      async execute(args) {
        const caller = store.botBySession(store.initiator?.()?.session?.id)
        const botId = String(args?.botId ?? caller?.id ?? '')
        if (botId === '') throw new Error('team_report needs the bot filing it (call it from that bot\'s own Session)')
        const ticket = await store.reportTicket(botId, { kind: String(args?.kind ?? 'progress'), summary: String(args?.summary ?? '') })
        return { ticket: { id: ticket.id, botId: ticket.botId, stage: ticket.stage, report: ticket.report } }
      },
    },
    {
      name: 'team_trigger',
      description: 'File an event as if a source had delivered it: the policy gate decides whether it becomes a ticket, joins its thread, or is refused. Use it to hand work to the team from a webhook, a schedule, or another agent.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', description: 'What is being asked, in the words of whoever asked.' },
          actor: { type: 'string', description: 'Who originated it, for the policy gate.' },
          threadKey: { type: 'string', description: 'Thread this belongs to, e.g. "gh:owner/repo#12". Reuse a key to continue that thread.' },
          botId: { type: 'string', description: 'Optional: the bot that should take it.' },
          source: { type: 'string', enum: SOURCE_KINDS, description: 'Which source delivered it (defaults to tool).' },
        },
        required: ['text'],
      },
      output: textOutput,
      async execute(args) {
        await store.load()
        const outcome = await store.acceptTrigger({
          source: String(args?.source ?? 'tool'),
          actor: String(args?.actor ?? store.botBySession(store.initiator?.()?.session?.id)?.name ?? 'owner'),
          text: String(args?.text ?? ''),
          threadKey: args?.threadKey,
          botId: args?.botId,
        })
        if (outcome.disposition === 'refused') return { refused: true, reason: outcome.reason }
        return { disposition: outcome.disposition, ticket: outcome.ticket }
      },
    },
    {
      name: 'team_status',
      description: 'Report what every bot is doing right now and the state of recent assignments. Use it before telling anyone that a bot is working, finished, or blocked.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: textOutput,
      async execute() {
        await store.load()
        const state = store.snapshot()
        const bots = state.bots.map(bot => {
          const agent = store.agentFor(bot.sessionId)
          return {
            id: bot.id,
            name: bot.name,
            role: bot.role,
            chief: bot.chief === true,
            hasChat: typeof bot.sessionId === 'string',
            agentLive: agent !== undefined,
            running: agent?.status === 'running',
          }
        })
        return {
          unattended: unattended(),
          bots,
          assignments: recent(state),
        }
      },
    },
  ]
}

/**
 * The text a bot Session receives as its own instructions. With one shared
 * Workspace the working directory no longer identifies the bot, so the persona
 * arrives through a section registered on that agent instead of `AGENTS.md`.
 * @param bot - the bot the Session belongs to.
 * @returns Prompt text.
 */
function botPersona(bot) {
  const lines = [
    `# ${bot.name}${bot.role === '' ? '' : ` — ${bot.role}`}`,
    '',
    `You are **${bot.name}**, one bot on a team of AI bots. You are talking to the person who owns the team.`,
  ]
  if (bot.persona !== '') lines.push('', bot.persona)
  lines.push(
    '',
    `The team shares one working directory. Where you write files is your own call, but keep them in \`bots/${bot.id}/\` under the current directory and prefer explicit paths; do not change the session's working directory.`,
    '',
    BOT_RULES,
    '',
  )
  return lines.join('\n')
}

/**
 * The standing team note every Session in the profile receives, so any
 * conversation knows the roster exists and who to hand work to.
 * @param store - roster store.
 * @returns Prompt text.
 */
function guidanceText(store) {
  const bots = store.snapshot().bots
  const chief = bots.find(bot => bot.chief === true)
  const roster = bots.map(bot => `${bot.name} (${bot.role === '' ? 'no role' : bot.role})`).join(', ')
  return [
    '## Bot team',
    `This profile runs a team of bots, each one a separate Session with its own folder and persona: ${roster}.`,
    chief === undefined
      ? 'Work is handed over with the `team_assign` tool.'
      : `${chief.name} is the chief of staff and hands work over with \`team_assign\`, which delivers immediately when ${chief.name} calls it; any other Session's \`team_assign\` still waits for a person to confirm in the Team panel.`,
    'Use `team_roster` to see the team before naming a bot, and `team_status` before claiming what any bot is doing.',
  ].join('\n')
}

/**
 * Activate the roster, its loopback endpoint, the dispatch path, the agent
 * tools, and the standing team note.
 * @param ctx - Host context providing the web server, tools, and Agent registry.
 * @param config - row configuration; `dataDir` moves the roster, `unattended`
 *   lets a proposal deliver itself, `guidance` toggles the standing note.
 */
export function apply(ctx, config = {}) {
  const warn = message => {
    try {
      ctx.logger?.warn?.(message)
    } catch {}
    console.warn(message)
  }
  const root = typeof config?.dataDir === 'string' && config.dataDir.trim() !== ''
    ? path.resolve(config.dataDir)
    : path.join(harnessHome(), 'bots-team')
  const store = new TeamStore(root, warn)
  // Config decides the default; the store flag mirrors it so a caller (the
  // snapshot, a test) sees one value and nothing can quietly disagree.
  store.unattended = config?.unattended === true
  const unattended = () => store.unattended === true
  store.agents = ctx.agents
  store.sessions = ctx.sessions
  store.sessionTitle = ctx.sessionTitle
  const lifetime = new AbortController()
  store.lifetime = lifetime.signal
  ctx.effect(() => () => {
    lifetime.abort()
    for (const handle of store.handles?.values?.() ?? []) {
      try { handle.dispose?.() } catch {}
    }
  }, 'bots-team: stop background waits')
  store.workspaces = ctx.workspaceRegistry
  store.sessionController = ctx.sessionController
  store.initiator = () => ctx.agents.currentInitiator()
  store.deliver = (bot, record) => store.wake(bot, record)

  // Warm the roster (and its folders) without blocking activation, then give
  // every bot that already has a conversation its Workspace and title.
  void store.load()
    .then(() => store.ensureWorkspace())
    .then(() => store.prunePerBotWorkspaces())
    .then(() => store.migrate())
    .then(() => store.reconcileSent())
    .catch(error => warn(`bots-team: roster unavailable (${String(error?.message ?? error)})`))

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    // DSH 0.2.3 and later gate a route by default and read this policy; 0.2.2
    // ignores the field, where `hostAdmission` applies the same fence itself.
    auth: 'required',
    handler: (req, res, peer) => handle(req, res, store, ctx, peer),
  }), 'bots-team: roster endpoint')

  // Durable effects: a delivery that could not start is retried on a timer until
  // it succeeds, instead of waiting for someone to click dispatch again.
  const pump = setInterval(() => {
    void store.runEffects().catch(error => warn(`bots-team: effect pump (${String(error?.message ?? error)})`))
  }, 5000)
  pump.unref?.()
  ctx.effect(() => () => clearInterval(pump), 'bots-team: effect pump')

  // One shared Workspace means the working directory no longer identifies the
  // bot, so each Session's persona is contributed by a section that reads the
  // Session being assembled and stays empty for anything that is not a bot.
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bots-team/persona',
    order: 30,
    text: (context) => {
      try {
        const bot = store.botBySession(context?.agent?.session?.id)
        return bot === undefined ? '' : botPersona(bot)
      } catch {
        return ''
      }
    },
  }), 'bots-team: bot persona')

  if (config?.guidance !== false) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'bots-team',
      order: 520,
      text: () => {
        try {
          return guidanceText(store)
        } catch {
          return ''
        }
      },
    }), 'bots-team: standing team note')
  }

  if (typeof ctx.tools?.register !== 'function') return
  try {
    for (const tool of teamTools(store, unattended)) {
      ctx.effect(() => ctx.tools.register(tool), `bots-team: ${tool.name}`)
    }
  } catch (error) {
    warn(`bots-team: tools unavailable (${String(error?.message ?? error)})`)
  }
}

/** Internals exported for tests and for a future team-import path. */
export { TEMPLATES, CHIEF, CHIEF_ID, renderAgentsMd, TeamStore, dispatchRequest }
