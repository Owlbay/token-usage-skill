import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {diagnosticPrompt} from '../scripts/lib/diagnostics.mjs';

const source=fs.readFileSync(new URL('../scripts/token-usage.ts',import.meta.url),'utf8');
const render=source.slice(source.indexOf('function renderDiagnostics(id,kind) {'),source.indexOf('function renderCalls(calls) {'));
// Only model the DOM operations this renderer uses; never open user logs in a browser.
function harness(){
  const slots=Object.fromEntries(['.diag-panel','[data-list]','[data-pager]','[data-search]','[data-prev]','[data-next]'].map(k=>[k,{innerHTML:'',open:false}]));
  const root={innerHTML:'',hidden:false,querySelector:k=>slots[k],querySelectorAll:k=>{
    const attr=k.slice(1,-1),key=attr.replace(/^data-/,'');
    return [...slots['[data-list]'].innerHTML.matchAll(new RegExp(attr+'="([^"]+)"','g'))].map(m=>{const b={dataset:{[key]:m[1]}};buttons[m[1]+key]=b;return b;});
  }};
  const buttons={},copied=[],state={range:'all',tools:new Set(['codex']),proj:-1};
  const group=(i,kind='command')=>({id:'d'+kind+i,kind,tool:'codex',target:'task '+i,count:20-i,exitCode:1,firstDay:'2026-09-01',lastDay:'2026-09-28',sessionIds:['session'],projects:['/project'],occurrences:[{s:0,day:'2026-09-28',h:0,count:20-i}],samples:[{excerpt:i===2?'Error: <unsafe> & "quoted"':'Error: evidence '+i,sid:'session',at:1,source:{viewer:'sources/test.html#L42',label:'/logs/session.jsonl:42',recordHash:'abc'}}]});
  const D={diagnostics:[...Array.from({length:14},(_,i)=>group(i)),group(0,'mcp'),group(1,'skill')]};
  const ctx=vm.createContext({$:()=>root,state,D,S:[{proj:0}],rangeStart:()=>0,TOOL_LABEL:{codex:'Codex'},esc:s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),diagnosticPrompt,copyText:async s=>{copied.push(s);return true;},toast:()=>{}});
  vm.runInContext(render,ctx);
  return {root,slots,buttons,copied,state,D,run:kind=>ctx.renderDiagnostics('test',kind)};
}
test('diagnostics render at each panel bottom and start collapsed with six cards',()=>{
  for(const [panel,table,diag,next]of [['calls','callTbl','callDiagnostics','cmds'],['cmds','cmdTbl','cmdDiagnostics','sessions']]){
    const chunk=source.slice(source.indexOf('data-panel="'+panel+'"'),source.indexOf('data-panel="'+next+'"'));
    assert(chunk.indexOf('id="'+table+'"')<chunk.indexOf('id="'+diag+'"'));
    assert.match(chunk,new RegExp('</section>\\s*<section class="card diagnostics-card" id="'+diag+'"'));
  }
  const h=harness();h.run('command');
  assert(!h.root.innerHTML.includes('class="diag-panel" open'));
  assert.equal((h.slots['[data-list]'].innerHTML.match(/<article/g)||[]).length,6);
  assert(h.slots['[data-list]'].innerHTML.includes('&lt;unsafe&gt;'));
  assert(h.slots['[data-pager]'].innerHTML.includes('1–6 / 14'));
});
test('search and pagination keep copy actions bound to the visible evidence',async()=>{
  const h=harness();h.run('command');h.slots['[data-next]'].onclick();
  assert(h.slots['[data-list]'].innerHTML.includes('task 6'));
  assert(!h.slots['[data-list]'].innerHTML.includes('<h3>task 0</h3>'));
  await h.buttons.dcommand6diagnostic.onclick();
  assert.equal(h.copied.at(-1),diagnosticPrompt({...h.D.diagnostics[6],totalCount:14}));
  h.slots['[data-search]'].oninput({target:{value:'evidence 13'}});
  assert.equal((h.slots['[data-list]'].innerHTML.match(/<article/g)||[]).length,1);
  await h.buttons.dcommand13locations.onclick();assert.equal(h.copied.at(-1),'/logs/session.jsonl:42');
  h.slots['[data-search]'].oninput({target:{value:'nothing matches'}});
  assert(h.slots['[data-list]'].innerHTML.includes('没有匹配'));
});
test('MCP and Skill have independent searches; builtins hide evidence; filters clamp pages',()=>{
  const h=harness();h.run('command');h.slots['[data-next]'].onclick();h.slots['[data-next]'].onclick();
  h.D.diagnostics=h.D.diagnostics.filter(g=>g.kind!=='command'||g.target==='task 0');h.run('command');
  assert(h.slots['[data-pager]'].innerHTML.includes('1–1 / 1'));
  h.slots['[data-search]'].oninput({target:{value:'missing'}});
  h.run('mcp');assert(h.slots['[data-list]'].innerHTML.includes('task 0'));
  h.run('skill');assert(h.slots['[data-list]'].innerHTML.includes('task 1'));
  h.run('builtin');assert.equal(h.root.hidden,true);
  h.run('mcp');assert.equal(h.root.hidden,false);
  h.state.tools.clear();h.run('mcp');assert(h.slots['[data-list]'].innerHTML.includes('没有已确认'));
});
