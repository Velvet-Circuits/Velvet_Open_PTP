// Called only by the explicit fresh-host provisioning script. Writes a staging
// directory, never mutates the live clock or system configuration itself.
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {defaultManaged,renderManaged} from '../managed-model.mjs';
import {makeNtpSources} from '../admin-model.mjs';

const [stage,iface,domain,utcOffset,ntp,transport,delay]=process.argv.slice(2);
if(!stage||!/^\d{1,3}$/.test(domain||'')||!/^\d{1,2}$/.test(utcOffset||''))throw Error('Invalid provisioning parameters.');
const profile=defaultManaged({interface:iface,domain:Number(domain),utcOffset:Number(utcOffset),transport,delayMechanism:delay});
await writeFile(join(stage,'velvet-grandmaster.conf'),renderManaged(profile),{flag:'wx',mode:0o644});
await writeFile(join(stage,'velvet-open-ptp.sources'),makeNtpSources([{host:ntp,prefer:true}]),{flag:'wx',mode:0o644});
