import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,utimes} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {stem,trigramSimilarity,editDistance,parseSynonyms,queryPlan,candidateSubstrings,lexicalSearch,NO_SYNONYMS,LEXICAL_POLICY} from '../lib/lexical-search.mjs';
import {WorkingMemory,SYNONYM_FILE,MEMORY_LIST} from '../lib/working-memory.mjs';
import {HistoryStore} from '../lib/history-store.mjs';

const scores=(query,documents,options)=>lexicalSearch(query,documents,options).passages.map(p=>p?p.score:0);
const note=(body,title='decision')=>({title,body});
const filler=n=>Array.from({length:n},(_,i)=>note('Routine status update number '+i+' about the sprint board and the team.'));

test('stemming joins inflections and leaves identifiers, numbers and other scripts unchanged',()=>{
  assert.deepEqual(['deploy','deploys','deployed','deploying','deployment'].map(stem),Array(5).fill('deploy'));
  assert.equal(stem('credentials'),stem('credential'));assert.equal(stem('policies'),stem('policy'));assert.equal(stem('caching'),stem('cached'));
  assert.notEqual(stem('policy'),stem('police'));
  for(const word of ['api','v2','sha256','a3f9c2d1','naïve','部署'])assert.equal(stem(word),word);
});
test('BM25 weighs rare words above common ones and does not reward a note for being long',()=>{
  const corpus=[note('The release is blocked by the flaky websocket reconnect.'),...Array.from({length:12},(_,i)=>note('The release checklist for sprint '+i+' is ready for the release manager.'))];
  const ranked=scores('release websocket',corpus);
  assert.equal(ranked.indexOf(Math.max(...ranked)),0,'the one note with the rare word outranks twelve that repeat the common word');
  assert(ranked.slice(1).every(s=>s>0&&s<ranked[0]));
  const short=note('Rollback uses the previous image tag.'),long=note('Rollback uses the previous image tag. '+'Meeting notes covered staffing, holidays and the office move. '.repeat(12));
  const [a,b]=scores('rollback image',[short,long,...filler(6)]);
  assert(a>b,'the same evidence in a focused note scores higher than in a long one');
  // Repeating a word saturates instead of growing without bound.
  const [once,many]=scores('rollback',[note('rollback plan'),note('rollback '.repeat(40)+'plan'),...filler(6)]);assert(many<once*3);
});
test('inflections match in both directions and every result the substring scorer found is still found',()=>{
  const corpus=[note('We deploy on Fridays.'),note('The deployment failed twice.'),note('Deploying needs approval.'),note('memorySearchTerms lives in lib/memory-retrieval.mjs'),note('The webhook endpoint is rate limited.'),...filler(5)];
  for(const query of ['deploy','deploying','deployment'])assert.deepEqual(scores(query,corpus).slice(0,3).map(s=>s>0),[true,true,true],query);
  assert(scores('search terms',corpus)[3]>0,'camelCase parts are searchable');
  assert(scores('retrieval.mjs',corpus)[3]>0);
  const fragment=scores('hook',corpus);assert(fragment[4]>0,'a substring inside a word still matches');
  assert(scores('webhook',corpus)[4]>fragment[4],'but the written word scores higher than a fragment of it');
});
test('a misspelled word matches its nearest written word, and correctly spelled words are never rewritten',()=>{
  const corpus=[note('Credentials rotate every ninety days.'),note('The reservation is returned when a print is cancelled.'),note('State is stale after a restart.'),...filler(5)];
  const typo=lexicalSearch('credntials',corpus);
  assert(typo.passages[0].score>0);assert.deepEqual(typo.receipt.similarSpellings,{credntials:['credentials']});
  assert.deepEqual(lexicalSearch('reservaton',corpus).receipt.similarSpellings,{reservaton:['reservation']});
  assert(scores('credentials',corpus)[0]>typo.passages[0].score,'the correct spelling outranks its typo');
  const exact=lexicalSearch('state',corpus);assert.equal(exact.receipt.similarSpellings,undefined,'"state" exists, so it is not corrected to "stale"');
  assert.equal(lexicalSearch('zzzzzq',corpus).passages.filter(p=>p.score>0).length,0);
  assert(trigramSimilarity('deplyo','deploy')>=LEXICAL_POLICY.fuzzyMinimum);assert.equal(trigramSimilarity('deploy','deploy'),1);
  assert.equal(editDistance('deplyo','deploy'),1,'a transposition is one edit');assert.equal(editDistance('happens','happy',2),3);
});
test('the synonym list supports two-way groups, one-way rules and phrases, and reports lines it cannot use',()=>{
  const synonyms=parseSynonyms('# Team vocabulary\ncreds, credentials\nCR => code review   # one direction\nk8s, kubernetes, kube\n\nlonely\na => b => c\n');
  assert.equal(synonyms.groups,3);assert.equal(synonyms.ignored,2);
  const corpus=[note('Credentials live in the vault.'),note('Code review is required before merge.'),note('The CR queue is empty.'),note('Kubernetes upgrade is scheduled.'),...filler(5)];
  const creds=lexicalSearch('creds',corpus,{synonyms});assert(creds.passages[0].score>0);assert.deepEqual(creds.receipt.synonyms,{creds:['credentials']});
  const cr=scores('CR',corpus,{synonyms});assert(cr[1]>0&&cr[2]>cr[1],'the typed word outranks its synonym');
  const review=scores('code review',corpus,{synonyms});assert(review[1]>0);assert.equal(review[2],0,'a one-way rule is not applied in reverse');
  assert(scores('kube',corpus,{synonyms})[3]>0);
  // A synonym that happens to be rare must not beat the common word that was typed.
  const common=[...Array.from({length:8},(_,i)=>note('We fix the build before release '+i+'.')),note('We repair the build before release 9.'),...filler(6)],fixed=scores('fix',common,{synonyms:parseSynonyms('fix, repair')});
  assert(fixed[8]>0&&fixed.slice(0,8).every(s=>s>fixed[8]),'the typed word outranks its synonym even when the synonym is rarer');
  assert.equal(scores('code',[note('Review the code of conduct.'),...filler(5)],{synonyms})[0]>0,true);
  assert.equal(lexicalSearch('CR',[note('Review the code quarterly.'),...filler(5)],{synonyms}).passages[0].score,0,'a phrase synonym needs its words together and in order');
  assert.deepEqual(candidateSubstrings(queryPlan('CR for the deploying policy',synonyms)).sort(),['code review','deploy','polic']);
  assert.equal(parseSynonyms('x, y\n'.repeat(LEXICAL_POLICY.synonymGroups+5)).ignored,5,'the list is bounded');
});
test('key ideas let another word satisfy what was asked, without outranking the word that was asked',()=>{
  const corpus=[note('When a print is cancelled the reservation is returned and the customer is reimbursed.'),note('Refund requests are handled on Fridays.'),note('The kanban shows blocked cards in red.'),note('Open the task board from the sidebar.'),...filler(6)];
  const ideas=[['refund','reimburse','give back'],['booking','reservation']],plain=scores('refund booking',corpus),found=lexicalSearch('refund booking',corpus,{ideas});
  assert.equal(plain[0],0,'the differently worded note shares no word with the question');
  assert(found.passages[0].score>0);assert.equal(found.passages[1].score,plain[1],'a note with the asked word scores as before');assert.equal(found.receipt.ideas,2);
  const pair=scores('refund',[note('We refund the deposit on request.'),note('We reimburse the deposit on request.'),...filler(6)],{ideas:[['refund','reimburse']]});
  assert(pair[1]>0&&pair[0]>pair[1],'the asked word outranks its alternative');
  const board=scores('task board',corpus,{ideas:[['task board','kanban','work tracker']]});
  assert(board[2]>0,'one alternative can stand for a two-word idea');assert(board[3]>board[2]);
  assert.equal(scores('refund',[note('Please give the keys back to reception.'),...filler(6)],{ideas:[['refund','give back']]})[0],0,'a phrase alternative needs its words together');
  assert(scores('refund',[note('We give back the deposit.'),...filler(6)],{ideas:[['refund','give back']]})[0]>0);
  assert.equal(lexicalSearch('refund',corpus,{ideas:[['refund']]}).receipt.ideas,undefined,'an idea without alternatives adds nothing');
  assert.equal(queryPlan('refund',NO_SYNONYMS,Array.from({length:9},(_,i)=>['word'+i,'other'+i])).ideas,LEXICAL_POLICY.ideas,'ideas are bounded');
  assert.deepEqual(candidateSubstrings(queryPlan('refund booking',NO_SYNONYMS,ideas)).sort(),['book','give back','reimburs','reimburse','reserv','reservation'],'alternatives and word stems widen the History candidate query');
});
test('every passage carries a snippet range where the asked words meet',()=>{
  const sentence='The reservation is returned when a print is cancelled.',body='Intro sentence. '.repeat(20)+sentence+' '+'Closing remark. '.repeat(30);
  const [passage]=lexicalSearch('reservation cancelled',[note(body),...filler(6)]).passages,text=body.slice(passage.snippet.offset,passage.snippet.end);
  assert(text.includes(sentence));assert(text.length<=LEXICAL_POLICY.snippetChars);assert(passage.snippet.offset>=passage.offset&&passage.snippet.end<=passage.end);
  assert.match(body[passage.snippet.offset-1],/\s/,'starts between words');assert.match(body[passage.snippet.end],/\s/,'ends between words');
  assert.equal(lexicalSearch('zebra',[note(body)]).passages[0].snippet.offset,0,'without a match it points at the start of the passage');
  const fragment=lexicalSearch('hook',[note('Filler words here. '.repeat(15)+'The webhook endpoint is rate limited.'),...filler(6)]).passages[0];
  assert(('Filler words here. '.repeat(15)+'The webhook endpoint is rate limited.').slice(fragment.snippet.offset,fragment.snippet.end).includes('webhook'),'a fragment match is located too');
});
test('LSA is skipped for a small corpus and otherwise relates passages that share no query word',()=>{
  const small=lexicalSearch('invoice',[note('The invoice was paid.'),...filler(5)],{lsa:true});
  assert.equal(small.receipt.lsa.status,'skipped');assert.equal(small.receipt.lsa.reason,'small-corpus');assert(small.passages[0].score>0);
  // Two topics that each reuse a dozen words, diluted with shared filler
  // words. Only a quarter of the billing notes say "invoice".
  const billing='billing payment refund charge customer receipt ledger subscription tax currency renewal discount'.split(' '),cluster='kubernetes pod cluster container node helm rollout ingress replica namespace daemon scheduler'.split(' ');
  const syllables='ba ke mi do fu ga hi jo lu ne po ra sa te vi wo zu'.split(' '),background=syllables.flatMap(a=>syllables.map(b=>a+b+'x'));
  let seed=11;const pick=words=>{seed=(seed*1103515245+12345)&0x7fffffff;return words[Math.floor(seed/0x80000000*words.length)];};
  const sentence=(topic,i)=>'Note '+i+': '+Array.from({length:14},(_,j)=>pick(j%3===2?background:topic)).join(' ')+'.';
  const corpus=[];for(let i=0;i<120;i++){corpus.push(note(sentence(billing,i)+(i%4===0?' invoice':''),'billing-'+i));corpus.push(note(sentence(cluster,i),'cluster-'+i));}
  const cache=new Map(),first=lexicalSearch('invoice',corpus,{lsa:true,cache});
  assert.equal(first.receipt.lsa.status,'applied');assert.match(first.receipt.lsa.note,/may be off topic/);
  const related=first.passages.map((p,i)=>({p,i})).filter(x=>x.p.related);
  assert(related.length>=3,'some billing notes without the word are found');assert(related.every(x=>corpus[x.i].title.startsWith('billing-')),'no cluster note is called related');
  const keyword=first.passages.filter(p=>p.keyword>0);assert.equal(keyword.length,30);
  assert(Math.min(...keyword.map(p=>p.score))>Math.max(...related.map(x=>x.p.score)),'a passage containing the word outranks every related-only passage');
  assert.deepEqual(lexicalSearch('invoice',corpus,{lsa:true,cache}),first,'repeatable, including from the cached model');
  assert.deepEqual(lexicalSearch('invoice',corpus,{lsa:true}),first);assert.equal(cache.size,1);
  assert.equal(lexicalSearch('invoice',corpus).passages.filter(p=>p.related).length,0,'off unless requested');
  assert.equal(lexicalSearch('xylophone',corpus,{lsa:true}).receipt.lsa.reason,'query-outside-vocabulary');
});
test('memory_search applies the owner-maintained synonym file, rereads edits and stays local',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'hs-lexical-'));try{
    const task={id:randomUUID(),project:'/project'},entry=(category,text)=>({id:randomUUID(),category,text,status:'active',confidence:'reported',sources:[],updatedAt:'2026-01-01T00:00:00.000Z'});
    const plane={root,data:{contextSettings:{},agentNotebooks:{[task.id]:{project:task.project,revision:3,entries:[entry('decision','Credentials are stored in the vault, never in the repository.'),entry('attempt','The deployment failed because the image tag was missing.'),entry('next','Ask for a code review of the rollback script.'),entry('file','Sprint board notes about the retro.')]}}},collaboration:{allowed:()=>false,data:{memory:[]}},work:{list:()=>[]}};
    const memory=new WorkingMemory(plane);
    const before=await memory.search(task,{query:'creds',scope:'notebook'});
    assert.equal(before.matches.length,0);assert.equal(before.method,'exact references + BM25 keyword passages');assert.equal(before.ranking.status,'local');assert.equal(before.ranking.lexical.lsa.reason,'small-corpus');assert.equal(before.ranking.lexical.synonymFile,undefined);
    assert.match((await memory.search(task,{query:'deploying',scope:'notebook'})).matches[0].text,/deployment failed/);
    assert.match((await memory.search(task,{query:'deplyoment',scope:'notebook'})).matches[0].text,/deployment failed/);
    await mkdir(path.join(root,'.heloscrum'),{recursive:true});const file=path.join(root,SYNONYM_FILE);
    await writeFile(file,'creds, credentials\nnot a rule\n');
    const after=await memory.search(task,{query:'creds',scope:'notebook'});
    assert.match(after.matches[0].text,/^Credentials are stored/);assert.deepEqual(after.ranking.lexical.synonyms,{creds:['credentials']});assert.deepEqual(after.ranking.lexical.synonymFile,{groups:1,ignoredLines:1});
    assert.equal(after.matches[0].source.retrieve.tool,'memory_source_read');assert.equal(after.matches[0].offset,0);assert(after.matches[0].score>0);
    await writeFile(file,'creds, credentials\nCR => code review\n');await utimes(file,new Date(),new Date(Date.now()+5000));
    assert.match((await memory.search(task,{query:'CR',scope:'notebook'})).matches[0].text,/code review/);
    await writeFile(file,'x'.repeat(LEXICAL_POLICY.synonymBytes+1));
    const large=await memory.search(task,{query:'creds',scope:'notebook'});assert.equal(large.matches.length,0);assert.equal(large.ranking.lexical.synonymFile.unavailable,'too-large');
  }finally{await rm(root,{recursive:true,force:true});}
});
test('agents get a compact list from local search and open a match; the app and exact lookups get passages',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'hs-lexical-list-'));try{
    const task={id:randomUUID(),project:'/project'},entry=(category,text,extra={})=>({id:randomUUID(),category,text,status:'active',confidence:'reported',sources:[],updatedAt:'2026-03-04T05:06:07.000Z',...extra});
    const long='Background. '.repeat(30)+'When a print is cancelled the reservation is returned to the pool and the customer is reimbursed within five days. '+'Trailing detail. '.repeat(40);
    const notes=[entry('decision',long),entry('attempt','An earlier rule kept the reservation for a week before it was returned.',{status:'superseded'}),entry('next','Ask for a code review of the rollback script.')];
    const plane={root,data:{contextSettings:{},agentNotebooks:{[task.id]:{project:task.project,revision:3,entries:notes}}},collaboration:{allowed:()=>true,data:{memory:[{project:task.project,key:'refund-policy',revision:2,text:'Deposits are reimbursed in full.',at:'2026-02-02T00:00:00.000Z'}]}},work:{list:()=>[]}};
    const memory=new WorkingMemory(plane),input={query:'refund booking',ideas:[['refund','reimburse','give back'],['booking','reservation']],scope:'notebook'};
    assert.equal((await memory.search(task,{query:'refund booking',scope:'notebook'},{agent:true})).matches.length,0,'the words as asked find nothing');
    const list=await memory.search(task,input,{agent:true}),[first,second]=list.matches;
    assert.equal(list.format,'list');assert.equal(list.matches.length,2);assert.equal(list.ranking.status,'local');assert.equal(list.ranking.lexical.ideas,2);assert.deepEqual(list.read,{tool:'memory_source_read',input:'a match open value'});
    assert.deepEqual(first,{title:'decision',snippet:first.snippet,at:'2026-03-04',open:{source:{kind:'notebook',id:notes[0].id,revision:3}}});
    assert.match(first.snippet,/^….*reservation is returned to the pool and the customer is reimbursed.*…$/);assert(first.snippet.length<=LEXICAL_POLICY.snippetChars+2);
    assert.equal(second.status,'superseded');assert.equal(list.nextBefore,undefined);
    assert((await memory.readSource(task,first.open)).text.includes('reimbursed within five days'),'the open value is a valid memory_source_read input');
    // The app, and an agent that asks for them, get full passages as before.
    const passages=await memory.search(task,input);
    assert.equal(passages.format,'passages');assert.equal(passages.matches[0].text,long.slice(0,LEXICAL_POLICY.windowChars));assert.equal(passages.matches[0].source.retrieve.tool,'memory_source_read');assert.equal(passages.matches[0].snippet,undefined);assert.equal(passages.nextBefore,null);
    assert.equal((await memory.search(task,{...input,format:'passages'},{agent:true})).format,'passages');
    assert(JSON.stringify(list).length<JSON.stringify(passages).length/2,'the list is much smaller than the passages');
    // Naming something exactly is a lookup, so the passage itself comes back.
    const byId=await memory.search(task,{query:notes[2].id,scope:'notebook'},{agent:true});assert.equal(byId.format,'passages');assert(byId.matches[0].exact);assert.match(byId.matches[0].text,/code review/);
    const byKey=await memory.search(task,{query:'refund-policy',scope:'shared'},{agent:true});assert.equal(byKey.format,'passages');assert.equal(byKey.matches[0].text,'Deposits are reimbursed in full.');
    const shared=await memory.search(task,{query:'deposit refund',ideas:[['refund','reimbursed']],scope:'shared'},{agent:true});assert.deepEqual(shared.matches[0].open,{source:{kind:'shared',key:'refund-policy',revision:2}});
    // Bounds.
    assert.equal((await memory.search(task,{...input,limit:MEMORY_LIST.most},{agent:true})).format,'list');
    await assert.rejects(memory.search(task,{...input,limit:MEMORY_LIST.most+1},{agent:true}),/at most 20 matches/);await assert.rejects(memory.search(task,{...input,limit:9}),/at most 8 matches/);
    await assert.rejects(memory.search(task,{...input,format:'table'}),/list or passages/);
    for(const ideas of ['refund',[['refund']],[['refund',7]],Array.from({length:5},()=>['refund','reimburse']),[['refund','x'.repeat(41)]]])await assert.rejects(memory.search(task,{...input,ideas}),/Give at most 4 ideas/);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('local History candidates include inflections, synonyms and an older best match beyond the recent batch',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'hs-lexical-history-')),db=await new HistoryStore(path.join(dir,'archive.duckdb')).init();
  t.after(async()=>{await db.close();await rm(dir,{recursive:true,force:true});});
  const access={project:'pack',taskId:'qa',shared:true,planIds:[]},event=(id,text)=>({project:'pack',kind:'transcript',id,taskId:'qa',body:{event:{text}}});
  await db.captureRecords([event('old-deployment','The deployment policy requires a code review.'),...Array.from({length:6},(_,i)=>event('recent-'+i,'Recent policy note '+i))]);
  const plain=await db.agentSearch(access,{query:'deploying policy',limit:3});
  assert.equal(plain.coverage.mode,'keyword');assert(!plain.rows.some(r=>r.record_id==='old-deployment'),'recency alone misses the older record');
  const ranked=await db.agentSearch(access,{query:'deploying policy',limit:3,shortlist:true,expansions:['deploy']});
  assert.equal(ranked.coverage.mode,'recent keyword + best keyword candidates');assert.equal(ranked.rows[0].record_id,'old-deployment');assert.equal(ranked.coverage.recentCandidates,3);
  const synonym=await db.agentSearch(access,{query:'CR',limit:3,shortlist:true,expansions:['code review']});assert.deepEqual(synonym.rows.map(r=>r.record_id),['old-deployment']);
  await assert.rejects(db.agentSearch(access,{query:'policy',expansions:Array(25).fill('term')}),/bounded/);
  await assert.rejects(db.agentSearch(access,{query:'policy',expansions:['x']}),/bounded/);
  const plane={root:dir,history:db,data:{contextSettings:{},agentNotebooks:{}},collaboration:{allowed:()=>true,data:{memory:[]}},work:{list:()=>[]}};
  const result=await new WorkingMemory(plane).search({id:'qa',project:'pack'},{query:'deploying policy',scope:'history',limit:3});
  assert.equal(result.matches[0].source.recordId,'old-deployment','BM25 ranks the older, more specific record first');assert.equal(result.ranking.status,'local');assert.equal(result.historyCoverage.keywordCandidates,7);
  // An alternative given for an idea reaches an older record that shares no word with the question.
  const memory=new WorkingMemory(plane),agent={id:'qa',project:'pack'};
  assert.equal((await memory.search(agent,{query:'release approval',scope:'history'},{agent:true})).matches.length,0);
  const listed=await memory.search(agent,{query:'release approval',ideas:[['approval','code review','sign off']],scope:'history'},{agent:true});
  assert.equal(listed.format,'list');assert.equal(listed.matches.length,1);assert.equal(listed.matches[0].historical,true);assert.match(listed.matches[0].snippet,/requires a code review/);
  assert.deepEqual(Object.keys(listed.matches[0].open.source),['kind','entryId']);assert.match((await memory.readSource(agent,listed.matches[0].open)).text,/deployment policy requires a code review/);
});
