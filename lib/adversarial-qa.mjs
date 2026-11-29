import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {assert,inside,string} from './adapters.mjs';
import {atomicPrivateWrite} from './private-files.mjs';
import {canReviewTask} from './work-methods.mjs';
import {validateOverlayRelativePath} from './git-checkpoints.mjs';

export const MAX_ADVERSARIAL_FILES=20;
export const MAX_ADVERSARIAL_TOTAL_BYTES=2*1024*1024;
const MAX_SUITES_PER_ITEM=10;
const now=()=>new Date().toISOString();
const sha256=value=>createHash('sha256').update(value).digest('hex');
const schema=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const id={type:'string'};

export const ADVERSARIAL_TOOLS=[
  {
    name:'work_adversarial_submit',
    description:'Submit an immutable adversarial QA edge-case test suite for a task. Only independent reviewers (QA lead, delegated reviewers, or the project owner) may submit — never the task owner or a prior contributor. Files are stored privately outside the builder worktree and overlaid onto an isolated detached worktree during verification.',
    inputSchema:schema({
      planId:id,
      itemId:id,
      expectedRevision:{type:'integer',minimum:1},
      title:{type:'string',maxLength:160},
      rationale:{type:'string',maxLength:4000},
      blindBuilder:{type:'boolean'},
      files:{type:'array',minItems:1,maxItems:MAX_ADVERSARIAL_FILES,items:schema({path:{type:'string',maxLength:500},content:{type:'string',maxLength:512000}},['path','content'])},
      worktreePaths:{type:'array',minItems:1,maxItems:MAX_ADVERSARIAL_FILES,items:{type:'string',maxLength:500}}
    },['planId','itemId','expectedRevision','title'])
  },
  {
    name:'work_adversarial_list',
    description:'List immutable adversarial QA test suites attached to a task. When blindBuilder is true, raw test contents are hidden from the task owner and contributors.',
    inputSchema:schema({planId:id,itemId:id,suiteId:id,includeContent:{type:'boolean'}},['planId','itemId']),
    annotations:{readOnlyHint:true}
  }
];

export class AdversarialQA {
  constructor(plane){
    this.plane=plane;
  }
  suiteDir(planId,itemId,suiteId){
    assert(/^[a-f0-9-]{36}$/.test(planId)&&/^[a-f0-9-]{36}$/.test(itemId)&&/^[a-f0-9-]{36}$/.test(suiteId),'Invalid adversarial suite identifier');
    return path.join(this.plane.root,'.heloscrum/adversarial',planId,itemId,suiteId);
  }
  activeSuite(plan,item,suiteId){
    const suites=item?.adversarialSuites||[];
    if(!suites.length)return null;
    if(suiteId){
      const found=suites.find(s=>s.id===suiteId);
      assert(found,'Adversarial QA suite not found on this task',404);
      return found;
    }
    if(item.activeAdversarialSuiteId){
      return suites.find(s=>s.id===item.activeAdversarialSuiteId)||suites.at(-1)||null;
    }
    return suites.at(-1)||null;
  }
  async extractFromWorktree(actor,worktreePaths){
    assert(!actor.human&&actor.path,'worktreePaths extraction requires an agent worktree',400);
    const root=await realpath(actor.path);
    const files=[];
    for(const raw of worktreePaths){
      const rel=validateOverlayRelativePath(raw);
      const full=path.resolve(root,rel);
      assert(inside(root,full),'Adversarial test path escapes agent worktree');
      const st=await lstat(full);
      assert(st.isFile()&&!st.isSymbolicLink(),'Adversarial test must be a regular file (not a symlink)');
      assert(inside(root,await realpath(full)),'Adversarial test resolves outside agent worktree');
      const bytes=await readFile(full);
      files.push({path:rel,bytes});
    }
    return files;
  }
  async submit(actor,input){
    return this.plane.work.serial(async()=>{
      const old=this.plane.work.available(actor,input.planId);
      assert(old.status==='active'||actor.human,'Start the plan before submitting adversarial QA tests',409);
      this.plane.work.revision(old,input.expectedRevision);
      const plan=structuredClone(old);
      const item=plan.items.find(t=>t.id===input.itemId);
      assert(item,'Task not found in this plan',404);
      assert(canReviewTask(plan,actor,item),'Only an independent QA reviewer or project owner can submit adversarial tests; task owners and contributors cannot author their own adversarial suite',403);
      const title=string(input.title,'adversarial suite title',160);
      const rationale=input.rationale?string(input.rationale,'adversarial rationale',4000):'';
      const blindBuilder=input.blindBuilder??true;
      assert(typeof blindBuilder==='boolean','blindBuilder must be a boolean');
      assert((Array.isArray(input.files)&&input.files.length>0)!==(Array.isArray(input.worktreePaths)&&input.worktreePaths.length>0),'Provide either inline files or worktreePaths (not both)');

      let rawFiles;
      if(Array.isArray(input.files)){
        assert(input.files.length<=MAX_ADVERSARIAL_FILES,`Submit at most ${MAX_ADVERSARIAL_FILES} adversarial test files`);
        rawFiles=input.files.map(f=>({
          path:validateOverlayRelativePath(f.path),
          bytes:Buffer.from(String(f.content??''),'utf8')
        }));
      }else{
        assert(input.worktreePaths.length<=MAX_ADVERSARIAL_FILES,`Submit at most ${MAX_ADVERSARIAL_FILES} adversarial test files`);
        rawFiles=await this.extractFromWorktree(actor,input.worktreePaths);
      }
      const seen=new Set();
      let totalBytes=0;
      const entries=[];
      for(const f of rawFiles){
        assert(!seen.has(f.path),'Duplicate adversarial file path: '+f.path);
        seen.add(f.path);
        assert(f.bytes.length>0,'Adversarial test files must be nonempty: '+f.path);
        totalBytes+=f.bytes.length;
        assert(totalBytes<=MAX_ADVERSARIAL_TOTAL_BYTES,'Adversarial test suite exceeds 2 MiB total limit',413);
        entries.push({path:f.path,bytes:f.bytes,sha256:sha256(f.bytes),size:f.bytes.length});
      }
      entries.sort((a,b)=>a.path.localeCompare(b.path));
      const bundleSha256=sha256(JSON.stringify(entries.map(e=>[e.path,e.sha256])));
      const suiteId=randomUUID();
      const dir=this.suiteDir(plan.id,item.id,suiteId);
      await mkdir(dir,{recursive:true,mode:0o700});
      const fileManifest=[];
      for(let i=0;i<entries.length;i++){
        const blobName=`${String(i).padStart(2,'0')}.blob`;
        await atomicPrivateWrite(path.join(dir,blobName),entries[i].bytes);
        fileManifest.push({path:entries[i].path,sha256:entries[i].sha256,size:entries[i].size,blobName});
      }
      const suite={
        id:suiteId,
        planId:plan.id,
        itemId:item.id,
        title,
        rationale,
        blindBuilder,
        authorId:actor.id,
        authorName:actor.role||actor.title||'You',
        bundleSha256,
        totalBytes,
        files:fileManifest,
        at:now()
      };
      item.adversarialSuites=[...(item.adversarialSuites||[]),suite].slice(-MAX_SUITES_PER_ITEM);
      item.activeAdversarialSuiteId=suite.id;
      item.updatedAt=now();
      plan.revision++;
      this.plane.work.event(plan,actor,'Adversarial QA suite submitted',`${item.title} · ${title} (${fileManifest.length} file${fileManifest.length===1?'':'s'}, sha256 ${bundleSha256.slice(0,12)})`);
      await this.plane.work.store(plan,old);
      return {suite:this.sanitizeForActor(suite,actor,item),revision:plan.revision};
    });
  }
  async loadFiles(suite){
    const dir=this.suiteDir(suite.planId,suite.itemId,suite.id);
    const loaded=[];
    for(const f of suite.files){
      const bytes=await readFile(path.join(dir,f.blobName));
      assert(sha256(bytes)===f.sha256,'Adversarial QA test blob integrity mismatch for '+f.path,409);
      loaded.push({path:f.path,bytes,sha256:f.sha256});
    }
    const recomputed=sha256(JSON.stringify(loaded.map(f=>[f.path,f.sha256]).sort((a,b)=>a[0].localeCompare(b[0]))));
    assert(recomputed===suite.bundleSha256,'Adversarial QA bundle digest mismatch',409);
    return loaded;
  }
  isBuilderRestricted(actor,item,suite){
    if(actor.human||!suite.blindBuilder)return false;
    return actor.id===item.ownerId||Boolean(item.contributors?.includes(actor.id));
  }
  sanitizeForActor(suite,actor,item){
    const restricted=this.isBuilderRestricted(actor,item,suite);
    return {
      id:suite.id,
      planId:suite.planId,
      itemId:suite.itemId,
      title:suite.title,
      rationale:suite.rationale,
      blindBuilder:suite.blindBuilder,
      authorId:suite.authorId,
      authorName:suite.authorName,
      bundleSha256:suite.bundleSha256,
      totalBytes:suite.totalBytes,
      fileCount:suite.files.length,
      files:restricted?suite.files.map(f=>({sha256:f.sha256,size:f.size,hidden:true})):suite.files.map(({path:p,sha256:h,size})=>({path:p,sha256:h,size})),
      at:suite.at
    };
  }
  async list(actor,{planId,itemId,suiteId,includeContent=false}={}){
    const plan=this.plane.work.available(actor,planId);
    const item=plan.items.find(t=>t.id===itemId);
    assert(item,'Task not found in this plan',404);
    const suites=(item.adversarialSuites||[]).filter(s=>!suiteId||s.id===suiteId);
    const rows=[];
    for(const suite of suites){
      const view=this.sanitizeForActor(suite,actor,item);
      if(includeContent){
        assert(!this.isBuilderRestricted(actor,item,suite),'Raw adversarial QA test contents are hidden from the task owner and contributors',403);
        const loaded=await this.loadFiles(suite);
        view.fileContents=loaded.map(f=>({path:f.path,sha256:f.sha256,content:f.bytes.toString('utf8')}));
      }
      rows.push(view);
    }
    return {planId:plan.id,itemId:item.id,activeSuiteId:item.activeAdversarialSuiteId||null,suites:rows};
  }
  async call(actor,name,input={}){
    if(name==='work_adversarial_submit')return this.submit(actor,input);
    if(name==='work_adversarial_list')return this.list(actor,input);
    assert(false,'Unknown adversarial QA tool',404);
  }
}
