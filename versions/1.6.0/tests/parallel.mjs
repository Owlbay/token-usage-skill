import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'token-usage-150-test-'));
process.env.HOME=temp;process.env.CODEX_HOME=path.join(temp,'.codex');process.env.TOKEN_USAGE_HOME=path.join(temp,'out');
const {Collector,collectCodex,collectCodexParallel}=await import('../scripts/token-usage.ts');
const {lines}=await import('../scripts/lib/runtime.mjs');
const day=path.join(temp,'.codex','sessions','2026','09','28');fs.mkdirSync(day,{recursive:true});
let t=Date.parse('2026-09-28T04:00:00Z');
const ev=(type,payload)=>JSON.stringify({timestamp:new Date(t+=1000).toISOString(),type,payload});
const tok=(n)=>ev('event_msg',{type:'token_count',info:{total_token_usage:{input_tokens:n*10,cached_input_tokens:n,output_tokens:n*2},last_token_usage:{input_tokens:10,cached_input_tokens:1,output_tokens:2}}});
const parent=[
 ev('session_meta',{id:'11111111-1111-1111-1111-111111111111',cwd:'/p/one'}),
 ev('turn_context',{model:'gpt-5.4',cwd:'/p/one'}),
 ev('event_msg',{type:'user_message',message:'修复构建'}),
 ev('response_item',{type:'function_call',name:'exec_command',call_id:'c1',arguments:JSON.stringify({cmd:'npm test'})}),
 ev('response_item',{type:'function_call_output',call_id:'c1',output:'Error: 2 tests failed\nProcess exited with code 1'}),
 ev('response_item',{type:'function_call',name:'mcp__demo__query',call_id:'m1',arguments:'{}'}),
 ev('response_item',{type:'function_call_output',call_id:'m1',output:JSON.stringify({isError:true,content:'Error: denied'})}),
 ev('response_item',{type:'custom_tool_call',name:'exec',call_id:'x1',input:'await tools.exec_command({"cmd":"git status"});'}),
 ev('response_item',{type:'custom_tool_call_output',call_id:'x1',output:'Exit code: 128\nfatal: not a git repository'}),
 ev('event_msg',{type:'item_completed',item:{type:'CommandExecution',id:'e1',command:'ls missing',exit_code:2,aggregated_output:'ls: missing: No such file'}}),
 ev('response_item',{type:'function_call',name:'apply_patch',call_id:'p1',arguments:'*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch'}),
 tok(1),tok(2),
];
// 分叉会话复制父会话的历史，再追加自己的调用
const fork=[ev('session_meta',{id:'22222222-2222-2222-2222-222222222222',cwd:'/p/one',source:{subagent:{thread_spawn:{parent_thread_id:'11111111-1111-1111-1111-111111111111'}}}}),...parent.slice(1),
 ev('response_item',{type:'function_call',name:'exec_command',call_id:'c2',arguments:JSON.stringify({cmd:'npm run build'})}),
 ev('response_item',{type:'function_call_output',call_id:'c2',output:'Process exited with code 0'}),tok(3)];
fs.writeFileSync(path.join(day,'rollout-2026-09-28T04-00-00-11111111-1111-1111-1111-111111111111.jsonl'),parent.join('\n'));
fs.writeFileSync(path.join(day,'rollout-2026-09-28T04-10-00-22222222-2222-2222-2222-222222222222.jsonl'),fork.join('\n'));
for(let i=0;i<6;i++)fs.writeFileSync(path.join(day,`rollout-2026-09-28T05-0${i}-00-3333333${i}-3333-3333-3333-333333333333.jsonl`),[ev('session_meta',{id:`3333333${i}-3333-3333-3333-333333333333`,cwd:'/p/two'}),ev('turn_context',{model:'gpt-5.4-mini'}),tok(i+1)].join('\n'));
const snap=c=>JSON.stringify(['sessions','rows','calls','cmds','titles','edits','sessionMeta','errorEvidence'].map(k=>[...c[k]]))+JSON.stringify(c.sources.codex);

test('parallel Codex scan matches serial scan, including fork de-duplication and evidence',async()=>{
  const a=new Collector(null,null);collectCodex(a,[]);
  process.env.TOKEN_USAGE_THREADS='3';const b=new Collector(null,null);await collectCodexParallel(b,[]);delete process.env.TOKEN_USAGE_THREADS;
  assert.equal(snap(b),snap(a));
  assert.equal(a.sources.codex.files,8);
  assert.ok([...a.cmds.values()].some(x=>x.name.startsWith('npm')&&x.code===1));
  assert.ok([...a.errorEvidence.values()].some(e=>e.kind==='command'&&e.code===1&&e.source?.line>0));
  assert.equal([...a.calls.values()].filter(x=>x.name==='demo::query').reduce((s,x)=>s+x.n,0),1);
});

test('line reader keeps lines that span many chunks intact',()=>{
  const long='x'.repeat(3*1024*1024+17);const f=path.join(temp,'long.jsonl');fs.writeFileSync(f,`a\n${long}\n\nb`);
  assert.deepEqual([...lines(f)].map(l=>l.length),[1,long.length,0,1]);
});
