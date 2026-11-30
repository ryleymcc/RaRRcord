export type UploadProgress = {
  bytes:number; total:number; fraction:number; speed:number; controllable?:boolean;
  state:"uploading"|"retrying"|"reconnecting"|"paused"|"verifying"|"complete";
};

class UploadHttpError extends Error {
  constructor(readonly status:number, message:string, readonly retryAfter=0){super(message);}
}

async function transferRequest<T>(path:string, options?:RequestInit):Promise<T>{
  const result=await fetch("/api/ra/upload/"+path,{...options,cache:"no-store"});
  const data=await result.json<{error?:string}>().catch(()=>null);
  if(!result.ok)throw new UploadHttpError(result.status,data?.error??
    (result.status===413?"The proxy rejected this chunk. Ask an administrator to check its upload limit.":"Upload request failed ("+result.status+")."),
    Number(result.headers.get("retry-after")??0)*1000);
  if(!data)throw new Error("RaRRcord returned an invalid upload response.");
  return data as T;
}

export async function attachmentUploadConfig(){
  try{return await transferRequest<{files:number}>("config");}
  catch(error){if(error instanceof UploadHttpError && error.status===404)return null;throw error;}
}

type UploadStatus={
  id:string; size:number; chunkSize:number; concurrency:number; retries:number;
  hashes:Record<number,string>; receivedBytes:number; verified:boolean;
};

const resumePrefix="rarrcord-upload:";
function fingerprint(owner:string,channel:string,file:File){
  return resumePrefix+JSON.stringify([owner,channel,file.name,file.size,file.lastModified]);
}
function localGet(key:string){try{return localStorage.getItem(key);}catch{return null;}}
function localSet(key:string,value:string){try{localStorage.setItem(key,value);}catch{/* Private storage unavailable. */}}
function localRemove(key:string){try{localStorage.removeItem(key);}catch{/* Private storage unavailable. */}}
export function pendingUploads(owner:string,channel:string){
  try {
    return Object.keys(localStorage).filter(key=>key.startsWith(resumePrefix))
      .map(key=>JSON.parse(key.slice(resumePrefix.length)) as [string,string,string])
      .filter(entry=>entry[0]===owner && entry[1]===channel).map(entry=>entry[2]);
  }catch{return [];}
}
function makeKey(){
  const bytes=crypto.getRandomValues(new Uint8Array(28));
  return "da770001"+Array.from(bytes,byte=>byte.toString(16).padStart(2,"0")).join("");
}
let hashing=0;
const hashWaiters:(()=>void)[]=[];
async function sha256(blob:Blob,signal:AbortSignal){
  if(hashing>=2)await new Promise<void>(resolve=>hashWaiters.push(resolve));
  else hashing++;
  try{
    signal.throwIfAborted();
    const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",await blob.arrayBuffer()));
    return Array.from(bytes,byte=>byte.toString(16).padStart(2,"0")).join("");
  }finally{
    const next=hashWaiters.shift();
    if(next)next();
    else hashing--;
  }
}
function wait(ms:number,signal:AbortSignal){
  return new Promise<void>((resolve,reject)=>{
    if(signal.aborted){reject(signal.reason);return;}
    const abort=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(()=>{signal.removeEventListener("abort",abort);resolve();},ms);
    signal.addEventListener("abort",abort,{once:true});
  });
}

export function attachmentTransfer(owner:string,channel:string,file:File,report:(progress:UploadProgress)=>void){
  const storageKey=fingerprint(owner,channel,file);
  let key=localGet(storageKey)??makeKey();
  let controller=new AbortController();
  let paused=false,canceled=false;
  let wake:()=>void=()=>{};
  let uploaded=0,speed=0;
  let chunkRetries=5;
  const show=(state:UploadProgress["state"])=>report({
    bytes:uploaded,total:file.size,speed,state,controllable:true,
    fraction:state==="complete"?1:file.size?Math.min(.99,uploaded/file.size):0,
  });
  async function retry<T>(work:()=>Promise<T>,signal:AbortSignal,onRetry?:()=>void){
    for(let attempt=0;;attempt++){
      signal.throwIfAborted();
      try{return await work();}
      catch(error){
        signal.throwIfAborted();
        const transient=error instanceof TypeError || error instanceof UploadHttpError &&
          ([408,425,429].includes(error.status)||onRetry&&error.status===422||error.status>=500&&error.status!==507);
        if(!transient || attempt>=chunkRetries)throw error;
        onRetry?.();
        show(error instanceof TypeError?"reconnecting":"retrying");
        const header=error instanceof UploadHttpError?error.retryAfter:0;
        await wait(Math.max(Number.isFinite(header)?header:0,Math.min(15000,400*2**attempt)*(.5+Math.random())),signal);
      }
    }
  }
  async function run(signal:AbortSignal){
    localSet(storageKey,key);
    const json={method:"POST",headers:{"content-type":"application/json"},signal};
    const init=()=>retry(()=>transferRequest<UploadStatus>("init",{...json,body:JSON.stringify({
      id:key,channel,name:file.name,size:file.size,
    })}),signal);
    let status:UploadStatus;
    try{status=await init();}
    catch(error){
      if(!(error instanceof UploadHttpError)||error.status!==410)throw error;
      key=makeKey();localSet(storageKey,key);status=await init();
    }
    chunkRetries=status.retries;
    const count=Math.ceil(file.size/status.chunkSize);
    const slice=(index:number)=>file.slice(index*status.chunkSize,(index+1)*status.chunkSize);
    uploaded=status.receivedBytes;
    speed=0;
    show("uploading");
    const missing:number[]=[];
    for(let index=0;index<count;index++){
      signal.throwIfAborted();
      const hash=status.hashes[index];
      if(!hash)missing.push(index);
      else if(await sha256(slice(index),signal)!==hash)
        throw new Error("The reselected file differs from the original. Cancel the session or select the original file.");
    }
    let window=Math.min(2,status.concurrency), previous=0;
    let sampleTime=performance.now(),sampleBytes=uploaded;
    while(missing.length){
      const batch=missing.splice(0,window);
      let failed=false;
      const results=await Promise.allSettled(batch.map(async index=>{
        const blob=slice(index),checksum=await sha256(blob,signal);
        await retry(()=>transferRequest(status.id+"/chunks/"+index,{
          method:"PUT",signal,body:blob,headers:{"content-type":"application/octet-stream","x-chunk-sha256":checksum},
        }),signal,()=>{failed=true;});
        uploaded+=blob.size;
        const elapsed=performance.now()-sampleTime;
        if(elapsed>=250){
          speed=(uploaded-sampleBytes)*1000/elapsed;
          sampleBytes=uploaded;sampleTime=performance.now();
        }
        show("uploading");
      }));
      const rejection=results.find(result=>result.status==="rejected");
      if(rejection?.status==="rejected")throw rejection.reason;
      if(failed || previous>0 && speed>0 && speed<previous*.75)window=Math.max(1,window-1);
      else if(!previous || speed>=previous*.9)window=Math.min(window+1,status.concurrency);
      previous=speed;
    }
    show("verifying");
    for(;;){
      const result=await retry(()=>transferRequest<{attachment?:string}>(status.id+"/complete",{...json,body:"{}"}),signal);
      if(result.attachment){
        show("complete");
        const hex=key.slice(8,20)+"4"+key.slice(21,24)+"8"+key.slice(25,40);
        return {attachment:result.attachment,id:hex.slice(0,8)+"-"+hex.slice(8,12)+"-"+hex.slice(12,16)+"-"+hex.slice(16,20)+"-"+hex.slice(20)};
      }
      await wait(count<=2?250:1000,signal);
    }
  }
  return {
    async start(){
      for(;;){
        if(canceled)throw new DOMException("Upload canceled.","AbortError");
        if(paused)await new Promise<void>(resolve=>{wake=resolve;});
        if(canceled)throw new DOMException("Upload canceled.","AbortError");
        controller=new AbortController();
        try{return await run(controller.signal);}
        catch(error){if(!controller.signal.aborted)throw error;}
      }
    },
    pause(){paused=true;controller.abort();show("paused");},
    resume(){paused=false;wake();},
    async cancel(){
      canceled=true;paused=false;controller.abort();wake();
      for(let attempt=0;;attempt++){
        try{await transferRequest(key,{method:"DELETE"});break;}
        catch(error){
          if(error instanceof UploadHttpError && error.status===404)break;
          if(!(error instanceof UploadHttpError) || ![409,429].includes(error.status) || attempt>=5)throw error;
          await new Promise(resolve=>setTimeout(resolve,Math.max(error.retryAfter||0,300*2**attempt)));
        }
      }
      localRemove(storageKey);
    },
    consumed(){localRemove(storageKey);},
  };
}

// Uploads with progress. fetch() can't report upload progress, so this uses XMLHttpRequest.
export function uploadWithProgress(data:FormData,progress:(fraction:number)=>void):Promise<{attachment?:string}>{
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    xhr.open("POST","/api/ra/upload");
    xhr.upload.onprogress=event=>{if(event.lengthComputable)progress(event.loaded/event.total);};
    xhr.onload=()=>{
      let body:{error?:string;attachment?:string}={};
      try{body=JSON.parse(xhr.responseText);}catch{body={error:"RaRRcord didn't respond. Reload the page, and sign in again if asked."};}
      if(xhr.status>=200&&xhr.status<300&&!body.error)resolve(body);
      else reject(new Error(body.error||"Upload failed."));
    };
    xhr.onerror=()=>reject(new Error("Failed to fetch"));
    xhr.send(data);
  });
}
export const isImage=(name:string)=>/\.(png|gif|jpe?g|webp)$/i.test(name);
export function typingText(names:string[]){
  if(!names.length)return "";
  if(names.length===1)return names[0]+" is typing";
  if(names.length===2)return names[0]+" and "+names[1]+" are typing";
  if(names.length===3)return names[0]+", "+names[1]+" and "+names[2]+" are typing";
  return "Several people are typing";
}
