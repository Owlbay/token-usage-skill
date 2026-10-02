import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
export const VERSION = '1.6.0';
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), {mode:0o600}); fs.renameSync(tmp,file);
}
export const QUALITY = {readErrors:0, malformedLines:0, cachedSources:0, scannedSources:0, inferredCalls:0};
export function* lines(file) {
  let fd;
  try {
    // 用原生 indexOf 找换行；跨块的超长行先收集分片，最后一次拼接，避免每块重复复制
    fd = fs.openSync(file,'r'); const chunk = Buffer.alloc(1024*1024); let parts = [], n;
    while ((n = fs.readSync(fd,chunk,0,chunk.length,null)) > 0) {
      const data = chunk.subarray(0,n); let start = 0, i;
      while ((i = data.indexOf(10,start)) !== -1) {
        if (parts.length) { parts.push(data.subarray(start,i)); yield Buffer.concat(parts).toString('utf8'); parts = []; }
        else yield data.toString('utf8',start,i);
        start = i+1;
      }
      if (start < n) parts.push(Buffer.from(data.subarray(start)));
    }
    if(parts.length) yield Buffer.concat(parts).toString('utf8');
  } catch(e) { if(e.code!=='ENOENT') QUALITY.readErrors++; }
  finally {if(fd!==undefined) fs.closeSync(fd);}
}
/** Lexical scan, never executes logged JavaScript. Inferred calls retain unknown outcomes. */
export function nestedCalls(code) {
  if(typeof code!=='string') return [];
  const out=[]; let i=0;
  const skipString = (s,j) => {const quote=s[j++];for(;j<s.length;j++){if(s[j]==='\\'){j++;continue;}if(s[j]===quote)return j+1;}return j;};
  while(i<code.length){
    if('"\'`'.includes(code[i])){i=skipString(code,i);continue;}
    if(code.startsWith('//',i)){i=code.indexOf('\n',i);if(i<0)break;continue;}
    if(code.startsWith('/*',i)){const e=code.indexOf('*/',i+2);i=e<0?code.length:e+2;continue;}
    const m=/^tools\.([A-Za-z_$][\w$]*)\s*\(/.exec(code.slice(i));
    if(!m || (i && /[\w$.]/.test(code[i-1]))){i++;continue;}
    const start=i+m[0].length;let j=start,depth=1;
    for(;j<code.length;j++){
      if('"\'`'.includes(code[j])){j=skipString(code,j)-1;continue;}
      if(code[j]==='(')depth++;if(code[j]===')'&&!--depth)break;
    }
    const raw=code.slice(start,j); let args=null;
    try{args=JSON.parse(raw);}catch{
      const cmd=/(?:^|[,{]\s*)(?:"?cmd"?|"?command"?)\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/.exec(raw);
      if(cmd){try{args={cmd:cmd[1][0]==='"'?JSON.parse(cmd[1]):cmd[1].slice(1,-1).replace(/\\'/g,"'").replace(/\\n/g,'\n')};}catch{}}
    }
    out.push({name:m[1],args,raw});i=j+1;
  }
  return out;
}
export function snapshotHash(p) {
  return digest({schema:p.version,tools:p.tools,filter:p.filter,rows:p.rows,calls:p.calls,cmds:p.cmds,sessions:p.sessions,projects:p.projects,models:p.models,days:p.days,currency:p.currency,sessionMeta:p.sessionMeta,edits:p.edits,errorEvidence:p.errorEvidence});
}
export function redactPayload(p) {
  const d=structuredClone(p); d.host='shared';d.user='';d.sources={};d.sessionMeta={};
  d.projects=(d.projects||[]).map((_,i)=>'项目 '+(i+1));
  d.sessions=d.sessions.map((s,i)=>[s[0],'session-'+(i+1),s[2],'会话 '+(i+1),s[4],s[5]]);
  // Free-form commentary may contain names and paths: remove it from anonymous exports.
  // The roast block lives inside report, so anonymous exports never carry roast text either.
  delete d.errorEvidence;delete d.diagnostics;delete d.diagnosticPrompt;delete d.report;delete d.reportStatus;delete d.reportBase;delete d.taskGroups;delete d.projectAliases;
  return d;
}
export function fileManifest(roots) {
  const entries=[];
  function walk(p){try{const s=fs.statSync(p);if(s.isDirectory()){for(const n of fs.readdirSync(p).sort())walk(path.join(p,n));}else if(/\.(jsonl?|sqlite|db)(-wal|-shm)?$|session_index/.test(p))entries.push([p,s.size,s.mtimeMs,s.ino]);}catch{entries.push([p,'missing']);}}
  for(const p of [...new Set(roots)].sort())walk(p);return digest(entries);
}
export function canonicalProject(project, mappings={}) {
  const key=Object.keys(mappings).sort((a,b)=>b.length-a.length).find(k=>project===k||project.startsWith(k+path.sep));
  if(key)return mappings[key];
  let dir=project;
  for(let i=0;i<8&&dir&&dir!==path.dirname(dir);i++,dir=path.dirname(dir)){
    try{
      const git=path.join(dir,'.git');if(!fs.statSync(git).isFile())return project;
      const text=fs.readFileSync(git,'utf8');const gd=path.resolve(dir,text.replace(/^gitdir:\s*/,'').trim());
      const common=fs.readFileSync(path.join(gd,'commondir'),'utf8').trim();return path.dirname(path.resolve(gd,common));
    }catch{}
  }return project;
}
export function taskGroups(p) {
  const meta=p.sessionMeta||{},idKey=s=>p.tools[s[0]].id+'\0'+s[1];
  const byId=new Map(p.sessions.map((s,i)=>[idKey(s),i]));
  const root=i=>{const seen=new Set();while(!seen.has(i)){seen.add(i);const s=p.sessions[i],parent=meta[idKey(s)]?.parentId;const n=byId.get(p.tools[s[0]].id+'\0'+parent);if(n==null)return i;i=n;}return i;};
  const groups=new Map();
  p.sessions.forEach((s,i)=>{const r=root(i);let g=groups.get(r);if(!g)groups.set(r,g={root:r,title:p.sessions[r][3]||'未命名任务',sessions:[],tok:0,costCny:0});g.sessions.push(i);});
  for(const row of p.rows){const g=groups.get(root(row[0]));g.tok+=row[5]+row[6]+row[7]+row[8];g.costCny+=row[10];}
  return [...groups.values()].filter(g=>g.sessions.length>1).sort((a,b)=>b.tok-a.tok);
}
export function compareSnapshots(a,b) {
  const scope=p=>JSON.stringify({filter:p.filter,tools:Object.keys(p.sources||{}).sort(),currency:p.currency});
  if(scope(a)!==scope(b))return {comparable:false,reason:'日期、工具范围或计价配置不同，不能直接比较'};
  const sum=p=>p.rows.reduce((o,r)=>({tok:o.tok+r[5]+r[6]+r[7]+r[8],cost:o.cost+r[10],calls:o.calls+r[4]}),{tok:0,cost:0,calls:0});
  const x=sum(a),y=sum(b);return {comparable:true,baselineAt:b.generatedAt,currentAt:a.generatedAt,delta:{tok:x.tok-y.tok,cost:x.cost-y.cost,calls:x.calls-y.calls},note:'仅反映同范围快照变化，不证明某个 Skill 的因果收益'};
}
