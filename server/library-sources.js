// Bounded discovery of memory Markdown. Session logs are inspected for cwd metadata only.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
export const hashText = (text) => crypto.createHash('sha256').update(text).digest('hex');
export const foldText = (text) => String(text).toLocaleLowerCase('tr').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/ı/g,'i');
const NAMES = ['CLAUDE.md','CLAUDE.local.md','AGENTS.md','MEMORY.md','.claude/CLAUDE.md','.codex/AGENTS.md'];
const SKIP = new Set(['node_modules','.git','subagents','plugins','skills-plugin','rpm','archive']);
async function* walk(dir, accept, depth=5) {
  let rows; try { rows=await fs.promises.readdir(dir,{withFileTypes:true}); } catch(e) { if(e.code==='ENOENT') return; throw e; }
  for(const row of rows) {
    const file=path.join(dir,row.name);
    if(row.isDirectory() && depth>0 && !SKIP.has(row.name)) yield* walk(file,accept,depth-1);
    else if(row.isFile() && accept(row.name)) yield file;
  }
}
async function metadataCwd(file) {
  const handle=await fs.promises.open(file,'r');
  try {
    const bytes=Buffer.alloc(262144);const {bytesRead}=await handle.read(bytes,0,bytes.length,0);
    for(const line of bytes.subarray(0,bytesRead).toString('utf8').split('\n')) {
      try { const d=JSON.parse(line);const cwd=d.cwd || (d.type==='session_meta' ? d.payload?.cwd : null);if(typeof cwd==='string' && path.isAbsolute(cwd)) return cwd; } catch { /* next complete metadata line */ }
    }
  } finally { await handle.close(); }
  return null;
}
export async function discoverMemoryFiles({home=os.homedir(),projects=[],sessions=[],accounts=[],custom=[],resolve=null}={}) {
  const found=new Map(), roots=[], errors=[], dirs=new Set(sessions.map(s=>s.cwd).filter(Boolean));
  const pretty=p=>p.startsWith(home+path.sep)?'~'+p.slice(home.length):p;
  // resolve: project place rules (places.js); otherwise the old guess (project folder, then the project of sessions in that folder)
  const owner=cwd=>(resolve&&cwd&&resolve(cwd))||projects.filter(p=>p.folder && (cwd===p.folder || cwd.startsWith(p.folder+path.sep))).sort((a,b)=>b.folder.length-a.folder.length)[0]?.id || [...new Set(sessions.filter(s=>s.cwd===cwd && s.project_id).map(s=>s.project_id))].filter(id=>projects.some(p=>p.id===id)).reduce((a,v,i,all)=>all.length===1?v:null,null);
  const add=async(file,source,cwd='',general=false)=>{
    let real,stat;try{real=await fs.promises.realpath(file);stat=await fs.promises.stat(real);}catch(e){if(e.code!=='ENOENT')errors.push(`${pretty(file)}: ${e.code}`);return;}
    if(!stat.isFile() || !/\.md$/i.test(real))return;
    if(found.has(real)){const f=found.get(real);if(!f.sources.includes(source))f.sources.push(source);return;}
    if(found.size>=4000)throw new Error('File limit reached (4000). Narrow the configured sources.');
    found.set(real,{id:hashText(real).slice(0,24),file:real,path:pretty(real),name:path.basename(real),scope:general?'general':owner(cwd)||'unassigned',sources:[source],mtime:stat.mtimeMs,size:stat.size});
  };
  const scan=async(root,label,fn)=>{const report={path:pretty(root),label,status:'available',count:0};roots.push(report);try{await fs.promises.access(root);const before=found.size;await fn();report.count=found.size-before;}catch(e){report.status=e.code==='ENOENT'?'not found':'read error';if(e.code!=='ENOENT')errors.push(`${label}: ${e.message}`);}};
  for(const p of projects)if(p.folder)dirs.add(p.folder);
  const claudeRoots=[path.join(home,'.claude'),path.join(home,'.claude-api'),...accounts.filter(a=>a.provider==='claude'&&a.config_dir).map(a=>a.config_dir)];
  for(const root of new Set(claudeRoots))await scan(root,'Claude · '+pretty(root),async()=>{
    await add(path.join(root,'CLAUDE.md'),pretty(root),home,true);
    const cwdByEncoded=new Map();
    for await(const file of walk(path.join(root,'projects'),n=>n.endsWith('.jsonl'),1)){
      try{const cwd=await metadataCwd(file);if(cwd){dirs.add(cwd);cwdByEncoded.set(path.dirname(file),cwd);}}catch(e){errors.push(`${pretty(file)}: ${e.code}`);}
    }
    let projectsDirs=[];try{projectsDirs=await fs.promises.readdir(path.join(root,'projects'),{withFileTypes:true});}catch(e){if(e.code!=='ENOENT')throw e;}
    for(const d of projectsDirs)if(d.isDirectory()){
      const base=path.join(root,'projects',d.name);const cwd=cwdByEncoded.get(base)||[...dirs].find(c=>c.replace(/[^a-zA-Z0-9]/g,'-')===d.name)||'';
      for await(const file of walk(path.join(base,'memory'),n=>/\.md$/i.test(n),3))await add(file,pretty(root),cwd);
    }
  });
  const codexRoots=[path.join(home,'.codex'),...accounts.filter(a=>a.provider==='openai'&&a.config_dir).map(a=>a.config_dir)];
  for(const root of new Set(codexRoots))await scan(root,'Codex · '+pretty(root),async()=>{
    await add(path.join(root,'AGENTS.md'),pretty(root),home,true);
    for(const sub of ['sessions','archived_sessions'])for await(const file of walk(path.join(root,sub),n=>n.endsWith('.jsonl'),4)){
      try{const cwd=await metadataCwd(file);if(cwd)dirs.add(cwd);}catch(e){errors.push(`${pretty(file)}: ${e.code}`);}
    }
    for await(const file of walk(path.join(root,'memories'),n=>/\.md$/i.test(n),3))await add(file,pretty(root),'');
  });
  const desktop=path.join(home,'Library','Application Support','Claude');
  for(const sub of ['claude-code-sessions','local-agent-mode-sessions'])await scan(path.join(desktop,sub),'Claude Desktop · '+sub,async()=>{
    for await(const file of walk(path.join(desktop,sub),n=>/^local_.*\.json$/.test(n),3)){
      try{const meta=JSON.parse(await fs.promises.readFile(file,'utf8'));for(const cwd of [meta.originCwd,meta.cwd,...(meta.userSelectedFolders||[])])if(typeof cwd==='string'&&path.isAbsolute(cwd))dirs.add(cwd);}catch(e){errors.push(`${pretty(file)}: metadata unreadable`);}
    }
  });
  for(const cwd of dirs)await scan(cwd,'Project folder',async()=>{
    for(const n of NAMES)await add(path.join(cwd,n),'Project folder',cwd,cwd===home);
    for(const sub of ['memory','.memory','.claude/memory','.codex/memory'])for await(const file of walk(path.join(cwd,sub),n=>/\.md$/i.test(n),3))await add(file,'Project memory',cwd);
  });
  for(const root of custom)await scan(root,'Added source',async()=>{
    const stat=await fs.promises.stat(root);
    if(stat.isFile())await add(root,'Added source',path.dirname(root));
    else for await(const file of walk(root,n=>/\.md$/i.test(n),5))await add(file,'Added source',root);
  });
  return {files:[...found.values()],roots,errors};
}
