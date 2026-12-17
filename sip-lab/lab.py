#!/usr/bin/env python3
"""Mac (Apple Silicon) local-only SIP lab. No system services, external caller or repeat dialing."""
import os,sys,subprocess,signal,shutil,time,fcntl
from pathlib import Path
import pbx
D=pbx.D
os.chdir(pbx.HERE)
os.umask(0o077)
D.mkdir(exist_ok=True,mode=0o700)
os.environ['PATH']='/opt/homebrew/bin:/usr/local/bin:'+os.environ.get('PATH','')
lock=(D/'lab.lock').open('w')
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
def running(name):
    file=D/(name+'.pid')
    if not file.exists():return None
    pid=int(file.read_text())
    cmd=subprocess.run(['ps','-p',str(pid),'-o','args='],capture_output=True,text=True).stdout.strip()
    if name=='vm' and 'qemu-system-aarch64' in cmd and str(D/'ramdisk') in cmd: return pid
    if name=='voice' and 'node' in cmd and str(pbx.HERE/'voice/server.ts') in cmd: return pid
    return None
def spawn(name,args):
    with (D/(name+'.log')).open('wb') as log:
        proc=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
    (D/(name+'.pid')).write_text(str(proc.pid))
def stop():
    for name in ('vm','voice'):
        pid=running(name)
        if pid:
            os.kill(pid,signal.SIGTERM)
            for _ in range(40):
                if not running(name):break
                time.sleep(.1)
            if running(name):raise SystemExit('Процесс не ответил на остановку: '+name)
    print('Стенд остановлен.')
def node(task):return subprocess.call(['node','control.ts',task])
def start():
    ip,net=pbx.address()
    if not all(shutil.which(x) for x in ('node','ffmpeg','qemu-system-aarch64')):
        raise SystemExit('Нужны Node 26, FFmpeg и QEMU.')
    if not running('vm'):
        subprocess.check_call([sys.executable,'fetch.py'])
        pbx.build(ip,net)
        spawn('vm',pbx.qemu(ip))
    elif ip not in (D/'Подключение.txt').read_text():
        raise SystemExit('Адрес Wi-Fi поменялся. Выполните stop, затем start и обновите домен в Linphone.')
    if not running('voice'):
        if not Path('voice/node_modules/ws').exists():
            subprocess.check_call(['npm','ci','--ignore-scripts','--no-fund','--no-audit'],cwd='voice')
        spawn('voice',['node',str(pbx.HERE/'voice/server.ts')])
    for step in range(100):
        if not all(running(name) for name in ('vm','voice')):break
        if 'Asterisk Ready.' in (D/'vm.log').read_text(errors='replace') and '"ready"' in (D/'voice.log').read_text(errors='replace'):
            print('Домен:',ip,'транспорт TCP. Данные в',D/'Подключение.txt',flush=True)
            return node('check')
        time.sleep(.4)
    raise SystemExit('Запуск не завершился. Проверьте .runtime/vm.log и voice.log.')
task=sys.argv[1] if len(sys.argv)>1 else 'status'
if task=='start':sys.exit(start())
elif task=='stop':stop()
elif task in ('status','check','call','bridge','bridge-rt','probe','realtime'):sys.exit(node(task))
else:sys.exit('start | status | check | bridge | bridge-rt | probe | call | realtime | stop')
