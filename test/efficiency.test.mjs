import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const entitySet = 'Document_Заказ'
const key = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`
const props = [ ['Ref_Key','Edm.Guid'], ['DataVersion','Edm.String'], ['Number','Edm.String'],
  ['Posted','Edm.Boolean'], ['Комментарий','Edm.String'], ['Товары','Collection(StandardODATA.Line)'],
  ...Array.from({length:100},(_,i)=>['Поле'+i,'Edm.String']) ]
const xml = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
<edmx:DataServices xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" m:DataServiceVersion="3.0">
<Schema xmlns="http://schemas.microsoft.com/ado/2009/11/edm" Namespace="StandardODATA">
<EntityType Name="${entitySet}"><Key><PropertyRef Name="Ref_Key"/></Key>
${props.map(([name,type])=>`<Property Name="${name}" Type="${type}"/>`).join('')}
</EntityType><ComplexType Name="Line"><Property Name="Количество" Type="Edm.Int32"/></ComplexType>
${Array.from({length:30},(_,i)=>`<EnumType Name="Enum${i}" UnderlyingType="Edm.Int32"><Member Name="First" Value="0"/><Member Name="Second" Value="1"/></EnumType>`).join('')}
<EntityContainer Name="StandardODATA" m:IsDefaultEntityContainer="true">
<EntitySet Name="${entitySet}" EntityType="StandardODATA.${entitySet}"/>
</EntityContainer></Schema></edmx:DataServices></edmx:Edmx>`

async function fixture(t, {bundle, env = {}} = {}) {
  let metadataReads=0, reads=0, writes=0, lastQuery, liveNumber='10'
  const dir=await mkdtemp(join(tmpdir(),'kyvirok-efficiency-'))
  const server=createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost')
    res.setHeader('Content-Type','application/json')
    if(req.method!=='GET') { writes++; res.statusCode=405; return res.end('{}') }
    if(url.pathname.endsWith('$metadata')) {
      metadataReads++; res.setHeader('Content-Type','application/xml'); return res.end(xml)
    }
    reads++; lastQuery=url.searchParams
    const all=Array.from({length:45},(_,i)=>({Ref_Key:key(i+1),DataVersion:'v1',Number:i===0?liveNumber:String(i+10),Posted:false,
      Комментарий:'Важно: комментарий для проверки',Товары:[{Количество:17}],
      ...Object.fromEntries(Array.from({length:100},(_,j)=>['Поле'+j,'Дополнительное значение '.repeat(2)]))}))
    if(url.pathname.endsWith('/$count')) return res.end('45')
    if(url.pathname.includes('(')) return res.end(JSON.stringify(all[0]))
    const top=Number(url.searchParams.get('$top')??50), skip=Number(url.searchParams.get('$skip')??0)
    const selected=url.searchParams.get('$select')?.split(',')
    const value=all.slice(skip,skip+top).map(row=>selected && !selected.includes('*') ? Object.fromEntries(selected.filter(p=>p in row).map(p=>[p,row[p]])) : row)
    res.end(JSON.stringify({value,...(url.searchParams.has('$inlinecount')?{'odata.count':45}:{})}))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  await writeFile(join(dir,'config.json'),JSON.stringify({connections:{demo:{baseUrl:`http://127.0.0.1:${server.address().port}/odata/standard.odata`,login:'fixture',serverTimezone:'UTC'}}}))
  const policy={demo:Object.fromEntries(Array.from({length:40},(_,i)=>['Document_Тест'+i,{create:props.slice(4).map(([name])=>name)}]))}
  await writeFile(join(dir,'write-policy.json'),JSON.stringify(policy))
  const client=new Client({name:'efficiency-test',version:'1'})
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:[bundle??fileURLToPath(new URL('../plugins/kyvirok-1c/server.mjs',import.meta.url))],
    env:{ONEC_MCP_DATA_DIR:dir,ONEC_DEMO_PASSWORD:'fixture',...env}}))
  t.after(async()=>{await client.close(); await new Promise(resolve=>server.close(resolve)); await rm(dir,{recursive:true,force:true})})
  const call=async(name,args={})=>{
    const result=await client.callTool({name,arguments:args})
    assert.ok(!result.isError,result.content[0]?.text)
    return result
  }
  return {client,call,stats:()=>({metadataReads,reads,writes,lastQuery}),setNumber:value=>{liveNumber=value}}
}

test('default summary is projected on HTTP; explicit fields, paging and fresh records remain available',async t=>{
  const f=await fixture(t), args={connection:'demo',entitySet,orderBy:[{field:'Ref_Key'}]}
  let r=(await f.call('query',args)).structuredContent
  assert.equal(r.value.length,20); assert.equal(r.projection.mode,'summary')
  assert.equal(r.pagination.nextSkip,20); assert.equal(r.pagination.hasMore,true)
  assert.equal(f.stats().lastQuery.get('$select'),'Ref_Key,DataVersion,Number,Posted')
  assert.equal('Комментарий' in r.value[0],false)
  assert.equal('Товары' in r.value[0],false)
  const ids=r.value.map(row=>row.Ref_Key)
  while(r.pagination.nextSkip!==null) {
    r=(await f.call('query',{...args,skip:r.pagination.nextSkip})).structuredContent
    ids.push(...r.value.map(row=>row.Ref_Key))
  }
  assert.equal(ids.length,45); assert.equal(new Set(ids).size,45)
  r=(await f.call('query',{...args,select:['Ref_Key','Комментарий','Товары'],top:1})).structuredContent
  assert.equal(r.projection.mode,'explicit'); assert.match(r.value[0].Комментарий,/Важно/)
  assert.deepEqual(r.value[0].Товары,[{Количество:17}])
  f.setNumber('changed')
  assert.equal((await f.call('query',{...args,top:1})).structuredContent.value[0].Number,'changed')
  assert.equal(f.stats().metadataReads,1); assert.equal(f.stats().writes,0)
  await f.call('refresh_metadata',{connection:'demo'}); assert.equal(f.stats().metadataReads,2)
})

test('byte-truncated pages resume after returned rows; explicit full projection is preserved',async t=>{
  const f=await fixture(t,{env:{ONEC_MCP_MAX_BYTES:'1200'}})
  const args={connection:'demo',entitySet,select:['*'],top:3,orderBy:[{field:'Ref_Key'}]}
  const r=(await f.call('query',args)).structuredContent
  assert.equal(r.pagination.truncated,true)
  assert.equal(r.pagination.nextSkip,1)
  assert.equal(r.value[0].Поле99,'Дополнительное значение '.repeat(2))
  const next=(await f.call('query',{...args,skip:r.pagination.nextSkip})).structuredContent
  assert.equal(next.value[0].Ref_Key,key(2))
})

test('targeted schema, complete schema pagination, enum member opt-in and compact diagnostics',async t=>{
  const f=await fixture(t), args={connection:'demo',entity:entitySet}
  let r=(await f.call('describe_entity',args)).structuredContent
  assert.equal(r.properties.length,20); assert.equal(r.pagination.hasMore,true)
  const names=r.properties.map(p=>p.name)
  while(r.pagination.nextSkip!==null) {
    r=(await f.call('describe_entity',{...args,skip:r.pagination.nextSkip})).structuredContent
    names.push(...r.properties.map(p=>p.name))
  }
  assert.equal(names.length,props.length); assert.equal(new Set(names).size,props.length)
  r=(await f.call('describe_entity',{...args,fields:['Комментарий','Товары','Missing']})).structuredContent
  assert.deepEqual(r.properties.map(p=>p.name),['Комментарий','Товары'])
  assert.deepEqual(r.missingFields,['Missing'])
  assert.equal(r.pagination.hasMore,false)
  r=(await f.call('list_enums',{connection:'demo'})).structuredContent
  assert.equal(r.enums.length,20); assert.equal(r.enums[0].memberCount,2)
  assert.equal('members' in r.enums[0],false); assert.equal(r.nextSkip,20)
  r=(await f.call('list_enums',{connection:'demo',name:'Enum0',members:true})).structuredContent
  assert.equal(Object.keys(r.enums[0].members).length,2)
  r=(await f.call('get_write_policy')).structuredContent
  assert.equal(r.permissionsOmitted,true); assert.equal('permissions' in r,false)
  assert.equal(r.connectionCount,1)
  assert.equal(Object.keys((await f.call('get_write_policy',{details:true})).structuredContent.permissions.demo).length,40)
  assert.equal(f.stats().metadataReads,1); assert.equal(f.stats().reads,0); assert.equal(f.stats().writes,0)
})

test('representative response-size benchmark against preview.3', {skip:!process.env.KYVIROK_BENCH_BASELINE},async t=>{
  const before=await fixture(t,{bundle:process.env.KYVIROK_BENCH_BASELINE}), after=await fixture(t)
  const cases=[['query',{connection:'demo',entitySet}],
    ['describe_entity',{connection:'demo',entity:entitySet}],['get_write_policy',{}],
    ['list_enums',{connection:'demo'}]]
  const metrics=[]
  for(const [name,args] of cases) {
    const a=await before.call(name,args), b=await after.call(name,args)
    const bytes=result=>Buffer.byteLength(result.content.filter(x=>x.type==='text').map(x=>x.text).join('\n'))
    const oldBytes=bytes(a),newBytes=bytes(b)
    assert.ok(newBytes<oldBytes,name)
    metrics.push({tool:name,beforeTextBytes:oldBytes,afterTextBytes:newBytes,
      reductionPercent:Number((100*(1-newBytes/oldBytes)).toFixed(1)),
      beforeReturned:a.structuredContent.pagination?.returned??a.structuredContent.properties?.length??a.structuredContent.returned,
      afterReturned:b.structuredContent.pagination?.returned??b.structuredContent.properties?.length??b.structuredContent.returned})
  }
  if(process.env.KYVIROK_BENCH_OUTPUT) await writeFile(process.env.KYVIROK_BENCH_OUTPUT,JSON.stringify({fixture:'45 documents, 106 fields, 30 enums, 40 policy entities; synthetic, no customer data',unit:'UTF-8 bytes in text content, not model tokens or subscription usage',metrics},null,2))
  console.log(JSON.stringify(metrics))
})
