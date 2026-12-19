import {createHash} from 'node:crypto'

// Keep the one-use media credential out of AMI channel IDs and reports.
export function directChannelId(tag:string) {
  if(!/^[a-f0-9]{32}$/.test(tag))throw Error('invalid_reservation')
  return createHash('sha256').update('sip-lab:'+tag).digest('hex').slice(0,32)
}

// One audio stream per direction. The lab permits PCMA, PCMU and G.722.
// All three use the 8 kHz RTP timestamp clock (RFC 3551, table 4).
class Reception {
  reports=0
  private peakJitter=0
  private peakLoss=0
  private lastLost=0

  add(msg:Record<string,string>) {
    const read=(key:string)=>/^\d{1,10}$/.test(msg[key])?Number(msg[key]):NaN
    const jitter=read('Report0IAJitter')
    const fraction=read('Report0FractionLost')
    const lost=read('Report0CumulativeLost')
    if(!(jitter<=0xffffffff&&fraction<=255&&lost<=0xffffffff))return
    this.reports++
    this.peakJitter=Math.max(this.peakJitter,jitter)
    this.peakLoss=Math.max(this.peakLoss,fraction)
    // Signed 24-bit field printed unsigned by AMI. Duplicates may result
    // in a negative count. Never add cumulative counters across reports.
    this.lastLost=(lost<<8)>>8
  }
  metrics(prefix:string):Record<string,number> {
    const figures:Record<string,number>={[prefix+'Reports']:this.reports}
    if(this.reports) {
      figures[prefix+'PeakJitterMs']=this.peakJitter/8
      figures[prefix+'PeakLossPct']=Math.round(this.peakLoss*10000/256)/100
      figures[prefix+'NetLost']=this.lastLost
    }
    return figures
  }
}

export class RtcpStats {
  private handset=new Reception()
  private pbx=new Reception()
  accept(msg:Record<string,string>,channelId:string) {
    if(msg.Uniqueid!==channelId||!/^PJSIP\/labuser-[0-9a-f]+$/i.test(msg.Channel))return
    // An RTCP report from the SIP client describes what the handset received.
    // A report sent by Asterisk describes reception at the PBX.
    if(msg.Event==='RTCPReceived')this.handset.add(msg)
    if(msg.Event==='RTCPSent')this.pbx.add(msg)
  }
  metrics() {
    return {...this.handset.metrics('handset'),...this.pbx.metrics('pbx')}
  }
}
