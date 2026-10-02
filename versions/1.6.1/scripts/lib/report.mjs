/** One resolver for dashboard, share cards and Markdown. Empty arrays and zero are intentional overrides. */
export function resolveReport(rep, eng) {
  if (!rep) return eng;
  const tiers = ['待点亮', '铜', '银', '金', '炫彩'];
  const tier = t => typeof t === 'number' ? Math.max(0, Math.min(4, Math.trunc(t))) : Math.max(0, tiers.indexOf(t));
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const mergeBy = (base, patch, key, convert = x => x) => {
    if (!Array.isArray(patch)) return base || [];
    if (!patch.length) return [];
    const map = new Map((base || []).map(x => [x[key], x]));
    for (const x of patch) map.set(x[key], convert({ ...(map.get(x[key]) || {}), ...x }, x));
    return [...map.values()];
  };
  let badges = mergeBy(eng.badges, rep.badges, 'id', (b, patch) => {
    const old = (eng.badges || []).find(x => x.id === b.id), changed = has(patch, 'tier') && tier(patch.tier) !== old?.tier;
    const t = tier(b.tier);
    return { ...b, tier: t, tierName: tiers[t], desc: patch.comment ?? patch.desc ?? b.desc,
      source: 'agent', progress: patch.progress ?? (changed ? 0 : b.progress),
      next: patch.next ?? (t === 4 ? '已达最高档' : changed ? '档位由 Agent 评定' : b.next),
      unlocked: patch.unlocked ?? (changed ? null : b.unlocked) };
  }).map(b => ({ ...b, source: b.source || 'rules' }));
  for (const [i, b] of (rep.customBadges || []).entries()) {
    const t = tier(b.tier);
    badges.push({ ...b, id: b.id || 'custom-' + i, series: '专属', icon: b.icon || '🏅', name: b.name || '专属徽章',
      desc: b.comment ?? b.reason ?? '', value: b.value ?? 'Agent 颁发的专属徽章', tier: t, tierName: tiers[t],
      next: '', progress: 1, custom: true, source: 'agent' });
  }
  const levelOf = list => {const xp=list.reduce((n,b)=>n+[0,10,25,50,100][b.tier],0);let level=1;while(15*(level+1)*level<=xp)level++;const cur=15*level*(level-1),next=15*(level+1)*level;return {level,xp,cur,next,progress:(xp-cur)/(next-cur),rank:([[13,'传奇'],[11,'宗师'],[9,'大师'],[7,'专家'],[5,'工匠'],[3,'学徒'],[1,'见习生']].find(([n])=>level>=n))[1]};};
  const badgeSummary = {0:0,1:0,2:0,3:0,4:0}; badges.forEach(b => badgeSummary[b.tier]++);
  const dims = mergeBy(eng.dims, rep.dims, 'name', b => ({ ...b, desc: b.comment ?? b.desc ?? '' }));
  const fluency = mergeBy(eng.fluency, rep.fluency, 'name', b => ({ ...b, signal: b.comment ?? b.signal ?? '' }));
  const sc = rep.score ?? eng.score;
  const extra = { ...(eng.extra || {}) };
  for (const k of ['workAreas','interactionStyle','whatWorks','horizon','projectRules','funMoment']) if (has(rep,k)) extra[k] = rep[k];
  return { ...eng, agent: true, source: 'agent', extra, score: sc, baseScore: sc, penalty: 0,
    grade: rep.grade ?? (sc >= 90 ? 'S' : sc >= 80 ? 'A' : sc >= 70 ? 'B' : sc >= 60 ? 'C' : 'D'),
    verdict: rep.verdict ?? eng.verdict, title: rep.title ?? eng.title, tags: rep.tags ?? eng.tags, summary: rep.summary ?? eng.summary,
    roleName: rep.role ?? rep.roleName ?? eng.roleName, role: rep.role ? (/非|non/i.test(rep.role) ? 'nontech' : 'tech') : eng.role,
    dims, fluency, fluencyByAgent: Array.isArray(rep.fluency),
    highlights: has(rep,'highlights') ? rep.highlights.map(h => typeof h === 'string' ? {icon:'✦',text:h} : h) : eng.highlights,
    issues: has(rep,'suggestions') ? rep.suggestions.map(x => ({level:({'优先':3,'推荐':2,'可选':1})[x.level] || x.level || 2,cat:x.category || '建议',title:x.title || '',detail:x.detail || '',advice:x.advice || ''})) : eng.issues,
    notes: rep.notes ?? [('由 ' + (rep.generatedBy || 'Agent') + ' 点评；未提供字段由规则补齐'), ...(rep.closing ? [rep.closing] : [])],
    badges, badgeSummary, badgeWindow: rep.badgeWindow ?? eng.badgeWindow,
    level: rep.level ?? levelOf(badges),
    challenges: rep.challenges ?? eng.challenges, weekStart: rep.weekStart ?? eng.weekStart,
    facts: {...eng.facts, ...(rep.facts || {})}, scope: rep.scope || '全部数据',
    // 锐评只是附加文案层：原样透传，不参与 score/dims/badges 合并
    tone: rep.tone === 'roast' ? 'roast' : 'neutral', roast: rep.roast && typeof rep.roast === 'object' && !Array.isArray(rep.roast) ? rep.roast : null };
}
