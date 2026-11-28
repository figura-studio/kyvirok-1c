import type { MetadataIndex } from '@1c-odata/client'

/** Summary fields are selected on 1C, never by deleting business fields after retrieval. */
export function queryProjection(index: MetadataIndex, entitySet: string,
  select?: string[], expand?: string[]): { fields: string[] | undefined; mode: string } {
  if (select?.length) return { fields: select, mode: 'explicit' }
  // Registers and custom entity types need task-specific dimensions/resources.
  if (!/^(Catalog|Document)_/.test(entitySet)) return { fields: undefined, mode: 'all' }
  const type = Object.hasOwn(index.entitySetToType, entitySet) ? index.entitySetToType[entitySet] : undefined
  const props = type && Object.hasOwn(index.schemas, type) ? index.schemas[type]?.properties : undefined
  if (!props) throw new Error('Unknown entity. Use list_entities with a name filter.')
  const candidates = ['Ref_Key', 'DataVersion', 'Code', 'Description', 'Number', 'Date', 'Posted',
    'DeletionMark', 'Организация_Key', 'Контрагент_Key', 'СуммаДокумента', 'ВалютаДокумента_Key']
  const fields = candidates.filter(name => Object.hasOwn(props, name) && !props[name]?.type.startsWith('Collection('))
  if (!fields.length) throw new Error('No standard summary fields. Supply select with the required fields (or ["*"] for all).')
  // Preserve available composite-reference discriminators, needed to resolve keys correctly.
  for (const name of [...fields]) {
    const companion = name.endsWith('_Key') ? name.slice(0, -4) + '_Type' : name + '_Type'
    if (Object.hasOwn(props, companion)) fields.push(companion)
  }
  for (const nav of expand ?? []) if (!fields.includes(nav)) fields.push(nav)
  return { fields, mode: 'summary' }
}
