"use client";
import {useEffect,useRef,useState,type FormEvent} from "react";
import {ArrowDown,ArrowUp} from "lucide-react";
import {request,appLogoUrl,serverPictureUrl,serverBackground,type Channel,type Person,type Server} from "./ra-client";
import {backgroundPresets} from "../lib/backgrounds.ts";
import {confirmAction} from "./dialog";
type Workspace={servers:Server[];channels:Channel[];settings:{key:string;value:string}[];logo?:string|null};
type State={users:(Person&{seen:number})[];channels:Channel[];logs:{id:number;name:string;action:string;detail:string;time:number}[];streams:{uid:string;name:string;room:string;cam:number;screen:number}[];roles:{server:string;name:string}[];members:{server:string;uid:string;role:string}[]};
export default function Admin({space,server,initialTab,initialChannelId,report,refresh}:{space:Workspace;server:string;initialTab:"Members"|"Servers";initialChannelId?:string;report:(text:string)=>void;refresh:()=>Promise<void>}){
  const [tab,setTab]=useState<string>(initialTab);
  const [data,setData]=useState<State|null>(null);
  const [invite,setInvite]=useState("");
  const [serverChoice,setServerChoice]=useState(server);
  const [channelId,setChannelId]=useState(initialChannelId);
  const [kindOverride,setKindOverride]=useState<string>();
  const [serverEdit,setServerEdit]=useState(false);
  const [dropTarget,setDropTarget]=useState("");
  const [uploading,setUploading]=useState(false);
  const pictureInput=useRef<HTMLInputElement>(null);
  const sure=async(title:string,body:string,action:string,run:()=>void)=>{if((await confirmAction({title,body,action,danger:true})).ok)run();};
  const update=()=>request<State>("admin").then(setData).catch(e=>report(e.message));
  useEffect(()=>{void update();},[]);
  async function act(input:object,onSaved?:(id:string)=>void){
    try{
      const result=await request<{invitation?:string;id:string}>("admin",input);
      if(result.invitation)setInvite(result.invitation);else report("Changes saved.");
      await Promise.all([update(),refresh()]);
      onSaved?.(result.id);
    }catch(e){report((e as Error).message);}
  }
  async function uploadPicture(file:File){
    const body=new FormData();body.set("file",file);body.set("server",targetServer);
    setUploading(true);
    try{await request("servericon",body);report("Server picture updated.");await Promise.all([update(),refresh()]);}
    catch(e){report((e as Error).message);}
    finally{setUploading(false);}
  }
  const active=space.servers.find(s=>s.id===serverChoice)??space.servers.find(s=>s.id===server)??space.servers[0];
  const targetServer=active?.id??"";
  const channels=(data?.channels??space.channels).filter(c=>c.server===targetServer);
  const channel=channels.find(c=>c.id===channelId);
  const channelKind=kindOverride??channel?.kind??"text";
  const roles=["member","moderator",...(data?.roles.filter(r=>r.server===targetServer).map(r=>r.name)??[])];
  const settings=Object.fromEntries(space.settings.map(r=>[r.key,r.value]));
  function form(e:FormEvent<HTMLFormElement>){e.preventDefault();return Object.fromEntries(new FormData(e.currentTarget));}
  function selectChannel(id?:string){setChannelId(id);setKindOverride(undefined);}
  function selectServer(id:string){setServerChoice(id);selectChannel();}
  const menu=<label>Server<select value={targetServer} onChange={e=>selectServer(e.target.value)}>{space.servers.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>;
  return <div className="admin">
    <nav className="tabs" aria-label="Administration sections">{["Members","Servers","Activity","Settings"].map(t=><button className={t===tab?"active":""} key={t} onClick={()=>setTab(t)}>{t}{t==="Members"&&!!data?.users.some(u=>u.state==="pending")&&<span className="badge">{data.users.filter(u=>u.state==="pending").length}</span>}</button>)}</nav>
    {!data&&<p>Loading administration…</p>}
    {tab==="Members"&&data&&<div className="settings-form">
      <div className="admin-header"><div><h3>Membership requests</h3><p>Applications remain pending until an administrator approves them.</p></div><button onClick={()=>void update()}>Refresh</button></div>
      {data.users.filter(u=>u.state==="pending").map(u=><div className="admin-row" key={u.id}><span><strong>{u.name}</strong> @{u.username}</span><button className="primary" onClick={()=>void act({action:"account",target:u.id,state:"approved",role:"member"})}>Approve</button><button onClick={()=>void sure("Ban "+u.name,"They won't be able to use RaRRcord until an administrator changes their status.","Ban",()=>void act({action:"account",target:u.id,state:"banned",role:"member"}))}>Ban</button></div>)}
      {!data.users.some(u=>u.state==="pending")&&<p>No pending requests.</p>}
      <h3>Accounts</h3>
      {data.users.filter(u=>u.state!=="pending").map(u=><form className="admin-row" key={u.id+"-"+u.state+"-"+u.role} onSubmit={e=>{const values=form(e);const state=String(values.state);
        if(state!==u.state&&(state==="banned"||state==="deleted"||state==="suspended"))void sure((state==="deleted"?"Delete ":state==="banned"?"Ban ":"Suspend ")+u.name,"This signs them out and blocks access until an administrator changes it back.",state==="deleted"?"Delete account":state==="banned"?"Ban":"Suspend",()=>void act({action:"account",target:u.id,...values}));
        else void act({action:"account",target:u.id,...values});}}>
        <span><strong>{u.name}</strong><small>@{u.username} · {({online:"Online",idle:"Idle",dnd:"Do not disturb",offline:"Invisible"} as Record<string,string>)[u.status]??u.status}</small></span>
        <select aria-label={"Status for "+u.name} name="state" defaultValue={u.state}>{["approved","suspended","banned","deleted"].map(s=><option key={s} value={s}>{s[0].toUpperCase()+s.slice(1)}</option>)}</select>
        <select aria-label={"Role for "+u.name} name="role" defaultValue={u.role}><option value="member">Member</option><option value="admin">Administrator</option></select>
        <button>Save</button><button type="button" onClick={()=>void sure("Sign "+u.name+" out everywhere","Every device they're signed in on will need to sign in again.","Sign out everywhere",()=>void act({action:"revoke",target:u.id}))}>Revoke sessions</button>
      </form>)}
      <h3>Single-use invitations</h3>
      <div className="inline">{menu}<button onClick={()=>void act({action:"invite",target:targetServer})}>Create invitation</button></div>
      {invite&&<label>Invitation code<input readOnly value={invite} onFocus={e=>e.target.select()}/><small>Expires in seven days. Site access and app approval still apply.</small></label>}
    </div>}
    {tab==="Servers"&&<div className="settings-form">
      {menu}
      <form className="inline" key={String(serverEdit)+targetServer} onSubmit={e=>void act(
        {action:"server",target:serverEdit?targetServer:"",...form(e)},serverEdit?undefined:selectServer
      )}>
        <label>Server name<input name="name" required maxLength={60} defaultValue={serverEdit?active?.name:""}/></label><label>Server icon<input name="icon" maxLength={4} defaultValue={serverEdit?active?.icon:""}/></label>
        <button className="primary">{serverEdit?"Rename server":"Create server"}</button>
        <button type="button" onClick={()=>setServerEdit(!serverEdit)}>{serverEdit?"Create new":"Edit selected"}</button>
        {serverEdit&&active&&<button type="button" className="danger" onClick={()=>void sure("Delete "+(active?.name??"server"),"This deletes the server and removes access to its channels. It can't be undone.","Delete server",()=>void act({action:"server_delete",target:targetServer}))}>Delete server</button>}
      </form>
      {serverEdit&&active&&<div className="inline server-picture">
        <span className="server-picture-preview" aria-hidden="true">{active.picture?<img src={serverPictureUrl(active.id,active.picture)} alt=""/>:active.icon||active.name.slice(0,1).toUpperCase()}</span>
        <input ref={pictureInput} hidden type="file" accept="image/png,image/jpeg,image/gif,image/webp" onChange={e=>{const file=e.target.files?.[0];e.target.value="";if(file)void uploadPicture(file);}}/>
        <button type="button" disabled={uploading} onClick={()=>pictureInput.current?.click()}>{uploading?"Uploading…":active.picture?"Change picture":"Upload picture"}</button>
        {active.picture&&<button type="button" disabled={uploading} onClick={()=>void act({action:"server_picture_remove",target:targetServer})}>Remove picture</button>}
        <small>PNG, JPEG, GIF or WebP, up to 2 MB. Square images look best.</small>
      </div>}
      {serverEdit&&active&&<ServerBackground key={active.id+"|"+(active.background??"")+"|"+(active.background_fill??"")+"|"+(active.background_dim??60)} server={active} act={act} report={report} refresh={async()=>{await Promise.all([update(),refresh()]);}}/>}
      <h3>Channels</h3>
      {active&&(!channels.length?<p>No channels in {active.name} yet.</p>:channels.length>1&&<p>Drag a channel onto another row to move it to that position.</p>)}
      <div>{channels.map((c,i)=><div className={"admin-row"+(dropTarget===c.id?" drop-target":"")} draggable key={c.id} onDragStart={e=>e.dataTransfer.setData("text/plain",c.id)} onDragOver={e=>{e.preventDefault();setDropTarget(c.id);}} onDragLeave={()=>setDropTarget(t=>t===c.id?"":t)} onDragEnd={()=>setDropTarget("")} onDrop={e=>{
        e.preventDefault();setDropTarget("");
        const source=channels.find(x=>x.id===e.dataTransfer.getData("text/plain"));
        if(source&&source.id!==c.id)void act({action:"order",target:source.id,destination:c.id,server:targetServer});
      }}><span>{c.name}<small>{c.kind} · {c.category||"Channels"}</small></span>
        <span className="order"><button type="button" aria-label={"Move "+c.name+" up"} title="Move up" disabled={i===0} onClick={()=>void act({action:"order",target:c.id,destination:channels[i-1].id,server:targetServer})}><ArrowUp size={15}/></button><button type="button" aria-label={"Move "+c.name+" down"} title="Move down" disabled={i===channels.length-1} onClick={()=>void act({action:"order",target:c.id,destination:channels[i+1].id,server:targetServer})}><ArrowDown size={15}/></button></span>
        <button onClick={()=>selectChannel(c.id)}>Edit</button><button className="danger" onClick={()=>void sure("Delete #"+c.name,"This deletes the channel and its message history. It can't be undone.","Delete channel",()=>void act({action:"channel_delete",target:c.id}))}>Delete</button></div>)}</div>
      {channel&&<button onClick={()=>selectChannel()}>New channel</button>}
      {active&&data&&<form className="settings-form" key={targetServer+"/"+(channel?.id??"new")} onSubmit={e=>{
        const fd=new FormData(e.currentTarget);e.preventDefault();
        void act({action:"channel",target:channel?.id,server:targetServer,...Object.fromEntries(fd),users:fd.getAll("users")});
      }}>
        <fieldset><legend>{channel?"Edit channel":"Create channel"}</legend>
          <label>Name<input name="name" defaultValue={channel?.name} required maxLength={60} autoFocus={!!channel}/></label>
          <label>Type<select name="kind" value={channelKind} onChange={e=>setKindOverride(e.target.value)}><option value="text">Text</option><option value="voice">Voice</option><option value="private">Private text</option></select></label>
          <label>Category<input name="category" maxLength={40} defaultValue={channel?.category??"Text channels"}/></label>
          <label>Description<input name="description" maxLength={200} defaultValue={channel?.description}/></label>
          <label>Position<input name="position" type="number" min={0} defaultValue={channel?.position??channels.length}/></label>
          {channelKind==="private"?<div><p>Allowed server members</p>{data?.members.filter(m=>m.server===targetServer).map(m=><label key={m.uid} className="inline"><input name="users" type="checkbox" value={m.uid} defaultChecked={channel?.allowed?.includes(m.uid)??data.users.find(u=>u.id===m.uid)?.role==="admin"}/>{data.users.find(u=>u.id===m.uid)?.name??m.uid}</label>)}</div>:
            <label>Required role<select name="permission" defaultValue={channel?.permission}><option value="">Any server member</option>{roles.map(r=><option key={r}>{r}</option>)}</select></label>}
          <button className="primary">{channel?"Save channel":"Create channel"}</button>
        </fieldset>
      </form>}
      <form className="inline" onSubmit={e=>void act({action:"role",server:targetServer,...form(e)})}><label>New role<input name="role" maxLength={32} required/></label><button>Create role</button></form>
      <form className="inline" onSubmit={e=>void act({action:"member",server:targetServer,...form(e)})}>
        <label>Account<select name="target" required>{data?.users.filter(u=>u.state==="approved").map(u=><option key={u.id} value={u.id}>{u.name}</option>)}</select></label>
        <label>Role<select name="role">{roles.map(r=><option key={r}>{r}</option>)}</select></label><button>Add or assign role</button>
        <button type="button" onClick={e=>{const f=e.currentTarget.form;if(f)void sure("Remove from server","This removes the account from this server and its channels.","Remove membership",()=>void act({action:"member",server:targetServer,...Object.fromEntries(new FormData(f)),remove:true}));}}>Remove membership</button>
      </form>
    </div>}
    {tab==="Activity"&&data&&<div className="settings-form">
      <div className="admin-header"><h3>Voice rooms and streams</h3><button onClick={()=>void update()}>Refresh</button></div>
      {!data.streams.length&&<p>No active voice connections.</p>}
      {data.streams.map(s=><div key={s.uid} className="admin-row"><span>{s.name}<small>{s.room}{s.cam?" · Camera":""}{s.screen?" · Screen share":""}</small></span><button onClick={()=>void act({action:"disconnect",target:s.uid})}>Disconnect</button></div>)}
      <h3>Audit log</h3>{data.logs.map(log=><div key={log.id} className="admin-row"><div><b>{log.action}</b><small>{log.name} · {new Date(log.time).toLocaleString()}</small><small>{log.detail}</small></div></div>)}
    </div>}
    {tab==="Settings"&&<>
      <AppLogo logo={space.logo??null} act={act} report={report} refresh={async()=>{await Promise.all([update(),refresh()]);}}/>
      <UploadSettings report={report}/>
    </>}
    {tab==="Settings"&&<form className="settings-form" onSubmit={e=>void act({action:"settings",...form(e)})}>
      <label>Community stream bitrate ceiling (Kbps)<input name="bitrate" type="number" min={0} max={4294967} placeholder="No community cap" defaultValue={Number(settings.bitrate)||""}/></label>
      <label>STUN server<input name="stun" placeholder="stun:hostname:3478" defaultValue={settings.stun??""}/></label>
      <p>STUN or a TURN relay can help users on different networks connect. A TURN broker can be configured in Sites using server-only values that issue short-lived credentials.</p><button className="primary">Save settings</button>
    </form>}
  </div>;
}

const uploadFields=[
  ["maxBytes","Maximum file size (MiB)",1048576],["chunkSize","Chunk size (MiB)",1048576],
  ["concurrency","Parallel chunks per file",1],["files","Parallel files per browser",1],["retries","Retries per chunk",1],
  ["quota","Per-user storage quota (MiB)",1048576],["sessions","Unfinished sessions per user",1],
  ["expiryHours","Session inactivity limit (hours)",1],["minFree","Minimum free disk space (MiB)",1048576],
  ["requestsPerMinute","Upload requests per user per minute",1],
] as const;
type UploadStats={settings:Record<(typeof uploadFields)[number][0],number>;active:number;incomplete:number;
  reservedBytes:number;storedBytes:number;availableBytes:number;capacityBytes:number};

function UploadSettings({report}:{report:(message:string)=>void}){
  const [stats,setStats]=useState<UploadStats>();
  const [saving,setSaving]=useState(false);
  async function load(settings?:UploadStats["settings"]){
    const response=await fetch("/api/ra/upload/admin",settings?{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(settings),
    }:undefined);
    if(response.status===404)return;
    const result=await response.json<UploadStats & {error?:string}>();
    if(!response.ok)throw new Error(result.error??"Could not load upload settings.");
    setStats(result);
  }
  useEffect(()=>{
    // The statistics are loaded asynchronously from the upload gateway.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load().catch(error=>report(error.message));
  },[]); // eslint-disable-line react-hooks/exhaustive-deps
  const gib=(bytes:number)=>(bytes/1073741824).toFixed(2)+" GiB";
  async function save(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const values=new FormData(event.currentTarget);
    setSaving(true);
    try{
      await load(Object.fromEntries(uploadFields.map(([key,,unit])=>[key,Number(values.get(key))*unit])) as UploadStats["settings"]);
      report("Upload settings saved.");
    }catch(error){report((error as Error).message);}
    finally{setSaving(false);}
  }
  if(!stats)return null;
  return <section>
    <h3>Attachment uploads</h3>
    <p>{stats.active} active · {stats.incomplete} incomplete · {gib(stats.reservedBytes)} reserved · {gib(stats.storedBytes)} stored</p>
    <p>{gib(stats.availableBytes)} available of {gib(stats.capacityBytes)}</p>
    <form key={JSON.stringify(stats.settings)} onSubmit={event=>void save(event)}>
      {uploadFields.map(([key,label,unit])=><p key={key}><label>{label} <input required name={key} type="number" min={0}
        step={unit===1?1:"any"} defaultValue={stats.settings[key]/unit}/></label></p>)}
      <button type="submit" disabled={saving}>Save upload settings</button>
      <button type="button" disabled={saving} onClick={()=>void load().catch(error=>report(error.message))}>Refresh upload statistics</button>
    </form>
  </section>;
}

// Background for a server's chat area: an uploaded image and/or a colour or gradient, with dimming
// so messages stay readable. Changes to the fill and dimming are previewed here before saving.
function ServerBackground({server,act,report,refresh}:{server:Server;act:(input:object)=>Promise<void>;report:(text:string)=>void;refresh:()=>Promise<void>}){
  const saved=server.background_fill??"";
  const [kind,setKind]=useState(saved.startsWith("preset:")?"gradient":saved?"colour":"none");
  const [colour,setColour]=useState(saved.startsWith("#")?saved:"#5865f2");
  const [gradient,setGradient]=useState(saved.startsWith("preset:")?saved.slice(7):backgroundPresets[0]);
  const [dim,setDim]=useState(server.background_dim??60);
  const [uploading,setUploading]=useState(false);
  const input=useRef<HTMLInputElement>(null);
  const fill=kind==="colour"?colour:kind==="gradient"?"preset:"+gradient:"";
  const preview=serverBackground({...server,background_fill:fill,background_dim:dim});
  const changed=fill!==saved||dim!==(server.background_dim??60);
  async function upload(file:File){
    const body=new FormData();body.set("file",file);body.set("server",server.id);
    setUploading(true);
    try{await request("serverbackground",body);report("Server background updated.");await refresh();}
    catch(e){report((e as Error).message);}
    finally{setUploading(false);}
  }
  return <section className="server-background">
    <h3>Background</h3>
    <p>Shown behind this server&apos;s channels for everyone. Direct messages keep the normal look.</p>
    <div className="background-preview" style={preview?{background:preview}:undefined} aria-label="Background preview" role="img">
      <span><b>Preview</b> Messages appear over the background like this.</span>
    </div>
    <div className="inline">
      <input ref={input} hidden type="file" accept="image/png,image/jpeg,image/gif,image/webp" onChange={e=>{const file=e.target.files?.[0];e.target.value="";if(file)void upload(file);}}/>
      <button type="button" disabled={uploading} onClick={()=>input.current?.click()}>{uploading?"Uploading…":server.background?"Change image":"Upload image"}</button>
      {server.background&&<button type="button" disabled={uploading} onClick={()=>void act({action:"server_background",target:server.id,fill:saved,dim:server.background_dim??60,removeImage:true})}>Remove image</button>}
      <small>PNG, JPEG, GIF or WebP, up to 4 MB. Wide images look best.</small>
    </div>
    <div className="inline">
      <label>Colour or gradient<select value={kind} onChange={e=>setKind(e.target.value)}><option value="none">None</option><option value="colour">Solid colour</option><option value="gradient">Gradient</option></select></label>
      {kind==="colour"&&<label>Colour<input type="color" value={colour} onChange={e=>setColour(e.target.value)}/></label>}
      {kind==="gradient"&&<label>Gradient<select value={gradient} onChange={e=>setGradient(e.target.value)}>{backgroundPresets.map(p=><option key={p} value={p}>{p[0].toUpperCase()+p.slice(1)}</option>)}</select></label>}
    </div>
    <label>Dimming: {dim}%<input type="range" min={0} max={90} step={5} value={dim} onChange={e=>setDim(Number(e.target.value))}/><small>Higher keeps text easier to read.</small></label>
    <div className="inline"><button type="button" className="primary" disabled={!changed} onClick={()=>void act({action:"server_background",target:server.id,fill,dim})}>Save background</button></div>
  </section>;
}

// The app logo shown at the top of the server rail and as the browser tab icon. Only administrators
// see this panel, and the API refuses uploads and removals from anyone else.
function AppLogo({logo,act,report,refresh}:{logo:string|null;act:(input:object)=>Promise<void>;report:(text:string)=>void;refresh:()=>Promise<void>}){
  const [uploading,setUploading]=useState(false);
  const input=useRef<HTMLInputElement>(null);
  async function upload(file:File){
    const body=new FormData();body.set("file",file);
    setUploading(true);
    try{await request("applogo",body);report("App logo updated.");await refresh();}
    catch(e){report((e as Error).message);}
    finally{setUploading(false);}
  }
  return <section className="app-logo">
    <h3>App logo</h3>
    <p>Replaces the &ldquo;R&rdquo; at the top of the server list and the icon in the browser tab, for everyone.</p>
    <div className="inline">
      <span className="app-logo-preview" aria-hidden="true">{logo?<img src={appLogoUrl(logo)} alt=""/>:"R"}</span>
      <input ref={input} hidden type="file" accept="image/png,image/jpeg,image/gif,image/webp" onChange={e=>{const file=e.target.files?.[0];e.target.value="";if(file)void upload(file);}}/>
      <button type="button" disabled={uploading} onClick={()=>input.current?.click()}>{uploading?"Uploading…":logo?"Change logo":"Upload logo"}</button>
      {logo&&<button type="button" disabled={uploading} onClick={()=>void act({action:"app_logo_remove"})}>Use default</button>}
      <small>PNG, JPEG, GIF or WebP, up to 2 MB. Square images work best.</small>
    </div>
  </section>;
}
