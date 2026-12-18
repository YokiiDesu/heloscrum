// Known-item benchmark for local memory search. Each Markdown heading is a
// query; its target is the section body with the heading removed. Compares the
// earlier substring-count scorer with BM25 + stemming, with LSA, and with the
// key ideas a searching agent would add (test/fixtures/lexical-search-ideas.json).
// Usage: node scripts/evaluate-lexical-search.mjs [directory-of-markdown]
import {readFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {lexicalSearch,STOP_WORDS,LEXICAL_POLICY} from '../lib/lexical-search.mjs';
import {MEMORY_LIST} from '../lib/working-memory.mjs';

const directory=path.resolve(process.argv[2]||fileURLToPath(new URL('../docs/',import.meta.url))),sections=[];
for(const name of (await readdir(directory)).filter(name=>name.endsWith('.md')).sort()){
  let current=null;
  for(const line of (await readFile(path.join(directory,name),'utf8')).split('\n')){
    const heading=/^#{2,4}\s+(.*)$/.exec(line);
    if(heading){current={query:heading[1].replace(/^[\d.]+\s*/,'').replace(/[`*]/g,''),body:''};sections.push(current);}
    else if(current)current.body+=line+'\n';
  }
}
const cases=sections.filter(s=>s.body.trim().length>=200&&s.query.split(/\s+/).length>=2),corpus=cases.map(s=>({title:'',body:s.body}));
const {ideas}=JSON.parse(await readFile(new URL('../test/fixtures/lexical-search-ideas.json',import.meta.url),'utf8'));
const substringCount=query=>{
  const terms=[...new Set(query.toLowerCase().split(/[^\p{L}\p{N}_./-]+/u).filter(t=>t&&!STOP_WORDS.has(t)))].slice(0,12);
  return corpus.map(d=>{let best=0;for(let offset=0;offset<d.body.length;offset+=LEXICAL_POLICY.stepChars){const lower=d.body.slice(offset,offset+LEXICAL_POLICY.windowChars).toLowerCase(),score=(lower.includes(query.toLowerCase())?8:0)+terms.filter(t=>lower.includes(t)).length;if(score>best)best=score;}return best;});
};
const cache=new Map(),local=options=>query=>lexicalSearch(query,corpus,{cache,...options,...(options.ideas?{ideas:ideas[query]||[]}:{})}).passages.map(p=>p?p.score:0);
const list=MEMORY_LIST.matches,measure=score=>{
  let found=0,first=0,six=0,listed=0,reciprocal=0;
  cases.forEach((s,target)=>{
    const scores=score(s.query);if(!(scores[target]>0))return;
    // Ties keep corpus order, as the stable sort in memory_search does.
    const rank=scores.map((value,index)=>({value,index})).filter(x=>x.value>0).sort((a,b)=>b.value-a.value).findIndex(x=>x.index===target)+1;
    found++;if(rank===1)first++;if(rank<=6)six++;if(rank<=list)listed++;reciprocal+=1/rank;
  });
  const share=n=>(n/cases.length).toFixed(3);
  return {'target found':share(found),'recall@1':share(first),'recall@6':share(six),['recall@'+list+' (list)']:share(listed),MRR:share(reciprocal)};
};
const lsa=lexicalSearch(cases[0]?.query||'',corpus,{lsa:true,cache}).receipt.lsa;
console.log(`${cases.length} queries over ${corpus.length} sections in ${directory}; ${cases.filter(s=>ideas[s.query]).length} have key ideas in the fixture`);
console.table({'substring count (previous)':measure(substringCount),'BM25 + stemming':measure(local({})),'BM25 + stemming + LSA':measure(local({lsa:true})),'BM25 + stemming + LSA + key ideas':measure(local({lsa:true,ideas:true}))});
console.log('LSA:',lsa.status,lsa.reason||`${lsa.passages} passages, ${lsa.terms} terms, rank ${lsa.rank}`);
