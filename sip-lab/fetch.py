"""Download verified Alpine boot files and a local repository for the disposable VM."""
from pathlib import Path
import concurrent.futures, tarfile, subprocess, re, hashlib, os
os.umask(0o077)
D = Path(__file__).resolve().parent / '.runtime/cache'
repo = D / 'repo/aarch64'
repo.mkdir(parents=True,exist_ok=True)
URL='https://dl-cdn.alpinelinux.org/alpine/v3.25/'
def fetch(url, dest, sha=None):
    if not dest.exists() or (sha and hashlib.sha256(dest.read_bytes()).hexdigest()!=sha):
        tmp=dest.with_suffix(dest.suffix+'.part')
        subprocess.run(['curl','-fsSL','--retry','3','--max-time','210','--proto','=https',URL+url,'-o',tmp],check=True)
        if sha and hashlib.sha256(tmp.read_bytes()).hexdigest()!=sha:
            raise RuntimeError('SHA-256 mismatch: '+dest.name)
        tmp.replace(dest)
def getapk(p):
    name=p['P']+'-'+p['V']+'.apk'
    if not re.fullmatch('[a-zA-Z0-9._+~-]+',name): raise ValueError(name)
    fetch('main/aarch64/'+name,repo/name)
    if (repo/name).stat().st_size!=int(p['S']): raise RuntimeError('Bad package size: '+name)
fetch('main/aarch64/APKINDEX.tar.gz',repo/'APKINDEX.tar.gz')
index=tarfile.open(repo/'APKINDEX.tar.gz').extractfile('APKINDEX').read().decode()
packages={}
providers={}
for record in index.split('\n\n'):
    p=dict(line.split(':',1) for line in record.splitlines() if ':' in line)
    if 'P' not in p:continue
    packages[p['P']]=p
    for name in p.get('p','').split():
        providers.setdefault(name.split('=')[0],p['P'])
selected={}
def add(n):
    n=re.split(r'[=<>~]',n,1)[0]
    if n=='/bin/sh' or n.startswith('!'): return
    if n not in packages: n=providers.get(n,n)
    if n in selected: return
    if n not in packages: print('Check dependency:',n);return
    p=selected[n]=packages[n]
    for dep in p.get('D','').split():add(dep)
for pkg in ['asterisk','asterisk-opus','asterisk-srtp','asterisk-sample-config']:add(pkg)
print('Alpine packages:',len(selected),'Asterisk',selected['asterisk']['V'],flush=True)
with concurrent.futures.ThreadPoolExecutor(7) as ex: list(ex.map(getapk,selected.values()))
fetch('releases/aarch64/alpine-minirootfs-3.25.1-aarch64.tar.gz',D/'root.tar.gz','ec3045bc27d4fdb0a6f4405f7f8a71058477832225c03f853f062e949d442964')
fetch('releases/aarch64/alpine-virt-3.25.1-aarch64.iso',D/'virt.iso','cf1d3e11b10a910f56c09f5c72209f895ad568cc1bf05518958c3d1675bd4ebd')
print('Verified boot files. Alpine apk verifies the repository and packages inside the VM.')
