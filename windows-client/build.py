"""Build and validate Velvet Open PTP Windows client; no live PTP or clock writes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
REL = Path('Source/Applications/ptpd/src')
VERSION = '0.1.12-preview'
ENGINE_FILES = ('arith.c', 'bmc.c', 'dep/freegetopt/getopt.c', 'dep/msg.c',
                'dep/net.c', 'dep/net_win32.c', 'dep/servo.c', 'dep/startup.c',
                'dep/sys.c', 'dep/sys_win32.c', 'dep/timer.c', 'display.c',
                'dep/timestamp_caps_win32.c')
LICENSE_FILES = {'LICENSE': 'PTPSync-LICENSE.txt', 'NOTICE.txt': 'PTPSync-NOTICE.txt',
                 'Source/Applications/ptpd/COPYRIGHT': 'PTPd-COPYRIGHT.txt',
                 'Source/Applications/ptpd/src/dep/freegetopt/LICENSE': 'freegetopt-LICENSE.txt'}

def sha256(data):
    return hashlib.sha256(data).hexdigest()

def git_blob(data):
    return hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()

def command(args, cwd=None):
    subprocess.run([str(x) for x in args], cwd=cwd, check=True)

def require(condition, message):
    if not condition: raise RuntimeError(message)

def prepare(work, source):
    manifest = json.loads((HERE/'upstream.json').read_text(encoding='utf-8'))
    patch = HERE/'client.patch'
    require(sha256(patch.read_bytes()) == manifest['patch_sha256'], 'Patch digest mismatch')
    if source is None:
        source = work/'upstream'
        source.mkdir()
        command(['git','init','-q',source])
        command(['git','-C',source,'-c','core.autocrlf=false','fetch','--depth=1',manifest['repository'],manifest['commit']])
        command(['git','-C',source,'-c','core.autocrlf=false','checkout','--detach','FETCH_HEAD'])
        current = subprocess.check_output(['git','-C',str(source),'rev-parse','HEAD'],text=True).strip()
        require(current == manifest['commit'], 'Unexpected upstream commit')
    target = work/'source'
    target.mkdir()
    for entry in manifest['files']:
        relative = Path(entry['path'])
        require(not relative.is_absolute() and '..' not in relative.parts, 'Unsafe manifest path')
        data = (source/relative).read_bytes()
        require(len(data) == entry['size'] and git_blob(data) == entry['git_blob_sha1'],
                f'Unexpected upstream bytes: {relative}. Use the pinned commit with core.autocrlf=false.')
        dest = target/relative
        dest.parent.mkdir(parents=True,exist_ok=True)
        dest.write_bytes(data)
    print(f'Verified {len(manifest["files"])} upstream blobs at {manifest["commit"]}',flush=True)
    command(['git','apply','--no-index','--check','--whitespace=nowarn',patch],cwd=target)
    command(['git','apply','--no-index','--whitespace=nowarn',patch],cwd=target)
    return target, manifest

def find_msvc(arch):
    vswhere = Path(os.environ.get('ProgramFiles(x86)',r'C:\Program Files (x86)'))/'Microsoft Visual Studio/Installer/vswhere.exe'
    install = subprocess.check_output([str(vswhere),'-latest','-products','*','-requires',
        'Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath'],text=True).strip()
    require(bool(install),'Install Visual Studio 2022 Build Tools with Desktop development with C++ and Windows SDK 10.0.19041 or newer.')
    return Path(install)/'VC/Auxiliary/Build'/('vcvars64.bat' if arch=='x64' else 'vcvars32.bat')

def compile_exe(work, arch, source, vcvars, name, files, defs=()):
    out = work/arch/name
    out.mkdir(parents=True)
    exe = out/(name+'.exe')
    def quote(path): return '"'+str(path)+'"'
    args = ['/nologo','/TC','/O2','/DNDEBUG','/D__WIN32__','/D_CRT_SECURE_NO_WARNINGS','/W3',
            '/I'+quote(source),'/Fe'+quote(exe),*defs,*[quote(x) for x in files],
            '/link','/DEBUG:NONE','/INCREMENTAL:NO','iphlpapi.lib','ws2_32.lib','advapi32.lib']
    batch = out/'compile.cmd'
    batch.write_text('@echo off\ncall '+quote(vcvars)+'\nif errorlevel 1 exit /b 1\ncl.exe '+' '.join(args)+'\nexit /b %errorlevel%\n',encoding='utf-8')
    with (out/'compile.log').open('wb') as log:
        result = subprocess.run([os.environ['COMSPEC'],'/d','/c',str(batch)],cwd=out,stdout=log,stderr=subprocess.STDOUT)
    if result.returncode:
        print((out/'compile.log').read_text(encoding='utf-8',errors='replace')[-10000:])
        raise RuntimeError(f'{name} compilation failed ({arch})')
    require(exe.is_file(),f'Missing executable: {name}')
    return exe

def run_test(exe):
    result = subprocess.run([str(exe)],cwd=exe.parent,capture_output=True,text=True,timeout=60,errors='replace')
    report = result.stdout+result.stderr
    (exe.parent/'regression.log').write_text(report,encoding='utf-8',newline='\n')
    print(report, end='', flush=True)
    require(result.returncode == 0,f'{exe.stem} regression failed')
    return report

def build_arch(work, target, manifest, arch):
    source = target/REL
    vcvars = find_msvc(arch)
    full = [source/x for x in ENGINE_FILES]
    tests = [
        ('delay',[source/'arith.c',source/'dep/servo.c'],'ptpd_regression.c',()),
        ('clock',[],'ptpd_win32_clock_regression.c',('/DPTPD_V06_TIME_TESTS',)),
        ('network',[source/x for x in ('dep/net_win32.c','dep/net.c','dep/timer.c','dep/timestamp_caps_win32.c')],'ptpd_win32_network_regression.c',()),
        ('pair-cache',[],'ptpd_rx_pair_regression.c',()),
        ('pair-handlers',full,'ptpd_pairing_handler_regression.c',()),
        ('recovery-state',full,'ptpd_recovery_state_regression.c',()),
    ]
    reports = {}
    for name, files, harness, defs in tests:
        print(f'[{arch}] {name}',flush=True)
        reports[name] = run_test(compile_exe(work,arch,source,vcvars,name,[HERE/'tests'/harness,*files],defs))
    exe = compile_exe(work,arch,source,vcvars,'ptpd',full+[source/'protocol.c',source/'ptpd.c'])
    data = exe.read_bytes()
    digest = sha256(data)
    package = work/f'Velvet_Open_PTP_Windows_{VERSION}_{arch}.zip'
    with zipfile.ZipFile(package,'x',compression=zipfile.ZIP_DEFLATED) as z:
        z.write(exe,'ptpd.exe')
        z.write(HERE/'Start-VelvetPTP.ps1','Start-VelvetPTP.ps1')
        z.write(HERE/'README.md','README.md')
        z.write(HERE/'client.patch','source/client.patch')
        z.write(HERE/'upstream.json','source/upstream.json')
        z.write(HERE.parent/'LICENSE','licenses/Velvet-LICENSE.txt')
        # Explicit source allowlist: never include local data, tokens, logs or node_modules.
        web = HERE/'web'
        for name in ('package.json','README.md','server.mjs','admin-auth.mjs','manager.mjs','telemetry.mjs','history.mjs','clock-policy.mjs','ntp-probe.mjs',
                     'Inspect-Windows.ps1','Manage-WindowsTime.ps1','Run-Engine.ps1','EngineSupervisor.cs',
                     'public/index.html','public/style.css','public/app.js','public/history-view.mjs','public/overview.mjs',
                     'test/admin-auth.test.mjs','test/management.test.mjs','test/clock-policy.test.mjs','test/windows-time-config.ps1','test/windows-time-peers.ps1','test/windows-time-peers.test.mjs','test/history.test.mjs','test/history-view.test.mjs','test/overview.test.mjs','test/native-supervisor.test.mjs','test/native-supervisor.ps1'):
            z.write(web/name,'web/'+name)
        for path, dest in LICENSE_FILES.items(): z.write(target/path,'licenses/'+dest)
        z.writestr('SHA256.txt',digest+'  ptpd.exe\n')
        z.writestr('build-info.json',json.dumps({'version':VERSION,'architecture':arch,
            'upstream_commit':manifest['commit'],'patch_sha256':manifest['patch_sha256'],
            'executable_sha256':digest,'tests':list(reports)},indent=2)+'\n')
        for name, report in reports.items(): z.writestr('tests/'+name+'.log',report)
    with zipfile.ZipFile(package) as z:
        require(z.testzip() is None and sha256(z.read('ptpd.exe')) == digest,'Package verification failed')
    print(f'[{arch}] ALL SIX REGRESSION SUITES PASSED; PACKAGE: {package}\nSHA256 {digest}',flush=True)

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source',type=Path,help='Optional pristine local copy of pinned upstream (offline build).')
    parser.add_argument('--arch',choices=('x64','Win32','both'),default='both')
    parser.add_argument('--out',type=Path,default=HERE/'build',help='Parent for a new build directory.')
    args = parser.parse_args()
    require(os.name == 'nt','Build requires Windows/MSVC')
    # Native-console regression uses a deliberately harmless probe, never ptpd.
    command(['node','--test'], cwd=HERE/'web')
    args.out.mkdir(parents=True,exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix='velvet-ptp-',dir=args.out.resolve()))
    target, manifest = prepare(work,args.source.resolve() if args.source else None)
    for arch in ('x64','Win32') if args.arch=='both' else (args.arch,):
        build_arch(work,target,manifest,arch)
    print('Build finished. The PTP client was compiled, NOT launched.',flush=True)
