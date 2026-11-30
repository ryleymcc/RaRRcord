import {backgroundGradients,type BackgroundGradient} from "../lib/backgrounds.ts";
export type Person = {id:string; name:string; username:string; avatar?:boolean; role:string; state?:string; status:string; lastOnline?:number};
export type Channel = {id:string; server:string|null; kind:string; name:string; category:string; description:string; permission:string; position:number; unread:number;allowed?:string[]};
export type DirectMessage = Channel & {
  kind:"dm";
  lastMessage:number;
  readThrough:number;
  participants:Pick<Person,"id"|"name"|"username"|"avatar"|"status">[];
};
export type Server = {id:string; name:string; icon?:string; picture?:string|null; background?:string|null; background_fill?:string; background_dim?:number};
// The version tag changes whenever the picture does, so a new upload is not hidden by the browser cache.
export const serverPictureUrl=(id:string,version:string)=>"/api/ra/servericon?key="+encodeURIComponent(id)+"&v="+encodeURIComponent(version);
// The app logo replaces the "R" mark in the server rail and the browser tab icon.
export const appLogoUrl=(version:string)=>"/api/ra/applogo?v="+encodeURIComponent(version);
export const serverBackgroundUrl=(id:string,version:string)=>"/api/ra/serverbackground?key="+encodeURIComponent(id)+"&v="+encodeURIComponent(version);
// The CSS background for a server's chat area, or undefined when it has none. The chat colour is laid
// over the image or fill at the chosen strength, so messages stay readable.
export function serverBackground(server:Pick<Server,"id"|"background"|"background_fill"|"background_dim">|undefined){
  if(!server)return undefined;
  const fill=server.background_fill??"";
  const gradient=fill.startsWith("preset:")?backgroundGradients[fill.slice(7) as BackgroundGradient]:undefined;
  const colour=/^#[0-9a-f]{6}$/i.test(fill)?fill:undefined;
  if(!server.background&&!gradient&&!colour)return undefined;
  const dim=Math.min(90,Math.max(0,server.background_dim??60));
  const veil="rgb(49 51 56 / "+dim+"%)";
  const layers=["linear-gradient("+veil+","+veil+")"];
  if(server.background)layers.push('url("'+serverBackgroundUrl(server.id,server.background)+'") center / cover no-repeat');
  if(gradient)layers.push(gradient);
  return layers.join(",")+" "+(colour??"var(--base)");
}
export type Message = {client_message_id?:string|null; id:number; uid:string; name:string; username:string; has_avatar:boolean; body:string; created:number; edited?:number; deleted:number; pinned:number; reply?:number; replyPreview?:ReplyPreview|null; attachment?:string; filename?:string; reactions?:string; my_reactions?:string};
export type ReplyPreview = Pick<Message,"uid"|"name"|"username"|"has_avatar"|"body"|"filename">;
export type Preferences = {
  input:string; output:string; camera:string; sensitivity:number; noise:boolean; echo:boolean; gain:boolean;
  ptt:boolean; key:string; screenQuality:"smooth"|"maximum"|"custom"; resolution:string; bitrate:number; codec:string; mode:string; notifications:boolean; compact:boolean; voiceSounds:boolean;
  pingSounds:boolean;
  // Unset means "strong", or "off" when an older saved setting had noise turned off.
  suppression?:"strong"|"standard"|"browser"|"off"; voiceGate?:boolean;
  // Opus bitrate for your microphone. Unset means "high" (64 Kbps).
  voiceQuality?:"high"|"studio"|"saver";
  // Send call media only through the TURN relay, so other people never see this device's IP address.
  hideIp?:boolean;
  // Show each person's connection ping next to their name. Unset means shown.
  showPing?:boolean;
  // Lines spoken on this device when a particular person joins your voice room.
  joinAnnouncements?:{user:string;text:string}[];
};
export const defaults:Preferences={input:"",output:"",camera:"",sensitivity:3,noise:true,echo:true,gain:true,ptt:false,key:"Space",screenQuality:"smooth",resolution:"1080x60",bitrate:8000,codec:"auto",mode:"motion",notifications:false,compact:false,voiceSounds:true,pingSounds:true};
export const qualities=["480x30","720x30","720x60","1080x30","1080x60","1080x120","1080x144","1440x30","1440x60","1440x144","2160x30","2160x60"];
export class RequestError extends Error {
  constructor(message:string,readonly status:number){super(message);}
}
export async function request<T>(path:string, input?:object | FormData):Promise<T> {
  const response=await fetch("/api/ra/"+path, input===undefined ? {cache:"no-store"} : {
    method:"POST",headers:input instanceof FormData?undefined:{"content-type":"application/json"},body:input instanceof FormData?input:JSON.stringify(input),
  });
  const data=await response.json().catch(()=>({error:"RaRRcord received an unexpected response. Please try again."})) as T & {error?:string};
  if (!response.ok || data?.error) throw new RequestError(data?.error || "Request failed.",response.status);
  if (path==="session" && data && typeof data==="object" && response.headers.get("x-rarrcord-realtime")==="1") {
    Object.assign(data,{realtime:true});
  }
  return data;
}
