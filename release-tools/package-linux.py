#!/usr/bin/env python3
"""Build a staging-only Debian package without executing Linux setup scripts.

No maintainer scripts: dpkg/apt never activates a clock or configures a service.
Run the component's authentic setup script explicitly after package installation.
"""
import argparse
import gzip
import hashlib
import io
import json
import pathlib
import re
import subprocess
import tarfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
COMPONENTS = {'grandmaster': 'velvet-open-ptp-grandmaster', 'linux-client': 'velvet-open-ptp-linux-client'}
ALLOWED = {'.mjs', '.js', '.sh', '.json', '.html', '.css', '.env', '.conf', '.service', '.socket', '.timer', '.md'}

def archive(entries):
    raw=io.BytesIO()
    with tarfile.open(fileobj=raw,mode='w',format=tarfile.GNU_FORMAT) as tar:
        dirs=set()
        for name,_,_ in entries:
            path=pathlib.PurePosixPath(name)
            dirs.update(str(p) for p in path.parents if str(p)!='.')
        for name in sorted(dirs,key=lambda x:(x.count('/'),x)):
            entry=tarfile.TarInfo('./'+name);entry.type=tarfile.DIRTYPE;entry.mode=0o755;entry.uid=entry.gid=0;entry.uname=entry.gname='root';entry.mtime=0;tar.addfile(entry)
        for name,data,mode in sorted(entries):
            entry=tarfile.TarInfo('./'+name);entry.size=len(data);entry.mode=mode;entry.uid=entry.gid=0;entry.uname=entry.gname='root';entry.mtime=0;tar.addfile(entry,io.BytesIO(data))
    return gzip.compress(raw.getvalue(),mtime=0)

def ar_member(name,data):
    name=name+'/'
    header=f'{name:<16}{0:<12}{0:<6}{0:<6}{"100644":<8}{len(data):<10}`\n'.encode('ascii')
    assert len(header)==60
    return header+data+(b'\n' if len(data)%2 else b'')

def build(source,component,commit,output):
    if not re.fullmatch('[a-f0-9]{40}',commit):raise ValueError('Use the exact 40-character source commit')
    package=COMPONENTS[component];base=source/component
    version=json.loads((base/'package.json').read_text(encoding='utf-8'))['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+',version):raise ValueError('Unexpected component version')
    if (source/'.git').exists():
        head=subprocess.check_output(['git','-C',str(source),'rev-parse','HEAD'],text=True).strip()
        if head!=commit:raise ValueError('Source checkout differs from requested commit')
        # Refuse local mutations or untracked component files in release builds.
        status=subprocess.check_output(['git','-C',str(source),'status','--porcelain','--untracked-files=all','--',component,'LICENSE','THIRD_PARTY.md'],text=True)
        if status.strip():raise ValueError('Component or license working tree is not clean')
        names=subprocess.check_output(['git','-C',str(source),'ls-files','-z','--',component],text=True).split('\0')
        paths=[source/p for p in names if p]
    else:
        paths=[p for p in base.rglob('*') if p.is_file()]
    entries=[];payload='usr/share/velvet-open-ptp/'+component
    for path in paths:
        if path.is_symlink() or (path.suffix not in ALLOWED and not (component=='linux-client' and path.suffix=='.py')):raise ValueError('Unexpected component file: '+str(path))
        rel=path.relative_to(base).as_posix();data=path.read_bytes()
        entries.append((payload+'/'+rel,data,0o755 if path.suffix=='.sh' else 0o644))
    for file in ('LICENSE','THIRD_PARTY.md'):
        entries.append((f'usr/share/doc/{package}/{file}',(source/file).read_bytes(),0o644))
    provenance=json.dumps({'component':component,'version':version,'commit':commit,'mode':'staging-only','source':'https://github.com/Velvet-Circuits/Velvet_Open_PTP'},indent=2).encode()+b'\n'
    entries.append((f'usr/share/doc/{package}/SOURCE.json',provenance,0o644))
    if component=='grandmaster':
        commands={'velvet-ptp-grandmaster-install':'deploy/install.sh','velvet-ptp-grandmaster-provision':'deploy/provision-grandmaster.sh'}
        detail='Run sudo velvet-ptp-grandmaster-install on an existing clock; fresh-host provisioning is explicit and requires confirmation.'
    else:
        commands={'velvet-ptp-linux-client-install':'install.sh','velvet-ptp-linux-client-run':'run.sh'}
        detail='Run velvet-ptp-linux-client-install as your normal user for guarded dependency setup, then velvet-ptp-linux-client-run.'
    for name,script in commands.items():
        body=f'#!/bin/sh\nset -eu\ncd /{payload}\nexec /bin/bash ./{script} "$@"\n'.encode()
        entries.append(('usr/bin/'+name,body,0o755))
    install_note=f'{package} {version} preview\n\nPayload: /{payload}\nNo clock services, configuration or systemd units are installed or started by dpkg.\n{detail}\nSee the component README for prerequisites and privilege/clock safety.\nUninstalling this staging package does not undo a separately executed explicit setup.\n'.encode()
    entries.append((f'usr/share/doc/{package}/INSTALL.txt',install_note,0o644))
    installed_size=(sum(len(data) for _,data,_ in entries)+1023)//1024
    control=(f'Package: {package}\nVersion: {version}~preview1\nSection: net\nPriority: optional\nArchitecture: all\nMaintainer: Velvet Circuits\nInstalled-Size: {installed_size}\nDepends: bash, coreutils\nHomepage: https://github.com/Velvet-Circuits/Velvet_Open_PTP\nDescription: Velvet Open PTP {component} development preview\n Stages the MIT management application and explicit setup helpers.\n Does not install time-discipline dependencies or start services automatically.\n').encode()
    contents=b'!<arch>\n'+ar_member('debian-binary',b'2.0\n')+ar_member('control.tar.gz',archive([('control',control,0o644)]))+ar_member('data.tar.gz',archive(entries))
    output.mkdir(parents=True,exist_ok=True)
    file=output/f'{package}_{version}~preview1_all.deb'
    with file.open('xb') as f:f.write(contents)
    print(file)
    print(hashlib.sha256(contents).hexdigest())
    return file

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--component',choices=COMPONENTS,required=True)
    parser.add_argument('--commit',required=True)
    parser.add_argument('--source',type=pathlib.Path,default=ROOT)
    parser.add_argument('--out',type=pathlib.Path,default=ROOT/'dist')
    a=parser.parse_args();build(a.source.resolve(),a.component,a.commit,a.out.resolve())
