import { KIND_ORDER } from '@1c-odata/metadata'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { ReadPool } from '../connection-pool.js'
import { clampTop, type Limits } from '../limits.js'
import { fitRows } from '../rows.js'
import { toolResult } from './_result.js'
import { describeEntity, selectEntities } from './schema-logic.js'

/** Register the read-only schema-introspection tools. */
export function registerSchemaTools(server: McpServer, pool: ReadPool, limits: Limits): void {
  server.registerTool(
    'list_connections',
    {
      title: 'List connections',
      description:
        'List configured 1С OData connections (name, label, base URL, login, timezone, where the password is stored). Never returns passwords.',
      inputSchema: {},
    },
    async () =>
      toolResult(async () => {
        const connections = await pool.list()
        const summary =
          connections.length === 0
            ? 'No connections configured. Add one in a terminal: 1c-odata-mcp add'
            : `${connections.length} connection(s): ${connections
                .map((c) => (c.label !== c.name ? `${c.name} (${c.label})` : c.name))
                .join(', ')}`
        return { summary, data: { connections } }
      }),
  )

  server.registerTool(
    'refresh_metadata',
    {
      title: 'Refresh metadata',
      description:
        'Drop the cached $metadata for a connection and re-download it. Use after the 1С configuration changed.',
      inputSchema: { connection: z.string().describe('Connection name (see list_connections)') },
    },
    async ({ connection }) =>
      toolResult(async () => {
        pool.refresh(connection)
        const entry = await pool.get(connection)
        const entitySets = Object.keys(entry.index.entitySetToType).length
        const entityTypes = Object.keys(entry.index.schemas).length
        return {
          summary: `Reloaded "${connection}": ${entityTypes} entity types, ${entitySets} entity sets.`,
          data: { connection, schemaNamespace: entry.index.schemaNamespace, entityTypes, entitySets },
        }
      }),
  )

  server.registerTool(
    'list_entities',
    {
      title: 'List entities',
      description: `List entity sets of a 1С base, optionally filtered by kind and a name substring. Kinds: ${KIND_ORDER.join(', ')}. Paginated via top/skip.`,
      inputSchema: {
        connection: z.string().describe('Connection name'),
        kind: z
          .enum(KIND_ORDER as unknown as [string, ...string[]])
          .optional()
          .describe('Filter by 1С entity kind'),
        name: z.string().optional().describe('Case-insensitive substring matched against the entity-set or short name'),
        top: z.number().int().optional().describe('Max rows to return this page (server-capped; omit for the default)'),
        skip: z.number().int().min(0).optional().describe('Offset for pagination (default 0)'),
      },
    },
    async ({ connection, kind, name, top, skip }) =>
      toolResult(async () => {
        const entry = await pool.get(connection)
        const matched = selectEntities(entry.index, { kind, name })

        const offset = skip ?? 0
        const limit = clampTop(top, limits)
        const page = matched.slice(offset, offset + limit)
        const { rows: shown, truncated } = fitRows(page, limits.maxBytes)
        return {
          summary: `${matched.length} entity set(s) matched; returning ${shown.length} (skip ${offset}, top ${limit})${truncated ? ' — truncated to the byte budget' : ''}.`,
          data: {
            connection,
            total: matched.length,
            skip: offset,
            top: limit,
            returned: shown.length,
            truncated,
            hasMore: truncated || offset + page.length < matched.length,
            nextSkip: offset + shown.length < matched.length && shown.length ? offset + shown.length : null,
            entities: shown,
          },
        }
      }),
  )

  server.registerTool('describe_entity', {
    title: 'Describe entity',
    description: 'Read cached metadata for ONE entity. Default: 20 entries (properties then navigation). Use fields or name to inspect only required fields; section to select properties/navigation. Continue with nextSkip and identical filters. Refresh metadata only after a configuration change. This is not a complete schema while hasMore is true.',
    inputSchema: {
      connection: z.string(), entity: z.string(),
      fields: z.array(z.string()).min(1).optional().describe('Exact property/navigation names'),
      name: z.string().optional().describe('Case-insensitive name substring'),
      section: z.enum(['all', 'properties', 'navigation']).optional(),
      top: z.number().int().min(1).optional(), skip: z.number().int().min(0).optional(),
    },
  }, async ({ connection, entity, fields, name, section = 'all', top, skip }) => toolResult(async () => {
    const { index, edmx } = await pool.get(connection)
    const described = describeEntity(index, edmx, entity)
    const { properties, navigationProperties, valueStorages, ...identity } = described
    const entries = [
      ...(section === 'navigation' ? [] : properties.map(value => ({ section: 'properties', value }))),
      ...(section === 'properties' ? [] : navigationProperties.map(value => ({ section: 'navigation', value }))),
    ]
    const matched = entries.filter(({ value }) => (!fields || fields.includes(value.name)) &&
      (!name || value.name.toLowerCase().includes(name.toLowerCase())))
    const offset = skip ?? 0, limit = clampTop(top, limits)
    const { rows, truncated } = fitRows(matched.slice(offset, offset + limit), limits.maxBytes)
    const shown = new Set(rows.map(row => row.value.name))
    const hasMore = offset + rows.length < matched.length
    return { summary: `${rows.length} of ${matched.length} matching metadata entries for ${entity}.`, data: {
      connection, ...identity,
      properties: rows.filter(row => row.section === 'properties').map(row => row.value),
      navigationProperties: rows.filter(row => row.section === 'navigation').map(row => row.value),
      valueStorages: valueStorages.filter(field => shown.has(field)),
      propertiesTotal: properties.length, navigationPropertiesTotal: navigationProperties.length,
      ...(fields ? { missingFields: fields.filter(field => !entries.some(row => row.value.name === field)) } : {}),
      pagination: { skip: offset, top: limit, total: matched.length, returned: rows.length, truncated,
        hasMore, nextSkip: hasMore && rows.length > 0 ? offset + rows.length : null },
    } }
  }))

  server.registerTool('list_enums', {
    title: 'List enums',
    description: 'Discover enum names with a name filter. Members omitted by default; request members:true for the selected enum. Paginated; follow nextSkip with the same filters.',
    inputSchema: { connection: z.string(), name: z.string().optional(), members: z.boolean().optional(),
      top: z.number().int().min(1).optional(), skip: z.number().int().min(0).optional() },
  }, async ({ connection, name, members = false, top, skip }) => toolResult(async () => {
    const { index } = await pool.get(connection)
    const items = Object.entries(index.enums ?? {})
      .filter(([key]) => !name || key.toLowerCase().includes(name.toLowerCase()))
      .map(([key, def]) => ({ name: key, underlyingType: def.underlyingType,
        memberCount: Object.keys(def.members).length, ...(members ? { members: def.members } : {}) }))
      .sort((a, b) => a.name.localeCompare(b.name))
    const offset = skip ?? 0, limit = clampTop(top, limits)
    const { rows, truncated } = fitRows(items.slice(offset, offset + limit), limits.maxBytes)
    const hasMore = offset + rows.length < items.length
    return { summary: `${rows.length} of ${items.length} enum(s); members ${members ? 'included' : 'omitted'}.`,
      data: { connection, total: items.length, returned: rows.length, skip: offset, top: limit,
        truncated, hasMore, nextSkip: hasMore && rows.length ? offset + rows.length : null, enums: rows } }
  }))
}
