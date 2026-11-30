"use client";
import { Fragment,memo,useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState, type CSSProperties, type ClipboardEvent, type FormEvent, type HTMLAttributes, type ReactNode } from "react";
import { AudioLines, Expand, HeadphoneOff, LayoutGrid, Maximize2, MonitorOff, PhoneOff, VideoOff, Volume2, VolumeX, Eye, EyeOff, ChevronDown, ChevronRight, CircleHelp, Copy, CornerUpLeft, Ellipsis, Flag, Headphones, Hash, Link2, LockKeyhole, LogOut, Menu, MessageCircle, MessageSquare, Mic, MicOff, MonitorUp, Paperclip, ArrowDown, Download, FileText, Pencil, Pin, Plus, Reply, Search, Send, Settings, Signal as SignalBars, UserPlus, Shield, Smile, SmilePlus, Trash2, Users, Video, X } from "lucide-react";
import { formatDistanceStrict } from "date-fns";
import { ConfirmHost, Modal, confirmAction } from "./dialog";
import AppearanceSettings from "./appearance-settings";
import PasswordSettings from "./password-settings";
import MusicPlayer from "./music-player";
import { useSlashCommands } from "./slash-commands";
import { friendlyError } from "./friendly-error";
import { useMedia } from "./use-media";
import { useBestFit } from "./fit-grid";
import QuickSwitcher from "./quick-switcher";
import ModerateMember, { timeLeft } from "./moderate-member";
import { attachmentTransfer, attachmentUploadConfig, isImage, pendingUploads, typingText, uploadWithProgress, type UploadProgress } from "./upload";
import { videoContentType } from "../lib/video-attachments";
import { cleanAnnouncements, joinAnnouncement, playChatPing, playVoiceCue, prepareChatPing, speakAnnouncement } from "./voice-sounds";
import { canBoost, route, setGain, type Route, loadScreenPreview, loadVolumes, maxVolume, saveScreenPreview, setVolume, streamVolumeKey } from "./user-volume";
import { accountPreferences, loadMediaDevices, saveMediaDevices, type MediaDevicePreferences } from "./media-device-preferences";
import { voiceQualities, voiceQuality } from "./voice-quality";
import { microphoneConstraints, preloadVoice, processVoice, suppressionMode, suppressionModes, type VoiceProcessor } from "./noise-suppression";
import { VoiceSession, codecs, iceServers, type Call, type Feed, type Metrics, type Participant, type Signal } from "./rtc";
import { request, RequestError, defaults, qualities, appLogoUrl, serverPictureUrl, serverBackground, type Channel, type DirectMessage, type Message, type Person, type Preferences, type ReplyPreview, type Server } from "./ra-client";
import { everyoneMention, inlineMarkdown, mentionAppliesTo, mentionAtCursor, mentionsUser, splitMentions } from "../lib/chat-mentions";
import { messageLink, messageLinkPath, parseMessageLink, parseMessageQuery, splitMessageLinks, webLinkPattern, type MessageLinkTarget } from "../lib/message-links";
import Admin from "./ra-admin";
import { DiagnosticCharts, WebRtcInternals } from "./diagnostic-charts";
import { diagnosticSample, type DiagnosticSample } from "./diagnostic-data";
import EmojiPicker from "./emoji-picker";
import { RealtimeClient, type ConnectionStatus } from "./realtime";
import type { ClientPayloads, Metrics as SocketMetrics, ServerEvent } from "../lib/realtime-protocol";

type Workspace={servers:Server[]; channels:Channel[]; logo?:string|null; people:Person[]; settings:{key:string;value:string}[];prefs:Partial<Preferences>;moderates?:string[];timeouts?:{server:string;uid:string;timeout:number}[]};
type Auth={user:Person|null;active:boolean;ownerConfigured?:boolean;realtime?:boolean};
type PendingMessage=Message&{channel:string;failed?:boolean};
type MentionPerson=Pick<Person,"id"|"name"|"username"|"avatar">;
const everyoneSuggestion:MentionPerson={id:"",name:"Everyone",username:everyoneMention};
type History={messages:Message[];cursor:number};
type Notice={id:number;channel:string;channelName:string;sender:string;mentioned:boolean};
type RoomMember={channel:string;uid:string;name:string;has_avatar:boolean;cam:number;screen:number;joined?:number};
type Update={messages?:Message[];cursor?:number;notices?:Notice[];noticeCursor?:number;typing?:{name:string}[];voice?:Participant[]|null;signals?:Signal[];rooms?:RoomMember[];room?:string;moved?:boolean;directMessages?:DirectMessage[]};
const day=(v:number)=>new Date(v).toLocaleDateString(undefined,{weekday:"long",month:"long",day:"numeric"});
const clock=(v:number)=>new Date(v).toLocaleTimeString(undefined,{hour:"numeric",minute:"2-digit"});
const initials=(s:string)=>s.trim().split(/\s+/).slice(0,2).map(x=>x[0]).join("").toUpperCase();
const statuses=[["online","Online"],["idle","Idle"],["dnd","Do not disturb"],["offline","Invisible"]] as const;
const statusLabel=(s:string)=>statuses.find(x=>x[0]===s)?.[1]??s;
function lastOnlineLabel(lastOnline:number|undefined,now:number){
  if(!lastOnline || !Number.isFinite(lastOnline))return null;
  if(now-lastOnline<60_000)return "Last online just now";
  return "Last online "+formatDistanceStrict(lastOnline,now,{addSuffix:true,roundingMethod:"floor"});
}
const avatarUrl=(id:string)=>"/api/ra/avatar?key="+encodeURIComponent(id);
function Avatar({name,uid,has,status}:{name:string;uid:string;has?:boolean;status?:string}){
  const color=[...uid].reduce((sum,c)=>sum+c.charCodeAt(0),0)%6;
  return <span className={"avatar hue-"+color}>{has?<img src={avatarUrl(uid)} alt=""/>:initials(name)}{status&&<i className={"presence "+status} title={statusLabel(status)}/>}</span>;
}
const dmName=(dm:DirectMessage)=>dm.participants.map(p=>p.name).join(", ")||dm.name;
const badgeCount=(count:number)=>count>99?"99+":count;
function ConversationAvatar({dm,presence=false}:{dm:DirectMessage;presence?:boolean}){
  const person=dm.participants.length===1?dm.participants[0]:undefined;
  return person?<Avatar name={person.name} uid={person.id} has={person.avatar} status={presence?person.status:undefined}/>
    :<span className="avatar dm-group-avatar"><Users size={18}/></span>;
}
function ConversationList({threads,selected,open}:{threads:DirectMessage[]|null;selected:string;open:(dm:DirectMessage)=>void}){
  return <nav className="channel-list dm-list" aria-label="Conversations">
    <h2>Conversations</h2>
    {!threads&&<p>Loading conversations…</p>}
    {threads?.length===0&&<p>Your conversations will appear here.</p>}
    {threads?.map(dm=><button type="button" key={dm.id} className={"channel dm-thread"+(selected===dm.id?" selected":"")+(dm.unread?" unread":"")}
      aria-current={selected===dm.id||undefined} aria-label={dmName(dm)+(dm.unread?", "+dm.unread+" unread":"")} onClick={()=>open(dm)}>
      <ConversationAvatar dm={dm} presence/><span>{dmName(dm)}</span>{dm.unread>0&&<b className="badge" aria-hidden="true">{badgeCount(dm.unread)}</b>}
    </button>)}
  </nav>;
}
// Connection quality from a person's round trip to the server, banded like Discord's signal icon.
function pingLevel(ms:number){return ms<100?"good":ms<200?"fair":"poor";}
function Ping({ms}:{ms?:number}){
  if(ms===undefined)return null;
  const level=pingLevel(ms),bars=level==="good"?3:level==="fair"?2:1;
  const quality=level==="good"?"Good":level==="fair"?"Fair":"Poor";
  return <span className={"ping "+level} role="img" aria-label={"Ping "+ms+" milliseconds, "+quality.toLowerCase()+" connection"} title={quality+" connection · "+ms+" ms ping"}>
    <svg viewBox="0 0 11 10" width="11" height="10" aria-hidden="true">{[4,7,10].map((h,i)=><rect key={i} x={i*4} y={10-h} width="3" height={h} rx="1" className={i<bars?"on":undefined}/>)}</svg>
    <span aria-hidden="true">{ms>999?"999+":ms}<small>ms</small></span>
  </span>;
}
type VoiceMember={uid:string;name:string;avatar:boolean;live:boolean;cam:boolean;speaking:boolean};
// Dragging a person between voice rooms carries their user id under this type.
const voiceMoveType="application/x-rarrcord-voice-member";
function VoiceMembers({members,movable,dropProps,manage,pings}:{members:VoiceMember[];movable:boolean;dropProps?:HTMLAttributes<HTMLElement>;manage?:(uid:string)=>void;pings?:ReadonlyMap<string,number>}){
  if(!members.length)return null;
  return <ul className="voice-members" aria-label="In this voice room" {...dropProps}>{members.map(m=><li key={m.uid} className={(m.speaking?"speaking":"")+(movable?" movable":"")}
    draggable={movable||undefined} title={movable?"Drag to another voice room to move "+m.name:undefined}
    onDragStart={movable?e=>{e.dataTransfer.setData(voiceMoveType,m.uid);e.dataTransfer.setData("text/plain",m.name);e.dataTransfer.effectAllowed="move";}:undefined}
    onContextMenu={manage?e=>{e.preventDefault();manage(m.uid);}:undefined}>
    <Avatar name={m.name} uid={m.uid} has={m.avatar}/><span>{m.name}</span>{m.cam&&<Video size={13} aria-label="Camera on"/>}{m.live&&<b className="live-tag">LIVE</b>}<Ping ms={pings?.get(m.uid)}/>
  </li>)}</ul>;
}
// How long a voice room's call has been going, ticking every second like Discord's channel timer.
function CallTimer({since}:{since:number}){
  const [now,setNow]=useState(()=>Date.now());
  useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[]);
  const total=Math.max(0,Math.floor((now-since)/1000));
  const h=Math.floor(total/3600), m=Math.floor(total/60)%60, sec=total%60;
  const two=(n:number)=>String(n).padStart(2,"0");
  return <time className="call-timer" aria-label="Call length">{h?h+":"+two(m):m}:{two(sec)}</time>;
}
type RowActions={action:(kind:string,m:Message,extra?:object)=>Promise<void>;reply:(m:Message)=>void;pick:(m:Message)=>void;edit:(m:Message)=>void;menu:(id:number|null)=>void;jump:(id:number,loadContext?:boolean)=>void;copyLink:(channel:string,id:number)=>void;remove:(m:Message)=>void;report:(m:Message)=>void};
type LinkContext={origin:string;channels:ReadonlyMap<string,Channel>};
const snippet=(text:string)=>text.replace(/\x60\x60\x60[\s\S]*?(\x60\x60\x60|$)/g,"[code]").replace(/\s+/g," ").trim().slice(0,120);
function navigateToMessage(channel:string,id:number){
  const hash=messageLink(channel,id);
  if(location.hash===hash)window.dispatchEvent(new HashChangeEvent("hashchange"));
  else location.hash=hash;
}
function MessageLinkChip({target,channel}:{target:MessageLinkTarget;channel?:Channel}){
  const Icon=channel?.kind==="voice"?Volume2:channel?.kind==="private"?LockKeyhole:channel?.kind==="dm"?MessageSquare:channel?Hash:Link2;
  return <a className="message-link-chip" href={messageLinkPath(target.channel,target.id)}
    aria-label={channel?"Jump to a message in "+channel.name:"Open message link"} onClick={event=>{
      if(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
      event.preventDefault();navigateToMessage(target.channel,target.id);
    }}>
    <Icon size={17} aria-hidden="true"/><span>{channel?.name??"Message link"}</span>
    <ChevronRight size={12} aria-hidden="true"/><MessageCircle size={15} aria-hidden="true"/>
  </a>;
}
function focusMessage(target:HTMLElement){
  target.focus({preventScroll:true});
  target.scrollIntoView({block:"center",behavior:matchMedia("(prefers-reduced-motion: reduce)").matches?"auto":"smooth"});
  target.classList.remove("flash");void target.offsetWidth;target.classList.add("flash");
}
function replyPreview(message:Message):ReplyPreview|null{
  if(message.deleted)return null;
  const {uid,name,username,has_avatar,body,filename}=message;
  return {uid,name,username,has_avatar,body:body.slice(0,500),filename};
}
function updateReplyPreview(message:Message,changed:Map<number,Message>){
  const original=message.reply?changed.get(message.reply):undefined;
  return original?{...message,replyPreview:replyPreview(original)}:message;
}
// A row only re-renders when its message, its neighbour, its menu or the viewer changes, not on every poll.
function serial(){
  let tail:Promise<unknown>=Promise.resolve();
  return <T,>(job:()=>Promise<T>)=>{const next=tail.then(job);tail=next.catch(()=>{});return next;};
}
// The copy of a just-sent message that shows until the server's own copy arrives.
function pendingMessage(person:Person,channel:string,body:string,reply:Message|null):Message&{channel:string}{
  const now=Date.now();
  return {id:-now-Math.random(),channel,uid:person.id,name:person.name,username:person.username,has_avatar:!!person.avatar,body,created:now,deleted:0,pinned:0,reply:reply?.id,replyPreview:reply&&replyPreview(reply)};
}
const MessageRow=memo(function MessageRow({m,channel,links,previous,replyTo=m.replyPreview,me,username,admin,menuOpen,unreadStart=false,actions}:{m:Message;channel:string;links:LinkContext;previous?:Message;replyTo?:ReplyPreview|null;me?:string;username?:string;admin:boolean;menuOpen:boolean;unreadStart?:boolean;actions:RowActions}){
  const newDay=!previous||day(previous.created)!==day(m.created);
  const joined=!unreadStart&&!m.reply&&!!previous&&!newDay&&previous.uid===m.uid&&m.created-previous.created<240000;
  const reacts=Object.entries(m.reactions?JSON.parse(m.reactions) as Record<string,number>:{});
  const mine=new Set<string>(m.my_reactions?JSON.parse(m.my_reactions):[]);
  const press=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const mineMessage=me===m.uid;
  const mentioned=!!username&&mentionsUser(m.body,username);
  const replyForMe=!!me&&replyTo?.uid===me;
  const close=()=>actions.menu(null);
  return <div className="message-row" style={{containIntrinsicSize:joined?"auto 28px":"auto 72px"}}>
    {newDay&&<div className="date-divider"><span>{day(m.created)}</span></div>}
    {unreadStart&&<div className="unread-divider" role="separator"><span>New messages</span></div>}
    <article id={"msg-"+m.id} tabIndex={-1} className={"message"+(joined?" joined":"")+(menuOpen?" menu-open":"")+(m.reply?" is-reply":"")+(!mineMessage&&(mentioned||replyForMe)?" for-you":"")} aria-label={"Message by "+m.name+(!mineMessage?(mentioned?", mentions you":replyForMe?", replies to you":""):"")}
      onContextMenu={event=>{if((event.target as HTMLElement).closest("a,img,pre,code"))return;event.preventDefault();actions.menu(m.id);}}
      onPointerDown={event=>{if(event.pointerType!=="touch")return;press.current=setTimeout(()=>actions.menu(m.id),450);}}
      onPointerUp={()=>clearTimeout(press.current)} onPointerMove={()=>clearTimeout(press.current)} onPointerCancel={()=>clearTimeout(press.current)}>
      {m.reply&&(replyTo?<a className="reply-preview" href={messageLink(channel,m.reply)} onClick={event=>{
        if(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
        event.preventDefault();actions.jump(m.reply!);
      }}>
        <CornerUpLeft size={13} aria-hidden="true"/><Avatar name={replyTo.name} uid={replyTo.uid} has={replyTo.has_avatar}/><b title={"@"+replyTo.username}>{replyTo.name}</b><span>{replyTo.body?snippet(replyTo.body):replyTo.filename??"Attachment"}</span>
      </a>:<div className="reply-preview unavailable"><CornerUpLeft size={13} aria-hidden="true"/><span>Original message unavailable</span></div>)}
      {!joined&&<Avatar name={m.name} uid={m.uid} has={m.has_avatar}/>}
      <div className="message-content">
        {!joined&&<div className="byline"><strong title={"@"+m.username}>{m.name}</strong><time dateTime={new Date(m.created).toISOString()} title={new Date(m.created).toLocaleString()}>{clock(m.created)}</time>{!!m.edited&&<span className="edited">(edited)</span>}{!!m.pinned&&<span className="tag">Pinned</span>}<span className="handle">@{m.username}</span></div>}
        {m.body&&<div className="text-body">{markdown(m.body,links,username)}{!!m.edited&&joined&&<small> (edited)</small>}</div>}
        {m.attachment&&<Attachment message={m}/>}
        {reacts.length>0&&<div className="reaction-row">{reacts.map(([emoji,count])=><button key={emoji} type="button" aria-pressed={mine.has(emoji)} aria-label={emoji+" "+count+(mine.has(emoji)?", you reacted":"")} onClick={()=>void actions.action("react",m,{emoji,remove:mine.has(emoji)})}>{emoji} {count}</button>)}</div>}
      </div>
      <div className="message-tools" role="toolbar" aria-label="Message actions">
        <button type="button" aria-label="Add reaction" title="Add reaction" onClick={()=>actions.pick(m)}><SmilePlus size={17}/></button>
        <button type="button" aria-label="Reply" title="Reply" onClick={()=>actions.reply(m)}><Reply size={17}/></button>
        {mineMessage&&m.body&&<button type="button" aria-label="Edit" title="Edit" onClick={()=>actions.edit(m)}><Pencil size={16}/></button>}
        <button type="button" aria-label="More actions" title="More" aria-haspopup="menu" aria-expanded={menuOpen} onClick={()=>actions.menu(menuOpen?null:m.id)}><Ellipsis size={17}/></button>
      </div>
      {menuOpen&&<div className="message-menu" role="menu" aria-label={"Actions for message by "+m.name} onKeyDown={event=>{if(event.key==="Escape"){event.stopPropagation();close();}}}>
        <button role="menuitem" autoFocus onClick={()=>{close();actions.pick(m);}}><SmilePlus size={16}/>Add reaction</button>
        <button role="menuitem" onClick={()=>{close();actions.reply(m);}}><Reply size={16}/>Reply</button>
        {mineMessage&&m.body&&<button role="menuitem" onClick={()=>{close();actions.edit(m);}}><Pencil size={16}/>Edit message</button>}
        {m.body&&<button role="menuitem" onClick={()=>{close();void navigator.clipboard?.writeText(m.body).catch(()=>{});}}><Copy size={16}/>Copy text</button>}
        {m.id>0&&<button role="menuitem" onClick={()=>{close();actions.copyLink(channel,m.id);}}><Link2 size={16}/>Copy message link</button>}
        {(mineMessage||admin)&&<button role="menuitem" onClick={()=>{close();void actions.action("pin",m);}}><Pin size={16}/>{m.pinned?"Unpin":"Pin"}</button>}
        {!mineMessage&&<button role="menuitem" onClick={()=>{close();actions.report(m);}}><Flag size={16}/>Report</button>}
        {(mineMessage||admin)&&<button role="menuitem" className="danger" onClick={()=>{close();actions.remove(m);}}><Trash2 size={16}/>Delete message</button>}
      </div>}
    </article>
  </div>;
});
function IconButton({label,children,onClick,active=false,disabled=false,danger=false}:{label:string;children:ReactNode;onClick:()=>void;active?:boolean;disabled?:boolean;danger?:boolean}){
  return <button type="button" className={"icon-button"+(active?" active":"")+(danger?" danger":"")} title={label} aria-label={label} aria-pressed={active} onClick={onClick} disabled={disabled}>{children}</button>;
}
const inlineContent=new RegExp("("+webLinkPattern.source+"|"+inlineMarkdown.source.slice(1,-1)+")","giu");
function inline(text:string,links:LinkContext,previews:Map<string,URL>,username?:string) {
  const renderMentions=(prose:string)=>splitMentions(prose).map((part,i)=>i%2?
    <span key={i} className={"mention"+(username&&mentionAppliesTo(part,username)?" mention-self":"")}>{part}</span>:part);
  const renderProse=(prose:string)=>prose.includes("://")?splitMessageLinks(prose,links.origin).map((part,i)=>{
    if(part.target)return <MessageLinkChip key={i} target={part.target} channel={links.channels.get(part.target.channel)}/>;
    if(part.url){
      const {href}=part.url;
      if(previews.size<3)previews.set(href,part.url);
      return <a key={i} className="web-link" href={href} target="_blank" rel="noopener noreferrer">{part.text}</a>;
    }
    return <Fragment key={i}>{renderMentions(part.text)}</Fragment>;
  }):renderMentions(prose);
  return text.split(inlineContent).map((part,i)=>{
    if(i%2===0||/^https?:\/\//i.test(part))return <Fragment key={i}>{renderProse(part)}</Fragment>;
    if(part.startsWith("**"))return <strong key={i}>{renderProse(part.slice(2,-2))}</strong>;
    if(part.startsWith("_"))return <em key={i}>{renderProse(part.slice(1,-1))}</em>;
    return <code key={i}>{part.slice(1,-1)}</code>;
  });
}
function markdown(text:string,links:LinkContext,username?:string){
  const parts=text.split(/\x60\x60\x60/);
  const previews=new Map<string,URL>();
  const content=parts.map((part,i)=>{
    // Newlines touching a code fence belong to the fence, not to the text around it.
    if(i%2===0){
      let prose=part;
      if(i>0)prose=prose.replace(/^\r?\n/,"");
      if(i<parts.length-1)prose=prose.replace(/\r?\n$/,"");
      return prose&&<span key={i}>{inline(prose,links,previews,username)}</span>;
    }
    const start=part.indexOf("\n");
    const body=(start<0?part:part.slice(start+1)).replace(/\r?\n$/,"");
    return <pre key={i}><code>{body.split(/(".*?"|'.*?'|\/\/[^\n]*|\b(?:const|let|function|return|if|else|class|import|export|async|await|true|false|null|def|print)\b|\b\d+\b)/g).map((s,j)=>j%2?<span className="syntax" key={j}>{s}</span>:s)}</code></pre>;
  });
  return <>{content}{previews.size>0&&<div className="web-link-previews">
    {Array.from(previews.values(),url=><a key={url.href} className="web-link-preview" href={url.href}
      target="_blank" rel="noopener noreferrer">
      <Link2 size={16} aria-hidden="true"/>
      <span><strong>{url.host}</strong>{url.pathname!=="/"&&<small>{url.pathname}</small>}</span>
    </a>)}
  </div>}</>;
}
function Media({feed,deaf,output,volume,video}:{feed:Feed;deaf:boolean;output:string;volume:number;video:boolean}){
  const element=useRef<HTMLMediaElement|null>(null);
  const routed=useRef<Route|null>(null);
  const level=useRef(volume);
  const [ready,setReady]=useState(0);
  // Attach the stream only when it changes: reassigning srcObject restarts playback on every slider move.
  useEffect(()=>{
    const el=element.current;
    if(!el)return;
    el.srcObject=feed.stream;
    void el.play().catch(()=>{});
  },[feed.stream]);
  useEffect(()=>{
    const el=element.current;
    if(output && el && "setSinkId" in el)void (el as HTMLMediaElement & {setSinkId(id:string):Promise<void>}).setSinkId(output).catch(()=>{});
  },[output]);
  // Hearing someone goes through a gain node (see user-volume.ts); the element only plays it itself where Web Audio can't.
  useEffect(()=>{
    const el=element.current;
    if(!el)return;
    const r=deaf?null:route(feed.stream,output,()=>setReady(n=>n+1));
    routed.current=r;
    if(r)setGain(r,level.current);
    el.muted=deaf||!!r; el.volume=r?1:Math.min(1,level.current);
    return ()=>{r?.release();routed.current=null;};
  },[feed.stream,output,deaf,ready]);
  useEffect(()=>{
    level.current=volume;
    const el=element.current;
    if(routed.current)setGain(routed.current,volume);
    else if(el)el.volume=Math.min(1,volume);
  },[volume]);
  return video?<video autoPlay playsInline muted ref={node=>{element.current=node;}}/>:<audio autoPlay muted ref={node=>{element.current=node;}}/>;
}
// Your own volume for one person (or their stream): 0–200%, remembered in this browser. The speaker icon mutes them for you only.
function VolumeControl({label,value,output,change}:{label:string;value:number;output:string;change:(v:number)=>void}){
  const last=useRef(value>0?value:1);
  const top=canBoost(output)?maxVolume:1;
  const percent=Math.round(value*100);
  return <span className="volume">
    <button type="button" className="volume-mute" aria-label={(value===0?"Unmute ":"Mute ")+label+" for you"} title={value===0?"Unmute for you":"Mute for you"} aria-pressed={value===0}
      onClick={()=>{if(value===0)change(last.current);else{last.current=value;change(0);}}}>{value===0?<VolumeX size={15}/>:<Volume2 size={15}/>}</button>
    <input type="range" min={0} max={top} step={0.05} value={Math.min(value,top)} aria-label={label} aria-valuetext={percent+"%"}
      onChange={e=>{const v=+e.target.value;if(v>0)last.current=v;change(v);}} onDoubleClick={()=>change(1)}/>
    <output className="volume-value">{percent}%</output>
  </span>;
}
// One person or screen on the call stage. Video fills the tile; name, actions and fullscreen sit on top.
function StageTile({name,uid,avatar=false,speaking=false,screen=false,live=false,stream,mirror=false,deaf,output,volume,actions,ping}:{name:string;uid:string;avatar?:boolean;speaking?:boolean;screen?:boolean;live?:boolean;stream?:MediaStream;mirror?:boolean;deaf:boolean;output:string;volume:number;actions?:ReactNode;ping?:number}){
  const tile=useRef<HTMLDivElement>(null);
  return <div ref={tile} className={"stage-tile"+(screen?" screen":"")+(stream?" has-video":"")+(speaking?" speaking":"")+(mirror?" mirror":"")}>
    {stream?<Media feed={{key:uid,peer:uid,kind:screen?"screen":"cam",stream}} deaf={deaf} output={output} volume={volume} video/>:<Avatar name={name.replace(/ \(you\)$/,"")} uid={uid} has={avatar}/>}
    <div className="tile-label">{screen?<MonitorUp size={14}/>:null}<span>{name}</span>{live&&<b className="live-tag">LIVE</b>}<Ping ms={ping}/></div>
    <div className="tile-actions">{actions}
      {stream&&<button type="button" aria-label={"Full screen: "+name} title="Full screen" onClick={()=>{if(document.fullscreenElement)void document.exitFullscreen();else void tile.current?.requestFullscreen().catch(()=>{});}}><Expand size={15}/></button>}
    </div>
  </div>;
}
function Diagnostics({call,latency,errors,socket}:{call:Call|null;latency:number|null;errors:{time:number;text:string}[];socket?:RealtimeClient}){
  const [telemetry,setTelemetry]=useState<{call:Call;records:Metrics[];samples:DiagnosticSample[]}>();
  const records=telemetry?.call===call?telemetry.records:[];
  const samples=telemetry?.call===call?telemetry.samples:[];
  const [probe,setProbe]=useState("Unchecked");
  const [socketMetrics,setSocketMetrics]=useState<SocketMetrics>();
  const [socketLatency,setSocketLatency]=useState<number>();
  const [devices,setDevices]=useState<MediaDeviceInfo[]>([]);
  useEffect(()=>{
    void navigator.mediaDevices?.enumerateDevices().then(setDevices).catch(()=>{});
  },[]);
  useEffect(()=>{
    if(!call)return;
    let live=true;
    let timer:ReturnType<typeof setTimeout>;
    const sample=async()=>{
      const records=await call.metrics().catch(()=>[]);
      if(!live)return;
      const reading=diagnosticSample(Date.now(),records);
      setTelemetry(previous=>({call,records,samples:[
        ...(previous?.call===call?previous.samples.slice(-39):[]),reading,
      ]}));
      timer=setTimeout(sample,1000);
    };
    void sample();
    return ()=>{live=false;clearTimeout(timer);};
  },[call]);
  async function testSocket(){
    if(!socket)return;
    setProbe("Testing");
    const began=performance.now();
    try{
      const event=await socket.request("connection.ping",{});
      if(event.type!=="connection.pong")return;
      setSocketMetrics(event.payload.metrics);
      setSocketLatency(performance.now()-began);
      setProbe("Connected");
    }catch{setProbe("Disconnected");}
  }
  const value=(n:number|undefined,unit="")=>n===undefined?"Unavailable":n.toLocaleString(undefined,{maximumFractionDigits:1})+unit;
  const capture=call?.local.get("screen")?.getVideoTracks()[0]?.getSettings();
  return <div className="diagnostics">
    <div className="metric-summary"><span>Transport <b>{socket?"WebSocket":"HTTPS polling"}</b></span><span>Signaling round trip <b>{value(socket?socketLatency:latency??undefined," ms")}</b></span>{socket&&<><span>WebSocket <b>{probe}</b></span><button onClick={testSocket}>Check connection</button></>}</div>
    {socketMetrics&&<div className="metric-summary"><span>Connections <b>{socketMetrics.connections}</b></span><span>Subscriptions <b>{socketMetrics.subscriptions}</b></span><span>Server event loop P95 <b>{value(socketMetrics.eventLoopP95Ms," ms")}</b></span><span>Last message dispatch <b>{value(socketMetrics.deliveryMs," ms")}</b></span></div>}
    <WebRtcInternals/>
    <p>Screen capture {typeof navigator.mediaDevices?.getDisplayMedia==="function"?"available":"unavailable"} · Microphone {devices.some(d=>d.kind==="audioinput")?"detected":"unavailable"} · Camera {devices.some(d=>d.kind==="videoinput")?"detected":"unavailable"}</p>
    <p>Local codecs {typeof RTCRtpSender==="undefined"?"Unavailable":codecs().join(", ")||"Unavailable"}</p>
    <p>Screen capture {capture?.width&&capture.height?capture.width+" × "+capture.height+" · "+value(capture.frameRate," FPS"):"Unavailable"}{call?.governor&&call.governor.fps<call.governor.top?" · lowered from "+call.governor.top+" FPS to keep your PC responsive":""}</p>
    <DiagnosticCharts key={call?.peer} samples={samples}/>
    {!records.length&&<p>Join a voice room with another participant to measure a peer connection.</p>}
    {records.map(r=><div className="metric-card" key={JSON.stringify([r.peer,r.stream])}><h3>{r.name} · {r.direction}</h3><dl>{[
      ["Connection",r.connection],["ICE",r.ice],["ICE gathering",r.gathering],["Path",r.route??"Unavailable"],["Codec",r.codec??"Unavailable"],
      ["Resolution",r.resolution??"Unavailable"],["Rate",value(r.fps," FPS")],
      ...(r.direction==="Sending video"?[["Capture rate",value(r.captureFps," FPS")],["Encoder",r.encoder??"Unavailable"]]:[]),
      ...(r.direction==="Receiving video"?[["Decoder",r.decoder??"Unavailable"]]:[]),["Actual bitrate",value(r.bitrate," Kbps")],
      ...(r.direction==="Sending video"?[["Encoder target",value(r.targetBitrate," Kbps")]]:[]),
      ["Round trip",value(r.rtt," ms")],
      ["Packet loss",value(r.loss,"%")],["Jitter",value(r.jitter," ms")],["Frames dropped",value(r.dropped)],["Frames encoded",value(r.encoded)],["Frames decoded",value(r.decoded)],
      ["Encode time per frame",value(r.encodeMs," ms")],["Decode time per frame",value(r.decodeMs," ms")],["Available outgoing",value(r.available," Kbps")],["Quality limit",r.limited??"Unavailable"],
    ].map(([label,n])=><div key={label}><dt>{label}</dt><dd>{n}</dd></div>)}</dl></div>)}
    {errors.length>0&&<details className="metric-card"><summary>Recent errors ({errors.length})</summary><ul className="error-log">{errors.map(e=><li key={e.time+e.text}><time>{new Date(e.time).toLocaleTimeString()}</time> {e.text}</li>)}</ul></details>}
    <p>A relay requires configured TURN credentials. If peers stay disconnected, try a different network or ask an administrator to check relay configuration.</p>
  </div>;
}
const settingsTabs=[["profile","Profile"],["appearance","Appearance"],["voice","Voice and video"],["screen","Screen share"],["app","Notifications"]] as const;
function UserSettings({person,prefs,limit,save,report,signOut,localAuth}:{localAuth:boolean;person:Person;prefs:Preferences;limit:number;save:(devices:MediaDevicePreferences)=>void;report:(x:string)=>void;signOut:()=>void}){
  const [tab,setTab]=useState<(typeof settingsTabs)[number][0]>("profile");
  const [picture,setPicture]=useState("");
  const [uploading,setUploading]=useState(false);
  const pictureInput=useRef<HTMLInputElement>(null);
  const [devices,setDevices]=useState<MediaDeviceInfo[]>([]);
  const [name,setName]=useState(person.name);
  const [status,setStatus]=useState(person.status);
  const [form,setForm]=useState(prefs);
  const [test,setTest]=useState("");
  const [pingTestFailed,setPingTestFailed]=useState(false);
  const meterTimer=useRef<number|undefined>(undefined);
  const testing=useRef(false);
  const testResource=useRef<{stream:MediaStream;context:AudioContext;processor:VoiceProcessor;playback:HTMLAudioElement}|null>(null);
  const list=()=>navigator.mediaDevices?.enumerateDevices().then(setDevices).catch(()=>{});
  const endTest=()=>{
    window.clearInterval(meterTimer.current);
    const r=testResource.current;testResource.current=null;testing.current=false;
    if(!r)return;
    r.playback.pause();r.playback.srcObject=null;r.processor.close();r.stream.getTracks().forEach(t=>t.stop());void r.context.close().catch(()=>{});
  };
  useEffect(()=>{void list(); return endTest;},[]);
  const change=<K extends keyof Preferences>(key:K,value:Preferences[K])=>setForm(f=>({...f,[key]:value}));
  const device=(label:string,key:keyof MediaDevicePreferences,kind:MediaDeviceKind)=>{
    const options=devices.filter(d=>d.kind===kind&&d.deviceId);
    return <label>{label}<select value={form[key]} onChange={e=>change(key,e.target.value)}>
      <option value="">System default</option>
      {form[key]&&!options.some(d=>d.deviceId===form[key])&&<option value={form[key]}>Previously selected device</option>}
      {options.map((d,i)=><option key={d.deviceId} value={d.deviceId}>{d.label||label+" "+(i+1)}</option>)}
    </select></label>;
  };
  async function testMic(){
    if(testing.current)return;
    testing.current=true;
    try{
      const stream=await navigator.mediaDevices.getUserMedia(microphoneConstraints(form));
      if(!testing.current){stream.getTracks().forEach(t=>t.stop());return;}
      // The test runs the same processing as a call and plays it back, so you hear what others hear.
      const processor=await processVoice(stream,form);
      if(!testing.current){processor.close();stream.getTracks().forEach(t=>t.stop());return;}
      const context=new AudioContext();
      const playback=new Audio();
      testResource.current={stream,context,processor,playback};
      if(processor.fallback)report(processor.fallback);
      playback.srcObject=processor.stream;
      if(form.output && "setSinkId" in playback)void (playback as HTMLAudioElement & {setSinkId(id:string):Promise<void>}).setSinkId(form.output).catch(()=>{});
      void playback.play().catch(()=>{});
      const analyser=context.createAnalyser();
      context.createMediaStreamSource(processor.stream).connect(analyser);
      const data=new Uint8Array(analyser.fftSize);
      const started=Date.now();
      meterTimer.current=window.setInterval(()=>{
        analyser.getByteTimeDomainData(data);
        const amplitude=Math.max(...data.map(n=>Math.abs(n-128)));
        setTest("Playing back what others hear (use headphones) · level "+Math.round(100*amplitude/128)+"%");
        if(Date.now()-started>10000){endTest();setTest("Test finished.");}
      },150);
      void list();
    }catch(e){endTest();report((e as Error).message);}
  }
  const dirty=name!==person.name||status!==person.status||JSON.stringify(form)!==JSON.stringify(prefs);
  useEffect(()=>()=>{if(picture)URL.revokeObjectURL(picture);},[picture]);
  return <form className="settings-form settings-tabs" onInvalidCapture={()=>setTab("profile")} onSubmit={async(e)=>{
    e.preventDefault();
    const devices={input:form.input,output:form.output,camera:form.camera};
    const account=accountPreferences(form);
    try{
      if(name!==person.name||status!==person.status||JSON.stringify(account)!==JSON.stringify(accountPreferences(prefs))){
        await request("profile",{...(localAuth?{}:{name}),status,prefs:{...account,joinAnnouncements:cleanAnnouncements(form.joinAnnouncements)}});
      }
      if(devices.input!==prefs.input||devices.output!==prefs.output||devices.camera!==prefs.camera){
        saveMediaDevices(person.id,devices);
      }
      save(devices);
    }catch(e){report((e as Error).message);}
  }}>
    <nav className="tabs" role="tablist" aria-label="Settings sections">{settingsTabs.map(([id,label])=><button type="button" role="tab" key={id} aria-selected={tab===id} className={tab===id?"active":""} onClick={()=>setTab(id)}>{label}</button>)}</nav>
    <fieldset hidden={tab!=="profile"}><legend>Profile</legend>{localAuth?<p>Display name: {person.username}</p>:<label>Display name<input autoComplete="off" required maxLength={40} value={name} onChange={e=>setName(e.target.value)}/></label>}
      <label>Status<select value={status} onChange={e=>setStatus(e.target.value)}>{statuses.map(([s,label])=><option value={s} key={s}>{label}</option>)}</select></label>
      <div className="avatar-picker"><span className="avatar-large">{picture?<img src={picture} alt=""/>:<Avatar name={name||person.name} uid={person.id} has={person.avatar}/>}</span>
        <div><b>Profile picture</b><small>PNG, JPEG, WebP or GIF.</small></div>
        <button type="button" disabled={uploading} onClick={()=>pictureInput.current?.click()}>{uploading?"Uploading…":"Change picture"}</button>
        <input ref={pictureInput} hidden type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={async(e)=>{
          const file=e.target.files?.[0];e.target.value="";if(!file)return;const body=new FormData();body.set("file",file);
          setUploading(true);
          try{await request("avatar",body);setPicture(URL.createObjectURL(file));report("Profile picture updated.");}catch(e){report((e as Error).message);}
          finally{setUploading(false);}
        }}/>
      </div>
      <PasswordSettings username={person.username} localAuth={localAuth} report={report}/>
      <button type="button" className="signout" onClick={signOut}>Sign out</button>
    </fieldset>
    {tab==="appearance"&&<><AppearanceSettings compact={form.compact} onCompactChange={compact=>change("compact",compact)}/>
      <fieldset><legend>Connection</legend>
        <label className="inline"><input type="checkbox" checked={form.showPing!==false} onChange={e=>change("showPing",e.target.checked)}/>Show everyone’s ping next to their name</label>
        <small className="ping-legend">Ping is the round trip from each person’s device to the RaRRcord server. <span className="ping good">Under 100 ms</span> <span className="ping fair">100–199 ms</span> <span className="ping poor">200 ms or more</span></small>
      </fieldset></>}
    <fieldset hidden={tab!=="voice"}><legend>Audio and camera</legend>{device("Microphone","input","audioinput")}{device("Speaker","output","audiooutput")}{device("Camera","camera","videoinput")}
      <label>Speaking sensitivity<input type="range" min={1} max={30} value={form.sensitivity} onChange={e=>change("sensitivity",+e.target.value)}/></label>
      <label>Noise suppression<select value={suppressionMode(form)} onChange={e=>{const mode=e.target.value as NonNullable<Preferences["suppression"]>;setForm(f=>({...f,suppression:mode,noise:mode!=="off"}));}}>{suppressionModes.map(m=><option key={m.value} value={m.value}>{m.label}</option>)}</select></label>
      <label>Voice quality<select value={voiceQuality(form)} onChange={e=>change("voiceQuality",e.target.value as NonNullable<Preferences["voiceQuality"]>)}>{voiceQualities.map(q=><option key={q.value} value={q.value}>{q.label}</option>)}</select></label>
      <div className="toggle-grid">{([["echo","Echo cancellation"],["gain","Automatic gain"],["ptt","Push to talk"]] as const).map(([k,label])=><label key={k}><input type="checkbox" checked={form[k]} onChange={e=>change(k,e.target.checked)}/>{label}</label>)}{(suppressionMode(form)==="strong"||suppressionMode(form)==="standard")&&<label><input type="checkbox" checked={form.voiceGate!==false} onChange={e=>change("voiceGate",e.target.checked)}/>Voice gate</label>}</div>
      {form.ptt&&<label>Push-to-talk key<input value={form.key} readOnly onKeyDown={e=>{if(e.code!=="Tab"){e.preventDefault();change("key",e.code);}}}/></label>}
      <div className="inline"><button type="button" onClick={()=>{if(testing.current){endTest();setTest("");}else void testMic();}}>{test.startsWith("Playing")?"Stop test":"Test microphone"}</button><span>{test}</span></div>
    </fieldset>
    <fieldset hidden={tab!=="screen"}><legend>Screen sharing</legend>
      <label>Quality profile<select value={form.screenQuality==="custom"||form.screenQuality==="maximum"?form.screenQuality:"smooth"} onChange={e=>change("screenQuality",e.target.value==="custom"||e.target.value==="maximum"?e.target.value:"smooth")}><option value="smooth">Smooth · 1080p 60 FPS</option><option value="maximum">Sharpest · native resolution</option><option value="custom">Custom</option></select></label>
      {form.screenQuality==="custom"?<>
        <label>Capture resolution and frame rate<select value={form.resolution} onChange={e=>change("resolution",e.target.value)}>{qualities.map(q=><option key={q} value={q}>{q.replace("2160","4K").replace("x"," · ")+" FPS"}</option>)}</select></label>
        <label>Bitrate ceiling (Kbps)<input aria-describedby="bitrate-help" type="number" min={0} max={limit||4294967} placeholder="No personal cap" value={form.bitrate||""} onChange={e=>change("bitrate",+e.target.value)}/></label>
        <small id="bitrate-help">Leave blank for no personal bitrate cap.</small>
        <label>Codec preference<select value={form.codec} onChange={e=>change("codec",e.target.value)}><option value="auto">Automatic</option>{typeof RTCRtpSender!=="undefined"&&codecs().map(c=><option key={c}>{c}</option>)}</select></label>
        <label>Streaming mode<select value={form.mode} onChange={e=>change("mode",e.target.value)}><option value="motion">Gaming · motion clarity</option><option value="detail">Desktop · text clarity</option></select></label>
      </>:form.screenQuality==="maximum"?<p>Captures at your monitor’s native resolution at up to 60 FPS and keeps text sharp. Under load it drops frames rather than resolution.</p>
      :<p>Captures at 1080p 60 FPS, prefers a hardware encoder, and keeps the frame rate steady so your game keeps its frames. If your PC runs short, it steps down to 45 or 30 FPS on its own. Under load it lowers resolution rather than frames. Each viewer needs its own upload of about 10 Mbps. For 120 or 144 FPS, choose Custom.</p>}
      {limit>0&&<small>Community bitrate ceiling {limit.toLocaleString()} Kbps.</small>}
    </fieldset>
    <fieldset hidden={tab!=="app"}><legend>Notifications</legend>
      <label className="inline"><input type="checkbox" checked={form.notifications} onChange={async e=>{const want=e.target.checked;change("notifications",want&&"Notification" in window&&(await Notification.requestPermission())==="granted");}}/>Browser mention and reply notifications</label>
      <div className="inline">
        <label className="inline"><input type="checkbox" checked={form.pingSounds} onChange={e=>change("pingSounds",e.target.checked)}/>Mention and reply sounds</label>
        <button type="button" onClick={()=>{
          setPingTestFailed(false);
          prepareChatPing();
          void playChatPing(form.output).then(played=>setPingTestFailed(!played));
        }}>Test ping</button>
      </div>
      {pingTestFailed&&<small role="status">Could not play the ping on this device.</small>}
      <label className="inline"><input type="checkbox" checked={form.voiceSounds!==false} onChange={e=>change("voiceSounds",e.target.checked)}/>Voice join and leave sounds</label>
      <div className="join-announcements">
        <h3>Join announcements</h3>
        <small>When one of these people joins your voice room, your browser says the line out loud. Only you hear it.</small>
        {(form.joinAnnouncements??[]).map((row,i)=><div className="inline" key={i}>
          <input aria-label="Username" placeholder="@username" maxLength={40} value={row.user} onChange={e=>change("joinAnnouncements",(form.joinAnnouncements??[]).map((r,j)=>j===i?{...r,user:e.target.value}:r))}/>
          <input aria-label="What to say" placeholder="Name has joined" maxLength={100} value={row.text} onChange={e=>change("joinAnnouncements",(form.joinAnnouncements??[]).map((r,j)=>j===i?{...r,text:e.target.value}:r))}/>
          <button type="button" onClick={()=>change("joinAnnouncements",(form.joinAnnouncements??[]).filter((_,j)=>j!==i))}>Remove</button>
        </div>)}
        <div className="inline"><button type="button" disabled={(form.joinAnnouncements??[]).length>=20} onClick={()=>change("joinAnnouncements",[...(form.joinAnnouncements??[]),{user:"",text:""}])}>Add announcement</button>
          {(form.joinAnnouncements??[]).some(r=>r.text.trim())&&<button type="button" onClick={()=>speakAnnouncement((form.joinAnnouncements??[]).find(r=>r.text.trim())?.text??"")}>Preview</button>}</div>
      </div>
      <label className="inline"><input type="checkbox" checked={!!form.hideIp} onChange={e=>change("hideIp",e.target.checked)}/>Hide my IP address in calls (routes calls through the relay, which can add a little delay)</label>
    </fieldset>
    <footer className="save-bar"><span>{dirty?"You have unsaved changes.":""}</span><a href="/privacy">Privacy</a><button className="primary" disabled={!dirty}>Save changes</button></footer>
  </form>;
}
export default function Community({localAuth=false}:{localAuth?:boolean}={}){
  const [auth,setAuth]=useState<Auth|null>(null);
  const [workspace,setSpace]=useState<Workspace|null>(null);
  const [presence,setPresence]=useState<Map<string,Pick<Person,"status"|"lastOnline">>>();
  const [pings,setPings]=useState<ReadonlyMap<string,number>>(()=>new Map());
  const [activity,setActivity]=useState<Map<string,number>>();
  const space=useMemo(()=>workspace&&({
    ...workspace,
    people:presence?workspace.people.map(person=>({...person,...(presence.get(person.id)??{status:"offline"})})):workspace.people,
    channels:activity?workspace.channels.map(item=>({...item,unread:activity.get(item.id)??0})):workspace.channels,
  }),[workspace,presence,activity]);
  const [socket]=useState(()=>new RealtimeClient());
  const [connection,setConnection]=useState<ConnectionStatus>("Disconnected");
  const [historyGeneration,reloadHistory]=useState(0);
  const realtime=auth?.realtime===true;
  const transferredFiles=useRef(new WeakMap<File,{id:string;attachment:string}>());
  const [server,setServer]=useState("community");
  const [inbox,setInbox]=useState(false);
  const [inboxSnapshot,setDirectMessages]=useState<DirectMessage[]|null>(null);
  const directMessages=useMemo(()=>!presence?inboxSnapshot:inboxSnapshot?.map(dm=>({
    ...dm,participants:dm.participants.map(person=>({...person,status:presence.get(person.id)?.status??"offline"})),
  }))??null,[inboxSnapshot,presence]);
  const directMessagesRef=useRef<DirectMessage[]>([]);
  const dmsAt=useRef<number|null>(null);
  const dmRefreshVersion=useRef(0);
  const [peopleQuery,setPeopleQuery]=useState("");
  const peopleSearch=useRef<HTMLInputElement>(null);
  const focusPeople=useRef(false);
  const focusDmComposer=useRef("");
  const [openingDm,setOpeningDm]=useState(false);
  const dmRequest=useRef(0);
  const [selected,setSelected]=useState("");
  const [messages,setMessages]=useState<Message[]>([]);
  const [jumpHistory,setJumpHistory]=useState<{channel:string;target:number;messages:Message[]}>();
  const [permalink,setPermalink]=useState<{channel:string;target:number}>();
  const jumpRequest=useRef(0);
  const [typing,setTyping]=useState<string[]>([]);
  const [drafts,setDrafts]=useState<Record<string,string>>({});
  const [mentionCursor,setMentionCursor]=useState<{channel:string;text:string;position:number}>();
  const [mentionIndex,setMentionIndex]=useState(0);
  const [mentionRoster,setMentionRoster]=useState<{channel:string;people:MentionPerson[]}>();
  const [gifDraft,setGifDraft]=useState<{channel:string;file:File}|null>(null);
  const [staged,setStaged]=useState<{channel:string;file:File;key:string}[]>([]);
  const [progress,setProgress]=useState<Record<string,UploadProgress>>({});
  const transfers=useRef(new Map<string,ReturnType<typeof attachmentTransfer>>());
  const skippedTransfers=useRef(new Set<string>());
  const [resumeNames,setResumeNames]=useState<string[]>([]);
  const [dragging,setDragging]=useState(false);
  const [unreadFrom,setUnreadFrom]=useState<{channel:string;id:number}|null>(null);
  const [sending,setSending]=useState(false);
  // Messages you sent that the server has not echoed back yet. They show at once, dimmed, so sending feels instant.
  const [outbox,setOutbox]=useState<PendingMessage[]>([]);
  // Sends go out one at a time, in the order you typed them.
  const [enqueue]=useState(serial);
  // Asks the poll loop for an update now, after you change something, instead of on its next tick.
  const pollNow=useRef<()=>void>(()=>{});
  const [picker,setPicker]=useState<"emoji"|"gif"|Message|null>(null);
  const [sidechat,setSidechat]=useState("");
  const [edit,setEdit]=useState<Message|null>(null);
  const [reply,setReply]=useState<Message|null>(null);
  const [find,setFind]=useState("");
  const [pinned,setPinned]=useState(false);
  const [modal,setModal]=useState("");
  const [adminView,setAdminView]=useState<{tab:"Members"|"Servers";channelId?:string}>({tab:"Members"});
  const modalRef=useRef(modal);
  useEffect(()=>{modalRef.current=modal;},[modal]);
  const [toast,setToast]=useState("");
  const wide=useMedia("(min-width: 861px)");
  const [membersPref,setMembersPref]=useState(true);
  const [membersSheet,setMembersSheet]=useState(false);
  // Wide screens keep the member list docked; narrow screens open it as a panel over the chat.
  const members=!inbox&&(wide?membersPref:membersSheet);
  const [mobile,setMobile]=useState(false);
  const [menu,setMenu]=useState<number|null>(null);
  const [errors,setErrors]=useState<{time:number;text:string}[]>([]);
  const [call,setCall]=useState<Call|null>(null);
  const [latency,setLatency]=useState<number|null>(null);
  const [,refreshCall]=useState(0);
  const [rooms,setRooms]=useState<RoomMember[]>([]);
  const roomsAt=useRef(0);
  const cueState=useRef<{call:Call|null;uids:Set<string>|null}>({call:null,uids:null});
  const followMove=useRef<(from:Call,room:string)=>void>(()=>{});
  const movedTo=useRef("");
  const [volumes,setVolumes]=useState<Record<string,number>>(()=>typeof window==="undefined"?{}:loadVolumes());
  const [screenPreview,setScreenPreview]=useState(()=>typeof window==="undefined"||loadScreenPreview());
  const changeVolume=(key:string,value:number)=>setVolumes(v=>setVolume(v,key,value));
  const previewScreen=(on:boolean)=>{saveScreenPreview(on);setScreenPreview(on);};
  const [stage,setStage]=useState(false);
  const [serverMenu,setServerMenu]=useState(false);
  // The browser tab shows the app logo once an administrator has uploaded one.
  const logoVersion=space?.logo;
  useEffect(()=>{
    const link=document.querySelector<HTMLLinkElement>("link[rel~=icon]")??Object.assign(document.head.appendChild(document.createElement("link")),{rel:"icon"});
    link.href=logoVersion?appLogoUrl(logoVersion):"/favicon.svg";
  },[logoVersion]);
  const [speaker,setSpeaker]=useState(false);
  const [dmUsers,setDmUsers]=useState<string[]>([]);
  const [hasMore,setHasMore]=useState(true);
  const [ready,setReady]=useState("");
  const feed=useRef<HTMLDivElement>(null);
  const feedInner=useRef<HTMLDivElement>(null);
  const [awayFrom,setAwayFrom]=useState<number|null>(null);
  const spaceRef=useRef<Workspace|null>(null);
  const draftInput=useRef<HTMLTextAreaElement>(null);
  const upload=useRef<HTMLInputElement>(null);
  const gifUpload=useRef<HTMLInputElement>(null);
  const cursor=useRef(0);
  const noticeCursor=useRef<{user:string;id:number}|undefined>(undefined);
  const lastTyping=useRef(0);
  const stick=useRef(true);
  const rowHandlers=useRef<Omit<RowActions,"menu">>(null as unknown as Omit<RowActions,"menu">);
  const [rowActions]=useState<RowActions>(()=>({
    action:(kind,m,extra)=>rowHandlers.current.action(kind,m,extra),
    reply:m=>rowHandlers.current.reply(m),
    pick:m=>rowHandlers.current.pick(m),
    edit:m=>rowHandlers.current.edit(m),
    menu:id=>setMenu(id),
    jump:id=>rowHandlers.current.jump(id),
    copyLink:(channel,id)=>rowHandlers.current.copyLink(channel,id),
    remove:m=>rowHandlers.current.remove(m),
    report:m=>rowHandlers.current.report(m),
  }));
  const person=auth?.user;
  const personId=person?.id;
  const [mediaDevices,setMediaDevices]=useState<{userId:string;devices:MediaDevicePreferences}>();
  useEffect(()=>{
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Load browser-only media preferences after sign-in.
    setMediaDevices(personId?{userId:personId,devices:loadMediaDevices(personId)}:undefined);
  },[personId]);
  const directMessage=inbox?directMessages?.find(c=>c.id===selected):undefined;
  const dmsReady=directMessages!==null;
  const channel=inbox?(directMessage?{...directMessage,name:dmName(directMessage)}:undefined):space?.channels.find(c=>c.id===selected);
  const [linkOrigin]=useState(()=>typeof window==="undefined"?"":window.location.origin);
  const accessibleChannels=space?.channels;
  const links=useMemo<LinkContext>(()=>{
    const channels=new Map(accessibleChannels?.map(c=>[c.id,c]));
    for(const dm of directMessages??[])channels.set(dm.id,{...dm,name:dmName(dm)});
    return {origin:linkOrigin,channels};
  },[linkOrigin,accessibleChannels,directMessages]);
  const mainStage=stage||channel?.kind==="voice";
  const peopleView=inbox&&!selected&&!mainStage;
  const voiceRoom=space?.channels.find(c=>c.id===(call?.channel??selected)&&c.kind==="voice");
  const sidechatRoom=mainStage?accessibleChannels?.find(c=>c.id===sidechat&&c.kind==="voice"&&(c.id===selected||c.id===voiceRoom?.id)):undefined;
  const sidechatOpen=!!sidechatRoom;
  const chatChannel=mainStage?sidechatRoom:channel;
  const chatId=chatChannel?.id??"";
  const draft=drafts[chatId]??"";
  const mention=mentionCursor?.channel===chatId&&mentionCursor.text===draft?mentionAtCursor(draft,mentionCursor.position):undefined;
  const mentionPickerOpen=!!mention&&!picker;
  const suggestEveryone=!!mention?.query&&!picker&&everyoneMention.startsWith(mention.query);
  const mentionPeople=mention&&!picker&&mentionRoster?.channel===chatId?mentionRoster.people.filter(p=>p.username!==everyoneMention&&
    (p.username.startsWith(mention.query)||p.name.toLowerCase().includes(mention.query))).slice(0,suggestEveryone?5:6):[];
  if(suggestEveryone)mentionPeople.push(everyoneSuggestion);
  const activeMention=mentionPeople[Math.min(mentionIndex,mentionPeople.length-1)];
  const viewingHistory=jumpHistory?.channel===chatId?jumpHistory:undefined;
  const gif=gifDraft?.channel===chatId?gifDraft.file:null;
  const files=staged.filter(s=>s.channel===chatId);
  useEffect(()=>{
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Read browser storage after hydration and after sending.
    setResumeNames(person?pendingUploads(person.id,chatId):[]);
  },[person?.id,chatId,sending]);
  const setDraft=(text:string)=>setDrafts(previous=>({...previous,[chatId]:text}));
  const prefs={...defaults,...accountPreferences(space?.prefs??{}),...(mediaDevices?.userId===personId&&mediaDevices?.devices)};
  const pingSounds=!!space&&prefs.pingSounds!==false;
  // Pings come from the WebSocket gateway, so the HTTPS polling fallback has none to show.
  const shownPings=realtime&&prefs.showPing!==false?pings:undefined;
  const pingOf=(uid:string)=>shownPings?.get(uid);
  const limit=Number(space?.settings.find(v=>v.key==="bitrate")?.value??0);
  const report=useCallback((message:string)=>{
    const text=friendlyError(message);
    if(text!==message)setErrors(list=>[...list.slice(-19),{time:Date.now(),text:message}]);
    setToast(text);
  },[]);
  const refreshDirectMessages=useCallback(()=>{
    if(realtime)return;
    dmRefreshVersion.current++;
    dmsAt.current=null;
    pollNow.current();
  },[realtime]);
  const [voice]=useState(()=>new VoiceSession(setCall,()=>refreshCall(n=>n+1),report));
  useLayoutEffect(()=>voice.setTransport((path,value)=>{
    if(!realtime)return request(path,value);
    if(path==="voice"){
      const {action,channel,peer,cam,screen}=value as {action:string;channel:string;peer:string;cam?:boolean;screen?:boolean};
      if(action==="join")return socket.request("voice.join",{channel,peer});
      if(action==="leave")return socket.request("voice.leave",{channel,peer});
      return socket.request("voice.media",{channel,peer,cam:!!cam,screen:!!screen});
    }
    const {data,...target}=value as {channel:string;peer:string;target:string;data:
      |{type:"description";value:{type:"offer"|"answer";sdp?:string}}
      |{type:"ice";value:RTCIceCandidateInit}|{type:"candidates";values:RTCIceCandidateInit[]}
      |ClientPayloads["rtc.control"]["data"]};
    if(data.type==="description"){
      return data.value.type==="offer"?socket.request("rtc.offer",{...target,value:{type:"offer",sdp:data.value.sdp??""}})
        :socket.request("rtc.answer",{...target,value:{type:"answer",sdp:data.value.sdp??""}});
    }
    if(data.type==="ice"||data.type==="candidates"){
      return socket.request("rtc.ice_candidate",{...target,values:data.type==="ice"?[data.value]:data.values});
    }
    return socket.request("rtc.control",{...target,data});
  }),[realtime,socket,voice]);
  const voiceTail=useRef(Promise.resolve());
  const recoverVoice=useRef<Call|null>(null);
  const refreshSequence=useRef(0);
  const lastAuthOwner=useRef<string|undefined>(undefined);
  const updateAuth=useCallback((result:Auth)=>{
    const owner=result.active?result.user?.id:undefined;
    if(lastAuthOwner.current!==owner){
      refreshSequence.current++;
      voice.disconnect();
      setSpace(null);setMessages([]);setOutbox([]);setDrafts({});setTyping([]);setRooms([]);
      setPresence(undefined);setActivity(undefined);setDirectMessages(null);
      directMessagesRef.current=[];
      transferredFiles.current=new WeakMap();
      lastAuthOwner.current=owner;
    }
    setAuth(result);
  },[voice]);
  const refreshAuth=useCallback(()=>request<Auth>("session").then(updateAuth).catch(error=>{
    if(error instanceof RequestError&&error.status===401)location.reload();
    else setToast(error.message);
  }),[updateAuth]);
  const refresh=useCallback(async()=>{
    const sequence=++refreshSequence.current;
    const result=await request<Workspace>("workspace");
    if(sequence===refreshSequence.current)setSpace(result);
  },[]);
  const applyChanges=useCallback((changed:Message[])=>{
    const changedById=new Map(changed.map(message=>[message.id,message]));
    setMessages(previous=>{
      const rows=new Map(previous.map(message=>[message.id,message]));
      for(const message of changed){
        if(message.deleted)rows.delete(message.id);
        else if(rows.has(message.id)||message.id>(previous.at(-1)?.id??0))rows.set(message.id,message);
      }
      return [...rows.values()].sort((a,b)=>a.id-b.id).slice(-350).map(message=>updateReplyPreview(message,changedById));
    });
    setJumpHistory(history=>history&&{...history,messages:history.messages
      .map(message=>changedById.get(message.id)??message).filter(message=>!message.deleted).map(message=>updateReplyPreview(message,changedById))});
  },[]);
  const applyNotices=useCallback((notices:Notice[])=>{
    if(pingSounds&&notices.length)void playChatPing(prefs.output);
    if(!document.hidden||!prefs.notifications||typeof Notification==="undefined"||Notification.permission!=="granted")return;
    for(const notice of notices){
      const notification=new Notification(notice.channelName,{body:notice.sender+(notice.mentioned?" mentioned you":" replied to you"),tag:"ra-"+notice.id});
      notification.onclick=()=>{window.focus();navigateToMessage(notice.channel,notice.id);notification.close();};
    }
  },[pingSounds,prefs.notifications,prefs.output]);
  const socketEvents=useRef<(event:ServerEvent)=>void>(()=>{});
  useLayoutEffect(()=>{
    socketEvents.current=event=>{
      switch(event.type){
        case "connection.resumed":
        case "workspace.updated":
        case "channel.created":
        case "channel.updated":
        case "channel.deleted":
        case "server.updated":
        case "member.updated":
        case "member.removed":
        case "permissions.updated":
        case "moderation.updated":
          void refresh().catch(()=>void refreshAuth());
          break;
        case "connection.resync_required":
          if(event.payload.channel===chatId){
            setMessages([]);setJumpHistory(undefined);setTyping([]);
            reloadHistory(generation=>generation+1);
          }
          break;
        case "message.created":
        case "message.updated":
        case "message.deleted":
        case "reaction.updated":
          if(event.payload.channel===chatId){
            const message=event.payload.message;
            applyChanges([message]);
            if(message.uid===personId && message.client_message_id){
              setOutbox(list=>list.filter(row=>row.client_message_id!==message.client_message_id));
            }
          }
          break;
        case "typing.updated":
          if(event.payload.channel===chatId)setTyping(event.payload.names);
          break;
        case "notifications.updated": applyNotices(event.payload.notices);break;
        case "activity.updated": setActivity(new Map(event.payload.channels.map(item=>[item.id,item.unread])));break;
        case "presence.updated": setPresence(new Map(event.payload.people.map(item=>[item.id,item])));break;
        case "latency.updated": setPings(new Map(event.payload.people.map(item=>[item.id,item.ms])));break;
        case "inbox.updated":
          directMessagesRef.current=event.payload.directMessages;
          setDirectMessages(event.payload.directMessages);
          break;
        case "voice.state": {
          const state=event.payload;
          if(state.rooms)setRooms(state.rooms);
          const current=voice.call;
          if(current?.peer!==state.peer||!current)break;
          voiceTail.current=voiceTail.current.then(async()=>{
            if(voice.call!==current)return;
            if(state.expired){
              if(socket.isConnected())await current.recover();
              else recoverVoice.current=current;
            }
            else if(state.voice===null){voice.ended(current);report("Your voice room connection ended.");}
            else if(state.room&&(state.moved||state.room!==current.channel))followMove.current(current,state.room);
            else if(state.voice||state.signals){
              await current.update(state.voice??current.participants,state.signals??[]);
            }
            if(state.signalCursor!==undefined)current.signal=Math.max(current.signal,state.signalCursor);
          }).catch(error=>report((error as Error).message));
          break;
        }
      }
    };
  });
  useEffect(()=>{
    if(!auth?.active||!personId||!realtime)return;
    socket.listen({
      event:event=>socketEvents.current(event),
      status:status=>{
        setConnection(status);
        if(status!=="Connected")setTyping([]);
      },
      authCheck:()=>void refreshAuth(),
    });
    socket.start(personId,()=>{
      const current=voice.call;
      return current?{channel:current.channel,peer:current.peer,cursor:current.signal}:undefined;
    });
    return ()=>socket.stop();
  },[auth?.active,personId,realtime,refreshAuth,socket,voice]);
  useEffect(()=>{
    if(!realtime||!call||connection!=="Connected")return;
    if(recoverVoice.current===call){
      recoverVoice.current=null;
      void call.recover().catch(error=>report(error.message));
      return;
    }
    call.signallingRestored();
    void socket.request("voice.sync",{channel:call.channel,peer:call.peer,cursor:call.signal}).catch(()=>{});
  },[call,connection,realtime,report,socket]);
  useEffect(()=>{void refreshAuth();},[refreshAuth]);
  useEffect(()=>{
    if(!auth?.active){voice.disconnect();return;}
    void refresh().catch(e=>report(e.message));
    if(realtime)return;
    const timer=setInterval(()=>void refresh().catch(()=>void refreshAuth()),10000);
    return ()=>clearInterval(timer);
  },[auth?.active,realtime,refresh,report,refreshAuth,voice]);
  useEffect(()=>{
    if(!space)return;
    const availableServer=space.servers.find(s=>s.id===server)?.id??space.servers[0]?.id;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Reconcile navigation after a remote access change.
    if(availableServer&&availableServer!==server)setServer(availableServer);
    if(inbox||space.channels.some(c=>c.id===selected&&c.server===availableServer))return;
    const first=space.channels.find(c=>c.server===availableServer&&c.kind==="text");
    setSelected(first?.id??"");
    if(selected)setStage(false);
  },[space,selected,server,inbox]);
  const openedInitialLink=useRef(false);
  useEffect(()=>{
    if(!space)return;
    const openLink=()=>{
      const target=parseMessageLink(location.hash)??parseMessageQuery(new URLSearchParams(location.search).get("message"));
      if(!target)return true;
      const link=directMessagesRef.current.find(c=>c.id===target.channel)??space.channels.find(c=>c.id===target.channel);
      if(!link){
        if(dmsReady)report("This message’s channel is unavailable.");
        return false;
      }
      dmRequest.current++;setOpeningDm(false);
      setInbox(link.kind==="dm");setMobile(false);setMembersSheet(false);
      setFind("");setPinned(false);setSelected(link.id);
      if(link.server)setServer(link.server);
      setStage(link.kind==="voice");setSidechat(link.kind==="voice"?link.id:"");
      setPermalink({channel:link.id,target:target.id});
      return true;
    };
    if(!openedInitialLink.current)openedInitialLink.current=openLink()||dmsReady;
    window.addEventListener("hashchange",openLink);
    return ()=>window.removeEventListener("hashchange",openLink);
  },[space,dmsReady,report]);
  const load=useCallback(async(id:string,search:string,pins:boolean)=>{
    const params=new URLSearchParams({channel:id});
    if(search)params.set("search",search);
    if(pins)params.set("pinned","1");
    return request<History>("history?"+params);
  },[]);
  useEffect(()=>{
    jumpRequest.current++;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Clear the previous channel before requesting history.
    setJumpHistory(undefined);
    setReady("");setMessages([]);setReply(null);setEdit(null);setTyping([]);setAwayFrom(null);stick.current=true;lastTyping.current=0;
    if(!chatId)return;
    let active=true;
    let unsubscribe:(()=>void)|undefined;
    const timer=setTimeout(()=>void load(chatId,find,pinned).then(data=>{
      if(!active)return;
      // Remember where unread messages started, so the divider stays after they're marked read.
      const unread=spaceRef.current?.channels.find(c=>c.id===chatId)?.unread??0;
      const dm=directMessagesRef.current.find(c=>c.id===chatId);
      const firstNew=dm?data.messages.find(m=>m.id>dm.readThrough&&m.uid!==personId)
        :unread>0&&unread<data.messages.length?data.messages[data.messages.length-unread]:undefined;
      setUnreadFrom(!find&&!pinned&&firstNew?{channel:chatId,id:firstNew.id}:null);
      cursor.current=data.cursor;
      setMessages(data.messages);setHasMore(data.messages.length===50 && !find && !pinned);setReady(chatId);
      if(realtime&&!find&&!pinned)unsubscribe=socket.subscribe(chatId,data.cursor);
    }).catch(e=>{if(active)report(e.message);}),find?220:0);
    return ()=>{active=false;clearTimeout(timer);unsubscribe?.();};
  },[chatId,find,pinned,load,personId,report,realtime,socket,historyGeneration]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- Close the channel-specific picker on navigation.
  useEffect(()=>{setPicker(null);},[chatId]);
  useEffect(()=>{
    if(!chatId||!mentionPickerOpen)return;
    let active=true,timer:ReturnType<typeof setTimeout>;
    const refreshPeople=async()=>{
      try{
        const params=new URLSearchParams({channel:chatId});
        const {people}=await request<{people:MentionPerson[]}>("mentions?"+params);
        if(active)setMentionRoster({channel:chatId,people});
      }catch{
        if(active)setMentionRoster(undefined);
      }finally{
        if(active&&!realtime)timer=setTimeout(refreshPeople,5000);
      }
    };
    void refreshPeople();
    return ()=>{active=false;clearTimeout(timer);};
  },[chatId,mentionPickerOpen,realtime,workspace]);
  useEffect(()=>{
    if(!auth?.active||!pingSounds)return;
    if(navigator.userActivation?.hasBeenActive)prepareChatPing();
    const unlock=(event:Event)=>{if(event.isTrusted)prepareChatPing();};
    window.addEventListener("click",unlock,true);
    window.addEventListener("keydown",unlock,true);
    return ()=>{
      window.removeEventListener("click",unlock,true);
      window.removeEventListener("keydown",unlock,true);
    };
  },[auth?.active,pingSounds]);
  async function jumpTo(id:number,loadContext=false){
    const sequence=++jumpRequest.current;
    const target=document.getElementById("msg-"+id);
    if(target&&(!loadContext||jumpHistory?.target===id)){stick.current=false;focusMessage(target);return;}
    try{
      const params=new URLSearchParams({channel:chatId,around:String(id)});
      const {messages:context}=await request<Pick<History,"messages">>("history?"+params);
      if(sequence!==jumpRequest.current||feed.current?.dataset.channel!==chatId)return;
      stick.current=false;
      setJumpHistory({channel:chatId,target:id,messages:context});
    }catch(e){if(sequence===jumpRequest.current)report((e as Error).message);}
  }
  const jumpTarget=viewingHistory?.target;
  useLayoutEffect(()=>{
    if(jumpTarget===undefined)return;
    const target=document.getElementById("msg-"+jumpTarget);
    if(target)focusMessage(target);
  },[jumpTarget,chatId]);
  useEffect(()=>{
    if(permalink?.channel!==chatId||ready!==chatId)return;
    const frame=requestAnimationFrame(()=>{
      setPermalink(undefined);
      rowHandlers.current.jump(permalink.target,true);
    });
    return ()=>cancelAnimationFrame(frame);
  },[permalink,chatId,ready]);
  useEffect(()=>{
    if(!auth?.active||realtime)return;
    let active=true,timer:ReturnType<typeof setTimeout>;
    let polling=false,again=false;
    pollNow.current=()=>{if(!active)return;if(polling){again=true;return;}clearTimeout(timer);timer=setTimeout(poll,0);};
    // A call that starts negotiating media wants its answer now, not on the next slow tick.
    voice.whenBusy(()=>{if(!active||polling)return;clearTimeout(timer);timer=setTimeout(poll,0);});
    const poll=async()=>{
      polling=true;
      const params=new URLSearchParams();
      const browserNotices=prefs.notifications&&typeof Notification!=="undefined"&&Notification.permission==="granted";
      if(personId&&(pingSounds||browserNotices))params.set("notices",noticeCursor.current?.user===personId?String(noticeCursor.current.id):"latest");
      else noticeCursor.current=undefined;
      const liveCall=voice.call;
      if(ready===chatId&&chatId&&!find&&!pinned){params.set("channel",chatId);params.set("after",String(cursor.current));}
      if(liveCall){params.set("peer",liveCall.peer);params.set("signal",String(liveCall.signal));}
      const wantRooms=Date.now()-roomsAt.current>1400;
      if(wantRooms){params.set("rooms","1");roomsAt.current=Date.now();}
      const dmVersion=dmRefreshVersion.current;
      if(dmsAt.current===null||Date.now()-dmsAt.current>=2400)params.set("dms","1");
      const began=performance.now();
      try{
        const result=await request<Update>("poll?"+params);
        if(!active)return;
        if(result.directMessages&&dmVersion===dmRefreshVersion.current){
          dmsAt.current=Date.now();
          const next=result.directMessages;
          if(!dmsReady||JSON.stringify(directMessagesRef.current)!==JSON.stringify(next)){
            directMessagesRef.current=next;
            setDirectMessages(next);
          }
        }
        if(result.noticeCursor!==undefined&&personId)noticeCursor.current={user:personId,id:result.noticeCursor};
        applyNotices(result.notices??[]);
        // Only Diagnostics shows latency, so other polls skip the re-render.
        if(modalRef.current==="diagnostics")setLatency(performance.now()-began);
        const nextRooms=result.rooms;
        if(nextRooms)setRooms(previous=>JSON.stringify(previous)===JSON.stringify(nextRooms)?previous:nextRooms);
        if(params.has("channel")){
          cursor.current=result.cursor??cursor.current;
          {const names=result.typing?.map(t=>t.name)??[];setTyping(previous=>previous.join("\n")===names.join("\n")?previous:names);}
          if(result.messages?.length){
            const changed=result.messages;
            const channel=params.get("channel");
            setOutbox(list=>list.filter(p=>!(p.channel===channel&&changed.some(m=>m.uid===p.uid&&m.body===p.body))));
            applyChanges(changed);
          }
        }
        if(liveCall&&voice.call===liveCall){
          if(result.voice===null){voice.ended(liveCall);report("Your voice room connection ended.");}
          // A moderator moved you: rejoin in the new room instead of using its roster on this call.
          else if(result.room&&(result.moved||result.room!==liveCall.channel))followMove.current(liveCall,result.room);
          else if(result.voice)await liveCall.update(result.voice,result.signals??[]);
        }
      }catch{
        if(active)void refreshAuth();
      }finally{
        polling=false;
        if(active){clearTimeout(timer);timer=setTimeout(poll,again?0:voice.call?voice.call.pollInterval():document.hidden?4500:1500);again=false;}
      }
    };
    void poll();
    return ()=>{active=false;clearTimeout(timer);pollNow.current=()=>{};};
  },[applyChanges,applyNotices,auth?.active,realtime,ready,chatId,find,pinned,prefs.notifications,pingSounds,personId,refreshAuth,report,call,voice,dmsReady]);
  useEffect(()=>()=>voice.disconnect(),[voice]);
  // Once the app has loaded, fetch what joining a voice room needs (ICE servers and the denoiser model),
  // so a click on a voice channel does not wait for them.
  const voiceMode=space?suppressionMode(prefs):"";
  useEffect(()=>{
    if(!auth?.active||!voiceMode)return;
    const start=()=>{void iceServers().catch(()=>{});preloadVoice({...defaults,suppression:voiceMode as Preferences["suppression"]});};
    const idle=typeof requestIdleCallback==="function"?requestIdleCallback(start,{timeout:3000}):window.setTimeout(start,1500);
    return ()=>{if(typeof cancelIdleCallback==="function")cancelIdleCallback(idle as number);else clearTimeout(idle);};
  },[auth?.active,voiceMode]);
  const callUids=call?[...new Set(call.participants.map(p=>p.uid))].sort().join(","):"";
  useEffect(()=>{
    const state=cueState.current;
    const output=prefs.output,enabled=prefs.voiceSounds!==false;
    if(call!==state.call){
      // You joined, switched rooms or left.
      if(enabled&&(call||state.call))playVoiceCue(call?"join":"leave",output);
      cueState.current={call,uids:null};
      return;
    }
    if(!call||!callUids)return;
    const now=new Set(callUids.split(","));
    if(state.uids&&enabled&&!call.deaf){
      const me=person?.id;
      const arrived=[...now].filter(u=>u!==me&&!state.uids!.has(u));
      const left=[...state.uids].some(u=>u!==me&&!now.has(u));
      if(arrived.length){
        playVoiceCue("join",output);
        // A line you set for someone is spoken when they arrive. Only you hear it.
        for(const uid of arrived){
          const who=spaceRef.current?.people.find(p=>p.id===uid);
          const line=who?joinAnnouncement(prefs.joinAnnouncements,who.username):"";
          if(line)speakAnnouncement(line);
        }
      }
      else if(left)playVoiceCue("leave",output);
    }
    state.uids=now;
  },[call,callUids,person?.id,prefs.output,prefs.voiceSounds,prefs.joinAnnouncements]);
  useEffect(()=>{spaceRef.current=space;},[space]);
  useEffect(()=>{
    // Keep the newest message in view when content grows after render, such as images and fonts loading.
    const inner=feedInner.current;
    if(!inner||typeof ResizeObserver==="undefined")return;
    const observer=new ResizeObserver(()=>{if(stick.current&&feed.current)feed.current.scrollTop=feed.current.scrollHeight;});
    observer.observe(inner);
    if(feed.current)observer.observe(feed.current);
    return ()=>observer.disconnect();
  },[chatId,mainStage,sidechatOpen]);
  useEffect(()=>{
    if(stick.current && feed.current)feed.current.scrollTop=feed.current.scrollHeight;
  },[messages,chatId,ready]);
  const dmAtBottom=channel?.kind==="dm"&&awayFrom===null;
  const isDirectChat=chatChannel?.kind==="dm";
  const showingHistory=!!viewingHistory;
  useEffect(()=>{
    const last=messages.at(-1);
    if(!last||!chatId||ready!==chatId||find||pinned||showingHistory)return;
    const read=()=>realtime?socket.request("message.read",{channel:chatId,id:last.id}):request("read",{channel:chatId,id:last.id});
    if(!isDirectChat){
      if(!document.hidden)void read().catch(()=>{});
      return;
    }
    if(!dmAtBottom)return;
    const markRead=()=>{
      const dm=directMessagesRef.current.find(c=>c.id===chatId);
      if(document.hidden||!dm||dm.readThrough>=last.id)return;
      void read().then(()=>{
        refreshDirectMessages();
      }).catch(()=>{});
    };
    markRead();
    document.addEventListener("visibilitychange",markRead);
    return ()=>document.removeEventListener("visibilitychange",markRead);
  },[messages,chatId,ready,find,pinned,showingHistory,isDirectChat,dmAtBottom,refreshDirectMessages,realtime,socket,connection]);
  useEffect(()=>{
    if(peopleView&&focusPeople.current&&peopleSearch.current){
      peopleSearch.current.focus();
      focusPeople.current=false;
    }
    if(chatId&&ready===chatId&&focusDmComposer.current===chatId){
      draftInput.current?.focus();
      focusDmComposer.current="";
    }
  },[peopleView,chatId,ready]);
  useEffect(()=>{if(!toast)return;const timer=setTimeout(()=>setToast(""),6500);return ()=>clearTimeout(timer);},[toast]);
  useEffect(()=>{
    if(menu===null)return;
    const away=(event:PointerEvent)=>{if(!(event.target as HTMLElement).closest(".message-menu,.message-tools"))setMenu(null);};
    const key=(event:KeyboardEvent)=>{if(event.key==="Escape")setMenu(null);};
    document.addEventListener("pointerdown",away);document.addEventListener("keydown",key);
    return ()=>{document.removeEventListener("pointerdown",away);document.removeEventListener("keydown",key);};
  },[menu]);
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>{
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==="k"){event.preventDefault();setModal(m=>m==="switch"?"":"switch");}
      else if(event.key==="Escape"&&!document.querySelector("dialog[open]")){setMobile(false);setMembersSheet(false);}
    };
    document.addEventListener("keydown",key);
    return ()=>document.removeEventListener("keydown",key);
  },[]);
  function openAdmin(tab:"Members"|"Servers"="Members",channelId?:string){
    setAdminView({tab,channelId});
    setModal("admin");
  }
  function openServer(id:string){
    dmRequest.current++;setOpeningDm(false);
    focusDmComposer.current="";focusPeople.current=false;
    setInbox(false);setMobile(false);setMembersSheet(false);
    setServer(id);setStage(false);setServerMenu(false);setFind("");setPinned(false);
    setSelected(space?.channels.find(c=>c.server===id&&c.kind==="text")?.id??"");
  }
  function openInbox(search=false){
    dmRequest.current++;setOpeningDm(false);
    focusDmComposer.current="";focusPeople.current=false;
    setInbox(true);setSelected("");setStage(false);setServerMenu(false);setFind("");setPinned(false);
    setMobile(false);setMembersSheet(false);
    if(search){
      if(peopleSearch.current)peopleSearch.current.focus();
      else focusPeople.current=true;
    }else setPeopleQuery("");
  }
  function choose(c:Channel){
    dmRequest.current++;setOpeningDm(false);
    focusDmComposer.current="";focusPeople.current=false;
    setInbox(c.kind==="dm");
    if(c.server)setServer(c.server);
    if(c.kind==="dm"){setMembersSheet(false);setServerMenu(false);}
    setMobile(false);setFind("");setPinned(false);setSelected(c.id);
    if(c.kind==="voice"){setStage(true);void join(c);}
    else setStage(false);
  }
  async function openDirectMessage(users:string[]){
    const existing=users.length===1?directMessagesRef.current.find(dm=>dm.participants.length===1&&dm.participants[0].id===users[0]):undefined;
    if(existing){
      choose(existing);setModal("");
      focusDmComposer.current=existing.id;
      if(chatId===existing.id&&ready===chatId&&!find&&!pinned)requestAnimationFrame(()=>{
        if(focusDmComposer.current===existing.id&&feed.current?.dataset.channel===existing.id){
          draftInput.current?.focus();
          focusDmComposer.current="";
        }
      });
      return;
    }
    const attempt=++dmRequest.current;
    setOpeningDm(true);
    try{
      const result=await request<{id:string}>("dm",{users});
      if(attempt!==dmRequest.current)return;
      setInbox(true);setSelected(result.id);setStage(false);setFind("");setPinned(false);
      setMobile(false);setMembersSheet(false);setServerMenu(false);setModal("");
      focusDmComposer.current=result.id;
      refreshDirectMessages();
    }catch(e){if(attempt===dmRequest.current)report((e as Error).message);}
    finally{if(attempt===dmRequest.current)setOpeningDm(false);}
  }
  const join=(c:Channel)=>voice.join(c.id,prefs,limit);
  // Updated after each render so the poll loop always rejoins with the latest settings.
  useEffect(()=>{followMove.current=(from,room)=>{
    if(movedTo.current===from.peer+room)return;
    movedTo.current=from.peer+room;
    const name=space?.channels.find(c=>c.id===room)?.name??"another voice room";
    setSelected(s=>s===from.channel?room:s);
    setToast("You were moved to "+name+".");
    // Moved away and back again before rejoining: the old call is stale, so start over in that room.
    if(room===from.channel)voice.disconnect();
    // If the new room cannot be joined, the old call has no room left, so it ends.
    void voice.join(room,prefs,limit).then(()=>{if(voice.call===from)voice.ended(from);});
  };});
  const [dropRoom,setDropRoom]=useState("");
  // Only people you may move can be dragged, and only onto voice rooms of the same server.
  const [moderating,setModerating]=useState("");
  // Refresh timeouts and last-online labels every 15 seconds.
  const [clock,setClock]=useState(()=>Date.now());
  useEffect(()=>{const timer=setInterval(()=>setClock(Date.now()),15000);return ()=>clearInterval(timer);},[]);
  // Right-clicking someone in a voice room, or "Moderate" in the member list, opens their member actions.
  const manage=(uid:string)=>{if(uid!==person?.id){setModerating(uid);setModal("moderate");}};
  const timeoutOf=(uid:string,serverId=server)=>space?.timeouts?.find(t=>t.uid===uid&&t.server===serverId&&t.timeout>clock)?.timeout;
  const canMove=(c:Channel)=>c.kind==="voice"&&!!c.server&&!!space?.moderates?.includes(c.server);
  async function moveMember(uid:string,room:Channel){
    try{
      const {moved}=await request<{moved:boolean}>("move",{target:uid,channel:room.id});
      if(moved){roomsAt.current=0;const who=space?.people.find(p=>p.id===uid)?.name??"Member";setToast(who+" moved to "+room.name+".");}
    }catch(e){report(e instanceof Error?e.message:"Could not move that person.");}
  }
  const dropProps=(c:Channel):HTMLAttributes<HTMLElement>|undefined=>canMove(c)?{
    onDragEnter:e=>{if(e.dataTransfer.types.includes(voiceMoveType)){e.preventDefault();setDropRoom(c.id);}},
    onDragOver:e=>{if(e.dataTransfer.types.includes(voiceMoveType)){e.preventDefault();e.dataTransfer.dropEffect="move";}},
    onDragLeave:e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDropRoom(r=>r===c.id?"":r);},
    onDrop:e=>{const uid=e.dataTransfer.getData(voiceMoveType);setDropRoom("");if(uid){e.preventDefault();void moveMember(uid,c);}},
  }:undefined;
  async function logout(){
    try{const {signOut}=await request<{signOut?:string}>("logout",{});voice.disconnect();socket.stop();location.assign(signOut??"/signout-with-chatgpt?return_to=%2F");}
    catch(e){report((e as Error).message);}
  }
  async function enroll(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    try{
      const result=await request<Auth>("enroll",localAuth?{}:Object.fromEntries(data.entries()));
      updateAuth({...result,realtime:auth?.realtime});
    }catch(e){report((e as Error).message);}
  }
  function submitPending(pending:PendingMessage){
    const {channel,body:text,reply,client_message_id:clientMessageId}=pending;
    if(!clientMessageId)return;
    setOutbox(list=>list.map(row=>row.id===pending.id?{...row,failed:false}:row));
    void enqueue(()=>socket.request("message.create",{channel,text,reply,clientMessageId},{retry:true})).then(result=>{
      if(result.type==="message.ack"){
        // Keep the row until the subscriber also sees the committed projection.
        if(feed.current?.dataset.channel!==channel)setOutbox(list=>list.filter(row=>row.id!==pending.id));
        else setTimeout(()=>setOutbox(list=>list.filter(row=>row.id!==pending.id)),12_000);
      }else setOutbox(list=>list.map(row=>row.id===pending.id?{...row,failed:true}:row));
    },error=>{
      setOutbox(list=>list.map(row=>row.id===pending.id?{...row,failed:true}:row));
      report((error as Error).message);
    });
  }
  async function commitFile({file,text,replyId,itemKey,chunked,gif,previous}:{
    file:File;text:string;replyId?:number;itemKey:string;chunked:boolean;gif?:boolean;previous?:Promise<void>;
  }){
    const update=(next:UploadProgress)=>setProgress(all=>({...all,[itemKey]:next}));
    const legacyProgress=(fraction:number)=>update({fraction:Math.min(.99,fraction),bytes:0,total:file.size,speed:0,state:"uploading"});
    if(chunked && person){
      const job=attachmentTransfer(person.id,chatId,file,update);
      transfers.current.set(itemKey,job);
      const staged=await job.start();
      await previous;
      const message={channel:chatId,text,reply:replyId,clientMessageId:staged.id,attachment:staged.attachment};
      if(realtime)await socket.request("message.create",message,{retry:true});
      else await request("message",{...message,action:"send"});
      job.consumed();
      transfers.current.delete(itemKey);
      return;
    }
    const data=new FormData();
    data.set("channel",chatId);data.set("file",file);
    if(replyId)data.set("reply",String(replyId));
    if(gif){data.set("gif","1");data.set("text",text);}
    if(!realtime){
      if(!gif)await uploadWithProgress(data,legacyProgress);
      else await request("upload",data);
      return;
    }
    let staged=transferredFiles.current.get(file);
    if(!staged){
      data.set("stage","1");
      const result=!gif?await uploadWithProgress(data,legacyProgress)
        :await request<{attachment?:string}>("upload",data);
      if(!result.attachment)throw new Error("RaRRcord did not confirm the upload.");
      staged={attachment:result.attachment,id:crypto.randomUUID()};
      transferredFiles.current.set(file,staged);
    }
    await socket.request("message.create",{channel:chatId,text,reply:replyId,clientMessageId:staged.id,attachment:staged.attachment},{retry:true});
    transferredFiles.current.delete(file);
  }
  const sendText=(channel:string,text:string,reply?:number)=>realtime
    ?socket.request("message.create",{channel,text,reply,clientMessageId:crypto.randomUUID()},{retry:true})
    :request("message",{channel,text,reply,action:"send"});
  async function send(event:FormEvent){
    event.preventDefault();
    const text=draft.trim();
    if(!chatChannel || (sending ? !text || !!edit : !text&&!gif&&!files.length))return;
    if(!edit&&(sending||!gif&&!files.length)&&person){
      if(outbox.length>=64){report("Finish or dismiss pending messages before sending more.");return;}
      // Plain text: clear the box and show the message straight away; requests go out in order behind the scenes.
      const channel=chatId,replyTo=reply?.id;
      const pending:PendingMessage={...pendingMessage(person,channel,text,reply),client_message_id:realtime?crypto.randomUUID():undefined};
      setOutbox(list=>[...list,pending]);
      setDrafts(previous=>previous[channel]===draft?{...previous,[channel]:""}:previous);
      closeJumpHistory();setReply(null);draftInput.current?.focus();
      if(find||pinned){setFind("");setPinned(false);}
      if(realtime){submitPending(pending);return;}
      const drop=()=>setOutbox(list=>list.filter(p=>p!==pending));
      void enqueue(()=>request("message",{channel,text,action:"send",reply:replyTo})).then(()=>{
        pollNow.current();
        // If the echo never arrives (you switched away), stop showing the copy.
        setTimeout(drop,8000);
      },e=>{
        drop();
        setDrafts(previous=>previous[channel]?previous:{...previous,[channel]:text});
        report((e as Error).message);
      });
      return;
    }
    setSending(true);
    const attachmentSend=!edit&&(!!gif||files.length>0);
    if(attachmentSend){
      setDrafts(previous=>previous[chatId]===draft?{...previous,[chatId]:""}:previous);
      setReply(null);
    }
    try{
      if(files.length&&!edit){
        const config=await attachmentUploadConfig();
        const limit=config?.files??1;
        for(let offset=0;offset<files.length;offset+=limit){
          let previous=Promise.resolve();
          const batch=files.slice(offset,offset+limit).map((item,index)=>{
            const turn=previous;
            const task=(async()=>{
              if(skippedTransfers.current.delete(item.key))return;
              const replyId=reply&&!text&&offset+index===0?reply.id:undefined;
              try{
                await commitFile({file:item.file,text:"",replyId,itemKey:item.key,chunked:!!config,previous:turn});
                setStaged(list=>list.filter(s=>s.key!==item.key));
              }catch(error){
                if(!(error instanceof DOMException && error.name==="AbortError"))throw error;
              }finally{
                setProgress(previous=>{const next={...previous};delete next[item.key];return next;});
              }
            })();
            previous=task.then(()=>{},()=>{});
            return task;
          });
          const results=await Promise.allSettled(batch);
          const rejected=results.find(result=>result.status==="rejected");
          if(rejected?.status==="rejected")throw rejected.reason;
        }
        if(text)await sendText(chatId,text,reply?.id);
      }else if(gif&&!edit){
        await commitFile({file:gif,text,replyId:reply?.id,itemKey:"gif",gif:true,chunked:!!await attachmentUploadConfig()});
        setGifDraft(previous=>previous?.file===gif?null:previous);
      }else if(edit){
        if(realtime)await socket.request("message.update",{channel:chatId,id:edit.id,text});
        else await request("message",{channel:chatId,text,action:"edit",id:edit.id});
      }else await sendText(chatId,text,reply?.id);
      if(!attachmentSend)setDrafts(previous=>previous[chatId]===draft?{...previous,[chatId]:""}:previous);
      pollNow.current();
      if(feed.current?.dataset.channel===chatId){
        closeJumpHistory();setEdit(null);if(!attachmentSend)setReply(null);draftInput.current?.focus();
        if(find||pinned){setFind("");setPinned(false);}
      }
    }catch(e){
      if(attachmentSend&&draft)setDrafts(previous=>({...previous,[chatId]:[draft,previous[chatId]].filter(Boolean).join("\n")}));
      if(!(e instanceof DOMException && e.name==="AbortError"))report((e as Error).message);
    }
    finally{skippedTransfers.current.clear();setProgress({});setSending(false);}
  }
  function stageFiles(list:File[]){
    if(edit){report("Finish editing before attaching files.");return;}
    const gifs=list.filter(f=>f.type==="image/gif"||/\.gif$/i.test(f.name));
    const rest=list.filter(f=>!gifs.includes(f));
    if(gifs[0]&&!rest.length&&list.length===1){selectGif(gifs[0]);return;}
    setStaged(previous=>{
      const next=[...previous];
      for(const file of list){
        if(next.some(item=>item.channel===chatId && item.file.name===file.name && item.file.size===file.size && item.file.lastModified===file.lastModified))continue;
        if(next.length<10)next.push({channel:chatId,file,key:crypto.randomUUID()});
      }
      return next;
    });
    draftInput.current?.focus();
  }
  async function action(kind:string,m:Message,extra:{emoji?:string;remove?:boolean;reason?:string}={}){
    try{
      const target={channel:chatId,id:m.id};
      if(!realtime){await request("message",{...target,action:kind,...extra});pollNow.current();}
      else if(kind==="react")await socket.request(extra.remove?"reaction.remove":"reaction.add",{...target,emoji:extra.emoji??""});
      else if(kind==="delete")await socket.request("message.delete",target);
      else if(kind==="pin")await socket.request("message.pin",target);
      else if(kind==="report")await socket.request("message.report",{...target,reason:extra.reason??""});
    }
    catch(e){report((e as Error).message);}
  }
  function closeJumpHistory(){
    jumpRequest.current++;
    stick.current=true;
    setJumpHistory(undefined);
    setAwayFrom(null);
  }
  // Message rows get one stable set of handlers that call the latest ones, so unchanged rows skip re-rendering.
  useLayoutEffect(()=>{
    rowHandlers.current={
      action,
      reply:m=>{setReply(m);draftInput.current?.focus();},
      pick:m=>setPicker(m),
      edit:m=>{setPicker(null);setReply(null);setEdit(m);setDraft(m.body);draftInput.current?.focus();},
      jump:(id,loadContext)=>void jumpTo(id,loadContext),
      copyLink:async(channel,id)=>{
        try{
          await navigator.clipboard.writeText(location.origin+messageLinkPath(channel,id));
          setToast("Message link copied.");
        }catch{report("Could not copy the message link.");}
      },
      remove:async m=>{
        const answer=await confirmAction({title:"Delete message",body:"This removes the message for everyone. It can't be undone.",action:"Delete message",danger:true});
        if(answer.ok)void action("delete",m);
      },
      report:async m=>{
        const answer=await confirmAction({title:"Report message",body:"Administrators will see this message and your reason.",action:"Send report",reason:"Why are you reporting it?"});
        if(answer.ok&&answer.reason)void action("report",m,{reason:answer.reason});
      },
    };
  });
  function changeDraft(text:string){
    setDraft(text);
    if(Date.now()-lastTyping.current>3000){
      lastTyping.current=Date.now();
      void (realtime?socket.request(text?"typing.start":"typing.stop",{channel:chatId}):request("typing",{channel:chatId})).catch(()=>{});
    }
  }
  function trackMention(input:HTMLTextAreaElement){
    const text=input.value,position=input.selectionStart;
    setMentionCursor(input.selectionStart===input.selectionEnd?{channel:chatId,text,position}:undefined);
    setMentionIndex(0);
  }
  function insertMention(person:MentionPerson){
    const input=draftInput.current;
    if(!input||!mention)return;
    const handle="@"+person.username+" ";
    const text=draft.slice(0,mention.start)+handle+draft.slice(mention.end);
    if(text.length>8000){report("This message is already at the character limit.");return;}
    setDraft(text);setMentionCursor(undefined);
    requestAnimationFrame(()=>{
      if(input!==draftInput.current)return;
      input.focus();input.setSelectionRange(mention.start+handle.length,mention.start+handle.length);
    });
  }
  function insertEmoji(emoji:string){
    const input=draftInput.current;
    const start=input?.selectionStart??draft.length;
    const end=input?.selectionEnd??start;
    const text=draft.slice(0,start)+emoji+draft.slice(end);
    setPicker(null);
    if(text.length>8000){report("This message is already at the character limit.");return;}
    changeDraft(text);
    requestAnimationFrame(()=>{
      if(input&&input===draftInput.current){input.focus();input.setSelectionRange(start+emoji.length,start+emoji.length);}
    });
  }
  function selectGif(file:File){
    if(edit){report("Finish editing before adding a GIF.");return;}
    setGifDraft({channel:chatId,file});setPicker(null);draftInput.current?.focus();
  }
  function pasteGif(event:ClipboardEvent<HTMLElement>){
    const list=Array.from(event.clipboardData.files);
    if(!list.length)return;
    event.preventDefault();
    if(picker==="gif"){const file=list.find(file=>file.type==="image/gif"||/\.gif$/i.test(file.name));if(file)selectGif(file);return;}
    stageFiles(list);
  }
  async function earlier(){
    if(!messages[0])return;
    const current=chatId;
    const old=feed.current?.scrollHeight??0;
    try{
      const page=await request<History>("history?channel="+encodeURIComponent(current)+"&before="+messages[0].id);
      if(feed.current?.dataset.channel!==current)return;
      stick.current=false;
      setMessages(rows=>[...page.messages.filter(m=>!rows.some(x=>x.id===m.id)),...rows].slice(0,350));
      setHasMore(page.messages.length===50);
      requestAnimationFrame(()=>{if(feed.current)feed.current.scrollTop=feed.current.scrollHeight-old;});
    }catch(e){report((e as Error).message);}
  }
  // Two or more shares split the stage evenly in the largest 16:9 grid that fits; people move to a strip below.
  // Counted here because hooks must run before the sign-in early return.
  const shareCount=(call?.feeds.filter(f=>f.kind==="screen").length??0)+(screenPreview&&(call?.screenPreview??call?.local.get("screen"))?1:0);
  const splitShares=!speaker&&shareCount>1;
  const [fitRef,fit]=useBestFit(splitShares?shareCount:0);
  // "/" commands and live YouTube results for the music bot. Picking a video puts its /play link in
  // the box and sends it once React has drawn the new text.
  const slash=useSlashCommands({draft,enabled:!!chatChannel&&chatChannel.kind!=="dm"&&!(chatChannel.server&&person&&timeoutOf(person.id,chatChannel.server))&&!edit,
    setDraft:text=>{changeDraft(text);draftInput.current?.focus();},
    send:text=>{changeDraft(text);requestAnimationFrame(()=>draftInput.current?.form?.requestSubmit());}});
  if(!auth?.active){
    return <main className="entry"><section className="entry-card"><span className="brand-mark">R</span><h1>RaRRcord</h1>
      {!auth?<p>{toast||"Checking your session…"}</p>:!person?
        <><p>Set up your profile to request access to the community.</p><form className="settings-form" onSubmit={enroll} autoComplete="off">{localAuth?<p>Your sign-in username will be your public display name.</p>:<><label>Username<input name="username" required minLength={3} maxLength={24} pattern="[A-Za-z0-9_]+" autoComplete="username"/></label><label>Display name<input name="name" autoComplete="off" required maxLength={40}/></label><label>Invitation code (optional)<input name="invite" maxLength={64} autoComplete="off"/></label></>}<button className="primary">Continue</button></form></>:
        person.state==="approved"?<><p>Continue to your RaRRcord session.</p><form onSubmit={enroll}><button className="primary">Continue</button></form></>:
        <><h2>{person.state==="pending"?"Approval pending":"Account unavailable"}</h2><p>{person.state==="pending"?"A community administrator needs to approve your request.":"Contact your community administrator to check your access."}</p><button onClick={refreshAuth}>Check status</button></>}
      {toast&&auth&&<div role="status" className="form-error">{toast}</div>}
      <div className="inline"><a href="/privacy">Privacy</a>{auth&&<button onClick={logout}>Sign out</button>}</div>
    </section></main>;
  }
  const channels=space?.channels.filter(c=>c.server===server)??[];
  const threads=directMessages??[];
  const unreadDms=threads.filter(c=>c.unread>0);
  const dmTotal=unreadDms.reduce((total,c)=>total+c.unread,0);
  const query=peopleQuery.trim().toLowerCase();
  const people=space?.people.filter(p=>p.id!==personId&&(p.name.toLowerCase().includes(query)||("@"+p.username.toLowerCase()).includes(query)))??[];
  const groups=[...new Set(channels.map(c=>c.category||"Channels"))];
  const avatars=new Map(space?.people.map(p=>[p.id,!!p.avatar])??[]);
  const membersOf=(id:string):VoiceMember[]=>{
    // Your own room comes from the live call roster, which is fresher and knows who is speaking.
    // Both lists arrive in the order people joined the room, so nobody moves while they talk.
    if(call?.channel===id){
      const seen=new Set<string>();
      return call.participants.filter(p=>!seen.has(p.uid)&&seen.add(p.uid)).map(p=>({uid:p.uid,name:p.name,avatar:avatars.get(p.uid)??false,live:!!p.screen,cam:!!p.cam,speaking:call.speaking(p.peer)})).sort((a,b)=>a.name.localeCompare(b.name)||a.uid.localeCompare(b.uid));
    }
    return rooms.filter(r=>r.channel===id).map(r=>({uid:r.uid,name:r.name,avatar:!!r.has_avatar,live:!!r.screen,cam:!!r.cam,speaking:false})).sort((a,b)=>a.name.localeCompare(b.name)||a.uid.localeCompare(b.uid));
  };
  // When a voice room's call started: the earliest join among the people in it now.
  const roomSince=(id:string)=>{const times=rooms.filter(r=>r.channel===id&&(r.joined??0)>0).map(r=>r.joined!);return times.length?Math.min(...times):undefined;};
  const currentServer=space?.servers.find(s=>s.id===server);
  const admin=person?.role==="admin";
  const emptyServer=!!currentServer&&!channels.length;
  const callServer=space?.servers.find(s=>s.id===space.channels.find(c=>c.id===call?.channel)?.server)?.name;
  // Direct messages belong to no server, so they keep the plain chat colour.
  const backdrop=inbox?undefined:serverBackground(currentServer);
  const myTimeout=chatChannel?.server&&person?timeoutOf(person.id,chatChannel.server):undefined;
  const callTitle=space?.channels.find(c=>c.id===call?.channel)?.name;
  const feeds=call?.feeds.filter(f=>f.kind!=="voice")??[];
  const screens=feeds.filter(f=>f.kind==="screen");
  // Sort call tiles by name and stable identifiers so speaking does not move them.
  const stagePeople=call?[...call.participants].sort((a,b)=>a.name.localeCompare(b.name)||a.uid.localeCompare(b.uid)||a.peer.localeCompare(b.peer)):[];
  const ownCam=call?.local.get("cam");
  // The self preview plays a low-rate copy, so it costs your PC little while you game.
  const ownScreen=screenPreview?call?.screenPreview??call?.local.get("screen"):undefined;
  // Volumes are saved per user, so a peer (one join of a call) is looked up to its user first.
  const uidOf=(peer:string)=>call?.participants.find(p=>p.peer===peer)?.uid??peer;
  const voiceVolume=(peer:string)=>volumes[uidOf(peer)]??1;
  const streamVolume=(peer:string)=>volumes[streamVolumeKey(uidOf(peer))]??1;
  const bounded=viewingHistory?.messages??(ready===chatId?messages.slice(-350):[]);
  const byId=new Map(bounded.map(m=>[m.id,m]));
  const unseen=awayFrom===null||viewingHistory?0:bounded.filter(m=>m.id>awayFrom&&m.uid!==person?.id).length;
  const sheetOpen=mobile||(!wide&&membersSheet);
  return <div className={"assembly "+(members?"with-members ":"")+(mobile?"mobile-nav ":"")+(prefs.compact?"compact":"")}>
    <nav className="rail" aria-label="Direct messages and servers">
      <div className={"rail-item"+(inbox?" selected":"")}>
        <button type="button" className={"server-pill inbox-pill"+(inbox?" selected":"")} aria-label={"Direct messages"+(dmTotal?", "+dmTotal+" unread":"")} title="Direct messages" aria-current={inbox||undefined} onClick={()=>openInbox()}>
          {logoVersion?<img src={appLogoUrl(logoVersion)} alt=""/>:<MessageSquare size={23}/>}
          {dmTotal>0&&<b className="badge" aria-hidden="true">{badgeCount(dmTotal)}</b>}
        </button>
      </div>
      {unreadDms.length>0&&<div className="rail-dms" role="group" aria-label="Unread direct messages">
        {unreadDms.map(dm=><div key={dm.id} className={"rail-item unread"+(inbox&&selected===dm.id?" selected":"")}>
          <button type="button" className="rail-dm" title={dmName(dm)} aria-label={dmName(dm)+", "+dm.unread+" unread"} onClick={()=>choose(dm)}>
            <ConversationAvatar dm={dm}/><b className="badge" aria-hidden="true">{badgeCount(dm.unread)}</b>
          </button>
        </div>)}
      </div>}
      <hr/>
      <div className="rail-servers">
      {space?.servers.map(s=>{
        // A white pill marks the open server; a short one marks servers with unread messages.
        const active=!inbox&&s.id===server;
        const unread=!active&&space.channels.some(c=>c.server===s.id&&c.unread>0);
        return <div key={s.id} className={"rail-item"+(active?" selected":"")+(unread?" unread":"")}><button className={"server-pill"+(active?" selected":"")} title={s.name} aria-label={s.name+(unread?", unread messages":"")} aria-current={active||undefined} onClick={()=>openServer(s.id)}>{s.picture?<img src={serverPictureUrl(s.id,s.picture)} alt=""/>:s.icon||initials(s.name)}</button></div>;
      })}
      {admin&&<div className="rail-item"><button className="server-pill add" aria-label="Manage servers" title="Manage servers" onClick={()=>openAdmin("Servers")}><Plus size={22}/></button></div>}
      <div className="rail-bottom"><IconButton label="Diagnostics" onClick={()=>setModal("diagnostics")}><AudioLines size={19}/></IconButton><IconButton label="Help" onClick={()=>setModal("help")}><CircleHelp size={19}/></IconButton></div>
      </div>
    </nav>
    <aside className="sidebar">
      {inbox?<><header className="community-header dm-sidebar-header">
        <button type="button" onClick={()=>openInbox(true)}><Search size={16}/>Find a person</button>
      </header>
      <ConversationList threads={directMessages} selected={selected} open={choose}/></>:<>
      <header className="community-header">
        <button type="button" className="server-menu-button" aria-haspopup="menu" aria-expanded={serverMenu} onClick={()=>setServerMenu(!serverMenu)}><h2>{currentServer?.name??"Community"}</h2>{serverMenu?<X size={18}/>:<ChevronDown size={18}/>}</button>
        {serverMenu&&<><div className="menu-catcher" aria-hidden="true" onClick={()=>setServerMenu(false)}/>
          <div className="server-menu" role="menu" aria-label={(currentServer?.name??"Server")+" menu"} onKeyDown={e=>{if(e.key==="Escape")setServerMenu(false);}} onClick={()=>setServerMenu(false)}>
            {admin&&<button role="menuitem" autoFocus className="accent" onClick={()=>openAdmin()}>Invite people<UserPlus size={17}/></button>}
            {admin&&<button role="menuitem" onClick={()=>openAdmin("Servers")}>Server settings<Settings size={17}/></button>}
            <button role="menuitem" autoFocus={!admin} onClick={()=>openInbox(true)}>New direct message<MessageSquare size={17}/></button>
            <hr/>
            <button role="menuitem" onClick={()=>setModal("settings")}>User settings<Settings size={17}/></button>
            <button role="menuitem" onClick={()=>setModal("help")}>Help<CircleHelp size={17}/></button>
          </div></>}
      </header>
      <div className="channel-list">
        {!space&&<div className="skeleton-list" aria-label="Loading channels">{[60,75,50,0,55,70].map((w,i)=>w?<span key={i} className="skeleton" style={{width:w+"%"}}/>:<br key={i}/>)}</div>}
        {groups.map(group=><details key={group} open><summary><span>{group}</span><ChevronDown size={12}/>{admin&&channels.some(c=>c.server===server&&(c.category||"Channels")===group)&&<button type="button" className="category-add" aria-label={"Manage channels in "+group} title="Manage channels" onClick={e=>{e.preventDefault();e.stopPropagation();openAdmin("Servers");}}><Plus size={16}/></button>}</summary>{channels.filter(c=>(c.category||"Channels")===group).map(c=>{
          const unread=c.unread>0&&chatId!==c.id;
          const since=c.kind==="voice"?roomSince(c.id):undefined;
          return <Fragment key={c.id}><div className="channel-row"><button className={"channel "+(selected===c.id?"selected":"")+(unread?" unread":"")+(call?.channel===c.id?" connected":"")+(dropRoom===c.id?" drop-target":"")} onClick={()=>choose(c)} {...(c.kind==="voice"?dropProps(c):undefined)}>
            {c.kind==="voice"?<Volume2 size={19}/>:c.kind==="private"?<LockKeyhole size={17}/>:<Hash size={19}/>}<span>{c.name}</span>{since&&<CallTimer since={since}/>}
          </button>{admin&&c.server&&<button type="button" className="channel-gear" aria-label={"Edit channel "+c.name} title="Edit channel" onClick={()=>openAdmin("Servers",c.id)}><Settings size={15}/></button>}</div>
          {c.kind==="voice"&&<VoiceMembers members={membersOf(c.id)} movable={canMove(c)} dropProps={dropProps(c)} manage={canMove(c)?manage:undefined} pings={shownPings}/>}</Fragment>;
        })}</details>)}
      </div></>}
      <div className="user-area">
        {call&&<div className="voice-status">
          <div className="voice-status-top">
            <div className="voice-status-text"><b><SignalBars size={16}/>Voice Connected</b><span title={callTitle}>{callTitle}{callServer?" / "+callServer:""}</span></div>
            <IconButton label="Disconnect" onClick={()=>voice.disconnect()}><PhoneOff size={18}/></IconButton>
          </div>
          <div className="voice-status-actions">
            <button type="button" className={call.local.has("cam")?"on":""} aria-label={call.local.has("cam")?"Turn off camera":"Turn on camera"} title={call.local.has("cam")?"Turn off camera":"Turn on camera"} aria-pressed={call.local.has("cam")} onClick={()=>void call.toggle("cam")}>{call.local.has("cam")?<Video size={18}/>:<VideoOff size={18}/>}</button>
            <button type="button" className={call.local.has("screen")?"on":""} aria-label={call.local.has("screen")?"Stop sharing your screen":"Share your screen"} title={call.local.has("screen")?"Stop sharing":"Share your screen"} aria-pressed={call.local.has("screen")} onClick={()=>void call.toggle("screen")}>{call.local.has("screen")?<MonitorOff size={18}/>:<MonitorUp size={18}/>}</button>
          </div>
        </div>}
        <footer className="profile">
          {person&&<Avatar name={person.name} uid={person.id} has={person.avatar} status={person.status}/>}
          <div title={person?"@"+person.username:undefined}><b>{person?.name}</b><small>{person?statusLabel(person.status):""}</small></div>
          <IconButton label={!call?"Join a voice room to use your microphone":call.microphonePending?"Starting microphone":call.microphoneActive?"Mute microphone":call.local.has("voice")?"Unmute microphone":"Enable microphone"} active={!!call&&!call.microphoneActive} danger={!!call&&!call.microphoneActive} disabled={!call||call.microphonePending||call.deaf} onClick={()=>void call?.toggleMicrophone()}>{!call||call.microphoneActive?<Mic size={18}/>:<MicOff size={18}/>}</IconButton>
          <IconButton label={!call?"Join a voice room to deafen":call.deaf?"Undeafen":"Deafen"} active={!!call?.deaf} danger={!!call?.deaf} disabled={!call} onClick={()=>{if(call)call.setDeaf(!call.deaf);}}>{call?.deaf?<HeadphoneOff size={18}/>:<Headphones size={18}/>}</IconButton>
          <IconButton label="User settings" onClick={()=>setModal("settings")}><Settings size={18}/></IconButton>
        </footer>
      </div>
    </aside>
    <main className={"conversation"+(backdrop?" has-backdrop":"")+(mainStage?" voice-view":"")} style={backdrop?{background:backdrop}:undefined}>
      <header className="topbar">
        <span className="mobile-toggle"><IconButton label="Toggle navigation" active={mobile} onClick={()=>{setMembersSheet(false);setMobile(!mobile);}}><Menu size={20}/></IconButton></span>
        <div className="location-title">{mainStage?<Volume2 size={22}/>:directMessage?<ConversationAvatar dm={directMessage} presence/>:inbox?<MessageSquare size={22}/>:channel?.kind==="private"?<LockKeyhole size={20}/>:<Hash size={22}/>}<h1>{mainStage?callTitle??channel?.name??"Voice room":channel?.name??(inbox?"Direct messages":currentServer?.name??"Community")}</h1></div>
        <span className="channel-description">{channel?.description}</span>
        <div className="top-actions">
          {realtime&&<span className="connection-status" data-state={connection} role="status" title={connection}><i aria-hidden="true"/>{connection}</span>}
          {call&&!mainStage&&<button className="subtle" onClick={()=>{setFind("");setPinned(false);setStage(true);}}>View call</button>}
          {mainStage&&voiceRoom&&<button type="button" className={"sidechat-toggle"+(sidechatOpen?" active":"")} aria-expanded={sidechatOpen} aria-controls={sidechatOpen?"voice-sidechat":undefined} aria-label={sidechatOpen?"Close sidechat":"Open sidechat"} title="Sidechat" onClick={()=>setSidechat(sidechatOpen?"":voiceRoom.id)}><MessageSquare size={20}/>{!sidechatOpen&&voiceRoom.unread>0&&<b className="badge">{Math.min(voiceRoom.unread,99)}{voiceRoom.unread>99?"+":""}</b>}</button>}
          {!mainStage&&chatChannel&&<><label className="search"><Search size={16}/><input aria-label="Search messages" value={find} placeholder="Search messages" onChange={e=>setFind(e.target.value)}/></label><IconButton label="Pinned messages" active={pinned} onClick={()=>setPinned(!pinned)}><Pin size={19}/></IconButton></>}
          {!inbox&&<IconButton label="Toggle member list" active={members} onClick={()=>{if(wide)setMembersPref(!membersPref);else{setMobile(false);setMembersSheet(!membersSheet);}}}><Users size={20}/></IconButton>}
          {admin&&<IconButton label="Administration" onClick={()=>openAdmin()}><Shield size={19}/></IconButton>}
        </div>
      </header>
      <div className={"conversation-body"+(sidechatOpen?" with-sidechat":"")}>
      {mainStage&&<div className="stage">
        {call?<>{(screens.length>0||call.participants.length>2)&&<div className="stage-head"><button type="button" className="view-toggle" aria-pressed={speaker} onClick={()=>setSpeaker(!speaker)}>{speaker?<><LayoutGrid size={16}/>Grid view</>:<><Maximize2 size={16}/>Focus view</>}</button></div>}
          {(()=>{
            const shares=<>
            {ownScreen&&<StageTile key="own-screen" name="Your screen" uid={call.peer+"-screen"} screen live stream={ownScreen} deaf output={prefs.output} volume={0}
              actions={<button type="button" onClick={()=>previewScreen(false)}><EyeOff size={15}/>Hide preview</button>}/>}
            {screens.map(f=>{const who=call.participants.find(p=>p.peer===f.peer);return <StageTile key={f.key} name={(who?.name??"Someone")+"’s screen"} uid={who?.uid??f.peer} screen
              stream={f.stream} deaf={call.deaf} output={prefs.output} volume={streamVolume(f.peer)}
              actions={<><VolumeControl label={"Stream volume for "+(who?.name??"this screen")} value={streamVolume(f.peer)} output={prefs.output} change={v=>changeVolume(streamVolumeKey(uidOf(f.peer)),v)}/>
                <button type="button" onClick={()=>call.watch(f.peer,"screen",false)}><MonitorOff size={15}/>Stop watching</button></>}/>;})}</>;
            const people=<>{stagePeople.map(participant=>{
              const you=participant.peer===call.peer;
              const cam=you?ownCam:feeds.find(f=>f.peer===participant.peer&&f.kind==="cam")?.stream;
              return <StageTile key={participant.peer} name={participant.name+(you?" (you)":"")} uid={participant.uid} avatar={avatars.get(participant.uid)??false}
                speaking={call.speaking(participant.peer)} stream={cam} mirror={you} deaf={you||call.deaf} output={prefs.output} volume={voiceVolume(participant.peer)}
                live={!!participant.screen} ping={pingOf(participant.uid)}
                actions={you?(participant.screen&&call.local.has("screen")&&!screenPreview?<button type="button" onClick={()=>previewScreen(true)}><Eye size={15}/>Show my screen</button>:null):<>
                  {participant.cam?<button type="button" onClick={()=>call.watch(participant.peer,"cam",!call.watching(participant.peer,"cam"))}>{call.watching(participant.peer,"cam")?<><VideoOff size={15}/>Hide camera</>:<><Video size={15}/>Show camera</>}</button>:null}
                  {participant.screen&&!call.watching(participant.peer,"screen")?<button type="button" onClick={()=>call.watch(participant.peer,"screen",true)}><MonitorUp size={15}/>Show screen</button>:null}
                  <VolumeControl label={"Volume for "+participant.name} value={voiceVolume(participant.peer)} output={prefs.output} change={v=>changeVolume(participant.uid,v)}/>
                </>}/>;
            })}</>;
            return splitShares?<div className="stage-grid screen-split">
              <div className="screen-fit" ref={fitRef} style={{"--tile-w":fit.width+"px"} as CSSProperties}>{shares}</div>
              <div className="people-strip">{people}</div>
            </div>:<div className={"stage-grid"+(speaker?" speaker":"")} data-count={Math.min(shareCount+call.participants.length,5)}>{shares}{people}</div>;
          })()}
          <div className="call-bar" role="toolbar" aria-label="Call controls">
            <button type="button" className={"call-button"+(call.microphoneActive?"":" off")} aria-label={call.microphonePending?"Starting microphone":call.microphoneActive?"Mute microphone":call.local.has("voice")?"Unmute microphone":"Turn on microphone"} title={call.microphoneActive?"Mute":"Unmute"} aria-pressed={!call.microphoneActive} disabled={call.microphonePending||(call.deaf&&!call.local.has("voice"))} onClick={()=>void call.toggle("voice")}>{call.microphoneActive?<Mic size={20}/>:<MicOff size={20}/>}</button>
            <button type="button" className={"call-button"+(call.deaf?" off":"")} aria-label={call.deaf?"Undeafen":"Deafen"} title={call.deaf?"Undeafen":"Deafen"} aria-pressed={call.deaf} onClick={()=>call.setDeaf(!call.deaf)}>{call.deaf?<HeadphoneOff size={20}/>:<Headphones size={20}/>}</button>
            <button type="button" className={"call-button"+(call.local.has("cam")?" on":"")} aria-label={call.local.has("cam")?"Turn off camera":"Turn on camera"} title={call.local.has("cam")?"Turn off camera":"Turn on camera"} aria-pressed={call.local.has("cam")} onClick={()=>void call.toggle("cam")}>{call.local.has("cam")?<Video size={20}/>:<VideoOff size={20}/>}</button>
            <button type="button" className={"call-button"+(call.local.has("screen")?" on":"")} aria-label={call.local.has("screen")?"Stop sharing your screen":"Share your screen"} title={call.local.has("screen")?"Stop sharing":"Share screen"} aria-pressed={call.local.has("screen")} onClick={()=>void call.toggle("screen")}>{call.local.has("screen")?<MonitorOff size={20}/>:<MonitorUp size={20}/>}</button>
            <button type="button" className="call-button" aria-label="Connection diagnostics" title="Diagnostics" onClick={()=>setModal("diagnostics")}><AudioLines size={20}/></button>
            <button type="button" className="call-button leave" aria-label="Leave call" title="Leave call" onClick={()=>voice.disconnect()}><PhoneOff size={20}/></button>
          </div>
        </>:<div className="voice-lobby">{(()=>{
          const here=voiceRoom?membersOf(voiceRoom.id):[];
          return <>
            <div className="lobby-faces" aria-hidden="true">{here.length?here.slice(0,5).map(m=><Avatar key={m.uid} name={m.name} uid={m.uid} has={m.avatar}/>):<Volume2 size={34}/>}</div>
            <h2>{voiceRoom?.name??"Voice room"}</h2>
            <p>{here.length?new Intl.ListFormat(undefined,{type:"conjunction"}).format(here.map(m=>m.name))+" "+(here.length===1?"is":"are")+" currently in voice":"No one is currently in voice"}</p>
            {voiceRoom&&<button className="lobby-join" onClick={()=>void join(voiceRoom)}>Join Voice</button>}
          </>;
        })()}</div>}
      </div>}
      {peopleView&&<section className="dm-directory" aria-labelledby="dm-directory-heading">
        <div className="dm-directory-inner">
          {threads.length>0&&<div className="dm-mobile-conversations"><ConversationList threads={threads} selected={selected} open={choose}/></div>}
          <div className="dm-directory-heading"><h2 id="dm-directory-heading">People</h2>
            <button type="button" className="subtle" onClick={()=>{setDmUsers([]);setModal("dm");}}><Users size={17}/>New group message</button>
          </div>
          <label className="search dm-search"><Search size={18}/><input ref={peopleSearch} aria-label="Search people" placeholder="Search by name or username" value={peopleQuery} onChange={e=>setPeopleQuery(e.target.value)}/></label>
          {!space?<p>Loading people…</p>:people.length?<ul className="dm-people">
            {people.map(p=><li key={p.id}><button type="button" disabled={openingDm} aria-label={"Message "+p.name+" (@"+p.username+")"} onClick={()=>void openDirectMessage([p.id])}>
              <Avatar name={p.name} uid={p.id} has={p.avatar} status={p.status}/><span><b>{p.name}</b><small>@{p.username}</small></span>
              <MessageSquare className="dm-person-action" size={18}/>
            </button></li>)}
          </ul>:<p>{query?"No people match your search.":"There are no other members to message."}</p>}
        </div>
      </section>}
      {inbox&&selected&&!chatChannel&&!mainStage&&<section className="chat-pane" aria-label="Direct message"><div className="blank"><p role="status">Opening conversation…</p></div></section>}
      {(!mainStage||sidechatOpen)&&(!inbox||chatChannel)&&<section className={"chat-pane"+(sidechatOpen?" voice-sidechat":"")} id={sidechatOpen?"voice-sidechat":undefined} aria-label={sidechatOpen?"Voice channel sidechat":isDirectChat?"Direct message":"Channel chat"}
        onDragEnter={e=>{if(chatChannel&&e.dataTransfer.types.includes("Files")){e.preventDefault();setDragging(true);}}}
        onDragOver={e=>{if(chatChannel&&e.dataTransfer.types.includes("Files"))e.preventDefault();}}
        onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node))setDragging(false);}}
        onDrop={e=>{setDragging(false);const list=Array.from(e.dataTransfer.files);if(chatChannel&&list.length){e.preventDefault();stageFiles(list);}}}>
        {dragging&&<div className="drop-zone" aria-hidden="true"><Paperclip size={28}/><b>Drop to attach to {isDirectChat?"":"#"}{chatChannel?.name}</b></div>}
        {sidechatOpen&&<header className="sidechat-header"><h2>{sidechatRoom.name} sidechat</h2><IconButton label="Close sidechat" onClick={()=>setSidechat("")}><X size={17}/></IconButton></header>}
        {viewingHistory&&<button type="button" className="history-return" onClick={closeJumpHistory}>
          <ArrowDown size={15}/>{find?"Back to search results":pinned?"Back to pinned messages":"Back to latest messages"}
        </button>}
        <div className="message-feed" data-channel={chatId} ref={feed} onScroll={e=>{
          if(viewingHistory)return;
          const el=e.currentTarget;const bottom=el.scrollHeight-el.scrollTop-el.clientHeight<100;stick.current=bottom;
          if(bottom&&awayFrom!==null)setAwayFrom(null);else if(!bottom&&awayFrom===null)setAwayFrom(bounded.at(-1)?.id??0);
        }}><div className="feed-inner" ref={feedInner}>
          {!viewingHistory&&hasMore&&bounded.length>=50&&<button className="older" onClick={earlier}>Load earlier messages</button>}
          {!bounded.length&&chatId&&ready!==chatId&&<div className="skeleton-feed" aria-label="Loading messages">{[72,48,90,60,36].map((w,i)=><div key={i} className="skeleton-message"><span className="skeleton avatar-skel"/><div><span className="skeleton" style={{width:"18%"}}/><span className="skeleton" style={{width:w+"%"}}/></div></div>)}</div>}
          {!bounded.length&&!(chatId&&ready!==chatId)&&<div className="blank"><span className="empty-icon">{sidechatOpen||isDirectChat?<MessageSquare size={26}/>:<Hash size={26}/>}</span><h2>{!chatChannel?(emptyServer?"No channels yet":"Welcome to RaRRcord"):find?"No matching messages":pinned?"No pinned messages":chatChannel.name}</h2>{(!chatId||ready===chatId)&&<p>{!chatChannel?(emptyServer?"This server has no channels you can open.":"Choose a channel to get started."):find?"Try another search.":pinned?"Pinned messages will appear here.":"Start the conversation."}</p>}{!chatChannel&&emptyServer&&admin&&<button className="primary" onClick={()=>openAdmin("Servers")}>Manage channels</button>}</div>}
          {bounded.map((m,i)=><MessageRow key={m.id} m={m} channel={chatId} links={links} previous={bounded[i-1]} replyTo={m.reply?byId.get(m.reply):undefined}
            me={personId} username={person?.username} admin={person?.role==="admin"} menuOpen={menu===m.id} unreadStart={!viewingHistory&&unreadFrom?.channel===chatId&&unreadFrom.id===m.id} actions={rowActions}/>)}
          {!viewingHistory&&ready===chatId&&!find&&!pinned&&outbox.filter(p=>p.channel===chatId).map((p,i,list)=><div key={p.id} className="pending-message" data-failed={!!p.failed} aria-label={p.failed?"Message failed":"Sending"}>
            {p.failed&&<span className="pending-actions">Message failed <button type="button" onClick={()=>submitPending(p)}>Retry</button> <button type="button" onClick={()=>setOutbox(list=>list.filter(row=>row.id!==p.id))}>Dismiss</button></span>}
            <div inert>
            <MessageRow m={p} channel={chatId} links={links} previous={i?list[i-1]:bounded.at(-1)} replyTo={p.reply?byId.get(p.reply):undefined} me={personId} username={person?.username} admin={false} menuOpen={false} actions={rowActions}/>
            </div>
          </div>)}
        </div></div>
        {unseen>0&&<button type="button" className="jump-present" onClick={()=>{if(feed.current){stick.current=true;feed.current.scrollTop=feed.current.scrollHeight;}setAwayFrom(null);}}>{unseen===1?"1 new message":unseen+" new messages"}<ArrowDown size={15}/></button>}
        {chatChannel&&<div className="compose-area">
          {slash.element}
          {activeMention&&!myTimeout&&<div className="chat-picker mention-picker" id="mention-people" role="listbox" aria-label="Mention suggestions">
            {mentionPeople.map(p=><button key={p.id} type="button" id={"mention-"+p.id} role="option" tabIndex={-1}
              aria-selected={p===activeMention} onPointerDown={e=>e.preventDefault()} onClick={()=>insertMention(p)}>
              {p===everyoneSuggestion?<Users size={24} aria-hidden="true"/>:<Avatar name={p.name} uid={p.id} has={p.avatar}/>}<b>{p.name}</b><small>@{p.username}</small>
            </button>)}
          </div>}
          {picker==="emoji"&&<EmojiPicker label="Insert emoji" select={insertEmoji} close={()=>{setPicker(null);draftInput.current?.focus();}}/>}
          {picker&&typeof picker==="object"&&<EmojiPicker key={picker.id} label="Add reaction" close={()=>{setPicker(null);draftInput.current?.focus();}} select={emoji=>{
            const mine=picker.my_reactions?JSON.parse(picker.my_reactions) as string[]:[];
            if(!mine.includes(emoji))void action("react",picker,{emoji});
            setPicker(null);draftInput.current?.focus();
          }}/>}
          {picker==="gif"&&<div className="chat-picker gif-picker" role="dialog" aria-label="Add GIF" onKeyDown={event=>{if(event.key==="Escape"){setPicker(null);draftInput.current?.focus();}}} onPaste={pasteGif}>
            <div className="picker-heading"><b>Add a GIF</b><IconButton label="Close GIF picker" onClick={()=>{setPicker(null);draftInput.current?.focus();}}><X size={16}/></IconButton></div>
            <p>Choose a GIF file or paste one from your clipboard.</p>
            <button autoFocus type="button" className="primary" onClick={()=>gifUpload.current?.click()}>Choose GIF</button>
          </div>}
          {(edit||reply)&&<div className="compose-state">{edit?"Editing message":"Replying to "+reply?.name}<IconButton label="Cancel" onClick={()=>{if(edit)setDraft("");setReply(null);setEdit(null);}}><X size={14}/></IconButton></div>}
          {gif&&!edit&&!progress.gif&&<GifPreview file={gif} remove={()=>{
            const job=transfers.current.get("gif");
            if(job)void job.cancel().then(()=>{transfers.current.delete("gif");setGifDraft(null);},error=>report(error.message));
            else if(!sending)setGifDraft(null);
          }}/> }
          {resumeNames.length>0&&!sending&&<p>Reselect to resume {resumeNames.join(", ")}.</p>}
          {files.length>0&&!edit&&<ul className="staged" aria-label="Files to send">{files.map(item=><StagedFile key={item.key} file={item.file} progress={progress[item.key]}
            toggle={progress[item.key]?.controllable?()=>{const job=transfers.current.get(item.key);if(progress[item.key]?.state==="paused")job?.resume();else job?.pause();}:undefined}
            remove={()=>{const job=transfers.current.get(item.key);
              if(job)void job.cancel().then(()=>{
                transfers.current.delete(item.key);
                setStaged(list=>list.filter(s=>s.key!==item.key));
              },error=>report(error.message));
              else if(!progress[item.key]){
                if(sending)skippedTransfers.current.add(item.key);
                setStaged(list=>list.filter(s=>s.key!==item.key));
              }
            }}/>)}</ul>}
          {gif&&progress.gif&&<ul className="staged"><StagedFile file={gif} progress={progress.gif}
            toggle={progress.gif.controllable?()=>{const job=transfers.current.get("gif");if(progress.gif?.state==="paused")job?.resume();else job?.pause();}:undefined}
            remove={()=>void transfers.current.get("gif")?.cancel().then(()=>{transfers.current.delete("gif");setGifDraft(null);},error=>report(error.message))}/></ul>}

          <form className="compose" onSubmit={send}>
            <input ref={upload} hidden multiple type="file" onChange={e=>{
              const list=Array.from(e.currentTarget.files??[]);e.currentTarget.value="";if(list.length)stageFiles(list);
            }}/>
            <input ref={gifUpload} hidden type="file" accept="image/gif,.gif" onChange={event=>{
              const file=event.currentTarget.files?.[0];event.currentTarget.value="";if(file)selectGif(file);
            }}/>
            <IconButton label="Attach file" onClick={()=>upload.current?.click()}><Paperclip size={20}/></IconButton>
            <textarea ref={draftInput} rows={1} maxLength={8000} value={draft} disabled={!!myTimeout} placeholder={myTimeout?"You are timed out in this server for "+timeLeft(myTimeout-clock)+".":"Message "+chatChannel.name} aria-label={"Message "+chatChannel.name}
              aria-autocomplete="list" aria-controls={slash.open?"slash-suggestions":activeMention?"mention-people":undefined} aria-activedescendant={slash.open?slash.activeId:activeMention?"mention-"+activeMention.id:undefined}
              onChange={event=>{changeDraft(event.target.value);trackMention(event.currentTarget);}} onSelect={event=>trackMention(event.currentTarget)} onBlur={()=>setMentionCursor(undefined)} onPaste={pasteGif} onKeyDown={e=>{
              if(e.nativeEvent.isComposing)return;
              if(slash.onKeyDown(e))return;
              if(activeMention&&(e.key==="ArrowDown"||e.key==="ArrowUp")){
                e.preventDefault();
                setMentionIndex((mentionPeople.indexOf(activeMention)+(e.key==="ArrowDown"?1:-1)+mentionPeople.length)%mentionPeople.length);
              }
              else if(activeMention&&((e.key==="Enter"&&!e.shiftKey)||(e.key==="Tab"&&!e.shiftKey))){e.preventDefault();insertMention(activeMention);}
              else if(activeMention&&e.key==="Escape"){e.preventDefault();setMentionCursor(undefined);}
              else if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();e.currentTarget.form?.requestSubmit();}
              else if(e.key==="Escape"&&(edit||reply)&&!picker){e.preventDefault();if(edit)setDraft("");setEdit(null);setReply(null);}
              else if(e.key==="ArrowUp"&&!draft&&!edit){const last=[...bounded].reverse().find(m=>m.uid===person?.id&&m.body);if(last){e.preventDefault();rowHandlers.current.edit(last);}}
            }}/>
            <IconButton label="Insert emoji" active={picker==="emoji"} onClick={()=>setPicker(picker==="emoji"?null:"emoji")}><Smile size={20}/></IconButton>
            <button type="button" className={"icon-button gif-button"+(picker==="gif"?" active":"")} aria-label="Add GIF" aria-expanded={picker==="gif"} disabled={!!edit} onClick={()=>setPicker(picker==="gif"?null:"gif")}>GIF</button>
            <button className="send" aria-label="Send message" disabled={sending?(!draft.trim()||!!edit):(!draft.trim()&&((!gif&&!files.length)||!!edit))}><Send size={17}/></button>
          </form>
          <div className="typing" aria-live="polite">{typing.length>0&&<><span className="typing-dots" aria-hidden="true"><i/><i/><i/></span>{typingText(typing)}…</>}</div>
        </div>}
      </section>}
      </div>
      {call?.feeds.filter(f=>f.kind==="voice").map(f=><Media key={f.key} feed={f} deaf={call.deaf} output={prefs.output} video={false} volume={voiceVolume(f.peer)}/>)}
      {call&&<MusicPlayer key={call.channel} room={call.channel} deaf={call.deaf}/>}
    </main>
    {members&&<aside className="members-pane"><div className="members-title"><h2>Members</h2><span>{space?.people.length??""}</span></div>
      {!space&&<div className="skeleton-list members-skel" aria-label="Loading members">{[55,70,45,60].map((w,i)=><div key={i}><span className="skeleton avatar-skel"/><span className="skeleton" style={{width:w+"%"}}/></div>)}</div>}
      {["online","offline"].map(group=>{const people=space?.people.filter(p=>group==="offline"?p.status==="offline":p.status!=="offline")??[];return <section key={group} className={"member-group "+group}><h3>{group==="online"?"Online":"Offline"} — {people.length}</h3>{people.map(p=><details className="member" key={p.id}><summary><Avatar name={p.name} uid={p.id} has={p.avatar} status={p.status}/><span><b>{p.name}</b><small>@{p.username}{p.role==="admin"?" · Admin":""}{timeoutOf(p.id)?" · Timed out":""}</small>{p.status==="offline"&&p.lastOnline?<small>{lastOnlineLabel(p.lastOnline,clock)}</small>:null}</span>{p.status!=="offline"&&<Ping ms={pingOf(p.id)}/>}</summary>
        {p.id!==person?.id&&<div className="member-menu"><button disabled={openingDm} onClick={()=>void openDirectMessage([p.id])}>Message</button><button onClick={async()=>{try{await request("block",{users:[p.id]});report("Member blocked.");}catch(e){report((e as Error).message);}}}>Block</button><button onClick={()=>void request("block",{users:[p.id],remove:true}).then(()=>report("Member unblocked.")).catch(e=>report(e.message))}>Unblock</button>{space?.moderates?.includes(server)&&p.role!=="admin"&&<button onClick={()=>manage(p.id)}>Moderate</button>}</div>}
      </details>)}</section>;})}
    </aside>}
    {sheetOpen&&<div className="scrim" aria-hidden="true" onClick={()=>{setMobile(false);setMembersSheet(false);}}/>}
    <div className="toast-region" role="status" aria-live="polite">{toast&&<div className="toast">{toast}<IconButton label="Dismiss" onClick={()=>setToast("")}><X size={16}/></IconButton></div>}</div>
    <ConfirmHost/>
    {modal&&<Modal key={modal} wide={modal==="admin"} className={modal==="switch"?"switch-dialog":""} onClose={()=>{if(modal==="dm"){dmRequest.current++;setOpeningDm(false);}setModal("");}} title={modal==="moderate"?"Moderate "+(space?.people.find(p=>p.id===moderating)?.name??"member"):({admin:"Administration",settings:"User settings",diagnostics:"Connection diagnostics",dm:"New group message",help:"RaRRcord help",switch:"Jump to"} as Record<string,string>)[modal]}>
      {modal==="settings"&&person&&<><UserSettings key={person.id} localAuth={localAuth} person={person} prefs={prefs} limit={limit} save={devices=>{setMediaDevices({userId:person.id,devices});void refresh();void refreshAuth();setModal("");report(call?"Settings saved. Rejoin the call to apply media changes.":"Settings saved.");}} report={report} signOut={logout}/></>}
      {modal==="diagnostics"&&<Diagnostics call={call} latency={latency} errors={errors} socket={realtime?socket:undefined}/>}
      {modal==="moderate"&&space&&(()=>{
        const target=space.people.find(p=>p.id===moderating);
        if(!target)return <p>That member is no longer available.</p>;
        const voiceRooms=space.channels.filter(c=>c.server===server&&c.kind==="voice");
        const room=call?.participants.some(p=>p.uid===target.id)&&call.channel&&voiceRooms.some(r=>r.id===call.channel)?call.channel:rooms.find(r=>r.uid===target.id&&voiceRooms.some(v=>v.id===r.channel))?.channel;
        return <ModerateMember person={target} server={server} serverName={currentServer?.name??"this server"} rooms={voiceRooms} room={room} until={timeoutOf(target.id)} now={clock}
          canMove={!!space.moderates?.includes(server)} move={async r=>{await moveMember(target.id,r);setModal("");}}
          done={message=>{roomsAt.current=0;void refresh();setModal("");setToast(message);}} report={report}/>;
      })()}
      {modal==="admin"&&space&&<Admin space={space} server={server} initialTab={adminView.tab} initialChannelId={adminView.channelId} report={report} refresh={refresh}/>}
      {modal==="dm"&&<form className="settings-form" onSubmit={e=>{e.preventDefault();void openDirectMessage(dmUsers);}}>
        {space?.people.filter(p=>p.id!==person?.id).map(p=><label className="inline" key={p.id}><input type="checkbox" checked={dmUsers.includes(p.id)} disabled={openingDm||(dmUsers.length===8&&!dmUsers.includes(p.id))} onChange={e=>setDmUsers(prev=>e.target.checked?[...prev,p.id]:prev.filter(id=>id!==p.id))}/>{p.name}</label>)}
        <button className="primary" disabled={openingDm||dmUsers.length<2}>Open conversation</button>
      </form>}
      {modal==="help"&&<div className="settings-form"><p>Select a text channel to send messages or a voice room to connect. Joining a voice room starts your microphone with your browser’s permission. Use the call controls for your microphone, camera and screen.</p><p>Use Shift + Enter for a new line. Open User settings to configure capture and push to talk.</p>
        <dl className="shortcuts"><dt><kbd>Ctrl</kbd> <kbd>K</kbd></dt><dd>Jump to a channel or person</dd><dt><kbd>↑</kbd></dt><dd>Edit your last message (empty message box)</dd><dt><kbd>Esc</kbd></dt><dd>Cancel a reply or edit, close menus and dialogs</dd><dt>Right-click or long-press</dt><dd>Message actions</dd></dl>
        <a href="/privacy">Privacy</a></div>}
      {modal==="switch"&&space&&<QuickSwitcher channels={[...space.channels.filter(c=>c.kind!=="dm"),...threads.map(c=>({...c,name:dmName(c)}))]} servers={space.servers} people={space.people} me={person?.id}
        openChannel={c=>{setModal("");choose(c);}}
        openPerson={p=>{setModal("");void openDirectMessage([p.id]);}}/>}
    </Modal>}
  </div>;
}
function GifPreview({file,remove}:{file:File;remove:()=>void}){
  const [url,setUrl]=useState("");
  useEffect(()=>{
    const preview=URL.createObjectURL(file);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- The object URL is created and revoked by this effect.
    setUrl(preview);
    return ()=>URL.revokeObjectURL(preview);
  },[file]);
  return <div className="gif-preview">{url&&<img src={url} alt="GIF preview"/>}<span>{file.name}</span><IconButton label="Remove GIF" onClick={remove}><X size={16}/></IconButton></div>;
}
function StagedFile({file,progress,remove,toggle}:{file:File;progress?:UploadProgress;remove:()=>void;toggle?:()=>void}){
  const size=file.size<1048576?Math.max(1,Math.round(file.size/1024))+" KB":(file.size/1048576).toFixed(1)+" MB";
  return <li className="staged-file">
    {isImage(file.name)?<img alt="" ref={img=>{if(!img)return;const preview=URL.createObjectURL(file);img.src=preview;return ()=>URL.revokeObjectURL(preview);}}/>:<span className="file-icon"><FileText size={22}/></span>}
    <span><b>{file.name}</b><small>{size}{progress&&" · "+Math.floor(progress.fraction*100)+"% · "+progress.bytes.toLocaleString()+" bytes uploaded"}</small>
      {progress&&<small>{progress.state==="uploading"&&progress.speed>0
        ?(progress.speed/1048576).toFixed(1)+" MiB/s · "+Math.ceil((progress.total-progress.bytes)/progress.speed)+" s remaining"
        :{uploading:"Uploading",paused:"Paused",retrying:"Retrying",reconnecting:"Reconnecting",verifying:"Verifying",complete:"Uploaded"}[progress.state]}</small>}
    </span>
    {toggle&&progress&&progress.state!=="complete"&&progress.state!=="verifying"&&<button type="button" onClick={toggle}>{progress.state==="paused"?"Resume":"Pause"}</button>}
    {(!progress||progress.controllable&&progress.state!=="complete")&&<IconButton label={(progress?"Cancel ":"Remove ")+file.name} onClick={remove}><X size={15}/></IconButton>}
    {progress&&<progress max={1} value={progress.fraction} aria-label={"Uploading "+file.name}/>}
  </li>;
}
function Attachment({message:m}:{message:Message}){
  const url="/api/ra/attachment?key="+encodeURIComponent(m.attachment??"");
  const [failed,setFailed]=useState(false);
  const [open,setOpen]=useState(false);
  const image=!failed&&isImage(m.filename??"");
  const video=!failed&&videoContentType(m.filename??"");
  return <div className="attachment">
    {image?<button type="button" className="attachment-image" aria-label={"Open "+m.filename} onClick={()=>setOpen(true)}><img loading="lazy" src={url} alt={m.filename} onError={()=>setFailed(true)}/></button>:
      <>
        {video&&<video className="attachment-video" src={url+"&play=1"} controls playsInline preload="metadata" aria-label={m.filename} onError={()=>setFailed(true)}/>}
        <a className="attachment-file" href={url+"&download=1"}><FileText size={22}/><span>{m.filename??"Attachment"}</span><Download size={16}/></a>
      </>}
    {open&&<Modal title={m.filename??"Image"} className="lightbox" onClose={()=>setOpen(false)}>
      <img src={url} alt={m.filename}/>
      <a className="primary" href={url+"&download=1"}><Download size={16}/>Download</a>
    </Modal>}
  </div>;
}
