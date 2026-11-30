export type MessageLinkTarget = {channel:string;id:number};
const messageAddress=(channel:string,id:number)=>encodeURIComponent(channel)+"/"+id;
const messageFragment="#chat/";

export function messageLink(channel:string,id:number){
  return messageFragment+messageAddress(channel,id);
}

export function messageLinkPath(channel:string,id:number){
  return "/?"+new URLSearchParams({message:messageAddress(channel,id)});
}

export function parseMessageLink(hash:string){
  return hash.startsWith(messageFragment)?parseMessageQuery(hash.slice(messageFragment.length)):undefined;
}

export function parseMessageQuery(value:string|null|undefined):MessageLinkTarget|undefined{
  const match=/^([^/]+)\/([1-9]\d*)$/.exec(value??"");
  if(!match)return;
  const id=Number(match[2]);
  if(!Number.isSafeInteger(id))return;
  try{
    const channel=decodeURIComponent(match[1]);
    if(channel.length<=64)return {channel,id};
  }catch{
    return;
  }
}

type WebLink = {text:string;url:URL};
type MessageLinkPart = {text:string;target?:undefined;url?:undefined} |
  {text:string;target:MessageLinkTarget;url?:undefined} |
  (WebLink & {target?:undefined});

export const webLinkPattern=/(?<![\p{L}\p{N}_/@])https?:\/\/[^\s<>"'\x60]+/giu;

const openingBracket:Record<string,string>={")":"(","]":"[","}":"{"};

function trimLinkPunctuation(candidate:string){
  const unmatched=new Set<number>();
  const stack:string[]=[];
  for(let i=0;i<candidate.length;i++){
    const char=candidate[i];
    if("([{".includes(char))stack.push(char);
    else if(Object.hasOwn(openingBracket,char)){
      if(stack.at(-1)===openingBracket[char])stack.pop();
      else unmatched.add(i);
    }
  }
  let end=candidate.length;
  while(end>0&&(/[.,!?;:]/.test(candidate[end-1])||unmatched.has(end-1)))end--;
  return candidate.slice(0,end);
}

export function splitMessageLinks(text:string,origin:string):MessageLinkPart[]{
  const parts:MessageLinkPart[]=[];
  let end=0;
  for(const match of text.matchAll(webLinkPattern)){
    const candidate=trimLinkPunctuation(match[0]);
    let url:URL;
    try{url=new URL(candidate);}catch{continue;}
    if(url.username||url.password||candidate.includes("\\"))continue;
    const target=url.origin===origin&&url.pathname==="/"?
      url.hash&&!url.search?parseMessageLink(url.hash):
      !url.hash&&url.searchParams.size===1?parseMessageQuery(url.searchParams.get("message")):undefined
      :undefined;
    if(match.index>end)parts.push({text:text.slice(end,match.index)});
    parts.push(target?{text:candidate,target}:{text:candidate,url});
    end=match.index+candidate.length;
  }
  if(end<text.length)parts.push({text:text.slice(end)});
  return parts;
}
