// SPDX-License-Identifier: MIT
// Optional authenticated diagnostic; sends one ordinary NTP client packet to
// each explicitly saved peer. No time-setting API, no service management.
import {lookup} from 'node:dns/promises';
import {createSocket} from 'node:dgram';
import {randomBytes} from 'node:crypto';
import {performance} from 'node:perf_hooks';

export function requestPacket(now=Date.now(),random=randomBytes(2)){
  const b=Buffer.alloc(48);b[0]=0x23;
  b.writeUInt32BE((Math.floor(now/1000)+2208988800)>>>0,40);
  b.writeUInt32BE((Math.floor((now%1000)*4294967296/1000)>>>0),44);
  random.copy(b,46,0,2);return b;
}
export function checkReply(response,request){
  if(response.length<48)return 'Short reply';
  const leap=response[0]>>6,version=(response[0]>>3)&7,mode=response[0]&7;
  if(mode!==4||!([3,4].includes(version)))return 'Not an NTP server reply';
  if(!response.subarray(24,32).equals(request.subarray(40,48)))return 'Origin timestamp mismatch';
  if(leap===3||response[1]<1||response[1]>15)return 'Server not synchronized or rejecting requests';
  if(response.subarray(40,48).equals(Buffer.alloc(8)))return 'Missing transmit timestamp';
  return null;
}
export async function probePeer(peer,{resolve=lookup,socketFactory=createSocket,timeoutMs=3500,port=123}={}){
  const started=performance.now();let socket,timer,finished=false;
  try{
    return await Promise.race([
      new Promise(resolve=>{timer=setTimeout(()=>resolve({peer,ok:false,detail:'No usable NTP reply before timeout'}),timeoutMs);}),
      (async()=>{
        const {address,family}=await resolve(peer,{verbatim:true});
        if(finished||performance.now()-started>=timeoutMs)return {peer,ok:false,detail:'DNS lookup timed out'};
        if(![4,6].includes(family))throw Error('Unsupported address family');
        socket=socketFactory(family===6?'udp6':'udp4');
        const request=requestPacket();
        return await new Promise((resolve,reject)=>{
          socket.once('error',reject);socket.once('message',response=>{
            const error=checkReply(response,request);
            resolve({peer,ok:!error,detail:error??'Valid NTP reply',stratum:!error?response[1]:null});
          });
          socket.connect(port,address,()=>{if(finished)return;try{socket.send(request,e=>{if(e)reject(e);});}catch(e){reject(e);}});
        });
      })()
    ]);
  }catch(e){return {peer,ok:false,detail:String(e?.message??e).slice(0,200)};}
  finally{finished=true;clearTimeout(timer);try{socket?.close();}catch{}}
}
