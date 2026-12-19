from pathlib import Path
import ipaddress, secrets, subprocess, tarfile, gzip, os, struct, zlib, stat, io
HERE=Path(__file__).resolve().parent
D=HERE/'.runtime'
C=D/'cache'
os.umask(0o077)
def command(*args):return subprocess.check_output(args)
def address():
    ip=command('ipconfig','getifaddr','en0').decode().strip()
    if not any(ipaddress.ip_address(ip) in ipaddress.ip_network(block) for block in ['10.0.0.0/8','192.168.0.0/16','172.16.0.0/12']):
        raise RuntimeError('Need a private Wi-Fi IPv4 address on en0')
    mask=int(command('ifconfig','en0').decode().split('inet '+ip+' netmask ')[1].split()[0],16)
    net=ipaddress.ip_interface(ip+'/'+str(bin(mask).count('1'))).network
    return ip,str(net)

def secret(file,length):
    f=D/file
    if not f.exists():
        f.write_text(''.join(secrets.choice('abcdefghijkmnpqrstuvwxyz23456789') for _ in range(length)))
    return f.read_text().strip()

def connection_card(ip,passwd):
    (D/'Подключение.txt').write_text(f"""Zoiper на iPhone  •  Локальный SIP-аккаунт

Настройки → Учётные записи → + → Есть аккаунт → Вручную → SIP

Название аккаунта    Глас
Домен (Host)          {ip}

Имя пользователя     labuser
Пароль                {passwd}
Транспорт             TCP (Дополнительно → Сеть)
Порт сервера          5060

Имя для авторизации, если нужно, — labuser. Прокси не нужен.
На iPhone и Mac должен быть один Wi-Fi.
Разрешите Zoiper доступ к локальной сети и микрофону.
Отключите аккаунт в Linphone, не удаляя его. Оставьте Zoiper открытым.
На линии может быть только одно приложение. Для возврата отключите
регистрацию в Zoiper и включите в Linphone тот же аккаунт.
Только для этой АТС. Пароль не публикуйте.
""")

def config(ip,net):
    passwd=secret('password',14)
    ami=secret('ami',40)
    connection_card(ip,passwd)
    return {
'subnet':net,
'pjsip.conf':f"""[global]
type=global
user_agent=Local Voice Lab

[wifi]
type=transport
protocol=tcp
bind=0.0.0.0:5060
local_net=10.0.2.15/32
external_signaling_address={ip}
external_signaling_port=5060
external_media_address={ip}

[labuser]
type=endpoint
transport=wifi
context=internal-only
auth=phone-pass
aors=labuser
disallow=all
allow=alaw,ulaw,g722
direct_media=no
rtp_symmetric=yes
rewrite_contact=yes
force_rport=yes
ice_support=no
media_address={ip}
rtp_timeout=50
allow_subscribe=no
allow_transfer=no
allow_overlap=no
device_state_busy_at=1

[phone-pass]
type=auth
auth_type=userpass
username=labuser
password={passwd}

[labuser]
type=aor
max_contacts=1
remove_existing=yes
minimum_expiration=30
default_expiration=600
maximum_expiration=3600
qualify_frequency=25
qualify_timeout=4
""",
'rtp.conf':"""[general]
rtpstart=10000
rtpend=10009
icesupport=no
strictrtp=yes
""",
'manager.conf':f"""[general]
enabled=yes
webenabled=no
port=5038
bindaddr=0.0.0.0
displayconnects=no
[localapp]
secret={ami}
deny=0.0.0.0/0.0.0.0
permit=10.0.2.2/255.255.255.255
read=system,call,reporting
write=originate,command,system,call,reporting
""",
'extensions.conf':"""[general]
static=yes
writeprotect=yes
[internal-only]
exten => s,1,Hangup(21)
exten => _X!,1,Hangup(21)
[voice-session]
exten => s,1,NoOp(Local audio check)
 same => n,Set(TIMEOUT(absolute)=60)
 same => n,Answer()
 same => n,Dial(WebSocket/voice/c(slin16),12)
 same => n,Hangup()
""",
'websocket_client.conf':"""[voice]
type=websocket_client
connection_type=per_call_config
uri=ws://10.0.2.2:8787/media
protocols=media
""",
'http.conf':"""[general]
enabled=no
""",
'modules.conf':"""[modules]
autoload=yes
noload => chan_iax2.so
noload => chan_audiosocket.so
noload => chan_unistim.so
noload => chan_skinny.so
noload => chan_mgcp.so
noload => chan_motif.so
noload => res_hep_pjsip.so
noload => res_hep_rtcp.so
noload => res_http_media_cache.so
noload => res_pjsip_exten_state.so
noload => res_adsi.so
noload => app_getcpeid.so
noload => app_adsiprog.so
noload => app_voicemail_imap.so
noload => app_voicemail.so
noload => app_voicemail_odbc.so
noload => res_pjsip_aoc.so
noload => res_pjsip_publish_asterisk.so
noload => res_pjsip_outbound_publish.so
noload => res_pjsip_messaging.so
noload => res_pjsip_phoneprov_provider.so
noload => res_pjsip_history.so
noload => res_pjsip_one_touch_record_info.so
noload => res_pjsip_send_to_voicemail.so
noload => res_pjsip_t38.so
noload => cel_sqlite3_custom.so
noload => cdr_sqlite3_custom.so
noload => res_snmp.so
noload => res_stun_monitor.so
noload => res_hep.so
noload => res_musiconhold.so
noload => app_mixmonitor.so
noload => pbx_lua.so
noload => pbx_ael.so
noload => pbx_dundi.so
noload => res_calendar.so
noload => cdr_csv.so
noload => cdr_custom.so
noload => cel_custom.so
""",
'logger.conf':"""[general]
[logfiles]
console => notice,warning,error,verbose
"""}

class Image:
    def __init__(self): self.out=io.BytesIO(); self.ino=0
    def add(self,name,data=b'',mode=stat.S_IFREG|0o644):
        self.ino+=1
        name=name.encode()+b'\0'
        fields=[self.ino,mode,0,0,1,0,len(data),0,1,0,0,len(name),0]
        self.out.write(('070701'+''.join('%08x'%i for i in fields)).encode()+name)
        self.out.write(b'\0'*(-self.out.tell()%4));self.out.write(data)
        self.out.write(b'\0'*(-self.out.tell()%4))
    def directory(self,n):self.add(n,b'',stat.S_IFDIR|0o755)
def build(ip,net):
    if not (C/'boot/vmlinuz-virt').exists():
        subprocess.run(['tar','-xf','virt.iso','boot/vmlinuz-virt','boot/initramfs-virt'],cwd=C,check=True)
    b=(C/'boot/vmlinuz-virt').read_bytes()
    if b[4:8]==b'zimg':
        offset,n=struct.unpack_from('<II',b,8)
        b=zlib.decompress(b[offset:offset+n],31)
    assert b[56:60]==b'ARMd'
    (C/'kernel').write_bytes(b)
    image=Image()
    with tarfile.open(C/'root.tar.gz') as root:
        for i in root:
            name=i.name.removeprefix('./')
            if name in ('','.'):continue
            if i.isdir(): image.add(name,b'',stat.S_IFDIR|i.mode)
            elif i.issym(): image.add(name,i.linkname.encode(),stat.S_IFLNK|0o777)
            elif i.isreg() or i.islnk():image.add(name,root.extractfile(i).read(),stat.S_IFREG|i.mode)
    image.directory('kmod')
    for mod in ['virtio_mmio','rng-core','virtio-rng','failover','net_failover','virtio_net']:
        data=command('bsdtar','-xOf',str(C/'boot/initramfs-virt'),'*/'+mod+'.ko')
        assert data[:4]==b'\x7fELF'
        image.add('kmod/'+mod+'.ko',data)
    image.directory('repo');image.directory('repo/aarch64')
    for file in (C/'repo/aarch64').iterdir():
        if file.suffix in ('.gz','.apk'):image.add('repo/aarch64/'+file.name,file.read_bytes())
    image.directory('lab')
    for n,v in config(ip,net).items():image.add('lab/'+n,v.encode(),stat.S_IFREG|0o600)
    image.add('init',(HERE/'boot.sh').read_bytes(),stat.S_IFREG|0o755)
    image.add('TRAILER!!!')
    (D/'ramdisk').write_bytes(image.out.getvalue())

def qemu(ip):
    fwd=[f'hostfwd=tcp:{ip}:5060-:5060','hostfwd=tcp:127.0.0.1:15038-:5038']
    fwd.extend(f'hostfwd=udp:{ip}:{p}-:{p}' for p in range(10000,10010))
    return ['qemu-system-aarch64','-M','virt,accel=hvf','-cpu','host','-smp','2','-m','640M',
       '-nodefaults','-display','none','-monitor','none','-serial','stdio','-no-reboot',
       '-kernel',str(C/'kernel'),'-initrd',str(D/'ramdisk'),'-append','console=ttyAMA0 rdinit=/init loglevel=4 panic=2',
       '-netdev','user,id=ln,'+','.join(fwd),'-device','virtio-net-device,netdev=ln','-device','virtio-rng-device']
if __name__=='__main__':
    ip,net=address()
    build(ip,net)
    args=qemu(ip)
    os.execvp(args[0],args)
