import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aio-archive-test-'));
process.env.AI_OFFICE_HOME=dir;
const {identifyMessages,mergeMessages,readTranscript,parseClaudeExport}=await import('../server/archive-sources.js');
const {saveArchiveRecord,archiveOverview,archiveList,archiveDetail,validateBrief,chunks,importArchive,assignArchiveProject}=await import('../server/archive.js');
const {db,accountsRepo,sessionsRepo,projectsRepo}=await import('../server/db.js');
test.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
const messages=()=>identifyMessages([{role:'user',text:'repeat',ts:1},{role:'assistant',text:'Done',ts:2},{role:'user',text:'repeat',ts:3}]);
test('dedup preserves repeated messages and appends new evidence',()=>{
 const a=messages();assert.notEqual(a[0].id,a[2].id);
 assert.deepEqual(mergeMessages(a,a),a);
 const b=identifyMessages([...a,{role:'assistant',text:'Verified',ts:4}]);
 assert.equal(mergeMessages(a,b).length,4);
});
test('Claude transcript keeps tool evidence and skips sidechains',async()=>{
 const file=path.join(dir,'claude.jsonl');
 fs.writeFileSync(file,[{sessionId:'s',cwd:'/project',type:'user',message:{content:'hello'}},{type:'assistant',message:{content:[{type:'tool_use',name:'shell',input:{command:'test'}}]}},{type:'user',message:{content:[{type:'tool_result',content:'pass'}]}},{type:'assistant',isSidechain:true,message:{content:'ignore'}}].map(JSON.stringify).join('\n')+'\n{"partial');
 const r=await readTranscript(file,'claude');assert.equal(r.sid,'s');assert.equal(r.messages.length,3);assert.equal(r.malformed,1);assert.equal(r.messages[2].role,'result');
});
test('Codex parser uses messages once, retains tools, excludes injected context',async()=>{
 const file=path.join(dir,'codex.jsonl');
 fs.writeFileSync(file,[{type:'session_meta',payload:{id:'c',cwd:'/x'}},{type:'event_msg',payload:{type:'user_message',message:'hello'}},{type:'response_item',payload:{type:'message',role:'user',content:[{text:'<environment_context>ignore'}]}},{type:'response_item',payload:{type:'message',role:'user',content:[{text:'hello'}]}},{type:'response_item',payload:{type:'function_call_output',output:'passed'}}].map(JSON.stringify).join('\n'));
 const r=await readTranscript(file,'openai');assert.equal(r.messages.length,2);assert.equal(r.sid,'c');assert.equal(r.messages[1].text,'passed');
});
test('full text beyond old 20k limit is searchable, sources dedup and snapshots persist',()=>{
 const r={sid:'test',title:'Archive test',cwd:'/work',created_at:1,updated_at:2,messages:identifyMessages([{role:'user',text:'a'.repeat(25000)+' needleuniqueword',ts:1}])};
 const id=saveArchiveRecord(r,{key:'main',provider:'claude',label:'Main'});
 saveArchiveRecord(r,{key:'api',provider:'claude',label:'API'});
 const list=archiveList({q:'needleuniqueword'});assert.equal(list.total,1);assert.equal(list.records[0].sources.length,2);
 assert.equal(archiveDetail(id).messages.length,1);
 assert.ok(fs.existsSync(path.join(dir,'archive','sessions',`${id}.md`)));
 if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir,'archive','sessions',`${id}.md`)).mode & 0o777,0o600); // No Unix permissions on Windows
 assert.equal(archiveList({source:'API',from:'2030-01-01'}).total,0);
 assert.equal(archiveList({q:'" OR *'}).total,0);
});
test('Office session identity survives provider SID assignment',()=>{
 accountsRepo.insert({id:'test',provider:'claude',auth:'subscription',label:'Test'});
 const s=sessionsRepo.insert({id:'office',provider:'claude',account_id:'test',mode:'chat',title:'Office'});
 const r={sid:'office:office',title:s.title,cwd:'',created_at:1,updated_at:3,messages:messages()};
 const id=saveArchiveRecord(r,{key:'office',provider:'claude',label:'Office'},s);
 const next=saveArchiveRecord({...r,sid:'real-sid'},{key:'office',provider:'claude',label:'Office'},{...s,provider_sid:'real-sid'});
 assert.equal(next,id);assert.equal(archiveDetail(id).provider_sid,'real-sid');
 const fromProvider=saveArchiveRecord({...r,sid:'real-sid'},{key:'provider',provider:'claude',label:'Claude'});assert.equal(fromProvider,id);
});
test('Claude export validates format and is idempotent',()=>{
 assert.throws(()=>parseClaudeExport([{uuid:'invalid'}]));
 const rows=[{uuid:'export1',name:'Chat',created_at:'2026-10-01',chat_messages:[{sender:'human',text:'export needle',created_at:'2026-10-01'}]}];
 importArchive(rows);importArchive(rows);assert.equal(archiveList({q:'export needle'}).total,1);
});
test('project assignment validates and drives grouping',()=>{
 projectsRepo.insert({id:'p',name:'Project',color:'#000'});
 const r=archiveList({q:'needleuniqueword'}).records[0];
 assert.throws(()=>assignArchiveProject(r.id,'invalid'));
 assignArchiveProject(r.id,'p');assert.equal(archiveList({group:'project:p'}).total,1);
 assert.ok(archiveOverview().groups.some((g)=>g.key==='project:p'));
});
test('summaries reject invented citations and unsupported statuses',()=>{
 const valid={topic:'t',items:[{kind:'work',status:'proposed',text:'Plan',refs:['real']}]};
 assert.deepEqual(validateBrief(valid,new Set(['real'])),valid);
 assert.throws(()=>validateBrief(valid,new Set(['other'])));
 assert.throws(()=>validateBrief({...valid,items:[{...valid.items[0],status:'certain'}]},new Set(['real'])));
});
test('chunking includes middle of large input and preserves source refs',()=>{
 const text='start '+ 'x'.repeat(30000)+' MIDDLE '+ 'y'.repeat(30000)+' end';
 const parts=chunks([{ref:'source',text}]);assert.ok(parts.length>2);
 assert.ok(parts.some((p)=>p.text.includes('MIDDLE')));
 assert.ok(parts.every((p)=>p.refs.has('source') && p.text.length<=24000));
});
test('analysis is incremental, versions are retained, and failed updates remain visibly stale',async()=>{
 const {analyzeArchive,archiveHistory}=await import('../server/archive.js');
 let calls=0;
 const generate=async(entries,label)=>{calls++;return {topic:label,items:entries.length?[{kind:'work',status:'completed',text:'Evidence-backed work',refs:[entries[0].ref]}]:[]};};
 await analyzeArchive(generate);const first=calls;assert.ok(first>0);
 await analyzeArchive(generate);assert.equal(calls,first);
 const row=archiveList({q:'needleuniqueword'}).records[0];const original=archiveDetail(row.id);
 saveArchiveRecord({...original,sid:original.provider_sid,messages:identifyMessages([...original.messages,{role:'assistant',text:'new evidence',ts:5}])},{key:'main',provider:'claude',label:'Main'});
 assert.notEqual(archiveDetail(row.id).brief.fingerprint,archiveDetail(row.id).fingerprint);
 assert.equal(archiveOverview().groups.find((g)=>g.key==='project:p').stale,true);
 await analyzeArchive(async()=>{throw new Error('offline');});
 assert.equal(archiveDetail(row.id).brief.fingerprint,original.brief.fingerprint);
 await analyzeArchive(generate);
 const updated=archiveDetail(row.id);assert.equal(updated.history.length,2);assert.equal(updated.brief.fingerprint,updated.fingerprint);
 assert.ok(archiveHistory(row.id,original.brief.fingerprint));
 assert.equal(archiveOverview().groups.find((g)=>g.key==='project:p').stale,false);
});
test('compacted Claude history keeps a new repeated prompt with a distinct native ID',()=>{
 const old=identifyMessages([{role:'user',text:'yes',native_id:'old:0'}]);
 const fresh=identifyMessages([{role:'user',text:'yes',native_id:'new:0'}]);
 assert.equal(mergeMessages(old,fresh).length,2);
 assert.equal(mergeMessages(old,old).length,1);
 const officeCopy=identifyMessages([{role:'user',text:'yes'}]);
 assert.equal(mergeMessages(old,officeCopy).length,1);
});
