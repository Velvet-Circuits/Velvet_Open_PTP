import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {inspectAdopted,buildMigrationProfile,switchDashboardEnv} from '../migration-model.mjs';
import {parseManaged} from '../managed-model.mjs';
import {managedMasterProblem} from '../managed-engine.mjs';

const [action,dir,...rest]=process.argv.slice(2);
if(action==='inspect'){
  const p=inspectAdopted(await readFile(dir,'utf8'));console.log(`${p.domain} ${p.iface}`);
}else if(action==='prepare'){
  const config=buildMigrationProfile(await readFile(join(dir,'adopted.conf'),'utf8'),await readFile(join(dir,'live-pmc.txt'),'utf8'));
  const env=switchDashboardEnv(await readFile(join(dir,'dashboard.env'),'utf8'));
  await writeFile(join(dir,'managed.conf'),config,{mode:0o600,flag:'wx'});
  await writeFile(join(dir,'managed-dashboard.env'),env,{mode:0o600,flag:'wx'});
  const v=parseManaged(config);console.log(JSON.stringify({profile:v,clockClass:248,clockAccuracy:'0xFE',timeSource:'NTP (0x50)',utcOffsetValid:true,timeTraceable:false,frequencyTraceable:false},null,2));
}else if(action==='verify-adopted'){
  const profile=buildMigrationProfile(await readFile(join(dir,'adopted.conf'),'utf8'),await readFile(rest[0],'utf8'));
  const expected=parseManaged(await readFile(join(dir,'managed.conf'),'utf8'));
  if(JSON.stringify(parseManaged(profile))!==JSON.stringify(expected))throw Error('Live configuration changed since preparation.');
}else if(action==='verify-managed'){
  const expected=parseManaged(await readFile(join(dir,'managed.conf'),'utf8'));
  const problem=managedMasterProblem(await readFile(rest[0],'utf8'),expected);
  if(problem)throw Error(`Managed clock does not match migration profile: ${problem}`);
}else throw Error('Unsupported migration plan action.');
