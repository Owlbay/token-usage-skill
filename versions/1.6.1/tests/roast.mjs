import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import vm from 'node:vm';
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'token-usage-160-test-'));
process.env.HOME=temp;process.env.CODEX_HOME=path.join(temp,'.codex');process.env.TOKEN_USAGE_HOME=path.join(temp,'out');
const mod=await import('../scripts/token-usage.ts');
const {Collector,Pricing,buildPayload,buildFacts,buildMarkdown,checkReport,insightsFromPayload,DASHBOARD_HTML,INSIGHTS_JS}=mod;
const {resolveReport}=await import('../scripts/lib/report.mjs');
const {redactPayload,snapshotHash}=await import('../scripts/lib/runtime.mjs');
const source=fs.readFileSync(new URL('../scripts/token-usage.ts',import.meta.url),'utf8');
const NO_FACTS=path.join(temp,'missing-facts.json');
const ts=Date.parse('2026-09-28T04:00:00Z');
function payload(){const c=new Collector(null,null);c.add('pi','s','/private/proj','audit',ts,1e6,0,0,0);const price=new Pricing(null,1);price.table.audit=[1,1,0,0];const p=buildPayload(c,price,['pi'],{since:null,until:null});p.sessions[0][3]='修复登录页的构建错误';return p;}
// 只引用 sampleOk 为 true 或不带 sampleOk 的字段
function roastReport(extra={}){return {kind:'token-usage-report',score:83,title:'中性标题',summary:'中性总结',tone:'roast',
  roast:{tier:'能打但漏电',headline:'一百万 Token 全押在一个模型上，梭哈得很坚决。',headlineEvidence:[{path:'totals.tok',value:'100万'}],tags:['梭哈','单线程'],
    roasts:[{text:'缓存命中率 0%，上下文每次都现做。',evidence:[{path:'roastSignals.cacheHitByTool.value[tool=pi].cacheHit',value:0}],category:'成本',advice:'固定项目说明，少切模型。'}],...extra}};}
const errs=(r,p=payload())=>checkReport(r,p,'x',null,NO_FACTS);

test('resolveFactsPath style paths: dotted, index and [id=x]; tone=roast requires headline and roasts',()=>{
  const p=payload();
  assert.deepEqual(errs(roastReport(),p).errors,[]);
  const r=roastReport();r.roast.roasts[0].evidence=[{path:'ruleEngine.badges[id=night_owl].name',value:'夜猫子'},{path:'tools[0].tok',value:1e6}];assert.deepEqual(errs(r,p).errors,[]);
  const noHead=roastReport();delete noHead.roast.headline;assert.ok(errs(noHead).errors.some(e=>e.includes('headline')));
  const noList=roastReport();noList.roast.roasts=[];assert.ok(errs(noList).errors.some(e=>e.includes('roasts 至少')));
  assert.ok(errs({...roastReport(),tone:'spicy'}).errors.some(e=>e.includes('tone 只能')));
  const noTitle=roastReport();delete noTitle.title;assert.ok(errs(noTitle).errors.some(e=>e.includes('中性 title')));
  const scored=roastReport();scored.roast.score=99;assert.ok(errs(scored).errors.some(e=>e.includes('锐评不改分')));
});
test('evidence must resolve, match the facts value and have enough samples',()=>{
  const missing=roastReport();missing.roast.roasts[0].evidence=[{path:'roastSignals.nope.value',value:1}];
  assert.ok(errs(missing).errors.some(e=>e.includes('无法在 facts.json 中解析')));
  const wrong=roastReport();wrong.roast.headlineEvidence=[{path:'totals.tok',value:2e6}];
  assert.ok(errs(wrong).errors.some(e=>e.includes('不符')));
  const thin=roastReport();thin.roast.roasts[0].evidence=[{path:'roastSignals.nightShare.value',value:0}];
  assert.ok(errs(thin).errors.some(e=>e.includes('sampleOk=false')));
  const syntax=roastReport();syntax.roast.roasts[0].evidence=[{path:'tools[0',value:1}];
  assert.ok(errs(syntax).errors.some(e=>e.includes('语法')));
  const noValue=roastReport();noValue.roast.roasts[0].evidence=[{path:'totals.tok'}];
  assert.ok(errs(noValue).errors.some(e=>e.includes('需要 value')));
  // 百分数与四舍五入写法都能对上
  const pct=roastReport();pct.roast.roasts[0].evidence=[{path:'roastSignals.cacheHitByTool.value[tool=pi].cacheHit',value:'0%'},{path:'totals.costCny',value:'1 元'}];
  assert.deepEqual(errs(pct).errors,[]);
});
test('tags, length, banned words and privacy leaks',()=>{
  const tags=roastReport();tags.roast.tags=['一','二','三','四','五','六'];assert.ok(errs(tags).errors.some(e=>e.includes('最多 5 个')));
  const longTag=roastReport();longTag.roast.tags=['#超过六个字的标签'];const lt=errs(longTag).errors;assert.ok(lt.some(e=>e.includes('超过 6 字')));assert.ok(lt.some(e=>e.includes('# 或 @')));
  const long=roastReport();long.roast.roasts[0].text='长'.repeat(121);assert.ok(errs(long).errors.some(e=>e.includes('超过 120 字')));
  const banned=roastReport();banned.roast.roasts[0].text='缓存命中 0%，水平有待商榷。';const b=errs(banned);
  assert.deepEqual(b.errors,[]);assert.ok(b.warnings.some(w=>w.includes('禁词')&&w.includes('水平')));
  const dur=roastReport();dur.roast.roasts[0].text='缓存命中 0%，超过 3 小时的会话还在硬撑。';assert.ok(!errs(dur).warnings.some(w=>w.includes('禁词')));
  const rank=roastReport();rank.roast.roasts[0].text='缓存命中 0%，超过 90% 的开发者都比这强。';assert.ok(errs(rank).warnings.some(w=>w.includes('禁词')));
  const leak=roastReport();leak.roast.roasts[0].text='proj 项目缓存命中 0%。';assert.ok(errs(leak).errors.some(e=>e.includes('项目路径或目录名')));
  const fullPath=roastReport();fullPath.roast.closing='/private/proj 下次见';assert.ok(errs(fullPath).errors.some(e=>e.includes('项目路径')));
  const title=roastReport();title.roast.roasts[0].text='又在「修复登录页的构建错误」';assert.ok(errs(title).errors.some(e=>e.includes('会话标题')));
  const noAdvice=roastReport();delete noAdvice.roast.roasts[0].advice;assert.ok(errs(noAdvice).warnings.some(w=>w.includes('advice')));
  const tier=roastReport();tier.roast.tier='自创档位';assert.ok(errs(tier).warnings.some(w=>w.includes('档位表')));
});
test('stale report skips value comparison unless the bound facts file is present',()=>{
  const p=payload(),r=roastReport();r.factsHash='old-hash';r.roast.headlineEvidence=[{path:'totals.tok',value:123}];
  const c=errs(r,p);assert.equal(c.state,'stale');assert.ok(c.warnings.some(w=>w.includes('证据数值未比对')));
  const f=path.join(temp,'old-facts.json');fs.writeFileSync(f,JSON.stringify({...buildFacts(p),factsHash:'old-hash'}));
  assert.ok(checkReport(r,p,'x',null,f).errors.some(e=>e.includes('不符')));
});
test('resolveReport: tone defaults to neutral; roast never changes score, dims or badges',()=>{
  const p=payload(),eng=insightsFromPayload(p),base={kind:'token-usage-report',score:77,dims:[{name:'命令稳定性',score:66}],badges:[{id:eng.badges[0].id,tier:2}]};
  const a=resolveReport(base,eng),b=resolveReport({...base,...roastReport(),score:77},eng);
  assert.equal(a.tone,'neutral');assert.equal(a.roast,null);assert.equal(b.tone,'roast');assert.equal(b.roast.headline,roastReport().roast.headline);
  for(const k of ['score','grade','dims','badges','level','badgeSummary'])assert.deepEqual(b[k],a[k],k);
});
test('anonymous export drops the roast with the report',()=>{
  const p=payload();p.report=roastReport();p.toneDefault='roast';const d=JSON.stringify(redactPayload(p));
  assert.ok(!d.includes(roastReport().roast.headline));assert.ok(!d.includes('梭哈'));
});
test('Markdown has a roast section with evidence only when the tone is roast',()=>{
  const p=payload();p.report=roastReport();const md=buildMarkdown(p);
  assert.ok(md.includes('## 锐评'));assert.ok(md.includes(roastReport().roast.headline));
  const at=md.indexOf('## 锐评'),sec=md.slice(at,md.indexOf('\n## ',at+1));assert.equal((sec.match(/^- /gm)||[]).length,(sec.match(/依据：/g)||[]).length-1);
  p.toneDefault='neutral';assert.ok(!buildMarkdown(p).includes('## 锐评'));
  p.toneDefault='';p.report={...roastReport(),tone:'neutral'};assert.ok(!buildMarkdown(p).includes('## 锐评'));
});

// 仅模拟评分页用到的 DOM 操作，不在浏览器中打开用户数据
function insightsHarness(rep,toneDefault){
  const start=source.indexOf('const REPORT = D.report'),end=source.indexOf('// ---------- 主渲染与页签');
  const code=source.slice(start,end).replace('/*__REPORT_RESOLVER__*/',resolveReport.toString());
  const p=payload(),els={},buttons={};
  const el=id=>els[id]||(els[id]={id,innerHTML:'',hidden:false,style:{},querySelectorAll:sel=>{
    if(sel!=='button[data-tone]')return [];
    return [...els[id].innerHTML.matchAll(/data-tone="(\w+)"/g)].map(m=>buttons[m[1]]={dataset:{tone:m[1]}});
  }});
  const base=insightsFromPayload(p);
  const ctx=vm.createContext({D:{report:rep,reportBase:JSON.parse(JSON.stringify(base)),reportStatus:{state:'ok'},role:'',edits:[],toneDefault},$:el,
    state:{range:'all',tools:new Set(['pi']),strict:false},store:{get:()=>null,set(){}},esc:s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
    fmt:String,usd:String,RANGE_LABEL:{all:'全部时间'},presentTools:['pi'],TOOL_LABEL:{pi:'pi'},currentRows:[],currentCalls:[],currentCmds:[],computeInsights:()=>base,
    NOW:Date.now(),TODAY:Date.now(),DAY:864e5,SESS_META:{},spanDaysOf:()=>1,R:[],C:[],X:[],CN:[],XN:[],copyText:async()=>true,flashDone(){},toast(){}});
  vm.runInContext(code+'\nglobalThis.__render=renderInsights;',ctx);
  return {els,buttons,render:()=>ctx.__render()};
}
test('dashboard: roast banner and list render; tone switch keeps the neutral title',()=>{
  const html=DASHBOARD_HTML.replace('/*__INSIGHTS_JS__*/',INSIGHTS_JS).replace('/*__REPORT_RESOLVER__*/',resolveReport.toString()).replace('__TOKEN_USAGE_DATA__',JSON.stringify({...payload(),report:roastReport(),toneDefault:'roast'}));
  for(const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g))new vm.Script(m[1]);
  assert.ok(html.includes('id="roastList"'));
  const h=insightsHarness(roastReport(),'roast');h.render();
  assert.ok(h.els.scoreCard.innerHTML.includes('class="roast-banner"'));assert.ok(h.els.scoreCard.innerHTML.includes('梭哈得很坚决'));
  assert.equal(h.els.roastList.hidden,false);assert.ok(h.els.roastList.innerHTML.includes('依据：'));assert.ok(h.els.roastList.innerHTML.includes('台阶：'));
  assert.ok(h.els.insBar.innerHTML.includes('使用习惯不是人'));
  h.buttons.neutral.onclick();
  assert.ok(!h.els.scoreCard.innerHTML.includes('roast-banner'));assert.equal(h.els.roastList.hidden,true);
  assert.ok(h.els.scoreCard.innerHTML.includes('中性标题'));
  h.buttons.roast.onclick();assert.ok(h.els.scoreCard.innerHTML.includes('roast-banner'));
  const neutral=insightsHarness({...roastReport(),tone:'neutral'});neutral.render();assert.ok(!neutral.els.scoreCard.innerHTML.includes('roast-banner'));assert.ok(neutral.els.insBar.innerHTML.includes('data-tone'));
  const plain=insightsHarness({kind:'token-usage-report',title:'中性标题',summary:'s'},'roast');plain.render();assert.ok(!plain.els.insBar.innerHTML.includes('data-tone'));assert.equal(plain.els.roastList.hidden,true);
});

function cardHarness(){
  const start=source.indexOf('const FONTS = {'),end=source.indexOf('function download(');
  const texts=[];
  const ctx2d=()=>new Proxy({},{get:(t,k)=>k in t?t[k]:k==='measureText'?s=>({width:[...String(s)].length*12}):k==='fillText'?s=>texts.push(String(s)):/^create/.test(String(k))?()=>({addColorStop(){}}):()=>{},set:(t,k,v)=>{t[k]=v;return true;}});
  const ctx=vm.createContext({store:{get:()=>null,set(){}},D:{user:'u',themes:[]},FILE_THEMES:[],themeKind:()=>'',loadList:()=>[],alpha:c=>c,mix:()=>'#000',fmt:String,usd:String,pct:(a,b)=>b?a/b*100:0,pctStr:x=>x+'%',
    dkey:d=>d.toISOString().slice(0,10),addDays:(t,n)=>t+n*864e5,TODAY:Date.parse('2026-09-28'),state:{heatSpan:'auto'},heatWeeks:()=>10,makeHeat:()=>()=>null,
    document:{createElement:()=>({width:0,height:0,getContext:ctx2d})}});
  vm.runInContext(source.slice(start,end)+'\nglobalThis.__t={share,drawCard,CARD_SECTIONS};',ctx);
  const t=ctx.__t;
  const data=rep=>({ins:resolveReport(rep,insightsFromPayload(payload())),tok:1e6,cost:1,calls:1,sessions:1,activeDays:1,streak:1,avg:1,hit:0,heat:new Map(),range:'全部时间',tools:[],models:[],projects:[],mcp:new Map(),skills:[],cmdN:0,cmdBad:0,cmds:[]});
  return {t,texts,draw:rep=>{texts.length=0;return t.drawCard({},data(rep)).height;}};
}
test('share card: roast section is off by default, adds only headline/tags/tier when enabled',()=>{
  const h=cardHarness(),rep=roastReport(),plain={kind:'token-usage-report',score:83,title:'中性标题',summary:'中性总结'};
  assert.equal(h.t.share.sections.roast,false);
  assert.ok(h.t.CARD_SECTIONS.some(([id,label,def])=>id==='roast'&&label==='锐评一句话'&&def===false));
  const off=h.draw(rep);assert.equal(off,h.draw(plain));
  assert.ok(!h.texts.some(s=>s.includes('锐评')));
  h.t.share.sections.roast=true;const on=h.draw(rep);const drawn=h.texts.join('\n');
  assert.ok(on>off);assert.ok(drawn.includes('能打但漏电'));assert.ok(drawn.includes('梭哈'));assert.ok(drawn.includes('锐评仅针对使用习惯'));
  assert.ok(!drawn.includes(rep.roast.roasts[0].text.slice(0,8)));assert.ok(!drawn.includes('台阶'));
  assert.equal(h.draw(plain),off);
});

test('roastSignals match rule-engine suggestions on the same data',()=>{
  const c=new Collector(null,null),day=new Date();day.setHours(2,0,0,0);
  for(let i=1;i<=7;i++){const t=day.getTime()-i*864e5;c.add('pi','night'+i,'/w/app','audit',t,2e6,0,0,0);c.add('pi','night'+i,'/w/app','audit',t+60e3,2e6,0,0,0);}
  const noon=new Date(day);noon.setHours(13);noon.setDate(noon.getDate()-2);c.add('pi','loop','/w/app','audit',noon.getTime(),4e6,0,0,0);
  for(let k=0;k<6;k++)c.cmd('pi','loop','/w/app',noon.getTime()+k*1000,'npm run build',1);
  const price=new Pricing(null,1);price.table.audit=[1,1,0,0];const p=buildPayload(c,price,['pi'],{since:null,until:null});
  const f=buildFacts(p),rs=f.roastSignals,sug=f.ruleEngine.suggestions;
  assert.equal(f.version,3);assert.ok(Array.isArray(f.contextNotes)&&f.contextNotes.length>=5);
  const night=sug.find(s=>/个夜晚/.test(s.title));assert.ok(night);assert.equal(rs.nightSessions30d.value,Number(night.title.match(/(\d+) 个夜晚/)[1]));
  const loop=sug.find(s=>/坚持不懈/.test(s.title));assert.ok(loop);assert.equal(rs.retryLoops.value,Number(loop.title.match(/有 (\d+) 处/)[1]));
  assert.ok(loop.detail.includes(rs.retryLoops.top[0].cmd+' × '+rs.retryLoops.top[0].count));
  const hours=f.hoursTok.slice(0,5).reduce((a,b)=>a+b,0);assert.equal(rs.nightShare.value,+(hours/f.totals.tok).toFixed(3));
  const owl=f.ruleEngine.badges.find(b=>b.id==='night_owl');assert.ok(owl.value.includes((rs.nightShare.value*100).toFixed(0).slice(0,2)));
  for(const [k,v] of Object.entries(rs))if(k!=='note')assert.equal(typeof v.sampleOk,'boolean',k);
  assert.equal(snapshotHash(p),f.factsHash);
});
test('bundled roast example is structurally valid and free of paths',()=>{
  const ex=JSON.parse(fs.readFileSync(new URL('../examples/roast-report.example.json',import.meta.url),'utf8'));
  assert.equal(ex.tone,'roast');assert.ok(!('score' in ex.roast));assert.ok(!/\/Users\/|\/home\//.test(JSON.stringify(ex)));
  const c=errs(ex);assert.deepEqual(c.errors,[]);assert.equal(c.state,'stale');assert.ok(c.warnings.some(w=>w.includes('证据数值未比对')));
});
test.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
