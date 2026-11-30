import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {DEFAULT_DICTIONARY_DOCUMENTS} from '../lib/dictionary-defaults.js';
const cli=fileURLToPath(new URL('./translation-dictionary.mjs',import.meta.url));
const run=(args,env={})=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',windowsHide:true,env:{...process.env,...env}});
const fixture=run=>{const dir=mkdtempSync(resolve(tmpdir(),'dictionary-cli-'));try{return run((name,data)=>{const file=resolve(dir,name);writeFileSync(file,JSON.stringify(data));return file;});}finally{assert.equal(dirname(dir),resolve(tmpdir()));assert(basename(dir).startsWith('dictionary-cli-'));rmSync(dir,{recursive:true,force:true});}};
test('validates a full seed offline without credentials or cloud access',()=>fixture(put=>{
  const result=run(['--mode=validate','--file='+put('valid.json',DEFAULT_DICTIONARY_DOCUMENTS)]);
  assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),{valid:true,revision:1,entries:28});
}));
test('rejects absent metadata and conflicting rows before any network work',()=>fixture(put=>{
  const result=run(['--mode=validate','--file='+put('broken.json',DEFAULT_DICTIONARY_DOCUMENTS.slice(1))]);
  assert.notEqual(result.status,0);assert.match(result.stderr,/Dictionary configuration is invalid/);
}));
test('refuses unknown flags and offline mutation flags',()=>fixture(put=>{
  for(const args of [['--mode=unknown'],['--mode=validate','--file='+put('valid.json',DEFAULT_DICTIONARY_DOCUMENTS),'--execute'],['--mode=list','--secret=invalid']]) {
    assert.notEqual(run(args).status,0);
  }
}));
test('checks explicit credential project and emulator isolation before creating a client',()=>fixture(put=>{
  const wrong=put('adc.json',{type:'authorized_user',quota_project_id:'other-project'});
  let result=run(['--mode=init','--project=line-auto-translate-bot-dev','--credentials='+wrong]);
  assert.notEqual(result.status,0);assert.match(result.stderr,/Credential project mismatch/);
  result=run(['--mode=init','--project=line-auto-translate-bot-dev','--credentials='+wrong],{FIRESTORE_EMULATOR_HOST:'localhost:9'});
  assert.notEqual(result.status,0);assert.match(result.stderr,/refuses emulator/);
}));
test('requires a revision for edits and an extra explicit production mutation guard',()=>fixture(put=>{
  for(const mode of ['put','disable']) {
    const adc=put(mode+'-dev.json',{type:'authorized_user',quota_project_id:'line-auto-translate-bot-dev'});
    const result=run(['--mode='+mode,'--project=line-auto-translate-bot-dev','--credentials='+adc]);
    assert.notEqual(result.status,0);assert.match(result.stderr,/expected-revision/);
  }
  const adc=put('prd.json',{type:'authorized_user',quota_project_id:'line-auto-translate-bot'});
  const result=run(['--mode=init','--project=line-auto-translate-bot','--credentials='+adc,'--execute']);
  assert.notEqual(result.status,0);assert.match(result.stderr,/allow-production/);
}));
test('malformed credentials cannot leak their original content',()=>fixture(put=>{
  const file=put('invalid.json',{});writeFileSync(file,'PRIVATE-CREDENTIAL-SENTINEL');
  const result=run(['--mode=list','--project=line-auto-translate-bot-dev','--credentials='+file]);
  assert.notEqual(result.status,0);assert.match(result.stderr,/Credential file unavailable/);assert(!result.stderr.includes('PRIVATE-CREDENTIAL-SENTINEL'));
}));
