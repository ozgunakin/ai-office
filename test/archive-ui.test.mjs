import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const section=source.slice(source.indexOf('// ---------- Shared conversation archive'),source.indexOf('// ---------- Başlat ----------'));
const ctx=vm.createContext({store:{get:()=>"",set:()=>{}},state:{memTab:'archive',data:{projects:[]}},Date,Set,URLSearchParams,
 esc:s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),icon:()=>'',ago:()=> 'today'});
vm.runInContext(section,ctx);const run=s=>vm.runInContext(s,ctx);
const fixture=()=>({items:[],counts:{all:0,general:0,unassigned:0},total:0,projects:[],job:{running:false,errors:[]}});
ctx.home=p=>String(p).replace(/^\/Users\/[^/]+/,'~');ctx.base=p=>p.split('/').pop();ctx.store={get:()=>'',set:()=>{}};ctx.md=s=>s;ctx.toast=()=>{};ctx.api=()=>new Promise(()=>{});ctx.$=()=>null;ctx.projMemFor=()=>null;ctx.pjLogo=()=>'';ctx.project=()=>null;
const overview=()=>({general:[{tool:'Claude',path:'/Users/x/.claude/CLAUDE.md',exists:false}],projects:[{id:'p',name:'Shop',color:'#000',home:'/Users/x/shop',files:4,folders:2,synced_at:null,new_since:3},{id:'q',name:'Docs',color:'#000',home:null,suggest:null,files:0,folders:0,synced_at:null,new_since:0}]});
test('memory page: search in the header, sync shown on the project (no separate needs-sync box), projects beside their detail; no model-based extraction',()=>{
 assert.match(run('viewMemory()'),/Loading/);
 ctx.state.memOverview=overview();
 const html=run('viewMemory()');
 assert.match(html,/id="library-q"/);assert.ok(!html.includes('library-conversations'),'conversations open from the Shared memory window, not the header');assert.ok(!html.includes('library-tab-decisions'));assert.ok(!html.includes('library-extract'));
 assert.ok(!html.includes('mem-needs'));assert.match(html,/data-sync="p"/);assert.match(html,/3 notes in other folders not merged yet/);
 assert.match(html,/data-act="mem-what"[^>]*>What memory does</);assert.ok(!html.includes('mem-what-grid'),'the cards open from the header button, not on the page');
 const what=run('memWhatHTML()');assert.match(what,/data-act="mem-merge-pick"/);assert.match(what,/1 project has new notes/);assert.match(what,/Not created yet/);
 assert.match(html,/data-memsel="p"/);assert.match(html,/data-memsel="__unfiled"/);assert.match(html,/Not in a project/);
 assert.match(html,/data-memsel="__all"/);assert.match(html,/data-memsel="__general"[^>]*>.*No shared rules yet/s);assert.ok(!/brief/i.test(html));
});
test('Shared rules shows the shared rules files, offers to create them, and says when none exist',()=>{
 ctx.state.memOverview=overview();ctx.state.memSel='__general';ctx.state.memRead=null;
 ctx.state.memGeneral={general:[{tool:'Claude',path:'/Users/x/.claude/CLAUDE.md',exists:false},{tool:'Codex',path:'/Users/x/.codex/AGENTS.md',exists:true,mtime:1}],home:null,collected_at:null};
 const html=run('memDetailHTML()');assert.match(html,/data-act="collect"/);assert.match(html,/data-memcreate=/);assert.match(html,/data-memfile="\/Users\/x\/.codex\/AGENTS.md"/);
 ctx.state.memGeneral.general[1].exists=false;assert.match(run('memDetailHTML()'),/No shared rules yet/);
});
test('a project without a main folder offers to pick one instead of Sync',()=>{
 ctx.state.memOverview=overview();ctx.state.memSel='q';
 ctx.homeAsk=(p,list)=>`HOMEASK ${p.id} ${list.length}`;ctx.project=()=>null;
 const html=run('memDetailHTML()');assert.match(html,/HOMEASK q 0/);assert.ok(!html.includes('data-sync'));
});
test('search uses the same notes and conversations search as the MCP tool, escaped; notes open beside, conversations at the hit',()=>{
 ctx.state.memOverview=overview();run("libraryFilters.q='proxy'");
 ctx.state.memFind={q:'proxy',notes:[{path:'/Users/x/n.md',line:3,mtime:1,project:'Shop',snip:'<script>bad</script>'}],convs:[{id:'abc123',msg:'m1',title:'<Proxy> fix',tool:'Claude Code',project:'Shop',updated_at:1,snip:'mysql «proxy»'}]};
 const html=run('viewMemory()');
 assert.match(html,/Notes · 1/);assert.match(html,/Conversations · 1/);assert.match(html,/data-memfile="\/Users\/x\/n.md"/);assert.match(html,/data-memconv="abc123" data-msg="m1"/);
 assert.ok(!html.includes('<script>'));assert.match(html,/&lt;Proxy&gt; fix/);
 ctx.state.memFind={q:'proxy',notes:[],convs:[]};assert.match(run('viewMemory()'),/Nothing found for/);
 run("libraryFilters.q=''");ctx.state.memFind=null;
});
test('conversations require explicit navigation and have no analysis action',()=>{
 run("libraryView='conversations'");const html=run('viewMemory()');assert.match(html,/Refresh conversations/);assert.match(html,/library-back/);assert.ok(!html.includes('archive-analyze'));assert.ok(!html.includes('library-refresh'));
});
