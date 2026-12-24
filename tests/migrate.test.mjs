import { describe, it, after } from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const testDataDir = join(process.cwd(), 'tmp', 'test-migrate-data')
const memoryPath = join(testDataDir, 'memory.jsonl')
process.env.DATA_DIR = testDataDir
mkdirSync(testDataDir, { recursive: true })

after(() => {
  rmSync(testDataDir, { recursive: true, force: true })
})

describe('Startup resilience to corrupted observations', () => {
  it('sanitizes and repairs invalid observations at load', async () => {
    writeFileSync(memoryPath, [
      JSON.stringify({
        type: 'entity',
        name: 'm1',
        entityType: 'memory',
        observations: ['hello', null, 'priority: 50']
      }),
      JSON.stringify({
        type: 'entity',
        name: 'm2',
        entityType: 'memory',
        observations: null
      }),
      JSON.stringify({ type: 'relation', from: 'm1', to: 'm2', relationType: 'relates_to' })
    ].join('\n'))

    const { createManager } = await import('../memory-server.mjs')
    const manager = await createManager()

    const graph = await manager.readGraph()
    const m1 = graph.entities.find(e => e.name === 'm1')
    const m2 = graph.entities.find(e => e.name === 'm2')
    assert.deepStrictEqual(m1.observations, ['hello', 'priority: 50'])
    assert.deepStrictEqual(m2.observations, [])

    // The corruption is repaired on disk after the first load.
    const rawLines = readFileSync(memoryPath, 'utf8')
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line))
    const rawM1 = rawLines.find(l => l.name === 'm1')
    const rawM2 = rawLines.find(l => l.name === 'm2')
    assert.deepStrictEqual(rawM1.observations, ['hello', 'priority: 50'])
    assert.deepStrictEqual(rawM2.observations, [])
    assert.deepStrictEqual(
      rawLines.filter(l => l.type === 'relation'),
      [{ type: 'relation', from: 'm1', to: 'm2', relationType: 'relates_to' }]
    )
  })

  it('migrates importance to priority without crashing on null observations', async () => {
    writeFileSync(memoryPath, [
      JSON.stringify({
        type: 'entity',
        name: 'm3',
        entityType: 'memory',
        observations: ['remember this', 'importance: 7', null]
      })
    ].join('\n'))

    const { migrateGraph } = await import('../migrate.mjs')
    const { KnowledgeGraphManager } = await import('@modelcontextprotocol/server-memory/dist/index.js')
    const rawManager = new KnowledgeGraphManager(memoryPath)
    await migrateGraph(rawManager)

    const { createManager } = await import('../memory-server.mjs')
    const manager = await createManager()
    const graph = await manager.readGraph()
    const m3 = graph.entities.find(e => e.name === 'm3')
    assert.ok(m3.observations.includes('remember this'))
    assert.ok(m3.observations.includes('priority: 70'))
    assert.ok(!m3.observations.some(o => o.startsWith('importance:')))
  })
})
