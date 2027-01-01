import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import dgram from 'node:dgram';
import { MseMediaSource } from './mse-adapter.js';
import { MockMediaSource, MockVideoElement, makeTimeRanges } from '../test-support/mse-native.js';
import { buildInit, buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
const CT=11.029333, EDGE=10.99, END=10.999999, NEXT=12.021333, LAND=NEXT+0.01;
let native: MockMediaSource;
const evidence: unknown[]=[];
beforeEach(()=>{
 vi.useFakeTimers(); native=new MockMediaSource();
 vi.stubGlobal('MediaSource',class {constructor(){return native;}});
 vi.stubGlobal('URL',{createObjectURL:()=> 'blob:crossed-gap',revokeObjectURL(){}});
 vi.spyOn(dgram,'createSocket').mockImplementation(()=>{throw Error('Native UDP prohibited');});
});
afterEach(()=>{expect(dgram.createSocket).not.toHaveBeenCalled();vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers();});
const settle=async()=>{for(let i=0;i<50;i++)await Promise.resolve();};
const init=(kind:'video'|'audio')=>buildInit({trackId:kind==='video'?1:2,timescale:1000,handler:kind==='video'?'vide':'soun'});
const segment=(kind:'video'|'audio',pts=20)=>buildChunk({trackId:kind==='video'?1:2,bmdt:BigInt(pts*1000),samples:[{duration:1000,size:4,flags:SYNC_FLAGS}],mdat:Uint8Array.of(1,2,3,4)});
async function fixture(ct=CT, reorderWindowMs=250, mseAttachment: 'object-url' | 'src-object' = 'object-url', gapJumpMs?: number){
 const video=Object.assign(new MockVideoElement(), { duration: Infinity, ended: false, currentSrc: '' });video.buffered=makeTimeRanges([[0,7]]);
 video.removeAttribute=(name:string)=>{if(name==='src')video.src='';};
 const adapter=new MseMediaSource(video as unknown as HTMLVideoElement,{maxAheadSec:Infinity, reorderWindowMs, mseAttachment, ...(gapJumpMs===undefined?{}:{gapJumpMs})});
 const jumps:any[]=[],errors:string[]=[];adapter.onGapJump=x=>jumps.push(x);adapter.onError=e=>errors.push(e.message);
 expect(adapter.initialize({video:{codec:'avc1.640028',initData:init('video')},audio:{codec:'mp4a.40.2',initData:init('audio')}})).toBe(true);
 native.open();await settle();native.videoBuffer.buffered=makeTimeRanges([[0,7]]);native.audioBuffer.buffered=makeTimeRanges([[0,7]]);
 adapter.setPlaybackIntent(true);adapter.appendChunk('video',segment('video',0),'video',7n);await settle();
 expect(video.playCalls).toBe(1);expect(native.videoBuffer.updating).toBe(false);expect(native.audioBuffer.updating).toBe(false);
 native.videoBuffer.buffered=makeTimeRanges([[1.5,END],[12,131.499999]]);
 native.audioBuffer.buffered=makeTimeRanges([[1.045333,11.013333],[NEXT,131.930666]]);
 video.buffered=makeTimeRanges([[1.5,END],[NEXT,131.499999]]);
 video.advancePlayback(ct);video.frames=264;video.readyState=2;video.seekCount=0;
 const pending:Promise<unknown>[]=[];
 return {video,adapter,jumps,errors,pending,
 record(name:string){evidence.push({name,currentTime:video.currentTime,seekCount:video.seekCount,jumps:[...jumps],errors:[...errors],quality:video.getVideoPlaybackQuality().totalVideoFrames,videoUpdating:native.videoBuffer.updating,audioUpdating:native.audioBuffer.updating});},
 async close(){adapter.destroy();await settle();await Promise.allSettled(pending);}};
}
it('measured crossed BOTH-track narrow gap seeks into the shared future range after the existing wait',async()=>{
 const f=await fixture();try{
 expect(f.video.paused).toBe(false);expect(f.video.seeking).toBe(false);
 await vi.advanceTimersByTimeAsync(2000);expect(f.video.seekCount).toBe(0);
 await vi.advanceTimersByTimeAsync(2000);f.record('measured-crossed-both-track');
 expect(f.jumps).toHaveLength(1);expect(f.video.seekCount).toBe(1);expect(f.video.currentTime).toBeCloseTo(LAND,6);
 expect(f.jumps[0].holeSec).toBeCloseTo(NEXT-END,6);expect(f.jumps[0].waitedMs).toBeGreaterThanOrEqual(2000);
 }finally{await f.close();}
});
it.each(['audio', 'video'] as const)(
  'a narrow crossed %s-shortfall gap jumps once into the shared range after the wait with modeled buffers',
  async shortfall => {
    const f = await fixture();
    try {
      const sharedStart = shortfall === 'audio' ? 12.5 : 12.52;
      native.videoBuffer.buffered = makeTimeRanges([
        [1.5, shortfall === 'audio' ? 11.5 : END], [12.5, 131.5],
      ]);
      native.audioBuffer.buffered = makeTimeRanges(shortfall === 'audio'
        ? [[1.045333, END], [11.541333, 131.930666]]
        : [[1.045333, 11.6], [12.52, 131.930666]]);
      f.video.buffered = makeTimeRanges([[1.5, END], [sharedStart, 131.5]]);

      await vi.advanceTimersByTimeAsync(2000);
      expect(f.video.currentTime).toBe(CT);
      expect(f.video.seekCount).toBe(0);
      expect(f.jumps).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1000);
      expect(f.video.seekCount).toBe(1);
      expect(f.jumps).toHaveLength(1);
      expect(f.video.currentTime).toBeCloseTo(sharedStart + 0.01, 6);
      expect(f.jumps[0].from).toBe(CT);
      expect(f.jumps[0].to).toBeCloseTo(sharedStart + 0.01, 6);
      expect(f.jumps[0].holeSec).toBeCloseTo(sharedStart - END, 6);
      expect(f.jumps[0].waitedMs).toBe(2000);

      await vi.advanceTimersByTimeAsync(6000);
      expect(f.video.seekCount).toBe(1);
      expect(f.jumps).toHaveLength(1);
      expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  },
);
it('CONTROL: inside previous combined range recovers to the safe combined landing',async()=>{
 const f=await fixture(EDGE);try{await vi.advanceTimersByTimeAsync(4000);f.record('inside-previous');expect(f.jumps).toHaveLength(1);expect(f.video.currentTime).toBeCloseTo(LAND,6);}finally{await f.close();}
});
it('CONTROL: continuous audio retains the existing crossed video-only recovery',async()=>{
 const f=await fixture();try{native.audioBuffer.buffered=makeTimeRanges([[1.045333,131.930666]]);f.video.buffered=makeTimeRanges([[1.5,END],[12,131.499999]]);
 await vi.advanceTimersByTimeAsync(4000);f.record('continuous-audio');expect(f.jumps).toHaveLength(1);expect(f.video.currentTime).toBeCloseTo(12.01,6);}finally{await f.close();}
});
for(const position of ['crossed','inside'] as const) for(const mode of ['video-append','audio-append','retype','paused','seeking','intent-withdrawn'] as const){
 it(`CONTROL: ${mode} vetoes ${position} gap recovery`,async()=>{
  const f=await fixture(position==='crossed'?CT:EDGE);try{
   if(mode.endsWith('append')){const kind=mode==='video-append'?'video':'audio';const sb=kind==='video'?native.videoBuffer:native.audioBuffer;sb.autoComplete=false;const calls=sb.appendedPayloads.length;
    // New current group, strictly beyond both measured native tails. Let the existing 250ms reorder wait expire.
    expect(132).toBeGreaterThan(sb.buffered.end(sb.buffered.length-1));
    f.adapter.appendChunk(kind,segment(kind,132),kind,8n);await vi.advanceTimersByTimeAsync(300);
    expect(sb.appendedPayloads).toHaveLength(calls+1);expect(sb.updating).toBe(true);}
   if(mode==='retype'){native.videoBuffer.autoComplete=false;const p=f.adapter.changeType('video','avc1.640029',init('video'));f.pending.push(p);p.catch(()=>{});await settle();expect(native.videoBuffer.updating).toBe(true);expect(native.videoBuffer.changeTypeCalls).toHaveLength(1);}
   if(mode==='paused')f.video.paused=true;
   if(mode==='seeking')f.video.seeking=true;
   if(mode==='intent-withdrawn')f.adapter.setPlaybackIntent(false);
   await vi.advanceTimersByTimeAsync(4000);f.record(mode+'-'+position);expect(f.video.seekCount).toBe(0);expect(f.jumps).toHaveLength(0);
   if(position==='inside' && (mode.endsWith('append') || mode==='retype')){
    const sb=mode==='audio-append'?native.audioBuffer:native.videoBuffer;
    if(mode.endsWith('append')){
     const ranges=Array.from({length:sb.buffered.length},(_,i)=>[sb.buffered.start(i),sb.buffered.end(i)] as [number,number]);
     sb.buffered=makeTimeRanges([...ranges,[132,133]]); // Far new island; the adjacent old gap is unchanged.
    }
    sb.updating=false;sb.fire('update');sb.fire('updateend');await settle();await Promise.all(f.pending);
    expect(sb.updating).toBe(false);await vi.advanceTimersByTimeAsync(4000);f.record(mode+'-inside-after-completion');
    expect(f.jumps).toHaveLength(1);expect(f.video.seekCount).toBe(1);expect(f.video.currentTime).toBeCloseTo(LAND,6);
   }
  }finally{await f.close();}
 });
}
for(const mode of ['no-future-audio','wide-gap','unrelated-video-island','unrelated-audio-island','no-predecessor','deep-gap','high-readiness'] as const){
 it(`CONTROL: ${mode} cannot authorize the proposed crossed-both-track recovery`,async()=>{
 const f=await fixture();try{
  if(mode==='no-future-audio'){native.audioBuffer.buffered=makeTimeRanges([[1.045333,11.013333]]);f.video.buffered=makeTimeRanges([[1.5,END]]);}
  if(mode==='wide-gap'){native.videoBuffer.buffered=makeTimeRanges([[1.5,END],[13.2,131.499999]]);native.audioBuffer.buffered=makeTimeRanges([[1.045333,11.013333],[13.221333,131.930666]]);f.video.buffered=makeTimeRanges([[1.5,END],[13.221333,131.499999]]);}
  if(mode==='unrelated-video-island')native.videoBuffer.buffered=makeTimeRanges([[1.5,END],[11.5,11.6],[12,131.499999]]);
  if(mode==='unrelated-audio-island')native.audioBuffer.buffered=makeTimeRanges([[1.045333,11.013333],[11.5,11.6],[NEXT,131.930666]]);
  if(mode==='no-predecessor'){native.videoBuffer.buffered=makeTimeRanges([[12,131.499999]]);native.audioBuffer.buffered=makeTimeRanges([[NEXT,131.930666]]);f.video.buffered=makeTimeRanges([[NEXT,131.499999]]);}
  if(mode==='deep-gap')f.video.advancePlayback(11.8);
  if(mode==='high-readiness')f.video.readyState=4;
  await vi.advanceTimersByTimeAsync(4000);f.record(mode);expect(f.video.seekCount).toBe(0);expect(f.jumps).toHaveLength(0);
 }finally{await f.close();}
 });
}
it('CONTROL: the existing edge path refuses a width strictly above 2s',async()=>{
 const f=await fixture(EDGE);try{native.videoBuffer.buffered=makeTimeRanges([[1.5,END],[13.2,131.499999]]);native.audioBuffer.buffered=makeTimeRanges([[1.045333,11.013333],[13.221333,131.930666]]);f.video.buffered=makeTimeRanges([[1.5,END],[13.221333,131.499999]]);
 await vi.advanceTimersByTimeAsync(4000);f.record('wide-inside');expect(f.video.seekCount).toBe(0);expect(f.jumps).toHaveLength(0);}finally{await f.close();}
});
it('CONTROL: advancing native-quality counters veto recovery on the otherwise recoverable edge',async()=>{
 const f=await fixture(EDGE);try{for(let i=0;i<4;i++){f.video.frames++;await vi.advanceTimersByTimeAsync(1000);}f.record('advancing-quality');expect(f.video.seekCount).toBe(0);expect(f.jumps).toHaveLength(0);}finally{await f.close();}
});

function shape(f: Awaited<ReturnType<typeof fixture>>, start=13, tail=30, ct=11.1) {
 const ranges=makeTimeRanges([[1,11],[start,tail]]);
 f.video.buffered=ranges; native.videoBuffer.buffered=ranges; native.audioBuffer.buffered=ranges;
 f.video.advancePlayback(ct);
}
it.each([
 ['exact two seconds',13,11.1,1], ['just over two seconds',13.000001,11.1,0],
 ['just below overshoot edge',12,11.499999,1], ['exact overshoot edge',12,11.5,0],
 ['beyond overshoot edge',12,11.500001,0],
] as const)('boundary: %s',async(_name,start,ct,count)=>{
 const f=await fixture();try{shape(f,start,30,ct);await vi.advanceTimersByTimeAsync(4000);
 expect(f.jumps).toHaveLength(count);expect(f.video.seekCount).toBe(count);
 }finally{await f.close();}
});
it.each([0,1,2,3,4])('crossed combined readiness %s',async readiness=>{
 const f=await fixture();try{f.video.readyState=readiness;await vi.advanceTimersByTimeAsync(4000);
 expect(f.jumps).toHaveLength(readiness===1||readiness===2?1:0);
 }finally{await f.close();}
});
it.each(['interior','at-duration','before-landing','nan-duration','terminal','short','ended-interior','ended-synthetic-tail','element-ended'] as const)('finite landing: %s',async mode=>{
 const f=await fixture();try{
 shape(f,12,mode==='short'?12.004:30);f.video.duration=40;
 if(mode==='at-duration')f.video.duration=12.01;
 if(mode==='before-landing')f.video.duration=12.005;
 if(mode==='nan-duration')f.video.duration=NaN;
 if(mode==='terminal')f.video.buffered=makeTimeRanges([[1,11]]);
 if(mode.startsWith('ended-'))native.readyState='ended';
 if(mode==='ended-synthetic-tail')native.audioBuffer.buffered=makeTimeRanges([[1,11],[12,12.005]]);
 if(mode==='element-ended')f.video.ended=true;
 await vi.advanceTimersByTimeAsync(4000);
 const eligible=['interior','short','ended-interior'].includes(mode);
 expect(f.jumps).toHaveLength(eligible?1:0);expect(f.video.seekCount).toBe(eligible?1:0);
 if(eligible)expect(f.video.currentTime).toBeCloseTo(mode==='short'?12.002:12.01,8);
 }finally{await f.close();}
});
it('queued accepted work vetoes recovery while neither SourceBuffer is updating, then completion permits recovery',async()=>{
 const f=await fixture(CT,6000);try{
 const before=native.videoBuffer.appendedPayloads.length;
 f.adapter.appendChunk('video',segment('video',132),'video',8n);await settle();
 expect(native.videoBuffer.updating).toBe(false);expect(native.audioBuffer.updating).toBe(false);
 expect(native.videoBuffer.appendedPayloads).toHaveLength(before);
 await vi.advanceTimersByTimeAsync(4000);expect(f.jumps).toHaveLength(0);
 expect(native.videoBuffer.appendedPayloads).toHaveLength(before);expect(native.videoBuffer.updating).toBe(false);
 await vi.advanceTimersByTimeAsync(6000);
 expect(native.videoBuffer.appendedPayloads).toHaveLength(before+1);expect(f.jumps).toHaveLength(1);
 }finally{await f.close();}
});
it('once a stall is detected, a queue head held only in the append wait no longer vetoes recovery',async()=>{
 const f=await fixture(CT,6000);try{
 const before=native.videoBuffer.appendedPayloads.length;
 f.adapter.appendChunk('video',segment('video',132),'video',8n);await settle();
 expect(native.videoBuffer.appendedPayloads).toHaveLength(before);  // held in the append wait
 (f.adapter as any).handleWaiting();
 await vi.advanceTimersByTimeAsync(4000);
 expect(native.videoBuffer.appendedPayloads).toHaveLength(before);  // still held
 expect(f.jumps).toHaveLength(1);expect(f.video.currentTime).toBeCloseTo(LAND,6);
 }finally{await f.close();}
});
it('CONTROL: an append in flight still vetoes recovery during a detected stall',async()=>{
 const f=await fixture();try{
 native.videoBuffer.autoComplete=false;
 f.adapter.appendChunk('video',segment('video',132),'video',8n);await settle();
 await vi.advanceTimersByTimeAsync(300);   // past the ordinary append wait: now in flight
 expect(native.videoBuffer.updating).toBe(true);
 (f.adapter as any).handleWaiting();
 await vi.advanceTimersByTimeAsync(6000);
 expect(f.jumps).toHaveLength(0);expect(f.video.seekCount).toBe(0);
 }finally{await f.close();}
});
it.each(['reset','withdraw-intent','pending-append','detach','evict'] as const)('native getter reentry cannot commit stale authority: %s',async mode=>{
 const f=await fixture();try{
 await vi.advanceTimersByTimeAsync(2000);expect(f.jumps).toHaveLength(0);
 const sb=native.audioBuffer, old=sb.buffered;let fired=false;
 Object.defineProperty(sb,'buffered',{configurable:true,get(){
  if(!fired){fired=true;
   if(mode==='reset')f.adapter.reset();
   if(mode==='withdraw-intent')f.adapter.setPlaybackIntent(false);
   if(mode==='pending-append'){native.videoBuffer.autoComplete=false;f.adapter.appendChunk('video',segment('video',132),'video',8n);}
   if(mode==='detach')native.removeSourceBuffer(sb);
   if(mode==='evict')f.video.buffered=makeTimeRanges([[1.5,END]]);
  }
  return old;
 },set(value){Object.defineProperty(sb,'buffered',{configurable:true,writable:true,value});}});
 await vi.advanceTimersByTimeAsync(1000);expect(fired).toBe(true);expect(f.video.seekCount).toBe(0);expect(f.jumps).toHaveLength(0);
 }finally{await f.close();}
});
it('successor eviction during the wait disarms and restored coverage must wait afresh',async()=>{
 const f=await fixture();try{
 await vi.advanceTimersByTimeAsync(2000);const ranges=f.video.buffered;
 f.video.buffered=makeTimeRanges([[1.5,END]]);await vi.advanceTimersByTimeAsync(1000);
 f.video.buffered=ranges;await vi.advanceTimersByTimeAsync(2000);expect(f.jumps).toHaveLength(0);
 await vi.advanceTimersByTimeAsync(1000);expect(f.jumps).toHaveLength(1);
 }finally{await f.close();}
});
it('growing successor tails preserve the original edge wait',async()=>{
 const f=await fixture();try{await vi.advanceTimersByTimeAsync(2000);
 f.video.buffered=makeTimeRanges([[1.5,END],[NEXT,140]]);
 native.videoBuffer.buffered=makeTimeRanges([[1.5,END],[12,140]]);
 native.audioBuffer.buffered=makeTimeRanges([[1.045333,11.013333],[NEXT,141]]);
 await vi.advanceTimersByTimeAsync(1000);expect(f.jumps).toHaveLength(1);
 }finally{await f.close();}
});

it.each(['none','reset','begin-seek','pending-append','withdraw-intent'] as const)('commit-time reentry on an otherwise-positive candidate: %s',async mode=>{
 const f=await fixture();try{
 await vi.advanceTimersByTimeAsync(2000);expect(f.jumps).toHaveLength(0);
 const sb=native.audioBuffer, ranges=sb.buffered;let reads=0,acted=false,seekOwned=false;
 Object.defineProperty(sb,'buffered',{configurable:true,get(){
  // First read discovers the eligible hole; second is the commit-time re-read.
  if(++reads===2){acted=true;
   if(mode==='reset')f.adapter.reset();
   if(mode==='begin-seek'){
    native=new MockMediaSource();
    seekOwned=f.adapter.beginSeek({}).current;
   }
   if(mode==='pending-append'){native.videoBuffer.autoComplete=false;f.adapter.appendChunk('video',segment('video',132),'video',8n);}
   if(mode==='withdraw-intent')f.adapter.setPlaybackIntent(false);
  }
  return ranges;
 },set(value){Object.defineProperty(sb,'buffered',{configurable:true,writable:true,value});}});
 await vi.advanceTimersByTimeAsync(1000);expect(acted).toBe(true);
 if(mode==='begin-seek')expect(seekOwned).toBe(true);
 expect(f.jumps).toHaveLength(mode==='none'?1:0);expect(f.video.seekCount).toBe(mode==='none'?1:0);
 }finally{await f.close();}
});
it('an unreleased positioned seek owns the same eligible gap until explicitly released',async()=>{
 const f=await fixture();try{
 await vi.advanceTimersByTimeAsync(2000);
 native=new MockMediaSource();
 const resource=f.adapter.beginSeek({});
 expect(resource.initialize({video:{codec:'avc1.640028',initData:init('video')},audio:{codec:'mp4a.40.2',initData:init('audio')}})).toBe(true);
 native.open();await settle();shape(f,12,30,10.9);
 const positioned=resource.position(10.9);f.video.fire('seeked');await positioned;await settle();expect(resource.current).toBe(true);
 f.video.advancePlayback(11.1);f.video.readyState=2;f.video.paused=false;f.video.seekCount=0;
 await vi.advanceTimersByTimeAsync(4000);expect(f.jumps).toHaveLength(0);expect(f.video.seekCount).toBe(0);
 // Position/sample ownership is retained; only explicit release grants playback recovery.
 f.video.advancePlayback(10.9);resource.setPlaybackIntent(true);await settle();
 f.video.advancePlayback(11.1);await vi.advanceTimersByTimeAsync(4000);
 expect(f.jumps).toHaveLength(1);expect(f.video.currentTime).toBeCloseTo(12.01,8);
 }finally{await f.close();}
});


// Cold-review schedules: all mutate only at the otherwise-positive commit read.
it.each(['none', 'intent-cycle', 'settled-user-seek', 'duration', 'readiness', 'source-closed'] as const)(
  'final native read preserves episode and media bounds: %s', async mode => {
    const f = await fixture();
    try {
      await vi.advanceTimersByTimeAsync(2000);
      const sb = native.audioBuffer, ranges = sb.buffered;
      let reads = 0, acted = false;
      Object.defineProperty(sb, 'buffered', { configurable: true, get() {
        if (++reads === 2) {
          acted = true;
          if (mode === 'intent-cycle') {
            f.adapter.setPlaybackIntent(false);
            f.adapter.setPlaybackIntent(true);
          }
          if (mode === 'settled-user-seek') {
            f.video.seeking = true;
            f.video.fire('seeking');
            f.video.seeking = false;
            f.video.fire('seeked');
          }
          if (mode === 'duration') f.video.duration = NEXT;
          if (mode === 'readiness') f.video.readyState = 4;
          if (mode === 'source-closed') native.readyState = 'closed';
        }
        return ranges;
      } });
      await vi.advanceTimersByTimeAsync(1000);
      expect(acted).toBe(true);
      expect(f.video.seekCount).toBe(mode === 'none' ? 1 : 0);
      expect(f.jumps).toHaveLength(mode === 'none' ? 1 : 0);
      if (mode === 'intent-cycle' || mode === 'settled-user-seek') {
        // A canceled wait cannot be borrowed after intent/seek flags settle.
        await vi.advanceTimersByTimeAsync(2000);
        expect(f.jumps).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1000);
        expect(f.jumps).toHaveLength(1);
        expect(f.jumps[0].waitedMs).toBeGreaterThanOrEqual(2000);
      }
    } finally { await f.close(); }
  },
);

for (const attachment of ['object-url', 'src-object'] as const) {
  const modes = attachment === 'object-url'
    ? ['none', 'unsupported-quality', 'foreign-srcObject', 'foreign-url', 'foreign-currentSrc'] as const
    : ['none', 'unsupported-quality', 'foreign-srcObject'] as const;
  it.each(modes)('final native read validates '+attachment+' attachment: %s', async mode => {
    const f = await fixture(CT, 250, attachment);
    try {
      if (mode === 'unsupported-quality') {
        Object.defineProperty(f.video, 'getVideoPlaybackQuality', { value: undefined, configurable: true });
        expect(f.adapter.getVideoPlaybackQuality()).toBeNull();
      }
      await vi.advanceTimersByTimeAsync(2000);
      const sb = native.audioBuffer, ranges = sb.buffered;
      let reads = 0, acted = false;
      Object.defineProperty(sb, 'buffered', { configurable: true, get() {
        if (++reads === 2) {
          acted = true;
          if (mode === 'foreign-srcObject') f.video.srcObject = {};
          if (mode === 'foreign-url') f.video.src = 'blob:foreign';
          if (mode === 'foreign-currentSrc') f.video.currentSrc = 'blob:foreign';
        }
        return ranges;
      } });
      await vi.advanceTimersByTimeAsync(1000);
      expect(acted).toBe(true);
      const eligible = mode === 'none' || mode === 'unsupported-quality';
      expect(f.video.seekCount).toBe(eligible ? 1 : 0);
      expect(f.jumps).toHaveLength(eligible ? 1 : 0);
    } finally { await f.close(); }
  });
}


for (const attachment of ['object-url', 'src-object'] as const) {
  it.each(['none', 'intent-cycle'] as const)(
    'attachment getter reentry preserves '+attachment+' candidate ownership: %s', async mode => {
      const f = await fixture(CT, 250, attachment);
      try {
        await vi.advanceTimersByTimeAsync(2000);
        const sb = native.audioBuffer, ranges = sb.buffered;
        let reads = 0, acted = false;
        Object.defineProperty(sb, 'buffered', { configurable: true, get() {
          if (++reads === 2) {
            const key = attachment === 'src-object' ? 'srcObject' : 'src';
            let value: unknown = f.video[key];
            Object.defineProperty(f.video, key, { configurable: true, get() {
              if (!acted) {
                acted = true;
                if (mode === 'intent-cycle') {
                  f.adapter.setPlaybackIntent(false);
                  f.adapter.setPlaybackIntent(true);
                }
              }
              return value;
            }, set(next: unknown) { value = next; } });
          }
          return ranges;
        } });
        await vi.advanceTimersByTimeAsync(1000);
        expect(acted).toBe(true);
        expect(f.jumps).toHaveLength(mode === 'none' ? 1 : 0);
        if (mode === 'intent-cycle') {
          await vi.advanceTimersByTimeAsync(2000);
          expect(f.jumps).toHaveLength(0);
          await vi.advanceTimersByTimeAsync(1000);
          expect(f.jumps).toHaveLength(1);
        }
      } finally { await f.close(); }
    },
  );
}

// A playhead that stopped a few ms past the edge of a wide combined gap used
// to be ignored for good: no candidate, no warning, no escalation. It now
// takes the edge path's wide-hole outcome: no skip, then one escalation after
// GAP_WIDE_HOLE_FATAL_MS that the player can turn into a recovery.
it.each(['both-track', 'audio-shortfall'] as const)('a crossed wide %s gap escalates once and is recoverable, never skipped on its own', async shape => {
  const f = await fixture();
  try {
    if (shape === 'both-track') {
      native.videoBuffer.buffered = makeTimeRanges([[1.5, END], [13.2, 131.499999]]);
      native.audioBuffer.buffered = makeTimeRanges([[1.045333, 11.013333], [13.221333, 131.930666]]);
      f.video.buffered = makeTimeRanges([[1.5, END], [13.221333, 131.499999]]);
    } else {
      // The acceptance shape: video runs past the playhead, audio has a short
      // hole, so the element's gap starts at the audio edge and spans both.
      native.videoBuffer.buffered = makeTimeRanges([[1.5, 11.5], [13.2, 131.499999]]);
      native.audioBuffer.buffered = makeTimeRanges([[1.045333, END], [11.541333, 131.930666]]);
      f.video.buffered = makeTimeRanges([[1.5, END], [13.2, 131.499999]]);
    }
    const landing = (shape === 'both-track' ? 13.221333 : 13.2) + 0.01;
    const escalations: string[] = []; let recovered: boolean | null = null;
    f.adapter.onError = e => { escalations.push(e.name); recovered = f.adapter.tryRecoverBufferedGap(e); };
    await vi.advanceTimersByTimeAsync(9000);
    f.record(`crossed-wide-${shape}-before`);
    expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0); expect(escalations).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    f.record(`crossed-wide-${shape}-after`);
    expect(escalations).toEqual(['MediaGapUnrecoverableError']);
    expect(recovered).toBe(true);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(landing, 5);
  } finally { await f.close(); }
});

type Ranges = [number, number][];
const deep = {
  ct: 11.6, video: [[1.5, END], [13.2, 131.499999]] as Ranges,
  audio: [[1.045333, 11.013333], [13.221333, 131.930666]] as Ranges, landing: 13.231333,
};
const island = {
  ct: 31.303, video: [[31, 31.25], [33, 60]] as Ranges,
  audio: [[30.592, 31.339], [31.595, 32.341], [32.597, 60]] as Ranges, landing: 33.01,
};

async function enteredFixture(shape = deep, gapJumpMs?: number) {
  const f = await fixture(shape.ct, 250, 'object-url', gapJumpMs);
  native.videoBuffer.buffered = makeTimeRanges(shape.video);
  native.audioBuffer.buffered = makeTimeRanges(shape.audio);
  const common: Ranges = [];
  for (const [a, b] of shape.video) for (const [c, d] of shape.audio) {
    if (Math.max(a, c) < Math.min(b, d)) common.push([Math.max(a, c), Math.min(b, d)]);
  }
  f.video.buffered = makeTimeRanges(common);
  const recovered: boolean[] = [];
  f.adapter.onError = error => {
    f.errors.push(error.name);
    recovered.push(f.adapter.tryRecoverBufferedGap(error));
  };
  const verify = (errors = 0, seeks = 0) => {
    expect(f.errors).toEqual(errors ? ['MediaGapUnrecoverableError'] : []);
    expect(f.video.seekCount).toBe(seeks);
    expect(f.jumps).toHaveLength(seeks);
    if (seeks) expect(f.video.currentTime).toBeCloseTo(shape.landing, 6);
  };
  return { ...f, verify, recovered };
}

it.each<typeof deep>([
  deep, island,
  { ct: 31.045, video: [[22, 30.75], [38, 60]],
    audio: [[30.592, 31.083], [31.339, 32.085], [32.341, 32.597], [32.853, 60]], landing: 38.01 },
  { ct: 34.821, video: [[31, 34.25], [35, 37]], audio: [[32.341, 34.859], [35.093, 60]], landing: 35.103 },
  { ct: 30.31, video: [[20, 30.25], [31, 32]],
    audio: [[19.883, 30.336], [30.592, 30.848], [31.339, 60]], landing: 31.349 },
  { ct: 36.978, video: [[33, 34], [44, 45]],
    audio: [[32.085, 42.624], [42.88, 43.115], [43.371, 60]], landing: 44.01 },
])('an entered gap at $ct escalates once and lands at $landing only with permission', async shape => {
  const f = await enteredFixture(shape);
  try {
    await vi.advanceTimersByTimeAsync(9000);
    f.verify();
    await vi.advanceTimersByTimeAsync(3000);
    f.verify(1, 1);
    expect(f.recovered).toEqual([true]);
  } finally { await f.close(); }
});

// An escalation the recovery jump cannot yet act on is refused, and the player
// then ends playback with playable media ahead. It waits until the jump may run.
it('escalates an entered gap only once its recovery jump is allowed', async () => {
  const f = await enteredFixture(deep, 12000);
  try {
    await vi.advanceTimersByTimeAsync(11000);
    f.verify();
    await vi.advanceTimersByTimeAsync(2000);
    f.verify(1, 1);
    expect(f.recovered).toEqual([true]);
  } finally { await f.close(); }
});

it('escalates an entered gap only once the minimum interval since the last jump has passed', async () => {
  const f = await enteredFixture();
  try {
    await vi.advanceTimersByTimeAsync(8000);
    f.verify();
    // A jump elsewhere, such as the wedge ladder's, just before the deadline.
    (f.adapter as unknown as { lastGapJumpAtMs: number }).lastGapJumpAtMs = performance.now();
    await vi.advanceTimersByTimeAsync(4000);
    f.verify();
    await vi.advanceTimersByTimeAsync(2000);
    f.verify(1, 1);
    expect(f.recovered).toEqual([true]);
  } finally { await f.close(); }
});

it('never skips a narrow entered gap without permission', async () => {
  const f = await enteredFixture(island);
  try {
    f.adapter.onError = error => f.errors.push(error.name);
    await vi.advanceTimersByTimeAsync(12000);
    f.verify(1);
    await vi.advanceTimersByTimeAsync(13000);
    f.verify(1);
  } finally { await f.close(); }
});

it.each(['pause', 'seek', 'error', 'append', 'ready'])('defers an entered escalation on reentrant %s', async mode => {
  const f = await enteredFixture();
  try {
    await vi.advanceTimersByTimeAsync(10000);
    f.verify();
    let acted = false;
    Object.defineProperty(f.video, 'duration', { configurable: true, get() {
      if (!acted) {
        acted = true;
        if (mode === 'pause') f.video.pause();
        if (mode === 'seek') f.video.seeking = true;
        if (mode === 'error') f.video.error = { code: 3, message: 'decode' };
        if (mode === 'ready') f.video.readyState = 3;
        if (mode === 'append') {
          native.videoBuffer.autoComplete = false;
          native.videoBuffer.appendBuffer(new Uint8Array([1]));
        }
      }
      return Infinity;
    } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(acted).toBe(true);
    f.verify();
  } finally { await f.close(); }
});

it.each(['none', 'unsupported quality', 'src', 'currentSrc', 'srcObject', 'closed', 'ready', 'ended',
  'short duration', 'intent cycle', 'src before deadline', 'src during pending work check', 'src during duration'])(
  'revalidates entered gap recovery on the final native reads with %s', async mode => {
    const f = await enteredFixture();
    try {
      if (mode === 'unsupported quality') {
        Object.defineProperty(f.video, 'getVideoPlaybackQuality', { value: undefined, configurable: true });
        expect(f.adapter.getVideoPlaybackQuality()).toBeNull();
      }
      await vi.advanceTimersByTimeAsync(9000);
      if (mode === 'src before deadline') f.video.src = 'blob:foreign';
      const sb = native.audioBuffer, ranges = sb.buffered;
      let reads = 0, acted = false;
      const recover = f.adapter.onError!;
      f.adapter.onError = error => {
        // Audio reads during recovery check continuity, the stranded landing, initial
        // coverage, the fresh stranded landing, then fresh coverage.
        Object.defineProperty(sb, 'buffered', { configurable: true, get() {
          if (++reads === 5) {
            if (mode === 'src during pending work check') {
              Object.defineProperty(native.videoBuffer, 'updating', { configurable: true, get() {
                if (!acted) { acted = true; f.video.src = 'blob:foreign'; }
                return false;
              } });
            } else if (mode === 'src during duration') {
              Object.defineProperty(f.video, 'duration', { configurable: true, get() {
                if (!acted) { acted = true; f.video.src = 'blob:foreign'; }
                return Infinity;
              } });
            } else {
              acted = true;
              if (mode === 'src') f.video.src = 'blob:foreign';
              if (mode === 'currentSrc') f.video.currentSrc = 'blob:foreign';
              if (mode === 'srcObject') f.video.srcObject = {};
              if (mode === 'closed') native.readyState = 'closed';
              if (mode === 'ready') f.video.readyState = 3;
              if (mode === 'ended') f.video.ended = true;
              if (mode === 'short duration') f.video.duration = 13.23;
              if (mode === 'intent cycle') {
                f.adapter.setPlaybackIntent(false);
                f.adapter.setPlaybackIntent(true);
              }
            }
          }
          return ranges;
        } });
        try { recover(error); } finally {
          Object.defineProperty(sb, 'buffered', { configurable: true, writable: true, value: ranges });
          Object.defineProperty(native.videoBuffer, 'updating', { configurable: true, writable: true, value: false });
          if (mode === 'src during duration') {
            Object.defineProperty(f.video, 'duration', { configurable: true, writable: true, value: Infinity });
          }
        }
      };
      await vi.advanceTimersByTimeAsync(3000);
      expect(acted).toBe(true);
      expect(reads).toBe(5);
      const eligible = mode === 'none' || mode === 'unsupported quality';
      expect(f.recovered).toEqual([eligible]);
      f.verify(1, eligible ? 1 : 0);
    } finally { await f.close(); }
  },
);

it('uses the accrued wait when an audio island disappears', async () => {
  const f = await enteredFixture(island);
  try {
    await vi.advanceTimersByTimeAsync(3000);
    f.verify();
    native.audioBuffer.buffered = makeTimeRanges([[30.592, 31.339], [32.597, 60]]);
    await vi.advanceTimersByTimeAsync(1000);
    f.verify(0, 1);
  } finally { await f.close(); }
});

it('reports an entered gap but refuses an eight millisecond successor', async () => {
  const f = await enteredFixture({ ...deep, video: [[1.5, END], [13.2, 13.229333]] });
  try {
    await vi.advanceTimersByTimeAsync(12000);
    f.verify(1);
    expect(f.recovered).toEqual([false]);
  } finally { await f.close(); }
});

it('waits ten seconds from the first still frame check inside an entered gap', async () => {
  const f = await enteredFixture();
  try {
    for (let i = 0; i < 15; i++) {
      f.video.frames++;
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.adapter.getVideoPlaybackQuality()?.totalVideoFrames).toBe(f.video.frames);
    }
    f.verify();
    await vi.advanceTimersByTimeAsync(10999);
    f.verify();
    await vi.advanceTimersByTimeAsync(1);
    f.verify(1, 1);
  } finally { await f.close(); }
});

it('reports an entered gap but refuses recovery while the floor group is open', async () => {
  const f = await enteredFixture();
  const release = f.adapter.retainReceivingGroup('video', 'video', 7n, () => true);
  try {
    expect(f.adapter.getCommittedGroupFloor('video', 'video')).toBe(7n);
    await vi.advanceTimersByTimeAsync(12000);
    f.verify(1);
    expect(f.recovered).toEqual([false]);
  } finally { release(); await f.close(); }
});

it('defers escalation through an append and recovers at the next idle check', async () => {
  const f = await enteredFixture();
  try {
    await vi.advanceTimersByTimeAsync(3000);
    const sb = native.videoBuffer;
    sb.autoComplete = false;
    f.adapter.appendChunk('video', segment('video', 132), 'video', 8n);
    await vi.advanceTimersByTimeAsync(9000);
    expect(sb.updating).toBe(true);
    f.verify();
    sb.updating = false; sb.fire('update'); sb.fire('updateend'); await settle();
    await vi.advanceTimersByTimeAsync(1000);
    f.verify(1, 1);
  } finally { await f.close(); }
});

it.each(['no successor', 'ended element'])('ignores an entered gap with %s', async mode => {
  const f = await enteredFixture();
  try {
    if (mode === 'no successor') f.video.buffered = makeTimeRanges([[1.5, END]]);
    else f.video.ended = true;
    await vi.advanceTimersByTimeAsync(15000);
    f.verify();
  } finally { await f.close(); }
});

// A playhead carried past the edge window, or stopped behind late fragments,
// has entered a hole that no shape above owns, so it lands only with the
// player's permission, as an entered gap does. Its landing passes over
// fragments to the first range both tracks play on from for 2 s.
// Measured shapes from a long-path run that froze for good: audio carried the
// playhead past the end of video, and late group tails left audio fragments
// that are too short to play, between the playhead and the next shared range.
it.each([
  ['carried 0.6 s past video', 23.58, [[12.98, 22.98], [25.98, 82.5]], [[13.5, 23.64], [24.0, 24.24], [25.0, 25.02], [25.98, 82.5]],
    [[13.5, 22.98], [25.98, 82.5]], 25.98],
  ['behind fragmented audio', 23.34, [[13.0, 23.0], [27.0, 82.7]], [[13.5, 23.4], [24.0, 24.04], [26.01, 26.37], [27.0, 82.7]],
    [[13.5, 23.0], [27.0, 82.7]], 27.0],
] as const)('a wide stranded gap (%s) escalates once and lands past the fragments with permission', async (_label, ct, videoRanges, audioRanges, element, next) => {
  const f = await fixture(ct);
  try {
    native.videoBuffer.buffered = makeTimeRanges(videoRanges.map(r => [...r]));
    native.audioBuffer.buffered = makeTimeRanges(audioRanges.map(r => [...r]));
    f.video.buffered = makeTimeRanges(element.map(r => [...r]));
    const escalations: string[] = []; let recovered: boolean | null = null;
    f.adapter.onError = e => { escalations.push(e.name); recovered = f.adapter.tryRecoverBufferedGap(e); };
    await vi.advanceTimersByTimeAsync(9000);
    expect(f.video.seekCount).toBe(0); expect(escalations).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    f.record(`stranded-wide-${ct}`);
    expect(escalations).toEqual(['MediaGapUnrecoverableError']); expect(recovered).toBe(true);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(next + 0.01, 5);
  } finally { await f.close(); }
});

it('a stranded gap lands past a shared fragment too short to play', async () => {
  const f = await fixture(11.6);
  try {
    f.adapter.onError = e => { f.errors.push(e.name); f.adapter.tryRecoverBufferedGap(e); };
    native.videoBuffer.buffered = makeTimeRanges([[1.5, END], [12.0, 12.2], [12.5, 131.5]]);
    native.audioBuffer.buffered = makeTimeRanges([[1.045333, 11.8], [12.0, 12.2], [12.5, 131.9]]);
    f.video.buffered = makeTimeRanges([[1.5, END], [12.0, 12.2], [12.5, 131.5]]);
    await vi.advanceTimersByTimeAsync(12000);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(12.51, 5);
  } finally { await f.close(); }
});

it.each([
  ['ready to play', (f: Awaited<ReturnType<typeof fixture>>) => { f.video.readyState = 4; }],
  ['with nothing buffered behind it', (f: Awaited<ReturnType<typeof fixture>>) => {
    native.videoBuffer.buffered = makeTimeRanges([[13.2, 131.5]]); native.audioBuffer.buffered = makeTimeRanges([[13.2, 131.9]]);
    f.video.buffered = makeTimeRanges([[13.2, 131.5]]);
  }],
] as const)('CONTROL: a playhead outside every range is not stranded %s', async (_label, shape) => {
  const f = await fixture(11.6);
  try {
    native.videoBuffer.buffered = makeTimeRanges([[1.5, END], [13.2, 131.499999]]);
    native.audioBuffer.buffered = makeTimeRanges([[1.045333, 11.013333], [13.221333, 131.930666]]);
    f.video.buffered = makeTimeRanges([[1.5, END], [13.221333, 131.499999]]);
    shape(f);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.errors).toEqual([]); expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
  } finally { await f.close(); }
});

// A measured failure: the jump landed on a 0.01 s fragment, the playhead
// could not progress, and the landing watch ended playback with a fatal.
it.each([['at the edge', EDGE], ['crossed', 11.1]] as const)('%s, a jump aims past a landing range too short to play', async (_label, ct) => {
  const f = await fixture(ct);
  try {
    const ranges = makeTimeRanges([[1, 11], [11.5, 11.51], [12.5, 30]]);
    f.video.buffered = ranges; native.videoBuffer.buffered = ranges; native.audioBuffer.buffered = ranges;
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(12.51, 6);
    expect(f.jumps[0].holeSec).toBeCloseTo(1.5, 6);
  } finally { await f.close(); }
});

it('CONTROL: a short final range is still the landing when nothing plays after it', async () => {
  const f = await fixture(11.1);
  try {
    const ranges = makeTimeRanges([[1, 11], [11.5, 11.51]]);
    f.video.buffered = ranges; native.videoBuffer.buffered = ranges; native.audioBuffer.buffered = ranges;
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(11.505, 6);
  } finally { await f.close(); }
});

// Measured: the playhead stopped 0.0001 s past the end of its range, with
// audio fragments after the gap. The crossed shape declines (audio's next
// range does not hold the landing), so the stranded shape must take it.
it('a playhead stopped just past its range edge, with fragmented audio after the gap, is stranded', async () => {
  const f = await fixture(21.994818);
  try {
    native.videoBuffer.buffered = makeTimeRanges([[12.994726, 21.994726], [23.994726, 25.794726], [25.994726, 31.5]]);
    native.audioBuffer.buffered = makeTimeRanges([[11.39, 22.32], [23.0, 23.27], [24.0, 24.94], [26.0, 35.4]]);
    f.video.buffered = makeTimeRanges([[12.994726, 21.994726], [24.0, 24.94], [26.0, 31.5]]);
    const escalations: string[] = [];
    f.adapter.onError = e => { escalations.push(e.name); f.adapter.tryRecoverBufferedGap(e); };
    await vi.advanceTimersByTimeAsync(12000);
    expect(escalations).toEqual(['MediaGapUnrecoverableError']);
    // [24, 24.94] is followed by a hole in audio, so it lands at the live edge.
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(26.01, 6);
  } finally { await f.close(); }
});

// Measured from a CMAF long-path run that froze for good after recovering:
// the jump landed on a 0.6 s video fragment followed by a 0.4 s video-only
// hole. Audio carried the clock across it, video never resumed, and the
// playhead stopped inside media both tracks had buffered. It must land on
// the continuous range after the hole instead.
it('a stranded jump passes over a landing both tracks do not play on from for 2 s', async () => {
  const f = await fixture(23.56);
  try {
    native.videoBuffer.buffered = makeTimeRanges([[13, 22.967], [26, 26.8], [27, 27.1], [33, 33.6], [34, 35.767]]);
    native.audioBuffer.buffered = makeTimeRanges([[13.461, 23.616], [24, 24.512], [25.003, 25.067], [26.005, 26.347],
      [27.008, 27.883], [29.013, 29.035], [30.016, 30.613], [31.019, 32.171], [33.003, 39.275]]);
    f.video.buffered = makeTimeRanges([[13.461, 22.967], [26.005, 26.347], [27.008, 27.1], [33.003, 33.6], [34, 35.767]]);
    const escalations: string[] = []; let recovered: boolean | null = null;
    f.adapter.onError = e => { escalations.push(e.name); recovered = f.adapter.tryRecoverBufferedGap(e); };
    await vi.advanceTimersByTimeAsync(12000);
    expect(escalations).toEqual(['MediaGapUnrecoverableError']); expect(recovered).toBe(true);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(34.01, 6);
  } finally { await f.close(); }
});

it('a stranded jump lands on a range that plays on for 2 s, ahead of a later one', async () => {
  const f = await fixture(11.6);
  try {
    native.videoBuffer.buffered = makeTimeRanges([[1.5, END], [12.0, 12.6], [12.9, 15.0], [16.0, 131.5]]);
    native.audioBuffer.buffered = makeTimeRanges([[1.045333, 11.8], [12.0, 131.9]]);
    f.video.buffered = makeTimeRanges([[1.5, END], [12.0, 12.6], [12.9, 15.0], [16.0, 131.5]]);
    const escalations: string[] = [];
    f.adapter.onError = e => { escalations.push(e.name); f.adapter.tryRecoverBufferedGap(e); };
    await vi.advanceTimersByTimeAsync(12000);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(12.91, 6);
  } finally { await f.close(); }
});

it.each([
  ['a fragment too short to play', [[1.5, END], [12.0, 12.2]], [[1.045333, 11.8], [12.0, 12.2]], 12.01],
  ['fragments shorter than 2 s ahead of a short live edge', [[1.5, END], [12.0, 12.8], [13.0, 13.3]],
    [[1.045333, 11.8], [12.0, 13.3]], 12.01],
] as const)('CONTROL: with only %s ahead, it is an entered gap landing on its next range', async (_label, video, audio, landing) => {
  const f = await fixture(11.6);
  try {
    native.videoBuffer.buffered = makeTimeRanges(video.map(r => [...r]));
    native.audioBuffer.buffered = makeTimeRanges(audio.map(r => [...r]));
    f.video.buffered = makeTimeRanges(video.map(r => [...r]));
    f.adapter.onError = e => { f.errors.push(e.name); f.adapter.tryRecoverBufferedGap(e); };
    await vi.advanceTimersByTimeAsync(9000);
    expect(f.errors).toEqual([]); expect(f.video.seekCount).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.errors).toEqual(['MediaGapUnrecoverableError']);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(landing, 6);
  } finally { await f.close(); }
});

// Review regressions: each shape recovers on main, and must still recover here.

// An append held in the reorder wait when the hole escalates. Entry no longer
// waits for it once a stall is detected; the check just before the jump must
// agree, or the player's permitted recovery fails and playback ends.
it('a permitted recovery is not refused by an append only waiting in the reorder wait', async () => {
  const f = await fixture(10.99, 30000);
  try {
    const ranges = makeTimeRanges([[1, 11], [15, 30]]);
    f.video.buffered = ranges; native.videoBuffer.buffered = ranges; native.audioBuffer.buffered = ranges;
    const recovered: boolean[] = [];
    f.adapter.onError = e => { f.errors.push(e.name); recovered.push(f.adapter.tryRecoverBufferedGap(e)); };
    const before = native.videoBuffer.appendedPayloads.length;
    f.adapter.appendChunk('video', segment('video', 132), 'video', 8n); await settle();
    expect(native.videoBuffer.appendedPayloads).toHaveLength(before);   // held in the reorder wait
    (f.adapter as any).handleWaiting();
    await vi.advanceTimersByTimeAsync(12000);
    expect(native.videoBuffer.appendedPayloads, 'still held when the hole escalated').toHaveLength(before);
    expect(f.errors).toEqual(['MediaGapUnrecoverableError']); expect(recovered).toEqual([true]);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(15.01, 5);
  } finally { await f.close(); }
});

// A playhead stopped behind a range while live media keeps arriving: each new
// range moves the landing to the newest edge. The deadline belongs to the stop.
it('media arriving ahead of a stranded playhead does not restart its wait', async () => {
  const f = await fixture(11.6);
  try {
    let video: [number, number][] = [[1.5, 11]], audio: [number, number][] = [[1.045333, 11]];
    const publish = () => {
      native.videoBuffer.buffered = makeTimeRanges(video); native.audioBuffer.buffered = makeTimeRanges(audio);
      f.video.buffered = makeTimeRanges(video);
    };
    publish();
    const recovered: boolean[] = [];
    f.adapter.onError = e => { f.errors.push(e.name); recovered.push(f.adapter.tryRecoverBufferedGap(e)); };
    for (let second = 0; second < 20 && f.jumps.length === 0; second++) {
      video = [...video, [12 + second, 12.75 + second]]; audio = [...audio, [12 + second, 12.75 + second]];
      publish();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(f.errors).toEqual(['MediaGapUnrecoverableError']); expect(recovered).toEqual([true]);
    expect(f.jumps).toHaveLength(1);
    expect(f.jumps[0].waitedMs).toBeLessThan(13000);
  } finally { await f.close(); }
});

// Short and long ranges alternate, so the chosen landing moves back and forth
// while every earlier one stays buffered.
it('a landing that moves back does not restart a stranded playhead\'s wait', async () => {
  const f = await fixture(11.6);
  try {
    let shared: [number, number][] = [[1.5, 11]];
    const publish = () => {
      const ranges = makeTimeRanges(shared);
      native.videoBuffer.buffered = ranges; native.audioBuffer.buffered = ranges; f.video.buffered = ranges;
    };
    publish();
    f.adapter.onError = e => { f.errors.push(e.name); f.adapter.tryRecoverBufferedGap(e); };
    for (let second = 0; second < 20 && f.jumps.length === 0; second++) {
      shared = [...shared, [12 + second, 12 + second + (second % 2 ? 0.25 : 0.75)]];
      publish();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(f.jumps).toHaveLength(1);
    expect(f.jumps[0].waitedMs).toBeLessThan(13000);
  } finally { await f.close(); }
});

// A wide jump needs the player's permission. Skipping a short range must not
// turn a hole the adapter can jump into one that ends playback without it.
it.each([['a finite stream', 30], ['a stream of undeclared duration', Infinity]] as const)(
  'a narrow hole followed by a short range takes the nearer landing, then the next: %s', async (_label, duration) => {
  const f = await fixture(10.99);
  try {
    (f.video as any).duration = duration;
    const ranges = makeTimeRanges([[1, 11], [11.5, 11.95], [13.8, 30]]);
    f.video.buffered = ranges; native.videoBuffer.buffered = ranges; native.audioBuffer.buffered = ranges;
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(11.51, 5);
    expect(f.jumps[0].holeSec).toBeCloseTo(0.5, 5);
    f.video.advancePlayback(11.94);
    await vi.advanceTimersByTimeAsync(6000);
    expect(f.errors).toEqual([]);
    expect(f.jumps).toHaveLength(2); expect(f.video.currentTime).toBeCloseTo(13.81, 5);
  } finally { await f.close(); }
});
