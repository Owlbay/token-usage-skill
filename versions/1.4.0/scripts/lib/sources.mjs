import fs from 'node:fs';import path from 'node:path';import{pathToFileURL}from'node:url';import{digest}from'./runtime.mjs';
export function sourceReference(origin){
 if(!origin||typeof origin.file!=='string'||!path.isAbsolute(origin.file))return null;
 const line=Number.isInteger(origin.line)&&origin.line>0?origin.line:null;
 const table=typeof origin.table==='string'?origin.table:null,recordId=origin.recordId==null?null:String(origin.recordId);
 if(!line&&!(table&&recordId))return null;
 const id=digest(origin.file).slice(0,20),anchor=line?'L'+line:'R'+digest([table,recordId]).slice(0,16);
 const fileUrl=pathToFileURL(origin.file).href;
 return {...origin,line,table,recordId,id,anchor,viewer:'sources/'+id+'.html#'+anchor,fileUrl,
   editorUrl:line?'vscode://file'+new URL(fileUrl).pathname+':'+line:null,
   label:line?origin.file+':'+line:origin.file+' · '+table+' · id='+recordId};
}
export function writeSourcePages(payload,htmlPath){
 const pages=new Map();
 for(const g of payload.diagnostics||[])for(const sample of g.samples||[]){const src=sourceReference(sample.source);if(!src)continue;
  if(!pages.has(src.id))pages.set(src.id,{file:src.file,items:new Map()});const p=pages.get(src.id);if(!p.items.has(src.anchor))p.items.set(src.anchor,{src,sample,target:g.target});
 }
 const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const dir=path.join(path.dirname(htmlPath),'sources');fs.mkdirSync(dir,{recursive:true});
 for(const[id,p]of pages){const items=[...p.items.values()].sort((a,b)=>(a.src.line||0)-(b.src.line||0));
  const body=items.map(({src,sample,target})=>'<section id="'+esc(src.anchor)+'"><h2>'+esc(target)+' · '+(src.line?'第 '+src.line+' 行':esc(src.table+' / '+src.recordId))+'</h2><p>'+esc(src.label)+'</p><p>会话：'+esc(sample.sid||'未记录')+' · '+esc(new Date(sample.at).toISOString())+'</p><pre>'+esc(sample.excerpt||'该记录只提供错误状态，没有可提取的错误正文。')+'</pre><p><a href="'+esc(src.fileUrl)+'">打开原始文件</a>'+(src.editorUrl?' · <a href="'+esc(src.editorUrl)+'">在 VS Code 定位到此行</a>':'')+'</p><p>记录校验值：<code>'+esc(src.recordHash||'未记录')+'</code></p></section>').join('');
  fs.writeFileSync(path.join(dir,id+'.html'),'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>错误原文定位</title><style>body{font:15px/1.7 system-ui,sans-serif;max-width:1000px;margin:32px auto;padding:0 20px;color:#e6edf3;background:#0d1117;overflow-wrap:anywhere}a{color:#79c0ff}section{padding:24px 0;border-top:1px solid #30363d;scroll-margin-top:20px}section:target{outline:2px solid #3fb950;outline-offset:10px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#161b22;padding:16px;border-radius:8px}h1{font-size:24px}h2{font-size:18px}</style><h1>错误原文定位</h1><p>下方为原错误记录的脱敏摘要；路径、行号或记录 ID 指向原始日志。原始文件可能含敏感信息。VS Code 行跳转需要本机已注册该协议；也可复制路径交给其他 Agent 核查。</p><p>'+esc(p.file)+'</p>'+body+'</html>',{mode:0o600});
 }
 return pages.size;
}
