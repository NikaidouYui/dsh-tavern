import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFile} from 'node:fs/promises'
for (const path of ['tavern-plugin/src/client/android-web-polyfills.js','android/dsh-tavern-entry/client.js']) {
 test(path+' supports DSH history findLast on WebView 95',async()=>{
  const context=vm.createContext({window:{__ModuleLoader__:{load(){}}},AbortSignal,AbortController})
  vm.runInContext('delete Array.prototype.findLast; delete Array.prototype.findLastIndex',context)
  vm.runInContext(await readFile(new URL('../'+path,import.meta.url),'utf8'),context)
  assert.equal(vm.runInContext('[{seq:1},{seq:3},{seq:2}].sort((a,b)=>a.seq-b.seq).findLast(x=>x.seq<3).seq',context),2)
  assert.equal(vm.runInContext('[1,2,1].findLastIndex(x=>x===1)',context),2)
  assert.equal(vm.runInContext('[,].findLastIndex(x=>x===undefined)',context),0)
  assert.equal(vm.runInContext('Array.prototype.findLast.call({0:7,length:1},function(x){return x===this.value},{value:7})',context),7)
  assert.equal(vm.runInContext('Object.getOwnPropertyDescriptor(Array.prototype,"findLast").enumerable',context),false)
 })
 test(path+' supports Map.groupBy and Object.groupBy on WebView < 117 without overriding native',async()=>{
  const context=vm.createContext({window:{__ModuleLoader__:{load(){}}},AbortSignal,AbortController})
  vm.runInContext('delete Map.groupBy; delete Object.groupBy',context)
  vm.runInContext(await readFile(new URL('../'+path,import.meta.url),'utf8'),context)
  assert.deepEqual(
   JSON.parse(vm.runInContext('JSON.stringify(Array.from(Map.groupBy([{modId:"a",id:1},{modId:"b",id:2},{modId:"a",id:3}],(x,i)=>x.modId+":"+Math.floor(i/2))))',context)),
   [['a:0',[{modId:'a',id:1}]],['b:0',[{modId:'b',id:2}]],['a:1',[{modId:'a',id:3}]]]
  )
  assert.deepEqual(
   JSON.parse(vm.runInContext('JSON.stringify(Object.groupBy([{k:"toString",v:1},{k:"a",v:2},{k:"a",v:3}],x=>x.k))',context)),
   {toString:[{k:'toString',v:1}],a:[{k:'a',v:2},{k:'a',v:3}]}
  )
  assert.equal(vm.runInContext('Object.getPrototypeOf(Object.groupBy([],x=>x))',context),null)
  assert.equal(vm.runInContext('Object.getOwnPropertyDescriptor(Map,"groupBy").enumerable',context),false)
  assert.equal(vm.runInContext('Object.getOwnPropertyDescriptor(Object,"groupBy").enumerable',context),false)

  // 原生实现已存在时不得覆盖
  const nativeCtx=vm.createContext({window:{__ModuleLoader__:{load(){}}},AbortSignal,AbortController})
  vm.runInContext('const sentinelMap=function(){}; const sentinelObj=function(){}; Map.groupBy=sentinelMap; Object.groupBy=sentinelObj; globalThis.__s={m:sentinelMap,o:sentinelObj}',nativeCtx)
  vm.runInContext(await readFile(new URL('../'+path,import.meta.url),'utf8'),nativeCtx)
  assert.equal(vm.runInContext('Map.groupBy===globalThis.__s.m && Object.groupBy===globalThis.__s.o',nativeCtx),true)
 })
 test(path+' supports crypto.randomUUID in insecure HTTP contexts without overriding native',async()=>{
  const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  // 模拟局域网 HTTP：仅有 crypto.getRandomValues，缺少 crypto.randomUUID
  const httpCrypto={getRandomValues(bytes){for(let i=0;i<bytes.length;i++)bytes[i]=(i*17+3)&0xff;return bytes}}
  const httpCtx=vm.createContext({window:{__ModuleLoader__:{load(){}}},crypto:httpCrypto,AbortSignal,AbortController,Uint8Array})
  vm.runInContext(await readFile(new URL('../'+path,import.meta.url),'utf8'),httpCtx)
  const generated=vm.runInContext('crypto.randomUUID()',httpCtx)
  assert.match(generated,uuidPattern)
  assert.equal(generated,'03142536-4758-497a-8b9c-adbecfe0f102')

  // 无 getRandomValues 时也应退化生成合法 UUID v4
  const fallbackCtx=vm.createContext({window:{__ModuleLoader__:{load(){}}},crypto:{},AbortSignal,AbortController,Uint8Array})
  vm.runInContext(await readFile(new URL('../'+path,import.meta.url),'utf8'),fallbackCtx)
  assert.match(vm.runInContext('crypto.randomUUID()',fallbackCtx),uuidPattern)

  // 原生 crypto.randomUUID 已存在时不得覆盖
  const sentinel=()=>'native-uuid-keep'
  const nativeCtx=vm.createContext({window:{__ModuleLoader__:{load(){}}},crypto:{randomUUID:sentinel},AbortSignal,AbortController,Uint8Array})
  vm.runInContext(await readFile(new URL('../'+path,import.meta.url),'utf8'),nativeCtx)
  assert.equal(vm.runInContext('crypto.randomUUID()',nativeCtx),'native-uuid-keep')
 })
}
