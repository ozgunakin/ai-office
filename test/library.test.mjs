import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'aio-library-test-')));process.env.AI_OFFICE_HOME=path.join(root,'data');
const {discoverMemoryFiles,hashText}=await import('../server/library-sources.js');
const {db,projectsRepo}=await import('../server/db.js');
const lib=await import('../server/library.js');
const write=(file,text)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);};
const home=path.join(root,'home'),project=path.join(home,'project'),other=path.join(home,'external');
const memory=path.join(home,'.claude','projects','encoded','memory','decisions.md');
write(path.join(project,'CLAUDE.md'),'# Decision\nUse the dev branch for deployment.');
write(path.join(project,'README.md'),'Not a memory file');
write(path.join(home,'.claude','CLAUDE.md'),'# General\nKeep answers concise.');
write(path.join(home,'.claude','projects','encoded','session.jsonl'),JSON.stringify({cwd:project,type:'user',message:{content:'SHOULD_NOT_BE_INDEXED'}})+'\n');
write(memory,'# Decision\nKeep production on v10.');
fs.symlinkSync(path.join(home,'.claude'),path.join(home,'.claude-api'),'dir');
write(path.join(home,'.codex','sessions','2026','10','21','rollout.jsonl'),JSON.stringify({type:'session_meta',payload:{cwd:other}})+'\n');
write(path.join(other,'AGENTS.md'),'# Rules\nCheck before deployment.');
projectsRepo.insert({id:'p',name:'Project',color:'#000',folder:project});
const options={home,projects:[{id:'p',folder:project}],sessions:[],accounts:[]};
let discovered;
test.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
test('finds external cwd memory, canonicalizes account aliases, separates general/unassigned',async()=>{
 discovered=await discoverMemoryFiles(options);
 assert.equal(discovered.errors.length,0);assert.equal(discovered.files.length,4);
 assert.equal(discovered.files.filter(f=>f.name==='decisions.md').length,1);
 assert.equal(discovered.files.find(f=>f.file===fs.realpathSync(memory)).scope,'p');
 assert.equal(discovered.files.find(f=>f.file===fs.realpathSync(path.join(other,'AGENTS.md'))).scope,'unassigned');
 assert.equal(discovered.files.find(f=>f.file===fs.realpathSync(path.join(home,'.claude','CLAUDE.md'))).scope,'general');
 assert.ok(!discovered.files.some(f=>f.name==='README.md'));
});
test('scan persists full files and search does not include transcript bodies',async()=>{
 await lib.scanLibrary(async()=>discovered);
 assert.equal(lib.libraryList().counts.all,4);assert.equal(lib.libraryList({q:'SHOULD_NOT_BE_INDEXED'}).total,0);
 assert.equal(lib.libraryList({q:'production v10'}).total,1);
 const row=lib.libraryList({q:'production'}).items[0];assert.equal(lib.libraryDetail(row.id).content,'# Decision\nKeep production on v10.');
});
test('a changed file is rescanned and searchable at once; nothing is written next to the originals',async()=>{
 write(memory,'# Decision\nKeep production on v11.');discovered=await discoverMemoryFiles(options);await lib.scanLibrary(async()=>discovered);
 assert.equal(lib.libraryList({q:'v11'}).total,1);assert.equal(lib.libraryList({q:'v10'}).total,0);
 assert.deepEqual(fs.readdirSync(path.dirname(memory)),['decisions.md']);
 assert.ok(!fs.existsSync(path.join(root,'data','memory-library')),'no index file of its own');
});
test('missing sources keep cached files',async()=>{
 fs.unlinkSync(memory);discovered=await discoverMemoryFiles(options);await lib.scanLibrary(async()=>discovered);
 const missing=lib.libraryList({q:'production'}).items[0];assert.equal(missing.missing,1);
});
test('failed discovery does not mark unrelated files missing',async()=>{
 await lib.scanLibrary(async()=>({files:[],roots:[],errors:['Permission denied']}));assert.equal(lib.libraryList({scope:'unassigned'}).items[0].missing,0);
});
