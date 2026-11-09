import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { GitWorkspaces } from '../src/task-center/git-workspace.ts';

test('retry preserves staged, unstaged, untracked and ignored files outside normal cleanup', async t => {
  const dir=mkdtempSync(join(tmpdir(),'workspace-recovery-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo'),data=join(dir,'data');
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8'});
  git('init','-q','-b','main',repo);
  writeFileSync(join(repo,'tracked'),'base\n');writeFileSync(join(repo,'.gitignore'),'ignored\n');
  git('-C',repo,'add','.');git('-C',repo,'-c','user.name=t','-c','user.email=t@t','commit','-qm','initial');
  const workspaces=new GitWorkspaces(data);
  const first=await workspaces.prepare('p',repo,'HEAD','item','first');
  writeFileSync(join(first.worktree,'tracked'),'staged\n');git('-C',first.worktree,'add','tracked');
  writeFileSync(join(first.worktree,'tracked'),'unstaged\n');writeFileSync(join(first.worktree,'untracked'),'untracked');writeFileSync(join(first.worktree,'ignored'),'ignored');
  const second=await workspaces.prepare('p',repo,'HEAD','item','second');
  assert.equal(second.baseCommit,first.baseCommit);assert.equal(second.recoveryPaths.length,1);
  const recovered=second.recoveryPaths[0];
  assert.equal(readFileSync(join(recovered,'tracked'),'utf8'),'unstaged\n');
  assert.equal(git('-C',recovered,'show',':tracked'),'staged\n');
  assert.equal(readFileSync(join(recovered,'untracked'),'utf8'),'untracked');assert.equal(readFileSync(join(recovered,'ignored'),'utf8'),'ignored');
  assert.equal(JSON.parse(readFileSync(join(dirname(recovered),'recovery.json'),'utf8')).baseCommit,first.baseCommit);
  assert.equal(readFileSync(join(second.worktree,'tracked'),'utf8'),'base\n');
  const recoveredAfterRestart=await workspaces.recoveryWorktrees('item');assert.deepEqual(recoveredAfterRestart,[recovered]);
  assert.ok(await workspaces.recoverySize()>0);
  await workspaces.removeWorkItemWorktrees('p','item');
  assert.equal(readFileSync(join(recovered,'tracked'),'utf8'),'unstaged\n');
  const afterRestart=await workspaces.prepare('p',repo,'HEAD','item','third');
  assert.deepEqual(afterRestart.recoveryPaths,[recovered]);
});

test('a detached recovery worktree created before a crash is reattached to later attempt evidence', async t => {
  const dir=mkdtempSync(join(tmpdir(),'workspace-crash-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo'),data=join(dir,'data'),git=(...args)=>execFileSync('git',args,{encoding:'utf8'});
  git('init','-q','-b','main',repo);writeFileSync(join(repo,'tracked'),'base');git('-C',repo,'add','.');
  git('-C',repo,'-c','user.name=t','-c','user.email=t@t','commit','-qm','initial');
  const workspaces=new GitWorkspaces(data);const first=await workspaces.prepare('p',repo,'HEAD','item','first');
  writeFileSync(join(first.worktree,'tracked'),'not committed');
  const recovery=join(data,'worktree-recovery','item','interrupted');mkdirSync(recovery,{recursive:true});
  const preserved=join(recovery,'worktree');writeFileSync(join(recovery,'recovery.json'),JSON.stringify({baseCommit:first.baseCommit,preservedWorktree:preserved}));
  git('-C',first.mirror,'worktree','move',first.worktree,preserved);git('-C',preserved,'switch','--detach');
  const resumed=await workspaces.prepare('p',repo,'HEAD','item','second');
  assert.deepEqual(resumed.recoveryPaths,[preserved]);assert.equal(readFileSync(join(preserved,'tracked'),'utf8'),'not committed');
});

test('modified files list staged, unstaged and deleted tracked files, but not untracked or ignored ones', async t => {
  const dir=mkdtempSync(join(tmpdir(),'workspace-modified-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo'),git=(...args)=>execFileSync('git',args,{encoding:'utf8'});
  git('init','-q','-b','main',repo);
  for (const name of ['staged.js','edited.js','gone.js','中文.md']) writeFileSync(join(repo,name),'base\n');
  writeFileSync(join(repo,'.gitignore'),'dist/\n');
  git('-C',repo,'add','.');git('-C',repo,'-c','user.name=t','-c','user.email=t@t','commit','-qm','initial');
  const workspaces=new GitWorkspaces(join(dir,'data'));
  const ws=await workspaces.prepare('p',repo,'HEAD','item','a1');
  assert.deepEqual(await workspaces.modifiedFiles(ws.worktree),[]);
  writeFileSync(join(ws.worktree,'staged.js'),'x\n');git('-C',ws.worktree,'add','staged.js');
  writeFileSync(join(ws.worktree,'edited.js'),'x\n');writeFileSync(join(ws.worktree,'中文.md'),'x\n');
  rmSync(join(ws.worktree,'gone.js'));
  writeFileSync(join(ws.worktree,'scratch.js'),'x\n');mkdirSync(join(ws.worktree,'dist'));writeFileSync(join(ws.worktree,'dist','out.js'),'x\n');
  assert.deepEqual((await workspaces.modifiedFiles(ws.worktree)).sort(),['edited.js','gone.js','staged.js','中文.md'].sort());
});
