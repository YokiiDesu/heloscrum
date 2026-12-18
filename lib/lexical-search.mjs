// Local passage ranking for memory_search. No model, network or dependency:
// BM25 scoring, Porter stemming, character-trigram typo matching, a synonym
// list the project owner maintains, and optional LSA co-occurrence similarity.
// Everything here only orders text the caller was already authorized to read.
import {createHash} from 'node:crypto';

export const LEXICAL_POLICY=Object.freeze({
  version:2,
  // Okapi BM25. k1 saturates repeated words; b normalizes passage length.
  k1:1.2,b:0.75,windowChars:950,stepChars:700,queryTerms:12,synonymUnits:4,
  // Key ideas supplied by the searcher: up to four, each the word as asked
  // plus up to three other words an author might have used instead.
  ideas:4,ideaTerms:4,ideaTermChars:40,ideaWeight:0.5,ideaUnits:4,
  // A snippet is the stretch of a passage where the most query words meet.
  snippetChars:220,snippetLead:40,
  // A unit scores its best variant, so an expansion can never outrank the
  // same passage matching the word that was actually typed.
  synonymWeight:0.9,substringWeight:0.5,fuzzyWeight:0.6,fuzzyMinimum:0.5,fuzzyTerms:3,fuzzyMinLength:5,
  literalBoost:2,
  synonymBytes:65536,synonymGroups:400,synonymPhraseWords:5,
  // Co-occurrence needs a corpus to learn from. Below minPassages it is
  // skipped and reported, never silently approximated.
  lsa:Object.freeze({minPassages:150,maxPassages:4000,minTerms:200,rank:16,iterations:3,minimum:0.45,weight:0.5,seed:0x5eed1e55})
});

export const STOP_WORDS=new Set('a an the is are was were be been do does did can could should would i we you it its this that these those to of in on for from with and or at as by about how what when where why'.split(' '));

// ---- Porter stemmer (1980), with the Porter2 rule for a final "y" so that
// deploy, deploying and deployment share one stem.
const c='[^aeiou]',v='[aeiouy]',C=c+'[^aeiouy]*',V=v+'[aeiou]*';
const MGR0=new RegExp('^('+C+')?'+V+C),MEQ1=new RegExp('^('+C+')?'+V+C+'('+V+')?$'),MGR1=new RegExp('^('+C+')?'+V+C+V+C),VOWEL=new RegExp('^('+C+')?'+v),CVC=new RegExp('^'+C+v+'[^aeiouwxy]$');
const STEP2={ational:'ate',tional:'tion',enci:'ence',anci:'ance',izer:'ize',bli:'ble',alli:'al',entli:'ent',eli:'e',ousli:'ous',ization:'ize',ation:'ate',ator:'ate',alism:'al',iveness:'ive',fulness:'ful',ousness:'ous',aliti:'al',iviti:'ive',biliti:'ble',logi:'log'};
const STEP3={icate:'ic',ative:'',alize:'al',iciti:'ic',ical:'ic',ful:'',ness:''};
const RE2=/^(.+?)(ational|tional|enci|anci|izer|bli|alli|entli|eli|ousli|ization|ation|ator|alism|iveness|fulness|ousness|aliti|iviti|biliti|logi)$/;
const RE3=/^(.+?)(icate|ative|alize|iciti|ical|ful|ness)$/;
const RE4=/^(.+?)(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/;
function porter(word){
  let w=word,m;
  if(w[0]==='y')w='Y'+w.slice(1);
  if((m=/^(.+?)(ss|i)es$/.exec(w)))w=m[1]+m[2];else if((m=/^(.+?)([^s])s$/.exec(w)))w=m[1]+m[2];
  if((m=/^(.+?)eed$/.exec(w))){if(MGR0.test(m[1]))w=w.slice(0,-1);}
  else if((m=/^(.+?)(ed|ing)$/.exec(w))&&VOWEL.test(m[1])){
    w=m[1];
    if(/(at|bl|iz)$/.test(w))w+='e';else if(/([^aeiouylsz])\1$/.test(w))w=w.slice(0,-1);else if(CVC.test(w))w+='e';
  }
  if((m=/^(.+[^aeiou])y$/.exec(w)))w=m[1]+'i';
  if((m=RE2.exec(w))&&MGR0.test(m[1]))w=m[1]+STEP2[m[2]];
  if((m=RE3.exec(w))&&MGR0.test(m[1]))w=m[1]+STEP3[m[2]];
  if((m=RE4.exec(w))){if(MGR1.test(m[1]))w=m[1];}
  else if((m=/^(.+?)(s|t)(ion)$/.exec(w))&&MGR1.test(m[1]+m[2]))w=m[1]+m[2];
  if((m=/^(.+?)e$/.exec(w))&&(MGR1.test(m[1])||(MEQ1.test(m[1])&&!CVC.test(m[1]))))w=m[1];
  if(/ll$/.test(w)&&MGR1.test(w))w=w.slice(0,-1);
  return w[0]==='Y'?'y'+w.slice(1):w;
}
const stems=new Map();
// Identifiers, numbers, hashes and non-English words are compared unchanged.
export function stem(word){
  if(word.length<3||word.length>40||!/^[a-z]+$/.test(word))return word;
  let value=stems.get(word);if(value!==undefined)return value;
  value=porter(word);if(stems.size>=50000)stems.clear();stems.set(word,value);return value;
}

const WORD=/[\p{L}\p{N}]+/gu,INNER_UPPER=/.\p{Lu}/u,PARTS=/\p{Lu}+(?=\p{Lu}\p{Ll})|\p{Lu}?\p{Ll}+|\p{Lu}+|\p{N}+|[^\p{Lu}\p{Ll}\p{N}]+/gu;
// Emits every word with its exact offset. camelCase identifiers also emit
// their parts, so "search" finds memorySearchTerms.
export function tokens(text,emit){
  for(const match of text.matchAll(WORD)){
    const word=match[0];emit(word.toLowerCase(),match.index,false);
    if(!INNER_UPPER.test(word))continue;
    const parts=word.match(PARTS);if(parts.length<2)continue;
    let at=match.index;for(const part of parts){if(part.length>1)emit(part.toLowerCase(),at,true);at+=part.length;}
  }
}
const words=text=>{const list=[];tokens(text,(word,_start,part)=>{if(!part)list.push(word);});return list;};

// ---- Synonyms: a short text file the project owner maintains.
//   creds, credentials        every entry finds the others
//   cr => code review         one direction only
export const NO_SYNONYMS=Object.freeze({rules:Object.freeze([]),groups:0,ignored:0});
export function parseSynonyms(text){
  const rules=[];let groups=0,ignored=0;
  const entry=raw=>{const list=words(raw);return {text:list.join(' '),stems:list.map(stem)};};
  const entries=raw=>{const seen=new Set();return raw.split(',').map(entry).filter(e=>e.stems.length&&!seen.has(e.text)&&seen.add(e.text));};
  for(const raw of String(text).slice(0,LEXICAL_POLICY.synonymBytes).split(/\r?\n/)){
    const line=raw.replace(/(^|\s)#.*$/,'').trim();if(!line)continue;
    const sides=line.split('=>');
    const from=entries(sides[0]),to=sides.length===2?entries(sides[1]):from;
    const valid=sides.length<=2&&groups<LEXICAL_POLICY.synonymGroups&&[...from,...to].every(e=>e.stems.length<=LEXICAL_POLICY.synonymPhraseWords)&&(sides.length===2?from.length&&to.length:from.length>=2);
    if(!valid){ignored++;continue;}
    groups++;
    for(const source of from){const targets=to.filter(e=>e.text!==source.text);if(targets.length)rules.push({from:source,to:targets});}
  }
  return {rules,groups,ignored};
}

// ---- Query analysis. A unit is one thing the searcher asked for; variants
// are the ways a passage may satisfy it.
export function queryPlan(query,synonyms=NO_SYNONYMS,ideas=[]){
  const list=words(query),stemmed=list.map(stem),P=LEXICAL_POLICY;
  let keep=list.map((_w,i)=>i).filter(i=>!STOP_WORDS.has(list[i]));if(!keep.length)keep=list.map((_w,i)=>i);
  const units=[],byKey=new Map();
  for(const i of keep){
    if(byKey.has(stemmed[i])||units.length>=P.queryTerms)continue;
    const unit={label:list[i],stem:stemmed[i],variants:[{kind:'term',stem:stemmed[i],text:list[i],weight:1}]};
    // The previous scorer matched substrings. Keep that recall at a discount.
    if(list[i].length>=3)unit.variants.push({kind:'substring',text:list[i],weight:P.substringWeight});
    byKey.set(stemmed[i],unit);units.push(unit);
  }
  // An idea names one thing the searcher wants, in their own word first. Each
  // alternative then satisfies every query word that idea covers, so a note
  // that says "kanban" answers both words of "task board".
  let ideaCount=0;const ideaLimit=units.length+P.ideaUnits;
  for(const idea of ideas.slice(0,P.ideas)){
    const [first,...others]=idea.slice(0,P.ideaTerms).map(words).filter(w=>w.length&&w.length<=P.synonymPhraseWords);
    if(!first||!others.length)continue;
    let covered=first.filter(w=>!STOP_WORDS.has(w));if(!covered.length)covered=first;
    const targets=[];
    for(const word of covered){
      const key=stem(word);let unit=byKey.get(key);
      if(!unit){
        if(units.length>=ideaLimit)continue;
        unit={label:word,stem:key,variants:[{kind:'term',stem:key,text:word,weight:1}]};
        if(word.length>=3)unit.variants.push({kind:'substring',text:word,weight:P.substringWeight});
        byKey.set(key,unit);units.push(unit);
      }
      targets.push(unit);
    }
    if(!targets.length)continue;
    ideaCount++;
    for(const other of others){
      const text=other.join(' ');
      for(const unit of targets){
        if(unit.variants.some(x=>x.text===text&&x.kind!=='substring'))continue;
        unit.variants.push(other.length===1?{kind:'term',stem:stem(other[0]),text,weight:P.ideaWeight,idea:true}:{kind:'phrase',stems:other.map(stem),text,weight:P.ideaWeight,idea:true});
      }
    }
  }
  const applied={},limit=units.length+P.synonymUnits;
  for(const rule of synonyms.rules){
    const n=rule.from.stems.length;let found=false;
    for(let i=0;i+n<=stemmed.length&&!found;i++)found=rule.from.stems.every((s,j)=>stemmed[i+j]===s);
    if(!found)continue;
    const key=rule.from.stems.join(' ');let unit=byKey.get(key);
    if(!unit){
      if(units.length>=limit)continue;
      unit={label:rule.from.text,stem:n===1?key:null,variants:[n===1?{kind:'term',stem:key,text:rule.from.text,weight:1}:{kind:'phrase',stems:rule.from.stems,text:rule.from.text,weight:1}]};
      byKey.set(key,unit);units.push(unit);
    }
    for(const to of rule.to){
      if(unit.variants.some(x=>x.text===to.text&&x.kind!=='substring'))continue;
      unit.variants.push(to.stems.length===1?{kind:'term',stem:to.stems[0],text:to.text,weight:P.synonymWeight,synonym:true}:{kind:'phrase',stems:to.stems,text:to.text,weight:P.synonymWeight,synonym:true});
      (applied[rule.from.text]||=[]).push(to.text);
    }
  }
  return {units,applied,ideas:ideaCount,literal:query.toLowerCase()};
}
// Substrings that let a SQL candidate query reach inflections, synonyms and
// the alternatives given for an idea.
// A stem is only useful there when it is a prefix of the written word.
export const CANDIDATE_SUBSTRINGS=24;
export function candidateSubstrings(plan){
  const out=new Set();
  const prefix=(word,stemmed)=>{let n=0;while(n<word.length&&n<stemmed.length&&word[n]===stemmed[n])n++;if(n>=4&&n<word.length)out.add(word.slice(0,n));};
  for(const unit of plan.units)for(const variant of unit.variants){
    if(variant.synonym||variant.idea)out.add(variant.text);
    if(variant.kind==='term')prefix(variant.text,variant.stem);
  }
  return [...out].filter(s=>s.length>=2&&s.length<=64).slice(0,CANDIDATE_SUBSTRINGS);
}

const trigrams=word=>{const padded='  '+word+' ',set=new Set();for(let i=0;i+3<=padded.length;i++)set.add(padded.slice(i,i+3));return set;};
// Dice overlap of character trigrams: 1 for identical words, about 0.55-0.8
// for a single typo in a word of six or more letters.
export function trigramSimilarity(a,b){
  const x=typeof a==='string'?trigrams(a):a,y=typeof b==='string'?trigrams(b):b;let shared=0;
  for(const gram of x)if(y.has(gram))shared++;
  return 2*shared/(x.size+y.size);
}

// Optimal string alignment distance, abandoned once it exceeds max.
export function editDistance(a,b,max=2){
  if(Math.abs(a.length-b.length)>max)return max+1;
  let before=null,previous=Array.from({length:b.length+1},(_,j)=>j);
  for(let i=1;i<=a.length;i++){
    const current=[i];let least=i;
    for(let j=1;j<=b.length;j++){
      let cost=Math.min(previous[j]+1,current[j-1]+1,previous[j-1]+(a[i-1]===b[j-1]?0:1));
      if(i>1&&j>1&&a[i-1]===b[j-2]&&a[i-2]===b[j-1])cost=Math.min(cost,before[j-2]+1);
      current.push(cost);if(cost<least)least=cost;
    }
    if(least>max)return max+1;
    before=previous;previous=current;
  }
  return previous[b.length];
}

const idf=(n,df)=>Math.log(1+(n-df+0.5)/(df+0.5));
const round=value=>Math.round(value*1000)/1000;

// Where in the best passage to point a reader: the stretch in which the most
// distinct things asked for appear together.
function snippetSpan(d,best,slots,P){
  const {text,hits}=d,size=P.snippetChars;let from=best.offset,anchor=best.offset;
  if(best.hi>best.lo){
    let top=0;
    for(let a=best.lo;a<Math.min(best.hi,best.lo+64);a++){
      const start=Math.max(best.offset,hits[a].start-P.snippetLead),units=new Set();
      for(let b=best.lo;b<best.hi&&hits[b].start<start+size;b++)if(hits[b].start>=start)units.add(slots[hits[b].slot].unit);
      if(units.size>top){top=units.size;from=start;anchor=hits[a].start;}
    }
  }else if(d.substrings.length){
    const lower=text.slice(best.offset,best.end).toLowerCase(),found=d.substrings.map(s=>lower.indexOf(s.text)).filter(i=>i>=0);
    if(found.length){anchor=best.offset+Math.min(...found);from=Math.max(best.offset,anchor-P.snippetLead);}
  }
  // Start and stop between words when a gap is close by.
  if(from>best.offset){const gap=text.slice(from,Math.min(anchor,from+20)).search(/\s/);if(gap>=0)from+=gap+1;}
  let to=Math.min(best.end,from+size);
  if(to<text.length){const tail=text.slice(to-20,to),gap=tail.search(/\s\S*$/);if(gap>=0&&to-20+gap>anchor)to=to-20+gap;}
  return {offset:from,end:to};
}

// documents: [{title, body, sha256?}] where body is the text to rank.
// Returns the best passage of every non-empty document (score 0 when nothing
// matched), a snippet range inside it, and a receipt describing how the
// query was interpreted.
export function lexicalSearch(query,documents,{synonyms=NO_SYNONYMS,ideas=[],lsa=false,cache=null}={}){
  const P=LEXICAL_POLICY,plan=queryPlan(query,synonyms,ideas),N=documents.length;
  const vocab=new Map(),written=new Map(),terms=[],df=[],last=[];
  const idOf=(word,doc)=>{
    let id=written.get(word);
    if(id===undefined){
      const key=stem(word);id=vocab.get(key);
      if(id===undefined){id=terms.length;vocab.set(key,id);terms.push(key);df.push(0);last.push(-1);}
      written.set(word,id);
    }
    if(last[id]!==doc){last[id]=doc;df[id]++;}return id;
  };
  let totalLength=0,totalWindows=0;
  const corpus=documents.map((d,doc)=>{
    const text=d.body||'',title=d.title||'',ids=[],starts=[],partIds=[],partStarts=[],titleIds=[];
    tokens(text,(word,start,part)=>{const id=idOf(word,doc);if(part){partIds.push(id);partStarts.push(start);}else{ids.push(id);starts.push(start);}});
    tokens(title,word=>titleIds.push(idOf(word,doc)));
    const windows=[];let lo=0,hi=0;
    for(let offset=0;offset<text.length;offset+=P.stepChars){
      const end=Math.min(text.length,offset+P.windowChars);
      while(lo<starts.length&&starts[lo]<offset)lo++;if(hi<lo)hi=lo;while(hi<starts.length&&starts[hi]<end)hi++;
      windows.push({offset,end,lo,hi,length:hi-lo+titleIds.length});totalLength+=hi-lo+titleIds.length;
    }
    totalWindows+=windows.length;
    return {text,title,ids,starts,partIds,partStarts,titleIds,windows};
  });
  const averageLength=totalWindows?Math.max(1,totalLength/totalWindows):1;

  // Typo correction. Only a word these notes never contain is treated as a
  // possible misspelling, and only of a written word one or two edits away.
  const fuzzy={};
  for(const unit of plan.units){
    const word=unit.label;
    if(!unit.stem||vocab.has(unit.stem)||word.length<P.fuzzyMinLength||/\p{N}/u.test(word))continue;
    const grams=trigrams(word),edits=word.length<8?1:2,found=[];
    for(const [candidate,id] of written){
      if(candidate[0]!==word[0]||Math.abs(candidate.length-word.length)>edits||/\p{N}/u.test(candidate))continue;
      const similarity=trigramSimilarity(grams,candidate);
      if(similarity>=P.fuzzyMinimum&&editDistance(word,candidate,edits)<=edits)found.push({candidate,id,similarity});
    }
    found.sort((a,b)=>b.similarity-a.similarity||df[b.id]-df[a.id]||(a.candidate<b.candidate?-1:1));
    for(const {candidate,id,similarity} of found){
      if(unit.variants.some(x=>x.kind==='term'&&x.stem===terms[id]))continue;
      if((fuzzy[word]||[]).length>=P.fuzzyTerms)break;
      unit.variants.push({kind:'term',stem:terms[id],text:candidate,weight:P.fuzzyWeight*similarity,fuzzy:true});
      (fuzzy[word]||=[]).push(candidate);
    }
  }

  const slots=[],interest=new Map(),phrases=[],substrings=[];
  plan.units.forEach((unit,index)=>{for(const variant of unit.variants)variant.unit=index;});
  for(const unit of plan.units)for(const variant of unit.variants){
    variant.slot=slots.length;slots.push(variant);variant.df=0;
    if(variant.kind==='term'){const id=vocab.get(variant.stem);if(id===undefined)continue;variant.df=df[id];if(!interest.has(id))interest.set(id,[]);interest.get(id).push(variant.slot);}
    else if(variant.kind==='phrase'){const ids=variant.stems.map(s=>vocab.get(s));if(ids.every(id=>id!==undefined))phrases.push({slot:variant.slot,ids});}
    else substrings.push(variant);
  }
  const sequenceAt=(ids,i,wanted)=>{for(let j=0;j<wanted.length;j++)if(ids[i+j]!==wanted[j])return false;return true;};
  for(const d of corpus){
    const hits=[],titleSlots=[],seen=new Set();
    const collect=(ids,starts)=>{for(let i=0;i<ids.length;i++){const list=interest.get(ids[i]);if(list)for(const slot of list)hits.push({start:starts[i],slot});}};
    collect(d.ids,d.starts);if(d.partIds.length)collect(d.partIds,d.partStarts);
    for(const id of d.titleIds){const list=interest.get(id);if(list)titleSlots.push(...list);}
    for(const phrase of phrases){
      for(let i=0;i+phrase.ids.length<=d.ids.length;i++)if(sequenceAt(d.ids,i,phrase.ids)){hits.push({start:d.starts[i],slot:phrase.slot});seen.add(phrase.slot);}
      for(let i=0;i+phrase.ids.length<=d.titleIds.length;i++)if(sequenceAt(d.titleIds,i,phrase.ids)){titleSlots.push(phrase.slot);seen.add(phrase.slot);}
    }
    if(d.partIds.length||phrases.length)hits.sort((a,b)=>a.start-b.start);
    const lower=(d.title+' '+d.text).toLowerCase();
    d.substrings=substrings.filter(s=>lower.includes(s.text));for(const s of d.substrings)seen.add(s.slot);
    d.literal=lower.includes(plan.literal);d.hits=hits;d.titleSlots=titleSlots;
    for(const slot of seen)slots[slot].df++;
  }
  for(const variant of slots)variant.idf=variant.df?idf(N,variant.df):0;
  // An expansion stands for the same thing as the typed word, so it is never
  // worth more than that word. Otherwise a rare synonym would outrank it.
  for(const unit of plan.units){const typed=unit.variants[0];if(typed.df)for(const variant of unit.variants)if(variant.idf>typed.idf)variant.idf=typed.idf;}
  // What matching every unit once would be worth; scales the LSA contribution.
  const mass=plan.units.reduce((sum,unit)=>sum+Math.max(0,...unit.variants.map(x=>x.weight*x.idf)),0);

  const related=lsa?lsaSimilarity(plan,corpus,{vocab,terms,df,N,totalWindows},documents,cache):{status:'off'};
  const tf=new Float64Array(slots.length),passages=[];let passage=0;
  for(const d of corpus){
    let best=null,p=0;
    for(const w of d.windows){
      const index=passage++;
      while(p<d.hits.length&&d.hits[p].start<w.offset)p++;
      tf.fill(0);let any=d.titleSlots.length>0,j=p;
      for(;j<d.hits.length&&d.hits[j].start<w.end;j++){tf[d.hits[j].slot]++;any=true;}
      for(const slot of d.titleSlots)tf[slot]++;
      let keyword=0;
      if(any||d.substrings.length||d.literal){
        const text=(d.substrings.length||d.literal)?(d.title+' '+d.text.slice(w.offset,w.end)).toLowerCase():'';
        for(const s of d.substrings)if(text.includes(s.text))tf[s.slot]=1;
        const K=P.k1*(1-P.b+P.b*w.length/averageLength);
        for(const unit of plan.units){
          let top=0;
          for(const variant of unit.variants){const f=tf[variant.slot];if(!f)continue;const value=variant.weight*variant.idf*f*(P.k1+1)/(f+K);if(value>top)top=value;}
          keyword+=top;
        }
        // The whole query appearing verbatim is stronger evidence than its words apart.
        if(d.literal&&text.includes(plan.literal))keyword=keyword>0?keyword*P.literalBoost:1;
      }
      const similarity=related.status==='applied'?related.cosine[index]:0;
      const cooccurrence=similarity>=P.lsa.minimum?P.lsa.weight*similarity*mass:0;
      const score=keyword+cooccurrence;
      if(!best||score>best.score)best={offset:w.offset,end:w.end,score,keyword,lo:p,hi:j,...(cooccurrence&&!keyword?{related:true}:{})};
    }
    if(best){best.snippet=snippetSpan(d,best,slots,P);delete best.lo;delete best.hi;best.score=round(best.score);best.keyword=round(best.keyword);}
    passages.push(best);
  }
  const {cosine,...lsaReceipt}=related;
  return {passages,receipt:{scoring:'bm25',stemming:'porter',...(plan.ideas?{ideas:plan.ideas}:{}),...(Object.keys(plan.applied).length?{synonyms:plan.applied}:{}),...(Object.keys(fuzzy).length?{similarSpellings:fuzzy}:{}),lsa:lsaReceipt}};
}

// ---- Latent semantic analysis: a truncated SVD of the passage-term matrix,
// computed with seeded randomized subspace iteration so results are repeatable.
function gaussian(seed){
  let a=seed>>>0;const uniform=()=>{a=(a+0x6D2B79F5)>>>0;let t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return ((t^(t>>>14))>>>0)/4294967296;};
  return ()=>Math.sqrt(-2*Math.log(uniform()||1e-12))*Math.cos(2*Math.PI*uniform());
}
// Modified Gram-Schmidt, twice. Columns are stored back to back.
function orthonormalize(matrix,rows,columns){
  for(let c=0;c<columns;c++){
    const at=c*rows;
    for(let pass=0;pass<2;pass++)for(let p=0;p<c;p++){
      const other=p*rows;let dot=0;for(let r=0;r<rows;r++)dot+=matrix[at+r]*matrix[other+r];
      for(let r=0;r<rows;r++)matrix[at+r]-=dot*matrix[other+r];
    }
    let norm=0;for(let r=0;r<rows;r++)norm+=matrix[at+r]*matrix[at+r];norm=Math.sqrt(norm);
    if(norm<1e-10){for(let r=0;r<rows;r++)matrix[at+r]=0;}else for(let r=0;r<rows;r++)matrix[at+r]/=norm;
  }
}
function lsaSimilarity(plan,corpus,{vocab,terms,df,N,totalWindows},documents,cache){
  const L=LEXICAL_POLICY.lsa;
  if(totalWindows<L.minPassages)return {status:'skipped',reason:'small-corpus',passages:totalWindows,minimum:L.minPassages};
  if(totalWindows>L.maxPassages)return {status:'skipped',reason:'large-corpus',passages:totalWindows,maximum:L.maxPassages};
  const key=cache&&createHash('sha256').update(JSON.stringify([LEXICAL_POLICY.version,L,documents.map(d=>[d.title||'',d.sha256||createHash('sha256').update(d.body||'').digest('hex')])])).digest('hex');
  let model=key&&cache.get(key);
  if(!model){
    // A word seen in one document says nothing about co-occurrence.
    const row=new Int32Array(terms.length).fill(-1),weights=[],rowOf=new Map();
    for(let id=0;id<terms.length;id++)if(df[id]>=2&&terms[id].length>1&&!STOP_WORDS.has(terms[id])&&!/^\p{N}+$/u.test(terms[id])){row[id]=weights.length;rowOf.set(terms[id],weights.length);weights.push(idf(N,df[id]));}
    const T=weights.length,k=Math.min(L.rank,Math.floor(Math.min(T,totalWindows)/3));
    if(T<L.minTerms||k<8)return {status:'skipped',reason:'small-vocabulary',terms:T,minimum:L.minTerms};
    // Sparse, length-normalized log-tf x idf passage vectors.
    const index=[],value=[];
    for(const d of corpus)for(const w of d.windows){
      const counts=new Map();
      for(let i=w.lo;i<w.hi;i++){const r=row[d.ids[i]];if(r>=0)counts.set(r,(counts.get(r)||0)+1);}
      for(const id of d.titleIds){const r=row[id];if(r>=0)counts.set(r,(counts.get(r)||0)+1);}
      const rows=Int32Array.from(counts.keys()),values=new Float64Array(rows.length);let norm=0;
      rows.forEach((r,i)=>{values[i]=(1+Math.log(counts.get(r)))*weights[r];norm+=values[i]*values[i];});
      norm=Math.sqrt(norm)||1;for(let i=0;i<values.length;i++)values[i]/=norm;
      index.push(rows);value.push(values);
    }
    const Pn=totalWindows;
    const toTerms=Z=>{const Y=new Float64Array(T*k);for(let j=0;j<Pn;j++){const rows=index[j],values=value[j];for(let c=0;c<k;c++){const z=Z[c*Pn+j];if(!z)continue;const at=c*T;for(let i=0;i<rows.length;i++)Y[at+rows[i]]+=values[i]*z;}}return Y;};
    const toPassages=Y=>{const Z=new Float64Array(Pn*k);for(let j=0;j<Pn;j++){const rows=index[j],values=value[j];for(let c=0;c<k;c++){const at=c*T;let sum=0;for(let i=0;i<rows.length;i++)sum+=values[i]*Y[at+rows[i]];Z[c*Pn+j]=sum;}}return Z;};
    const random=gaussian(L.seed);let Z=new Float64Array(Pn*k);for(let i=0;i<Z.length;i++)Z[i]=random();
    let Y=toTerms(Z);orthonormalize(Y,T,k);
    for(let i=0;i<L.iterations;i++){Z=toPassages(Y);orthonormalize(Z,Pn,k);Y=toTerms(Z);orthonormalize(Y,T,k);}
    const coordinates=toPassages(Y),norms=new Float64Array(Pn);
    for(let j=0;j<Pn;j++){let sum=0;for(let col=0;col<k;col++)sum+=coordinates[col*Pn+j]**2;norms[j]=Math.sqrt(sum);}
    model={rowOf,weights,basis:Y,coordinates,norms,T,k,passages:Pn};
    if(key){cache.set(key,model);while(cache.size>2)cache.delete(cache.keys().next().value);}
  }
  const {rowOf,weights,basis,coordinates,norms,T,k,passages}=model,q=new Float64Array(k);let known=false;
  const fold=(word,weight)=>{const r=rowOf.get(word);if(r===undefined)return;known=true;for(let col=0;col<k;col++)q[col]+=weight*weights[r]*basis[col*T+r];};
  for(const unit of plan.units)for(const variant of unit.variants){
    if(variant.kind==='term')fold(variant.stem,variant.weight);
    else if(variant.kind==='phrase')for(const word of variant.stems)fold(word,variant.weight/variant.stems.length);
  }
  let qNorm=0;for(let col=0;col<k;col++)qNorm+=q[col]*q[col];qNorm=Math.sqrt(qNorm);
  if(!known||qNorm<1e-10)return {status:'skipped',reason:'query-outside-vocabulary',passages,terms:T};
  const cosine=new Float64Array(passages);
  for(let j=0;j<passages;j++){if(norms[j]<1e-10)continue;let dot=0;for(let col=0;col<k;col++)dot+=q[col]*coordinates[col*passages+j];cosine[j]=dot/(qNorm*norms[j]);}
  return {status:'applied',passages,terms:T,rank:k,minimumSimilarity:L.minimum,cosine,note:'Co-occurrence is learned only from this authorized batch. A related passage shares no query word and may be off topic.'};
}
