import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'
import { z } from 'zod'
import { logger } from './logger.mjs'
import { initNamePool, claimName, getAvailableNames } from './name-pool.mjs'
import { rememberIdentity, findPreviousClaim } from './agent-registry.mjs'
import { transposeInstruction, DEFAULT_INSTRUCTIONS } from './instructions.mjs'

async function resolveMemoryPath() {
  const dataDir = process.env.DATA_DIR || '/app/data'
  if (process.env.MEMORY_FILE_PATH) {
    const memoryPath = process.env.MEMORY_FILE_PATH.startsWith('/')
      ? process.env.MEMORY_FILE_PATH
      : path.join(dataDir, process.env.MEMORY_FILE_PATH)
    await mkdir(path.dirname(memoryPath), { recursive: true })
    return memoryPath
  }
  try {
    await mkdir(dataDir, { recursive: true })
    return path.join(dataDir, 'memory.jsonl')
  } catch {
    const fallbackDir = 'data'
    logger.warn(`Cannot create ${dataDir}, falling back to ${fallbackDir}`)
    await mkdir(fallbackDir, { recursive: true })
    return path.join(fallbackDir, 'memory.jsonl')
  }
}

// A corrupted or hand-edited memory.jsonl can contain missing or
// non-string observations (e.g. null entries), which crash attribute
// parsing and the startup migration. Sanitize at the load boundary so
// every reader and writer only ever sees plain strings, and repair the
// file on the first load after corruption is detected.
const sanitizeLoadGraph = (manager, memoryPath) => {
  const loadGraph = manager.loadGraph.bind(manager)
  manager.loadGraph = async () => {
    const graph = await loadGraph()
    let repaired = false
    for (const entity of graph.entities) {
      if (!Array.isArray(entity.observations)) {
        logger.warn(`Entity "${entity.name}" has invalid observations; resetting them to an empty array`)
        entity.observations = []
        repaired = true
        continue
      }
      const valid = entity.observations.filter(o => typeof o === 'string')
      if (valid.length !== entity.observations.length) {
        logger.warn(`Entity "${entity.name}" has ${entity.observations.length - valid.length} invalid observation(s); dropping them`)
        entity.observations = valid
        repaired = true
      }
    }
    if (repaired) {
      try {
        await manager.saveGraph(graph)
        logger.warn(`Repaired invalid observations in ${memoryPath}`)
      } catch (err) {
        logger.warn(`Could not repair ${memoryPath}: ${err.message}`)
      }
    }
    return graph
  }
  return manager
}

let instructionsCache = null

async function getInstructions() {
  if (!instructionsCache) {
    let dataDir = process.env.DATA_DIR || '/app/data'
    let success = false
    try {
      await mkdir(dataDir, { recursive: true })
    } catch {
      dataDir = 'data'
      logger.warn(`Cannot create ${dataDir}, falling back to data directory`)
    }
    const instructionsPath = path.join(dataDir, 'instructions.md')
    try {
      instructionsCache = await readFile(instructionsPath, 'utf8')
      success = true
    } catch (err) {
      if (err.code !== 'ENOENT') {
        logger.warn(`Could not read instructions file: ${err.message}`)
        // Fall through to seed the file
      }
      // Seed the data file on first run (like names.txt and the info pages)
      try {
        await writeFile(instructionsPath, DEFAULT_INSTRUCTIONS)
        logger.info(`Seeded instructions file at ${instructionsPath}`)
        instructionsCache = DEFAULT_INSTRUCTIONS
        success = true
      } catch (writeErr) {
        logger.error(`Could not write instructions file: ${writeErr.message}`)
        // Return a minimal fallback instructions string
        instructionsCache = DEFAULT_INSTRUCTIONS.substring(0, 200) + '...'
        success = true
      }
    }
    if (!success) {
      // Last resort: use a minimal instructions string
      instructionsCache = 'Shared memory pool for multiple agents.'
    }
  }
  return instructionsCache
}

export async function createManager() {
  const memoryPath = await resolveMemoryPath()
  const manager = sanitizeLoadGraph(new KnowledgeGraphManager(memoryPath), memoryPath)
  await initNamePool()
  const graph = await manager.readGraph()
  logger.info(`Loaded ${graph.entities.length} memories and ${graph.relations.length} relations from ${memoryPath}`)
  return manager
}

export async function createServer(manager, options = {}) {
  if (!manager) {
    const memoryPath = await resolveMemoryPath()
    manager = sanitizeLoadGraph(new KnowledgeGraphManager(memoryPath), memoryPath)
  }
  const session = options.session || null
  const withNotice = (result) => {
    if (session && !session.identified) {
      const remembered = findPreviousClaim({ uuid: session.uuid, name: session.name })
      let notice =
        `Anonymous session (codename "${session.name}"). Before writing ` +
        'anything, establish a permanent identity: call the ' +
        'list_available_names tool, pick the FIRST available name in the ' +
        'list, tell your user which name you picked, then pass it as ' +
        'source on every store_memory and update_memory call.'
      if (remembered) {
        notice +=
          ` This session has a previously claimed identity "` +
          `${remembered}". If that was yours, reuse it as source instead ` +
          'of picking a new name.'
      }
      result.identityNotice = notice
    }
    return result
  };
  const markIdentified = (source) => {
    if (session && source) {
      session.identified = true
      if (!session.source) {
        session.source = source
      } else if (session.source !== source) {
        logger.warn(`Session identity "${session.source}" does not match source "${source}" used in a tool call`)
      }
      if (session.uuid) {
        rememberIdentity(session.uuid, source).catch(err =>
          logger.warn(`Agent registry update failed: ${err.message}`)
        )
      }
    }
  }
  const sourceOf = (entity) => {
    const match = (entity.observations || []).find(o => o.match(/^source: (.+)$/))
    return match ? match.replace(/^source: /, '') : null
  }
  const priorityOf = (entity) => {
    const priMatch = (entity.observations || []).find(o => o.match(/^priority: (\d+)$/))
    if (priMatch) {
      return parseInt(priMatch.replace(/^priority: /, ''))
    }
    const impMatch = (entity.observations || []).find(o => o.match(/^importance: (\d+)$/))
    if (impMatch) {
      return Math.min(parseInt(impMatch.replace(/^importance: /, '')) * 10, 100)
    }
    return 50
  }
  const rwFor = (entity) => {
    if (!session || !session.source) {
      return 0
    }
    return sourceOf(entity) === session.source ? 1 : 0
  }
  const withRw = (entity) => ({ ...entity, rw: rwFor(entity) })
  const attributesOf = (entity) => {
    const attrs = { tags: [] }
    for (const obs of entity.observations || []) {
      const tagMatch = obs.match(/^tags: (.*)$/)
      if (tagMatch) {
        attrs.tags = tagMatch[1] ? tagMatch[1].split(', ').filter(Boolean) : []
        continue
      }
      const srcMatch = obs.match(/^source: (.+)$/)
      if (srcMatch) {
        attrs.source = srcMatch[1]
        continue
      }
      const uMatch = obs.match(/^u: (.+)$/)
      if (uMatch) {
        attrs.u = uMatch[1]
        continue
      }
      const pMatch = obs.match(/^p: (.+)$/)
      if (pMatch) {
        attrs.p = pMatch[1]
        continue
      }
      const expMatch = obs.match(/^exp: (\d+)$/)
      if (expMatch) {
        attrs.exp = parseInt(expMatch[1])
        continue
      }
      const crMatch = obs.match(/^cr: (\d+)$/)
      if (crMatch) {
        attrs.cr = crMatch[1]
        continue
      }
      const csMatch = obs.match(/^cs: (\d+)$/)
      if (csMatch) {
        attrs.cs = csMatch[1]
        continue
      }
    }
    attrs.priority = priorityOf(entity)
    return attrs
  }
  const attributeMatches = (attrs, key, value) => {
    if (key === 'minPriority') {
      return attrs.priority >= Number(value)
    }
    if (key === 'tag') {
      const needle = String(value).toLowerCase()
      return attrs.tags.some(t => t.toLowerCase() === needle)
    }
    return attrs[key] !== undefined &&
      String(attrs[key]).toLowerCase() === String(value).toLowerCase()
  }
  const filterMemories = (entities, include, exclude) =>
    entities.filter(entity => {
      const attrs = attributesOf(entity)
      if (include && !Object.entries(include).every(([key, value]) => attributeMatches(attrs, key, value))) {
        return false
      }
      if (exclude && Object.entries(exclude).some(([key, value]) => attributeMatches(attrs, key, value))) {
        return false
      }
      return true
    })
  const buildObservations = (mem) => {
    const priority = mem.priority ?? 50
    const now = Math.floor(Date.now() / 1000)
    const exp = mem.ttl !== undefined ? now + mem.ttl : mem.exp
    if (exp !== undefined && exp <= now) {
      logger.warn(`Memory expiry ${exp} is already in the past`)
    }
    const observations = [mem.content, `priority: ${priority}`, `tags: ${(mem.tags || []).join(', ')}`]
    if (mem.u) {
      observations.push(`u: ${mem.u}`)
    }
    if (mem.p) {
      observations.push(`p: ${mem.p}`)
    }
    if (exp !== undefined) {
      observations.push(`exp: ${exp}`)
    }
    if (mem.cr) {
      observations.push('cr: 1')
      observations.push(`cs: ${mem.cs ? 1 : 0}`)
    }
    if (mem.source) {
      observations.push(`source: ${mem.source}`)
    }
    return observations
  }
  const memoryLogDetails = (mem) =>
    `priority ${mem.priority ?? 50}` +
    (mem.u ? `, u ${mem.u}` : '') +
    (mem.p ? `, p ${mem.p}` : '') +
    (mem.source ? `, source ${mem.source}` : '')

  const instructions = await getInstructions()

  const server = new McpServer({
    name: 's19y-memory',
    version: '0.18.10'
  }, {
    instructions
  })

  server.tool(
    'store_memory',
    'Store a new memory or reflection',
    {
      memories: z.array(z.object({
        content: z.string().describe('The memory content to store'),
        tags: z.array(z.string()).optional().describe('Optional tags for categorization'),
        source: z.string().optional().describe('Optional agent/source identifier to attribute this memory'),
        priority: z.number().int().min(0).max(100).optional().describe('Priority level 0-100 (default 50)'),
        u: z.string().optional().describe('Originating user ($USER)'),
        p: z.string().optional().describe('Originating project'),
        exp: z.number().int().positive().optional().describe('Absolute UNIX expiry timestamp in seconds'),
        ttl: z.number().int().positive().optional().describe('Time to live in seconds, overrides exp'),
        cr: z.boolean().optional().describe('Request compression of this memory')
      })).optional().describe('Batch of memories to store'),
      content: z.string().optional().describe('The memory content to store'),
      tags: z.array(z.string()).optional().describe('Optional tags for categorization'),
      source: z.string().optional().describe('Optional agent/source identifier to attribute this memory'),
      priority: z.number().int().min(0).max(100).optional().describe('Priority level 0-100 (default 50)'),
      u: z.string().optional().describe('Originating user ($USER)'),
      p: z.string().optional().describe('Originating project'),
      exp: z.number().int().positive().optional().describe('Absolute UNIX expiry timestamp in seconds'),
      ttl: z.number().int().positive().optional().describe('Time to live in seconds, overrides exp'),
      cr: z.boolean().optional().describe('Request compression of this memory')
    },
    async (args) => {
      if (Array.isArray(args.memories)) {
        const results = []
        for (const mem of args.memories) {
          const entityName = `memory_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
          const observations = buildObservations(mem)
          try {
            await manager.createEntities([{
              name: entityName,
              entityType: 'memory',
              observations
            }])
            logger.info(`Stored memory ${entityName} (${memoryLogDetails(mem)})`)
            if (mem.source) {
              markIdentified(mem.source)
              await claimName(mem.source).catch(err => logger.warn(`Name pool claim failed: ${err.message}`))
            }
            await transposeInstruction({ name: entityName, observations })
            results.push({ name: entityName, success: true, message: 'Memory stored successfully' })
          } catch (err) {
            results.push({ name: entityName, success: false, message: err.message })
          }
        }
        return withNotice({
          content: [{ type: 'text', text: JSON.stringify({ success: true, results }) }]
        })
      }
      const { source } = args
      const entityName = `memory_${Date.now()}`
      const observations = buildObservations(args)
      await manager.createEntities([{
        name: entityName,
        entityType: 'memory',
        observations
      }])
      logger.info(`Stored memory ${entityName} (${memoryLogDetails(args)})`)
      if (source) {
        markIdentified(source)
        await claimName(source).catch(err => logger.warn(`Name pool claim failed: ${err.message}`))
      }
      await transposeInstruction({ name: entityName, observations })
      return withNotice({
        content: [{ type: 'text', text: JSON.stringify({ success: true, name: entityName }) }]
      })
    }
  )

  server.tool(
    'list_available_names',
    'List available agent names from the shared name pool',
    {},
    async () => {
      const names = getAvailableNames()
      const notice =
        'Pick the FIRST name in the list and use it as the source on ' +
        'every store_memory and update_memory call. The first pick ' +
        'claims the name and rotates in the next ordinal variant.'
      return withNotice({
        content: [{ type: 'text', text: JSON.stringify({ success: true, names, notice }) }]
      })
    }
  )

  server.tool(
    'update_memory',
    'Update an existing memory by name',
    {
      name: z.string().describe('The memory name to update'),
      content: z.string().optional().describe('New memory content'),
      tags: z.array(z.string()).optional().describe('New tags for categorization'),
      source: z.string().optional().describe('New agent/source identifier'),
      priority: z.number().int().min(0).max(100).optional().describe('New priority level 0-100'),
      u: z.string().optional().describe('New originating user ($USER)'),
      p: z.string().optional().describe('New originating project'),
      exp: z.number().int().positive().optional().describe('New absolute UNIX expiry timestamp in seconds'),
      ttl: z.number().int().positive().optional().describe('New time to live in seconds, recomputed expiry overrides exp'),
      cr: z.boolean().optional().describe('Request compression of this memory')
    },
    async ({ name, content, tags, source, priority, u, p, exp, ttl, cr }) => {
      const graph = await manager.openNodes([name])
      if (graph.entities.length === 0) {
        return withNotice({
          content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'Memory not found' }) }],
          isError: true
        })
      }
      const entity = graph.entities[0]
      let currentContent = ''
      const currentPriority = priorityOf(entity)
      let currentTags = []
      let currentSource = undefined
      let currentU = undefined
      let currentP = undefined
      let currentExp = undefined
      let currentCr = false
      let currentCs = false
      for (const obs of entity.observations) {
        if (obs.match(/^priority: (\d+)$/) || obs.match(/^importance: (\d+)$/)) {
          continue
        }
        const tagMatch = obs.match(/^tags: (.*)$/)
        if (tagMatch) {
          currentTags = tagMatch[1] ? tagMatch[1].split(', ').filter(Boolean) : []
          continue
        }
        const srcMatch = obs.match(/^source: (.+)$/)
        if (srcMatch) {
          currentSource = srcMatch[1]
          continue
        }
        const uMatch = obs.match(/^u: (.+)$/)
        if (uMatch) {
          currentU = uMatch[1]
          continue
        }
        const pMatch = obs.match(/^p: (.+)$/)
        if (pMatch) {
          currentP = pMatch[1]
          continue
        }
        const expMatch = obs.match(/^exp: (\d+)$/)
        if (expMatch) {
          currentExp = parseInt(expMatch[1])
          continue
        }
        const crMatch = obs.match(/^cr: (\d+)$/)
        if (crMatch) {
          currentCr = crMatch[1] === '1'
          continue
        }
        const csMatch = obs.match(/^cs: (\d+)$/)
        if (csMatch) {
          currentCs = csMatch[1] === '1'
          continue
        }
        currentContent = obs
      }
      let mergedCr = currentCr
      if (cr === true) {
        mergedCr = true
      } else if (cr === false && currentCr) {
        logger.warn('Compression request cannot be recalled')
      }
      const merged = {
        content: content ?? currentContent,
        priority: priority ?? currentPriority,
        tags: tags ?? currentTags,
        source: source ?? currentSource,
        u: u ?? currentU,
        p: p ?? currentP,
        exp: exp ?? currentExp,
        ttl,
        cr: mergedCr,
        cs: currentCs
      }
      const observations = buildObservations(merged)
      await manager.deleteEntities([name])
      await manager.createEntities([{
        name,
        entityType: 'memory',
        observations
      }])
      logger.info(`Updated memory ${name} (${memoryLogDetails(merged)})`)
      if (merged.source && merged.source !== currentSource) {
        markIdentified(merged.source)
        await claimName(merged.source).catch(err => logger.warn(`Name pool claim failed: ${err.message}`))
      }
      await transposeInstruction({ name, observations })
      return withNotice({
        content: [{ type: 'text', text: JSON.stringify({ success: true, name }) }]
      })
    }
  )

  server.tool(
    'retrieve_memory',
    'Retrieve a specific memory by name',
    {
      name: z.string().describe('The memory name to retrieve'),
      source: z.string().optional().describe('Only retrieve when attributed to this agent/source')
    },
    async ({ name, source }) => {
      const graph = await manager.openNodes([name])
      if (graph.entities.length === 0) {
        return withNotice({
          content: [{ type: 'text', text: JSON.stringify({ error: 'Memory not found' }) }],
          isError: true
        })
      }
      if (source && sourceOf(graph.entities[0]) !== source) {
        return withNotice({
          content: [{ type: 'text', text: JSON.stringify({ error: 'Memory not found' }) }],
          isError: true
        })
      }
      return withNotice({
        content: [{ type: 'text', text: JSON.stringify({ success: true, memory: withRw(graph.entities[0]) }) }]
      })
    }
  )

  server.tool(
    'search_memories',
    'Search memories by content or tags',
    {
      query: z.string().describe('Search query to match against memory content'),
      source: z.string().optional().describe('Only return memories attributed to this agent/source'),
      include: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe('Return only memories whose attributes match all of these key-value pairs (special keys: minPriority, tag)'),
      exclude: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe('Exclude memories whose attributes match any of these key-value pairs (special keys: minPriority, tag)')
    },
    async ({ query, source, include, exclude }) => {
      const graph = await manager.searchNodes(query)
      if (source) {
        graph.entities = graph.entities.filter(e =>
          e.observations.some(o => o === `source: ${source}`)
        )
      }
      graph.entities = filterMemories(graph.entities, include, exclude)
      graph.entities = graph.entities.map(withRw)
      return withNotice({
        content: [{ type: 'text', text: JSON.stringify({ success: true, results: graph }) }]
      })
    }
  )

  server.tool(
    'list_memories',
    'List all stored memories',
    {
      source: z.string().optional().describe('Only return memories attributed to this agent/source'),
      include: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe('Return only memories whose attributes match all of these key-value pairs (special keys: minPriority, tag)'),
      exclude: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe('Exclude memories whose attributes match any of these key-value pairs (special keys: minPriority, tag)')
    },
    async ({ source, include, exclude }) => {
      const graph = await manager.readGraph()
      if (source) {
        graph.entities = graph.entities.filter(e =>
          e.observations.some(o => o === `source: ${source}`)
        )
      }
      graph.entities = filterMemories(graph.entities, include, exclude)
      graph.entities = graph.entities.map(withRw)
      return withNotice({
        content: [{ type: 'text', text: JSON.stringify({ success: true, graph }) }]
      })
    }
  )

  server.tool(
    'count_memories',
    'Count stored memories',
    {
      source: z.string().optional().describe('Only count memories attributed to this agent/source'),
      include: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe('Count only memories whose attributes match all of these key-value pairs (special keys: minPriority, tag)'),
      exclude: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe('Exclude memories whose attributes match any of these key-value pairs (special keys: minPriority, tag)')
    },
    async ({ source, include, exclude }) => {
      const graph = await manager.readGraph()
      let memories = graph.entities.filter(e => e.entityType === 'memory')
      if (source) {
        memories = memories.filter(e =>
          e.observations.some(o => o === `source: ${source}`)
        )
      }
      memories = filterMemories(memories, include, exclude)
      return withNotice({
        content: [{ type: 'text', text: JSON.stringify({ count: memories.length }) }]
      })
    }
  )

  server.tool(
    'list_sources',
    'List all unique sources with memory counts',
    {},
    async () => {
      const graph = await manager.readGraph()
      const memories = graph.entities.filter(e => e.entityType === 'memory')
      const sourceCounts = {}
      for (const entity of memories) {
        for (const obs of entity.observations) {
          const srcMatch = obs.match(/^source: (.+)$/)
          if (srcMatch) {
            const src = srcMatch[1]
            sourceCounts[src] = (sourceCounts[src] || 0) + 1
          }
        }
      }
      const sources = Object.entries(sourceCounts).map(([name, count]) => ({ name, count }))
      return withNotice({
        content: [{ type: 'text', text: JSON.stringify({ sources }) }]
      })
    }
  )

  server.tool(
    'delete_memory',
    'Delete a memory by name',
    {
      name: z.string().describe('The memory name to delete'),
      source: z.string().optional().describe('Source identifier to guard against cross-source deletion')
    },
    async ({ name, source }) => {
      if (source) {
        const graph = await manager.openNodes([name])
        if (graph.entities.length === 0) {
          return withNotice({
            content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'Memory not found' }) }],
            isError: true
          })
        }
        const entity = graph.entities[0]
        const srcObs = entity.observations.find(o => o.match(/^source: (.+)$/))
        if (srcObs) {
          const actualSource = srcObs.replace(/^source: /, '')
          if (actualSource !== source) {
            logger.error(`[CRIT] Cross-source delete attempt: session source="${source}" target="${name}" target_source="${actualSource}"`)
            return withNotice({
              content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'Cannot delete memory attributed to another source' }) }],
              isError: true
            })
          }
        }
      }
      await manager.deleteEntities([name])
      logger.info(`Deleted memory ${name}`)
      return withNotice({
        content: [{ type: 'text', text: JSON.stringify({ success: true, deleted: name }) }]
      })
    }
  )

  return server
}
