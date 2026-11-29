import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile,lstat,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {assert,inside,string} from './adapters.mjs';
import {ChangeReviews} from './change-reviews.mjs';

const MAX_CHECKPOINTS_PER_TASK=50;
const CHECKPOINT_STATUSES=['green','red','manual','pre_rollback'];
const now=()=>new Date().toISOString();
const safeRefPart=id=>String(id||'').replace(/[^a-zA-Z0-9_-]/g,'');

// Capture the exact working tree (tracked + untracked non-ignored files) into a
// real Git commit object without modifying the worktree's HEAD, branch, or index.
export async function snapshotTree(git,worktreePath,message='HeloScrum checkpoint'){
  const head=(await git.command(worktreePath,['rev-parse','--verify','HEAD'])).trim();
  const tmpDir=await mkdtemp(path.join(os.tmpdir(),'heloscrum-idx-'));
  const indexFile=path.join(tmpDir,'index');
  try{
    const env={GIT_INDEX_FILE:indexFile};
    await git.command(worktreePath,['read-tree',head],{env});
    await git.command(worktreePath,['add','-A'],{env});
    const tree=(await git.command(worktreePath,['write-tree'],{env})).trim();
    const commitSha=(await git.command(worktreePath,['commit-tree',tree,'-p',head,'-m',message],{
      env:{
        GIT_AUTHOR_NAME:'HeloScrum',
        GIT_AUTHOR_EMAIL:'heloscrum@local',
        GIT_COMMITTER_NAME:'HeloScrum',
        GIT_COMMITTER_EMAIL:'heloscrum@local'
      }
    })).trim();
    return {head,tree,commitSha};
  }finally{
    await rm(tmpDir,{recursive:true,force:true}).catch(()=>{});
  }
}

export function validateOverlayRelativePath(rel){
  const clean=string(rel,'overlay file path',500).replaceAll('\\','/');
  assert(!path.isAbsolute(clean)&&!clean.startsWith('/'),'Overlay path must be relative');
  const parts=clean.split('/').filter(Boolean);
  assert(parts.length>0&&!parts.some(p=>['.','..','.git','.heloscrum'].includes(p)),'Overlay path cannot traverse or touch .git/.heloscrum');
  return parts.join('/');
}

// Check out an exact snapshot commit into an isolated temporary detached worktree,
// optionally overlay immutable files (e.g. adversarial QA tests), run fn(workDir),
// and always clean up the temporary worktree afterwards.
export async function withIsolatedWorktree(git,repo,commitSha,overlayFiles,fn){
  assert(/^[a-f0-9]{7,64}$/i.test(commitSha),'Invalid snapshot commit SHA');
  const tmpDir=await mkdtemp(path.join(os.tmpdir(),'heloscrum-isolated-'));
  const workDir=path.join(tmpDir,'tree');
  let added=false;
  try{
    await git.command(repo,['worktree','add','--detach',workDir,commitSha],{timeout:30000});
    added=true;
    const canonicalRoot=await realpath(workDir);
    for(const file of overlayFiles||[]){
      const rel=validateOverlayRelativePath(file.path);
      const dest=path.resolve(canonicalRoot,rel);
      assert(inside(canonicalRoot,dest),'Overlay target escapes isolated worktree');
      const dir=path.dirname(dest);
      await mkdir(dir,{recursive:true});
      assert(inside(canonicalRoot,await realpath(dir)),'Overlay directory escapes isolated worktree');
      try{
        const st=await lstat(dest);
        if(st.isSymbolicLink())await rm(dest,{force:true});
      }catch{}
      const bytes=Buffer.isBuffer(file.bytes)?file.bytes:Buffer.from(String(file.content??''),'utf8');
      await writeFile(dest,bytes);
    }
    return await fn(canonicalRoot);
  }finally{
    if(added){
      await git.command(repo,['worktree','remove','--force',workDir],{timeout:20000}).catch(()=>{});
    }
    await rm(tmpDir,{recursive:true,force:true}).catch(()=>{});
    if(added){
      await git.command(repo,['worktree','prune'],{timeout:15000}).catch(()=>{});
    }
  }
}

export class GitCheckpoints {
  constructor(plane,{reviews}={}){
    this.plane=plane;
    this.reviews=reviews||new ChangeReviews(plane);
    plane.data.checkpoints||=[];
    this.queue=Promise.resolve();
  }
  serial(fn){const pending=this.queue.catch(()=>{}).then(fn);this.queue=pending;return pending;}
  list(taskId,project){
    return (this.plane.data.checkpoints||[])
      .filter(c=>(!project||c.project===project)&&(!taskId||c.taskId===taskId))
      .sort((a,b)=>b.seq-a.seq||b.at.localeCompare(a.at));
  }
  latestGreen(taskId,project){
    return this.list(taskId,project).find(c=>c.status==='green')||null;
  }
  async create(task,{status='manual',summary='',planId=null,itemId=null,verificationRunId=null,logSha256=null,actorId='system',actorName='HeloScrum'}={}){
    assert(task&&task.path&&task.worktreeId,'Task has no Git worktree for checkpointing',409);
    assert(CHECKPOINT_STATUSES.includes(status),'Unsupported checkpoint status');
    const cleanSummary=summary?string(summary,'checkpoint summary',2000):`${status} checkpoint`;
    return this.serial(async()=>{
      const git=this.plane.git;
      const fp=await this.reviews.fingerprint(task.project,task.worktreeId);
      const existing=this.list(task.id,task.project);
      // Avoid creating duplicate consecutive identical checkpoints of the same status unless verificationRunId differs.
      const latest=existing[0];
      if(latest&&latest.status===status&&latest.worktreeFingerprint===fp.fingerprint&&latest.head===fp.head&&(!verificationRunId||latest.verificationRunId===verificationRunId)){
        return {...latest,reused:true};
      }
      const seq=(latest?.seq||0)+1;
      const ref=`refs/heloscrum/checkpoints/${safeRefPart(task.id)}/${seq}`;
      const message=`HeloScrum ${status} checkpoint #${seq}\n\n${cleanSummary}\nWorktree-Fingerprint: ${fp.fingerprint}${verificationRunId?'\nVerification-Run: '+verificationRunId:''}${logSha256?'\nLog-SHA256: '+logSha256:''}`;
      const snap=await snapshotTree(git,task.path,message);
      await git.command(task.project,['update-ref',ref,snap.commitSha]);
      const record={
        id:randomUUID(),
        seq,
        taskId:task.id,
        project:task.project,
        worktreeId:task.worktreeId,
        branch:task.branch||null,
        planId,
        itemId,
        status,
        summary:cleanSummary,
        ref,
        commitSha:snap.commitSha,
        tree:snap.tree,
        head:snap.head,
        worktreeFingerprint:fp.fingerprint,
        filesChanged:fp.files.length,
        verificationRunId,
        logSha256,
        actorId,
        actorName,
        at:now()
      };
      this.plane.data.checkpoints.push(record);
      // Bound saved checkpoints per task and prune oldest ref cleanly.
      const forTask=this.list(task.id,task.project);
      if(forTask.length>MAX_CHECKPOINTS_PER_TASK){
        const drop=forTask.slice(MAX_CHECKPOINTS_PER_TASK);
        const dropIds=new Set(drop.map(c=>c.id));
        this.plane.data.checkpoints=this.plane.data.checkpoints.filter(c=>!dropIds.has(c.id));
        for(const old of drop){
          await git.command(task.project,['update-ref','-d',old.ref]).catch(()=>{});
        }
      }
      task.latestCheckpoint={id:record.id,seq:record.seq,status:record.status,ref:record.ref,commitSha:record.commitSha,worktreeFingerprint:record.worktreeFingerprint,at:record.at};
      if(status==='green')task.lastGreenCheckpoint=task.latestCheckpoint;
      await this.plane.save();
      return record;
    });
  }
  async restore(actor,{taskId,checkpointId,expectedFingerprint,force=false}={}){
    assert(actor?.human,'Only the project owner can roll back an agent worktree to a checkpoint',403);
    const task=this.plane.task(taskId,actor.project);
    const target=(this.plane.data.checkpoints||[]).find(c=>c.id===checkpointId&&c.taskId===task.id&&c.project===task.project);
    assert(target,'Checkpoint not found for this agent',404);
    if(!force&&this.plane.herdr){
      const live=(await this.plane.herdr.list().catch(()=>[])).find(a=>a.pane_id===task.pane);
      assert(!live||['idle','done','offline'].includes(live.agent_status),'Interrupt or wait for the agent to become idle before rolling back its worktree (or pass force=true)',409);
    }
    assert(typeof expectedFingerprint==='string'&&/^[a-f0-9]{64}$/.test(expectedFingerprint),'Inspect the current worktree fingerprint before rolling back');
    const current=await this.reviews.fingerprint(task.project,task.worktreeId);
    assert(current.fingerprint===expectedFingerprint,'Worktree changed since preview. Refresh before rolling back.',409);
    // Save a reversible pre-rollback checkpoint before mutating working-tree files.
    const safety=await this.create(task,{status:'pre_rollback',summary:`Pre-rollback safety snapshot before restoring checkpoint #${target.seq}`,actorId:actor.id,actorName:actor.role||'You'});
    return this.serial(async()=>{
      const git=this.plane.git;
      // Verify checkpoint commit still exists in the object database.
      await git.command(task.path,['cat-file','-e',target.commitSha+'^{commit}']);
      // Restore working tree files to the exact snapshot tree while keeping branch HEAD unchanged.
      await git.command(task.path,['read-tree','--reset','-u',target.commitSha]);
      await git.command(task.path,['clean','-fd']);
      await git.command(task.path,['reset','--mixed','HEAD']);
      const after=await this.reviews.fingerprint(task.project,task.worktreeId);
      await this.plane.record('Worktree rolled back',`${task.role||task.title} → checkpoint #${target.seq} (${target.status})`,task.project);
      return {restored:target,safetyCheckpoint:safety,afterFingerprint:after.fingerprint,afterHead:after.head};
    });
  }
}

export const checkpointHash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
