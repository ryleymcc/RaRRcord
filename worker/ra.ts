import { EMAIL_HEADER, ID_HEADER, signOutPath } from "./identity.ts";
import { localOrigin, localLogout, localChangePassword } from "./local-auth.ts";
import { allow, readLimits } from "./limits.ts";
import { backgroundPresets } from "../lib/backgrounds.ts";
import { everyoneMention, mentionsUser } from "../lib/chat-mentions.ts";
import { videoContentType } from "../lib/video-attachments.ts";
import { MUSIC_BOT, MUSIC_TEXT_CHANNEL, MUSIC_VOICE_ROOM, advance, apply, findSong, helpText, isKnownCommand, parseCommand, position, searchKey, searchSongs, simpleName, videoId, type MusicState, type Song, type Suggestion } from "./music.ts";

type Value = string | number | null;
type User = { id:string; username:string; name:string; state:string; role:string; status:string; seen:number; avatar:string|null; epoch:number; prefs:string };
type Channel = { id:string; kind:string; server:string|null; name:string; permission:string; category:string; description:string; position:number };
type Voice = { uid:string; peer:string; channel:string; expires:number; cam:number; screen:number; joined:number };
type Input = Record<string, unknown>;

const day = 86400000;
const lease = 16000;
const socketLease = 45000;
const movedPeer = (peer:string) => "moved:"+peer;
// "45 seconds", "90 minutes", "1 hour", "36 hours", "2 days": the largest unit that is either
// exact or at least two of it. Keep in step with timeLeft in app/moderate-member.tsx.
export const timeLeft = (ms:number) => {
  // Round up to the second, and past a minute to the minute, so "1:59:50" reads "2 hours".
  ms=Math.ceil(ms/1000)*1000;
  if (ms>60000) ms=Math.ceil(ms/60000)*60000;
  const units=[[86400000,"day"],[3600000,"hour"],[60000,"minute"],[1000,"second"]] as const;
  const [size,unit]=units.find(([size])=>ms%size===0&&ms>=size || ms>=2*size) ?? units[3];
  const n=Math.ceil(ms/size);
  return n+" "+unit+(n===1?"":"s");
};
const sessionName = "__Host-rarr";
const authHeaders = { "cache-control":"private, no-store", "x-content-type-options":"nosniff" };
const unicodeEmoji = new RegExp("^(?:\\p{RGI_Emoji})$", "v");
const seed = [
  ["general","General","text"], ["announcements","Announcements","text"], ["development","Development","text"],
  ["screenshots","Screenshots","text"], ["off-topic","Off-topic","text"], ["general-voice","General Voice","voice"],
  ["gaming","Gaming","voice"], ["development-voice","Development Voice","voice"], ["afk","AFK","voice"],
];
class Problem extends Error { constructor(readonly status:number, message:string) { super(message); } }
function deny(status:number, message:string):never { throw new Problem(status,message); }
function string(value:unknown, max:number, min=1) {
  if (typeof value !== "string" || value.trim().length < min || value.length > max) deny(400,"Invalid input.");
  return value.trim();
}
// Display text with control, invisible and bidi-override characters removed, so a name cannot
// hide characters or reorder itself to look like someone else's.
function label(value:unknown, max:number, min=1) {
  if (typeof value!=="string") deny(400,"Invalid input.");
  return string(value.normalize("NFKC").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,"").replace(/\s+/gu," "),max,min);
}
// A display name may not copy another member's display name or username.
async function nameTaken(db:D1Database, name:string, self:string) {
  const key=name.toLowerCase();
  return !!await db.prepare("SELECT 1 FROM users WHERE id<>? AND state<>'deleted' AND (lower(name)=? OR username=?)").bind(self,key,key).first();
}
function number(value:unknown, fallback=0) {
  const result = Number(value ?? fallback);
  if (!Number.isSafeInteger(result) || result < 0) deny(400,"Invalid number.");
  return result;
}
function token() { return crypto.randomUUID().replaceAll("-","") + crypto.randomUUID().replaceAll("-",""); }
async function digest(value:string) {
  const data = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(data), n=>n.toString(16).padStart(2,"0")).join("");
}
function json(data:unknown, status=200, headers:HeadersInit={}) {
  return Response.json(data, {status, headers:{...authHeaders,...headers}});
}
function cookie(value:string, age:number) {
  return sessionName+"="+value+"; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age="+age;
}
const view = (u:User) => ({
  id:u.id, name:u.name, username:u.username, role:u.role, state:u.state, status:u.status, avatar:!!u.avatar,
});
const channelAccess = (alias:string,uid="?",role="?") => [
  "(("+alias+".kind IN ('dm','private') AND EXISTS (SELECT 1 FROM channel_members ca WHERE ca.channel="+alias+".id AND ca.uid="+uid+" AND ("+alias+".kind='dm' OR EXISTS (SELECT 1 FROM members pm WHERE pm.server="+alias+".server AND pm.uid=ca.uid))))",
  "OR ("+alias+".kind NOT IN ('dm','private') AND ("+role+"='admin' OR EXISTS",
  "(SELECT 1 FROM members ma WHERE ma.server="+alias+".server AND ma.uid="+uid,
  "AND ("+alias+".permission='' OR "+alias+".permission=ma.role OR ma.role='moderator')))))",
].join(" ");
export async function api(request:Request, env:Cloudflare.Env):Promise<Response> {
  try {
    return await route(request,env);
  } catch (error) {
    if (error instanceof Problem) return json({error:error.message},error.status);
    console.error(JSON.stringify({event:"api.failure",error:error instanceof Error?error.name:"UnknownError"}));
    return json({error:"The Site could not complete this request."},500);
  }
}
async function route(request:Request, env:Cloudflare.Env):Promise<Response> {
  const url=new URL(request.url);
  const path=url.pathname.slice(8);
  const q=url.searchParams;
  const now=Date.now();
  const write=request.method==="POST";
  if (!write && request.method!=="GET") deny(405,"Method unsupported.");
  if (write && request.headers.get("origin")!==(env.RARRCORD_AUTH==="local" ? localOrigin(env) : url.origin)) deny(403,"This request must come from RaRRcord.");
  const internalUpload=path==="upload-internal";
  const uploadToken=(env as Cloudflare.Env & {RARRCORD_UPLOAD_TOKEN?:string}).RARRCORD_UPLOAD_TOKEN;
  if(internalUpload && (!write || !uploadToken || request.headers.get("x-rarrcord-upload-token")!==uploadToken))
    deny(404,"Unknown operation.");
  if(internalUpload && !request.headers.get("cookie")){
    const {action,keys}=await request.json<{action:string;keys:string[]}>();
    if(action!=="references" || !Array.isArray(keys) || keys.length>100 ||
      keys.some(key=>typeof key!=="string" || !/^da770001[a-f0-9]{56}$/.test(key)))deny(400,"Invalid upload keys.");
    if(!env.DB)deny(503,"Database binding unavailable.");
    const listed=await env.DB.prepare(`WITH keys AS (SELECT value AS key FROM json_each(?))
      SELECT k.key FROM keys k WHERE EXISTS (SELECT 1 FROM messages m WHERE m.attachment=k.key AND m.deleted=0)
      OR EXISTS (SELECT 1 FROM staged_attachments s WHERE s.key=k.key AND s.expires>?)`)
      .bind(JSON.stringify(keys),now).all<{key:string}>();
    return json(listed.results.map(row=>row.key));
  }
  // Set only by worker/identity.ts after it verifies the sign-in.
  const id=request.headers.get(ID_HEADER);
  const email=request.headers.get(EMAIL_HEADER);
  if (!id || !email) deny(401,"Sign in to use RaRRcord.");
  if (!write) {
    const bucket=path==="history" && q.get("search")?.trim() ? "search" : path;
    if (!allow(id+":"+bucket,readLimits[bucket]??60,now)) deny(429,"Please slow down.");
  }
  const db=env.DB;
  if (!db) deny(503,"Database binding unavailable.");
  const sql=(query:string,...values:Value[])=>db.prepare(query).bind(...values);
  let dbOps=0;
  const run=(query:string,...values:Value[])=>{dbOps++;return sql(query,...values).run();};
  const one=<T>(query:string,...values:Value[])=>{dbOps++;return sql(query,...values).first<T>();};
  const all=async <T>(query:string,...values:Value[])=>{dbOps++;return (await sql(query,...values).all<T>()).results;};
  // Runs several statements in one round trip and returns each one's rows.
  const many=async (statements:D1PreparedStatement[])=>{
    dbOps+=statements.length;
    return (await db.batch(statements)).map(result=>result.results as Record<string,unknown>[]);
  };
  const rawSession=(request.headers.get("cookie")??"").match(/(?:^|;\s*)__Host-rarr=([a-f0-9]{64})(?:;|$)/)?.[1];
  const sessionKey=rawSession ? await digest(rawSession) : "";
  // One round trip for the account and whether this request's session is still live.
  const signedIn=await one<User & {live:number}>("SELECT u.*,EXISTS (SELECT 1 FROM sessions s WHERE s.token=? AND s.uid=u.id AND s.epoch=u.epoch AND s.expires>?) AS live FROM users u WHERE u.id=?",sessionKey,now,id);
  let user:User|null=signedIn;
  const live=!!sessionKey && !!signedIn?.live;
  const validSession=async (account:User)=> !!sessionKey && !!await one(
    "SELECT token FROM sessions WHERE token=? AND uid=? AND epoch=? AND expires>?",sessionKey,id,account.epoch,now);
  const audit=(action:string, detail:string)=>sql("INSERT INTO audit(uid,action,detail,time) VALUES(?,?,?,?)",id,action,detail,now);
  const upload = path==="upload" || path==="avatar" || path==="servericon" || path==="serverbackground" || path==="applogo";
  let body:Input={};
  if (write && !upload) {
    if (!request.headers.get("content-type")?.startsWith("application/json")) deny(415,"Expected JSON.");
    const size=Number(request.headers.get("content-length")??0);
    if (size>80000) deny(413,"Request too large.");
    const raw=await request.text();
    if (raw.length>80000) deny(413,"Request too large.");
    try { body=JSON.parse(raw); } catch { deny(400,"Invalid JSON."); }
    if (!body || Array.isArray(body) || typeof body!=="object") deny(400,"Expected an object.");
  }
  if (path==="session" && !write) {
    return json({user:user?view(user):null, active:user?.state==="approved" && live,
      ownerConfigured:!!env.RARRCORD_OWNER_EMAIL, nativeIdentity:true});
  }
  if (path==="enroll" && write) {
    if (!user) {
      const owner=!!env.RARRCORD_OWNER_EMAIL && email.toLowerCase()===env.RARRCORD_OWNER_EMAIL.trim().toLowerCase();
      const local=env.RARRCORD_AUTH==="local";
      const username=local ? id.slice(6) : string(body.username,24,3).toLowerCase();
      if (local && (!id.startsWith("local:") || (body.username!==undefined && body.username!==username))) deny(400,"Use your sign-in username.");
      // Local profiles never accept arbitrary display names from onboarding or autofill.
      const name=local ? username : label(body.name ?? username,40);
      if (await nameTaken(db,name,id)) deny(409,"Another member already uses that name.");
      if (!/^[a-z0-9_]+$/.test(username)) deny(400,"Use letters, numbers and underscores.");
      if (!local && username===everyoneMention) deny(400,"That username is reserved for channel mentions.");
      if (await one("SELECT 1 FROM users WHERE username=? OR lower(name)=?",username,username)) deny(409,"Username already taken.");
      const statements=[
        sql("INSERT OR IGNORE INTO servers(id,name) VALUES('community','Community')"),
        ...seed.map(([cid,title,kind],i)=>sql("INSERT OR IGNORE INTO channels(id,server,name,kind,category,position) VALUES(?,'community',?,?,?,?)",cid,title,kind,kind==="text"?"Text channels":"Voice rooms",i)),
        sql("INSERT INTO users(id,username,name,seen) VALUES(?,?,?,?)",id,username,name,now),
        sql("INSERT INTO members(server,uid,role) VALUES('community',?,'member')",id),
      ];
      if (owner) statements.push(
        sql("INSERT OR IGNORE INTO settings(key,value) VALUES('verified_owner',?)",id),
        sql("UPDATE users SET role='admin',state='approved' WHERE id=? AND id=(SELECT value FROM settings WHERE key='verified_owner')",id),
      );
      statements.push(sql("INSERT INTO audit(uid,action,detail,time) SELECT id,CASE WHEN role='admin' THEN 'owner initialized' ELSE 'membership requested' END,id,? FROM users WHERE id=?",now,id));
      if (body.invite) {
        const key=await digest(string(body.invite,64));
        const invite=await one<{server:string|null}>("SELECT server FROM invites WHERE token=? AND claimed IS NULL AND expires>?",key,now);
        if (!invite) deny(400,"Invitation is expired or used.");
        statements.push(sql("UPDATE invites SET claimed=? WHERE token=? AND claimed IS NULL AND expires>?",id,key,now));
        statements.push(sql("INSERT OR IGNORE INTO members(server,uid) SELECT server,? FROM invites WHERE token=? AND claimed=? AND server IS NOT NULL",id,key,id));
      }
      await db.batch(statements);
      user=await one<User>("SELECT * FROM users WHERE id=?",id);
    }
    if (!user) deny(409,"Account initialization failed.");
    if (user.state!=="approved") return json({user:view(user),active:false});
    if (rawSession && !await validSession(user)) deny(401,"Session revoked or expired. Sign out, then sign in again.");
    if (await validSession(user)) return json({user:view(user),active:true});
    const newSession=token();
    await db.batch([
      sql("DELETE FROM sessions WHERE uid=? AND expires<=?",id,now),
      sql("INSERT INTO sessions(token,uid,epoch,expires) VALUES(?,?,?,?)",await digest(newSession),id,user.epoch,now+7*day),
    ]);
    return json({user:view(user),active:true},200,{"set-cookie":cookie(newSession,604800)});
  }
  if (path==="logout" && write) {
    if (sessionKey) await run("DELETE FROM sessions WHERE uid=? AND token=?",id,sessionKey);
    if (user) await run("DELETE FROM voice WHERE uid=?",id);
    const response=json({signOut:signOutPath(env)},200,{"set-cookie":cookie("",0)});
    if (env.RARRCORD_AUTH==="local") response.headers.append("set-cookie",await localLogout(request,env));
    return response;
  }
  if (path==="password" && write) {
    if (env.RARRCORD_AUTH!=="local") deny(404,"Passwords are managed by your sign-in provider.");
    const result=await localChangePassword(request,env,body.current,body.next);
    if ("error" in result) deny(result.status,result.error);
    return json({ok:true});
  }
  if (!user || user.state!=="approved" || !live) deny(403,"Your RaRRcord session does not have access.");
  const account=user;
  const access:Value[]=[id,account.role,id];
  const admin=account.role==="admin";
  const chan=async (cid:string, kind?:string)=>{
    const c=await one<Channel>("SELECT c.* FROM channels c WHERE c.id=? AND "+channelAccess("c"),cid,...access);
    if (!c || (kind && c.kind!==kind)) deny(404,"Channel unavailable.");
    return c;
  };
  const cid=()=>string(write?body.channel:q.get("channel"),64);
  const checkMessageTarget=async (channel:Channel, reply:number|null)=>{
    await timedOut(channel);
    if (reply && !await one("SELECT 1 FROM messages WHERE id=? AND channel=? AND deleted=0",reply,channel.id)) deny(404,"Reply target unavailable.");
    if (channel.kind==="dm" && await one("SELECT 1 FROM channel_members cm JOIN blocks b ON (b.uid=? AND b.blocked=cm.uid) OR (b.uid=cm.uid AND b.blocked=?) WHERE cm.channel=?",id,id,channel.id)) deny(403,"Direct messaging unavailable.");
  };
  const moderate=async (channel:Channel)=> admin || !!(channel.server && await one(
    "SELECT 1 FROM members WHERE server=? AND uid=? AND role='moderator'",channel.server,id));
  // A timed-out member can read but cannot post, react, type or join voice in that server until it ends.
  const timedOut=async (channel:Channel)=>{
    if (!channel.server) return;
    const row=await one<{timeout:number}>("SELECT timeout FROM members WHERE server=? AND uid=? AND timeout>?",channel.server,id,now);
    if (row) deny(403,"You are timed out in this server for "+timeLeft(row.timeout-now)+".");
  };
  const throttle=async (bucket:string, limit:number)=>{
    const minute=Math.floor(now/60000);
    const row=await one<{hits:number}>("INSERT INTO rate(uid,bucket,minute,hits) VALUES(?,?,?,1) ON CONFLICT(uid,bucket) DO UPDATE SET hits=CASE WHEN minute=excluded.minute THEN hits+1 ELSE 1 END, minute=excluded.minute RETURNING hits",id,bucket,minute);
    if (!row || row.hits>limit) deny(429,"Please slow down.");
  };
  if(internalUpload){
    if(body.action==="admin" && !admin)deny(403,"Administrator access required.");
    if(body.action==="admin")return json({id});
    if(body.owner!==undefined && body.owner!==id)deny(404,"Upload unavailable.");
    const channel=body.channel===undefined?null:await chan(string(body.channel,64));
    if(channel)await checkMessageTarget(channel,null);
    if(body.action==="access")return json({id});
    if(body.action==="cancel"){
      const key=string(body.key,64,64);
      if(!/^da770001[a-f0-9]{56}$/.test(key))deny(400,"Invalid upload key.");
      const results=await many([
        sql("DELETE FROM staged_attachments WHERE key=? AND uid=? AND EXISTS (SELECT 1 FROM disk_upload_publications WHERE key=?)",key,id,key),
        sql("SELECT 1 FROM messages WHERE attachment=? AND deleted=0",key),
      ]);
      if(results[1].length)deny(409,"This attachment has already been sent.");
      return json({ok:true});
    }
    if(body.action!=="stage" || !channel)deny(400,"Invalid upload operation.");
    const key=string(body.key,64,64);
    if(!/^da770001[a-f0-9]{56}$/.test(key))deny(400,"Invalid upload key.");
    if(typeof body.name!=="string" || body.name.length>512)deny(400,"Invalid filename.");
    let name=body.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\/\\]/gu,"").slice(0,180).toWellFormed()||"attachment";
    if(body.media==="image/gif" && !/\.gif$/i.test(name))name=name.slice(0,176)+".gif";
    const results=await many([
      sql(`INSERT INTO staged_attachments(key,uid,channel,filename,expires)
        SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM disk_upload_publications WHERE key=?)
        AND NOT EXISTS (SELECT 1 FROM messages WHERE attachment=?)
        AND NOT EXISTS (SELECT 1 FROM staged_attachments WHERE key=?)
        AND (SELECT COUNT(*) FROM staged_attachments WHERE uid=? AND expires>?)<32
        RETURNING key`,key,id,channel.id,name,now+day,key,key,key,id,now),
      sql("INSERT OR IGNORE INTO disk_upload_publications(key) SELECT ? WHERE changes()>0",key),
      sql(`SELECT 1 FROM disk_upload_publications WHERE key=? AND (
        EXISTS (SELECT 1 FROM staged_attachments WHERE key=? AND uid=? AND channel=? AND expires>?)
        OR EXISTS (SELECT 1 FROM messages WHERE attachment=? AND uid=? AND channel=? AND deleted=0))`,
        key,key,id,channel.id,now,key,id,channel.id),
    ]);
    if(!results[2].length){
      if(await one("SELECT 1 FROM disk_upload_publications WHERE key=?",key))deny(410,"This attachment is no longer available.");
      deny(429,"Finish sending pending attachments before uploading more.");
    }
    return json({attachment:key});
  }
  const changed=(channel:string, mid:number, kind="message.updated")=>sql("INSERT INTO events(channel,mid,time,kind) VALUES(?,?,?,?)",channel,mid,now,kind);
  // The music bot's queue for a voice room, moved on past any songs that have finished.
  const loadMusic=async (room:string)=>{
    const row=await one<{queue:string;started:number;paused:number|null;version:number}>("SELECT queue,started,paused,version FROM music WHERE channel=?",room);
    const state:MusicState={queue:row?JSON.parse(row.queue):[],started:row?.started??0,paused:row?.paused??null};
    return {state:advance(state,now),version:row?.version??-1};
  };
  // Saves only if nobody else changed the queue since it was read; returns false when they did.
  const saveMusic=async (room:string,state:MusicState,version:number)=>{
    const result=version<0
      ? await run("INSERT OR IGNORE INTO music(channel,queue,started,paused,version) VALUES(?,?,?,?,1)",room,JSON.stringify(state.queue),state.started,state.paused)
      : await run("UPDATE music SET queue=?,started=?,paused=?,version=version+1 WHERE channel=? AND version=?",JSON.stringify(state.queue),state.started,state.paused,room,version);
    return result.meta.changes===1;
  };
  const musicView=(room:string,state:MusicState)=>({room,now,queue:state.queue.slice(0,11),total:state.queue.length,
    playing:!!state.queue.length&&state.paused===null,position:state.queue.length?position(state,now):0});
  // YouTube searches, cached for a day: each uncached search spends about 1% of the API key's daily
  // quota, and the /play suggestions search as people type.
  const cachedSearch=async (query:string):Promise<Suggestion[]|string>=>{
    const key=searchKey(query);
    const hit=await one<{results:string}>("SELECT results FROM music_search WHERE query=? AND expires>?",key,now);
    if(hit)return JSON.parse(hit.results);
    const results=await searchSongs(key,env.YOUTUBE_API_KEY!);
    if(typeof results!=="string")await many([
      sql("DELETE FROM music_search WHERE expires<=?",now),
      sql("INSERT OR REPLACE INTO music_search(query,results,expires) VALUES(?,?,?)",key,JSON.stringify(results),now+86400000),
    ]);
    return results;
  };
  const lookupSong=async (query:string,by:string):Promise<Song|string|null>=>{
    if(videoId(query)||!env.YOUTUBE_API_KEY)return findSong(query,by,env.YOUTUBE_API_KEY);
    const results=await cachedSearch(query);
    if(typeof results==="string")return results;
    const best=results[0];
    return best?{id:best.id,title:best.title,duration:best.duration,by}:null;
  };
  // Slash commands for the music bot, like a Discord music bot: typed in any text channel, they play
  // in the voice room the sender is in. In the Music Bot channel they fall back to Rarr Lounge.
  const musicCommand=async (channel:Channel,text:string)=>{
    if(channel.kind==="dm")return false;
    const musicChannel=simpleName(channel.name)===MUSIC_TEXT_CHANNEL;
    if(!musicChannel&&!isKnownCommand(text))return false;
    const command=parseCommand(text);
    if(!command)return false;
    let reply:string;
    const joined=await one<{id:string;name:string;server:string|null}>("SELECT c.id,c.name,c.server FROM voice v JOIN channels c ON c.id=v.channel AND c.kind='voice' WHERE v.uid=? AND v.expires>? ORDER BY v.joined DESC LIMIT 1",id,now);
    // Rarr Lounge in the same server comes first; otherwise the one in any other server.
    const rooms=joined||!musicChannel?[]:(await all<{id:string;name:string;server:string|null}>("SELECT id,name,server FROM channels WHERE kind='voice'")).filter(r=>simpleName(r.name)===MUSIC_VOICE_ROOM);
    const room=joined??rooms.find(r=>r.server===channel.server)??rooms[0];
    if(!room)reply=command.kind==="help"?helpText:musicChannel?"Join a voice room first, then type the command again. (Or make a voice room named Rarr Lounge for this channel to play in.)":"Join a voice room first, then type the command again, and I'll play it there.";
    else{
      const busy=await throttle("music",20).then(()=>false,()=>true);
      const song=!busy&&command.kind==="play"&&command.query
        ? await lookupSong(command.query,account.name)
        : null;
      if(busy)reply="Slow down a little — too many music commands this minute.";
      else if(command.kind==="play"&&!command.query)reply="Tell me what to play, like `/play never gonna give you up`.";
      else if(typeof song==="string")reply=song;
      else{
        reply="The queue changed while I was working. Try again.";
        for(let attempt=0;attempt<3;attempt++){
          const {state,version}=await loadMusic(room.id);
          const result=apply(state,command,now,song||undefined);
          if(result.state===state||await saveMusic(room.id,result.state,version)){reply=result.reply;break;}
        }
      }
    }
    await many([
      sql("INSERT OR IGNORE INTO users(id,username,name,role,state) VALUES(?,?,?,'bot','bot')",MUSIC_BOT.id,MUSIC_BOT.username,MUSIC_BOT.name),
      sql("INSERT INTO messages(channel,uid,body,created) VALUES(?,?,?,?)",channel.id,MUSIC_BOT.id,reply,now),
      sql("INSERT INTO events(channel,mid,time,kind) SELECT ?,id,?,'message.created' FROM messages WHERE id=last_insert_rowid() AND uid=?",channel.id,now,MUSIC_BOT.id),
    ]);
    return true;
  };
  const chatChanged=(channel:string,create=false)=>({"x-rarrcord-chat":channel,...(create?{"x-rarrcord-created":"1"}:{})});
  const messageQuery=(clause:string, args:Value[], order:string, limit:number)=>
    sql(`SELECT m.*,u.name,u.username,u.avatar IS NOT NULL AS has_avatar,
      (SELECT json_group_object(emoji,count) FROM (SELECT emoji,COUNT(*) count FROM reactions WHERE mid=m.id GROUP BY emoji)) AS reactions,
      (SELECT json_group_array(emoji) FROM reactions WHERE mid=m.id AND uid=?) AS my_reactions,
      (SELECT json_object('uid',p.uid,'name',pu.name,'username',pu.username,'has_avatar',pu.avatar IS NOT NULL,'body',substr(p.body,1,500),'filename',p.filename)
        FROM messages p JOIN users pu ON pu.id=p.uid WHERE p.id=m.reply AND p.channel=m.channel AND p.deleted=0) AS reply_preview
      FROM messages m JOIN users u ON u.id=m.uid WHERE `+clause+" ORDER BY "+order+" LIMIT ?",id,...args,limit);
  const messageRows=(rows:Record<string,unknown>[])=>rows.map(({reply_preview,...row})=>({
    ...row,replyPreview:typeof reply_preview==="string"?JSON.parse(reply_preview):null,
  }));
  const readMessages=async (clause:string, args:Value[], order:string, limit:number)=>
    messageRows((await messageQuery(clause,args,order,limit).all()).results);
  const mentionPeople=(channel:string)=>all(
    "SELECT u.id,u.name,u.username,u.avatar IS NOT NULL AS avatar FROM users u JOIN channels c ON c.id=? WHERE u.id<>? AND u.state='approved' AND "+channelAccess("c","u.id","u.role")+" ORDER BY u.name COLLATE NOCASE,u.id",
    channel,id,
  );
  const directMessages=async (connected:boolean)=>{
    const status=connected?"CASE WHEN u.state<>'approved' THEN 'offline' ELSE u.status END":"CASE WHEN u.seen<? OR u.state<>'approved' THEN 'offline' ELSE u.status END";
    const rows=await all<Channel & {participants:string}>(`SELECT c.*, COALESCE(r.mid,0) readThrough,
      (SELECT COUNT(*) FROM messages m WHERE m.channel=c.id AND m.id>COALESCE(r.mid,0) AND m.deleted=0 AND m.uid<>?) unread,
      COALESCE((SELECT MAX(m.id) FROM messages m WHERE m.channel=c.id AND m.deleted=0),0) lastMessage,
      (SELECT json_group_array(json_object('id',u.id,'name',u.name,'username',u.username,'avatar',u.avatar IS NOT NULL,'status',${status}))
        FROM channel_members cm JOIN users u ON u.id=cm.uid WHERE cm.channel=c.id AND cm.uid<>?) participants
      FROM channels c JOIN channel_members own ON own.channel=c.id AND own.uid=?
      LEFT JOIN reads r ON r.channel=c.id AND r.uid=own.uid WHERE c.kind='dm' ORDER BY lastMessage DESC,c.name,c.id`,id,...(connected?[]:[now-25000]),id,id);
    return rows.map(row=>({...row,participants:JSON.parse(row.participants)}));
  };
  if (path==="mentions" && !write) {
    const channel=await chan(cid());
    return json({people:await mentionPeople(channel.id)});
  }
  if (path==="workspace" && !write) {
    return json({
      // "picture" is only a short version tag for cache busting; the storage key itself stays on the server.
      servers:await all("SELECT s.id,s.name,s.icon,substr(s.picture,1,8) AS picture,substr(s.background,1,8) AS background,s.background_fill,s.background_dim FROM servers s WHERE ?='admin' OR EXISTS (SELECT 1 FROM members WHERE server=s.id AND uid=?) ORDER BY name",account.role,id),
      channels:await all("SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.channel=c.id AND m.deleted=0 AND m.uid<>? AND m.id>COALESCE((SELECT mid FROM reads WHERE uid=? AND channel=c.id),0)) unread FROM channels c WHERE "+channelAccess("c")+" ORDER BY position,c.name",id,id,...access),
      people:await all("SELECT u.id,u.name,u.username,u.role,u.avatar IS NOT NULL AS avatar,u.seen AS lastOnline,CASE WHEN u.seen<? THEN 'offline' ELSE u.status END status FROM users u WHERE u.state='approved' AND (u.id=? OR ?='admin' OR EXISTS (SELECT 1 FROM members a JOIN members b ON a.server=b.server WHERE a.uid=? AND b.uid=u.id)) ORDER BY u.name COLLATE NOCASE,u.id",now-25000,id,account.role,id),
      settings:await all("SELECT key,value FROM settings WHERE key IN ('bitrate','stun')"),
      // The app logo's version tag; the storage key itself stays on the server.
      logo:(await one<{version:string}>("SELECT substr(value,1,8) AS version FROM settings WHERE key='app_logo'"))?.version??null,
      prefs:JSON.parse(account.prefs),
      // Servers where this account may move people between voice rooms.
      // Members currently timed out in servers this account can see, so the app can label them.
      timeouts:await all("SELECT m.server,m.uid,m.timeout FROM members m JOIN servers s ON s.id=m.server WHERE m.timeout>? AND (?='admin' OR EXISTS (SELECT 1 FROM members x WHERE x.server=m.server AND x.uid=?))",now,account.role,id),
      moderates:admin?(await all<{id:string}>("SELECT id FROM servers")).map(s=>s.id):
        (await all<{server:string}>("SELECT server FROM members WHERE uid=? AND role='moderator'",id)).map(m=>m.server),
    });
  }
  if (path==="history" && !write) {
    const c=await chan(cid());
    if(q.has("around")){
      const target=number(q.get("around"));
      const [older,newer]=await many([
        messageQuery("m.channel=? AND m.id<? AND m.deleted=0",[c.id,target],"m.id DESC",24),
        messageQuery("m.channel=? AND m.id>=? AND m.deleted=0",[c.id,target],"m.id",26),
      ]);
      if(newer[0]?.id!==target)deny(404,"Original message unavailable.");
      return json({messages:messageRows([...older.reverse(),...newer])});
    }
    const before=number(q.get("before"),Number.MAX_SAFE_INTEGER);
    const search=q.get("search")?.trim().slice(0,100);
    const cursor=await one<{id:number}>("SELECT COALESCE(MAX(id),0) id FROM events WHERE channel=?",c.id);
    const rows=await readMessages("m.channel=? AND m.id<? AND m.deleted=0"+(search?" AND instr(lower(m.body),lower(?))>0":"")+(q.has("pinned")?" AND m.pinned=1":""),
      search?[c.id,before,search]:[c.id,before],"m.id DESC",50);
    return json({messages:rows.reverse(),cursor:cursor?.id??0,mentionPeople:q.has("mentions")?await mentionPeople(c.id):undefined});
  }
  if (path==="realtime-access" && !write) {
    const channel=await chan(cid());
    if(q.has("typing"))await checkMessageTarget(channel,null);
    return json({name:account.name});
  }
  if ((path==="poll" || path==="realtime") && !write) {
    const realtime=path==="realtime";
    const seen=account.status!=="offline" && account.seen<now-9000
      ? run("UPDATE users SET seen=? WHERE id=? AND status<>'offline' AND seen<?",now,id,now-9000)
      : null;
    const result:Record<string,unknown>={};
    // The chat and voice halves are independent, so they run side by side, each in as few round trips as possible.
    const chat=async ()=>{
      if (!q.has("channel")) return;
      const c=await chan(cid());
      const after=number(q.get("after"));
      if(realtime){
        const pageSize=20;
        const [anchor,events,messages]=await many([
          sql("SELECT 1 AS valid FROM events WHERE channel=? AND id=?",c.id,after),
          sql("SELECT id,mid,kind,time FROM events WHERE channel=? AND id>? ORDER BY id LIMIT ?",c.id,after,pageSize),
          messageQuery("m.channel=? AND m.id IN (SELECT mid FROM events WHERE channel=? AND id>? ORDER BY id LIMIT ?)",[c.id,c.id,after,pageSize],"m.id",pageSize),
        ]);
        if(after && !anchor.length){result.resync=true;return;}
        const latest=new Map(events.map(event=>[event.mid,event]));
        const rows=new Map(messageRows(messages).map(row=>[(row as Record<string,unknown>).id,row]));
        result.changes=events.filter(event=>latest.get(event.mid)===event && rows.has(event.mid)).map(event=>({...event,message:rows.get(event.mid)}));
        result.cursor=events.at(-1)?.id??after;
        result.more=events.length===pageSize;
        return;
      }
      const [events,messages,typing]=await many([
        sql("SELECT id,mid FROM events WHERE channel=? AND id>? ORDER BY id LIMIT 95",c.id,after),
        messageQuery("m.channel=? AND m.id IN (SELECT mid FROM events WHERE channel=? AND id>? ORDER BY id LIMIT 95)",[c.id,c.id,after],"m.id",120),
        sql("SELECT u.name FROM typing t JOIN users u ON t.uid=u.id WHERE t.channel=? AND t.expires>? AND t.uid<>? AND u.state='approved'",c.id,now,id),
      ]);
      result.cursor=(events.at(-1)?.id as number|undefined)??after;
      result.messages=messageRows(messages);
      result.typing=typing;
    };
    const notices=async ()=>{
      const since=q.get("notices");
      if(since===null)return;
      const latest=sql("SELECT COALESCE(MAX(id),0) AS id FROM messages");
      if(since==="latest"){
        result.noticeCursor=(await latest.first<{id:number}>())?.id??0;
        return;
      }
      const after=number(since);
      const [high,rows]=await many([latest,sql(`SELECT m.id,m.channel,m.body,c.name AS channel_name,u.name AS sender,p.uid AS reply_uid
        FROM messages m JOIN channels c ON c.id=m.channel JOIN users u ON u.id=m.uid
        LEFT JOIN messages p ON p.id=m.reply AND p.channel=m.channel AND p.deleted=0
        WHERE m.id>? AND m.uid<>? AND m.deleted=0 AND `+channelAccess("c")+" ORDER BY m.id LIMIT 100",after,id,...access)]);
      result.noticeCursor=Math.max(after,Number(rows.length===100?rows.at(-1)?.id:high[0]?.id));
      if(realtime)result.moreNotices=rows.length===100;
      result.notices=rows.flatMap(row=>{
        const mentioned=mentionsUser(row.body as string,account.username);
        if(!mentioned&&row.reply_uid!==id)return [];
        return [{id:row.id,channel:row.channel,channelName:row.channel_name,sender:row.sender,mentioned}];
      });
    };
    const call=async ()=>{
      if (!q.has("peer")) return;
      const peer=string(q.get("peer"),64);
      // Only a room this account may still enter counts as joined.
      // A moved peer (see "move") still finds its row, under the new room, until it rejoins there.
      const room=await one<Voice>("SELECT v.* FROM voice v JOIN channels c ON c.id=v.channel AND c.kind='voice' WHERE v.uid=? AND (v.peer=? OR v.peer=?) AND "+channelAccess("c")+" AND NOT EXISTS (SELECT 1 FROM members m WHERE m.uid=v.uid AND m.server=c.server AND m.timeout>?)",id,peer,movedPeer(peer),...access,now);
      result.voice=null;
      if (!room) return;
      if (room.expires<=now){if(realtime && room.peer===peer)result.expired=true;return;}
      // A moderator may have moved this person; the client follows when this differs from its room.
      result.room=room.channel;
      if (room.peer!==peer) { result.voice=[]; result.moved=true; return; }
      const statements=[
        // A just-joined sender must be visible in the roster for its signal to be processed.
        sql("SELECT id,sender,data FROM signals WHERE channel=? AND recipient=? AND id>? AND expires>? ORDER BY id LIMIT ?",room.channel,peer,number(q.get("signal")),now,realtime?12:100),
        sql("SELECT v.peer,v.uid,v.cam,v.screen,u.name FROM voice v JOIN users u ON v.uid=u.id JOIN channels c ON v.channel=c.id WHERE v.channel=? AND v.expires>? AND v.peer NOT LIKE 'moved:%' AND u.state='approved' AND "+channelAccess("c").replace("ca.uid=?","ca.uid=v.uid").replace("?='admin'","u.role='admin'").replace("ma.uid=?","ma.uid=v.uid")+" AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.uid=? AND b.blocked=v.uid) OR (b.uid=v.uid AND b.blocked=?)) ORDER BY v.joined,u.name COLLATE NOCASE,v.uid",room.channel,now,id,id),
      ];
      // The lease lasts 16 s; renewing once it is under 10 s saves a write on most polls.
      const lifetime=realtime?socketLease:lease;
      if ((!realtime||q.has("renew")) && room.expires-now<lifetime-6000) statements.push(sql("UPDATE voice SET expires=? WHERE uid=? AND peer=?",now+lifetime,id,peer));
      const [signals,roster]=await many(statements);
      const active=new Set(roster.map(row=>row.peer));
      result.signals=signals.filter(row=>active.has(row.sender));
      if(realtime){
        result.signalCursor=signals.at(-1)?.id??number(q.get("signal"));
        result.moreSignals=signals.length===12;
      }
      result.voice=roster;
    };
    const rooms=async ()=>{
      if (!q.has("rooms")) return;
      // Everyone currently in a voice room this viewer can see, for the channel sidebar.
      result.rooms=await all("SELECT v.channel,v.uid,u.name,u.avatar IS NOT NULL AS has_avatar,v.cam,v.screen,v.joined FROM voice v JOIN users u ON v.uid=u.id JOIN channels c ON v.channel=c.id WHERE v.expires>? AND u.state='approved' AND c.kind='voice' AND "+channelAccess("c")+" AND "+channelAccess("c").replace("ca.uid=?","ca.uid=v.uid").replace("?='admin'","u.role='admin'").replace("ma.uid=?","ma.uid=v.uid")+" AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.uid=? AND b.blocked=v.uid) OR (b.uid=v.uid AND b.blocked=?)) ORDER BY v.joined,u.name COLLATE NOCASE,v.uid",now,...access,id,id);
    };
    const inbox=async ()=>{
      if(q.has("dms"))result.directMessages=await directMessages(realtime);
    };
    const people=async ()=>{
      if(!q.has("people"))return;
      result.people=await all("SELECT DISTINCT u.id,u.status,u.seen AS lastOnline FROM users u WHERE u.state='approved' AND (u.id=? OR ?='admin' OR EXISTS (SELECT 1 FROM members a JOIN members b ON a.server=b.server WHERE a.uid=? AND b.uid=u.id) OR EXISTS (SELECT 1 FROM channel_members a JOIN channels c ON c.id=a.channel AND c.kind='dm' JOIN channel_members b ON b.channel=c.id WHERE a.uid=? AND b.uid=u.id)) ORDER BY u.id",id,account.role,id,id);
    };
    const activity=async ()=>{
      if(!q.has("activity"))return;
      result.servers=(await all<{id:string}>("SELECT id FROM servers s WHERE ?=\'admin\' OR EXISTS (SELECT 1 FROM members m WHERE m.server=s.id AND m.uid=?)",account.role,id)).map(server=>server.id);
      result.channels=await all("SELECT c.id, (SELECT COUNT(*) FROM messages m WHERE m.channel=c.id AND m.deleted=0 AND m.uid<>? AND m.id>COALESCE((SELECT mid FROM reads WHERE uid=? AND channel=c.id),0)) unread FROM channels c WHERE "+channelAccess("c"),id,id,...access);
    };
    await Promise.all([seen,chat(),call(),rooms(),notices(),inbox(),people(),activity()]);
    return json(result);
  }
  if (path==="ice" && !write) {
    const stun=await one<{value:string}>("SELECT value FROM settings WHERE key='stun'");
    const servers:RTCIceServer[]=[{urls:stun?.value || "stun:stun.cloudflare.com:3478"}];
    // Cloudflare's TURN service hands out short-lived credentials for its relay. A relay lets calls
    // hide each person's IP address and connect through strict NATs.
    const cloudflare=env.RARRCORD_TURN_KEY_ID && env.RARRCORD_TURN_KEY_TOKEN;
    const broker=cloudflare?"https://rtc.live.cloudflare.com/v1/turn/keys/"+encodeURIComponent(env.RARRCORD_TURN_KEY_ID!)+"/credentials/generate-ice-servers":env.RARRCORD_TURN_BROKER;
    const secret=cloudflare?env.RARRCORD_TURN_KEY_TOKEN:env.RARRCORD_TURN_TOKEN;
    let relay=false;
    if (broker && secret) {
      try {
        const reply=await fetch(broker,{method:"POST",headers:{authorization:"Bearer "+secret,"content-type":"application/json"},body:JSON.stringify({ttl:86400}),signal:AbortSignal.timeout(2500)});
        if (reply.ok) {
          const data=await reply.json<{iceServers:RTCIceServer[]|RTCIceServer}>();
          for (const server of [data?.iceServers ?? []].flat()) {
            // Browsers block port 53, so those addresses only slow down connection setup.
            const urls=[server.urls].flat().filter(u=>typeof u==="string" && !/:53(\?|$)/.test(u));
            if (!urls.length) continue;
            servers.push({...server,urls});
            if (urls.some(u=>/^turns?:/.test(u))) relay=true;
          }
        }
      } catch {
        console.warn("RaRRcord TURN service unavailable; using STUN.");
      }
    }
    return json({servers,relay});
  }
  if (path==="transport" && !write) {
    if (request.headers.get("upgrade")?.toLowerCase()!=="websocket") return json({transport:"authenticated polling"});
    if (request.headers.get("origin")!==(env.RARRCORD_AUTH==="local" ? localOrigin(env) : url.origin)) deny(403,"Invalid WebSocket origin.");
    const sockets=new WebSocketPair();
    sockets[1].accept();
    sockets[1].send("RaRRcord WebSocket runtime probe");
    sockets[1].close(1000,"Probe complete");
    return new Response(null,{status:101,webSocket:sockets[0]});
  }
  if ((path==="attachment" || path==="avatar" || path==="servericon" || path==="serverbackground" || path==="applogo") && !write) {
    if (!env.BUCKET) deny(503,"File storage unavailable.");
    // There is only one app logo, so its URL carries no key.
    const key=path==="applogo"?"":string(q.get("key"),100);
    let storageKey=key;
    let filename="attachment";
    if (path==="attachment") {
      const row=await one<{channel:string;filename:string}>("SELECT channel,filename FROM messages WHERE attachment=? AND deleted=0",key);
      if (!row) deny(404,"File unavailable.");
      await chan(row.channel);
      filename=row.filename;
    } else if (path==="servericon") {
      // Only people who can see a server in their list (members and administrators) can load its picture.
      const row=await one<{picture:string|null}>("SELECT s.picture FROM servers s WHERE s.id=? AND (?='admin' OR EXISTS (SELECT 1 FROM members WHERE server=s.id AND uid=?))",key,account.role,id);
      if (!row?.picture) deny(404,"Server picture unavailable.");
      storageKey=row.picture;
    } else if (path==="applogo") {
      // Every approved member sees the app logo, so anyone signed in may load it.
      const row=await one<{value:string}>("SELECT value FROM settings WHERE key='app_logo'");
      if (!row?.value) deny(404,"App logo unavailable.");
      storageKey=row.value;
    } else if (path==="serverbackground") {
      // Same rule as the server picture: only people who can see the server can load its background.
      const row=await one<{background:string|null}>("SELECT s.background FROM servers s WHERE s.id=? AND (?='admin' OR EXISTS (SELECT 1 FROM members WHERE server=s.id AND uid=?))",key,account.role,id);
      if (!row?.background) deny(404,"Server background unavailable.");
      storageKey=row.background;
    } else {
      const row=await one<{avatar:string|null}>("SELECT avatar FROM users WHERE id=? AND state='approved'",key);
      if (!row?.avatar) deny(404,"Avatar unavailable.");
      storageKey=row.avatar;
    }
    // Storage keys are random and never reused, so the browser may keep a copy. Attachments never change;
    // an avatar URL is per user, so it is rechecked after 5 minutes and answered with 304 when unchanged.
    const etag='"'+storageKey+'"';
    const caching={"cache-control":path==="attachment"?"private, max-age=31536000, immutable":"private, max-age=300","etag":etag,"x-content-type-options":"nosniff"};
    if (request.headers.get("if-none-match")===etag) return new Response(null,{status:304,headers:caching});
    const download=q.has("download");
    // Use a separate URL because older attachment responses may still be cached as downloads.
    const video=path==="attachment" && q.get("play")==="1" && !download ? videoContentType(filename) : undefined;
    if(path==="attachment" && uploadToken && /^da770001[a-f0-9]{56}$/.test(key)
      && await one("SELECT 1 FROM disk_upload_publications WHERE key=?",key)){
      const stored=request.headers.get("x-rarrcord-upload-media");
      const media=stored && ["image/png","image/jpeg","image/gif","image/webp"].includes(stored)
        ? stored : video??"application/octet-stream";
      return new Response(null,{headers:{...caching,"content-type":media,"x-rarrcord-upload-file":key,
        "content-disposition":(!download && (media.startsWith("image/") || media===video)?"inline":"attachment")+"; filename*=UTF-8''"+encodeURIComponent(filename),
        "content-security-policy":"default-src 'none'; sandbox"}});
    }
    const ifRange=request.headers.get("if-range");
    const range=video && (!ifRange || ifRange===etag) ? /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get("range")??"") : null;
    let partial:Record<string,string>|undefined;
    let storageRange:{offset:number;length:number}|undefined;
    if (range && (range[1] || range[2])) {
      const metadata=await env.BUCKET.head(storageKey);
      if (!metadata) deny(404,"File unavailable.");
      const size=metadata.size;
      const start=range[1]?Number(range[1]):Math.max(0,size-Number(range[2]));
      const end=range[1]&&range[2]?Math.min(size-1,Number(range[2])):size-1;
      if (start>end) return new Response(null,{status:416,headers:{...caching,"accept-ranges":"bytes","content-range":"bytes */"+size}});
      storageRange={offset:start,length:end-start+1};
      partial={"content-range":`bytes ${start}-${end}/${size}`,"content-length":String(storageRange.length)};
    }
    const object=await env.BUCKET.get(storageKey,storageRange?{range:storageRange}:undefined);
    if (!object) deny(404,"File unavailable.");
    const storedMedia=object.httpMetadata?.contentType ?? "application/octet-stream";
    const media=storedMedia==="application/octet-stream" && video ? video : storedMedia;
    return new Response(object.body,{status:partial?206:200,headers:{...caching,...partial,"content-type":media,
      ...(video?{"accept-ranges":"bytes",...(!partial?{"content-length":String(object.size)}:{})}:{}),
      "content-disposition":(!download && (media.startsWith("image/") || media===video)?"inline":"attachment")+"; filename*=UTF-8''"+encodeURIComponent(filename),
      "content-security-policy":"default-src 'none'; sandbox"}});
  }
  if (path==="admin" && !write) {
    if (!admin) deny(403,"Administrator access required.");
    return json({
      users:await all("SELECT id,username,name,state,role,seen,status FROM users WHERE state<>'bot' ORDER BY state,name LIMIT 500"),
      channels:(await all<Channel & {allowed:string}>("SELECT c.*, (SELECT json_group_array(uid) FROM channel_members WHERE channel=c.id) allowed FROM channels c WHERE server IS NOT NULL ORDER BY position,name")).map(c=>({...c,allowed:JSON.parse(c.allowed)})),
      logs:await all("SELECT a.*,u.name FROM audit a LEFT JOIN users u ON a.uid=u.id ORDER BY a.id DESC LIMIT 80"),
      streams:await all("SELECT v.uid,u.name,c.name room,v.cam,v.screen FROM voice v JOIN users u ON v.uid=u.id JOIN channels c ON v.channel=c.id WHERE expires>? AND u.state='approved'",now),
      roles:await all("SELECT * FROM roles ORDER BY server,name"), members:await all("SELECT * FROM members"),
    });
  }
  if (path==="musicsearch") {
    // Suggestions for the /play box. A link resolves to its one video; names need YOUTUBE_API_KEY.
    const query=(q.get("q")??"").trim().slice(0,200);
    if(!query)return json({configured:!!env.YOUTUBE_API_KEY,results:[]});
    if(videoId(query)){
      const song=await findSong(query,"",env.YOUTUBE_API_KEY);
      if(typeof song==="string")return json({configured:!!env.YOUTUBE_API_KEY,results:[],error:song});
      return json({configured:!!env.YOUTUBE_API_KEY,results:song?[{id:song.id,title:song.title,channel:"",duration:song.duration,live:false}]:[]});
    }
    if(!env.YOUTUBE_API_KEY)return json({configured:false,results:[]});
    if(searchKey(query).length<2)return json({configured:true,results:[]});
    const results=await cachedSearch(query);
    return json(typeof results==="string"?{configured:true,results:[],error:results}:{configured:true,results});
  }
  if (path==="music") {
    const room=await chan(cid(),"voice");
    if (write) {
      // A listener's player finished the song. Songs of known length move on by themselves.
      if (body.action!=="ended") deny(400,"Unknown music action.");
      const video=string(body.video,11,11);
      await throttle("music-ended",30);
      const {state,version}=await loadMusic(room.id);
      const current=state.queue[0];
      if (current?.id===video && state.paused===null && position(state,now)>=Math.max(0,current.duration-15000))
        await saveMusic(room.id,{queue:state.queue.slice(1),started:now,paused:null},version);
    }
    return json({music:musicView(room.id,(await loadMusic(room.id)).state)});
  }
  if (!write) deny(404,"Unknown operation.");
  if (path==="upload" || path==="avatar" || path==="servericon" || path==="serverbackground" || path==="applogo") {
    if(path==="upload" && uploadToken)deny(410,"Refresh RaRRcord to upload files.");
    // Server pictures and backgrounds are both per-server images that only administrators may change.
    const serverImage=path==="servericon" || path==="serverbackground";
    if ((serverImage || path==="applogo") && !admin) deny(403,"Administrator access required.");
    await throttle(path,18);
    if (!env.BUCKET) deny(503,"File storage unavailable.");
    const data=await request.formData();
    const file=data.get("file");
    if (!file || typeof file==="string" || !file.size) deny(400,"Choose a non-empty file.");
    const c=path==="upload"?await chan(string(data.get("channel"),64)):null;
    const serverId=serverImage?string(data.get("server"),64):"";
    if (serverImage && !await one("SELECT 1 FROM servers WHERE id=?",serverId)) deny(404,"Server unavailable.");
    const gif=c && data.get("gif")==="1";
    const caption=gif?string(data.get("text")??"",8000,0):"";
    const reply=c && data.has("reply")?number(data.get("reply")):null;
    if (c) await checkMessageTarget(c,reply);
    const stage=c && data.get("stage")==="1";
    let filename=file.name.replace(/[\u0000-\u001f\u007f]/g,"").slice(0,180)||"attachment";
    const head=new Uint8Array(await file.slice(0,16).arrayBuffer());
    const ascii=String.fromCharCode(...head);
    const media=head[0]===137 && ascii.slice(1,4)==="PNG"?"image/png":
      head[0]===255 && head[1]===216 && head[2]===255?"image/jpeg":
      /^GIF8[79]a/.test(ascii)?"image/gif":ascii.startsWith("RIFF")&&ascii.slice(8,12)==="WEBP"?"image/webp":"application/octet-stream";
    if (!c && media==="application/octet-stream") deny(415,"Use a PNG, JPEG, GIF, or WebP image.");
    if (gif && media!=="image/gif") deny(415,"Choose a GIF file.");
    if (media==="image/gif" && !/\.gif$/i.test(filename)) filename=filename.slice(0,176)+".gif";
    const key=token();
    await env.BUCKET.put(key,file.stream(),{httpMetadata:{contentType:media}});
    try {
      if(stage && c){
        const expired=await all<{key:string}>("SELECT key FROM staged_attachments WHERE expires<=? LIMIT 100",now);
        if(expired.length){
          const keys=expired.map(row=>row.key);
          try {
            await env.BUCKET.delete(keys);
            await run("DELETE FROM staged_attachments WHERE key IN (SELECT value FROM json_each(?)) AND expires<=?",JSON.stringify(keys),now);
          }catch{console.warn("RaRRcord expired attachment cleanup failed");}
        }
        const staged=await one("INSERT INTO staged_attachments(key,uid,channel,filename,expires) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM staged_attachments WHERE uid=? AND expires>?)<32 RETURNING key",key,id,c.id,filename,now+day,id,now);
        if(!staged)deny(429,"Finish sending some pending attachments before uploading more.");
        return json({attachment:key});
      }
      if (c) await db.batch([
        sql("INSERT INTO messages(channel,uid,body,attachment,filename,reply,created) VALUES(?,?,?,?,?,?,?)",c.id,id,caption,key,filename,reply,now),
        sql("INSERT INTO events(channel,mid,time,kind) VALUES(?,last_insert_rowid(),?,'message.created')",c.id,now),
        sql("DELETE FROM typing WHERE channel=? AND uid=?",c.id,id),
      ]);
      else if (path==="servericon") {
        const old=await one<{picture:string|null}>("SELECT picture FROM servers WHERE id=?",serverId);
        await db.batch([sql("UPDATE servers SET picture=? WHERE id=?",key,serverId),sql("INSERT INTO audit(uid,action,detail,time) VALUES(?,?,?,?)",id,"server_picture",serverId,now)]);
        if (old?.picture) await env.BUCKET.delete(old.picture);
      } else if (path==="applogo") {
        const old=await one<{value:string}>("SELECT value FROM settings WHERE key='app_logo'");
        await db.batch([sql("INSERT INTO settings(key,value) VALUES('app_logo',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",key),sql("INSERT INTO audit(uid,action,detail,time) VALUES(?,?,?,?)",id,"app_logo","uploaded",now)]);
        if (old?.value) await env.BUCKET.delete(old.value);
      } else if (path==="serverbackground") {
        const old=await one<{background:string|null}>("SELECT background FROM servers WHERE id=?",serverId);
        await db.batch([sql("UPDATE servers SET background=? WHERE id=?",key,serverId),sql("INSERT INTO audit(uid,action,detail,time) VALUES(?,?,?,?)",id,"server_background",serverId,now)]);
        if (old?.background) await env.BUCKET.delete(old.background);
      } else {
        await sql("UPDATE users SET avatar=? WHERE id=?",key,id).run();
        if (account.avatar) await env.BUCKET.delete(account.avatar);
      }
    } catch(error) {
      await env.BUCKET.delete(key);
      throw error;
    }
    return json({},200,c?chatChanged(c.id,true):serverImage?{"x-rarrcord-server":serverId}:{});
  }
  if (path==="message") {
    const c=await chan(cid());
    const action=body.action??"send";
    if (action==="send") {
      const attachment=body.attachment===undefined?null:string(body.attachment,64,64);
      const text=string(body.text,8000,attachment?0:1);
      const clientId=body.clientMessageId===undefined?null:string(body.clientMessageId,36,36);
      if(clientId && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientId))deny(400,"Invalid client message ID.");
      if(attachment && (!clientId || !/^[a-f0-9]{64}$/.test(attachment)))deny(400,"Invalid attachment reference.");
      const lookup=()=>one<{id:number;channel:string;created:number}>("SELECT id,channel,created FROM messages WHERE uid=? AND client_message_id=?",id,clientId);
      const acknowledge=(row:{id:number;channel:string;created:number}, inserted:boolean,dbOps=0,dbMs=0)=>{
        if(row.channel!==c.id)deny(409,"Client message ID already used.");
        return json({id:row.id,created:row.created,clientMessageId:clientId},200,{
          ...chatChanged(c.id,inserted),"x-rarrcord-db-ops":String(dbOps),"x-rarrcord-db-ms":String(dbMs),
        });
      };
      // Check the durable id before reply, attachment or timeout checks, which may have changed after commit.
      const existing=clientId?await lookup():null;
      if(existing)return acknowledge(existing,false);
      const reply=body.reply?number(body.reply):null;
      await checkMessageTarget(c,reply);
      await throttle(path,45);
      const began=performance.now();
      const [rows]=await many([
        sql(`INSERT INTO messages(channel,uid,body,reply,created,client_message_id,attachment,filename)
          SELECT ?,?,?,?,?,?,s.key,s.filename FROM (SELECT 1) LEFT JOIN staged_attachments s
          ON s.key=? AND s.uid=? AND s.channel=? AND s.expires>?
          WHERE ? IS NULL OR s.key IS NOT NULL
          ON CONFLICT(uid,client_message_id) DO NOTHING RETURNING id,channel,created`,c.id,id,text,reply,now,clientId,attachment,id,c.id,now,attachment),
        sql("INSERT INTO events(channel,mid,time,kind) SELECT ?,id,?,'message.created' FROM messages WHERE changes()=1 AND id=last_insert_rowid() AND channel=? AND uid=?",c.id,now,c.id,id),
        sql("DELETE FROM staged_attachments WHERE key=? AND uid=? AND channel=? AND EXISTS (SELECT 1 FROM messages WHERE uid=? AND client_message_id=? AND attachment=?)",attachment,id,c.id,id,clientId,attachment),
        sql("DELETE FROM typing WHERE channel=? AND uid=?",c.id,id),
      ]);
      const dbMs=performance.now()-began;
      const row=rows[0] as {id:number;channel:string;created:number}|undefined;
      if(row){
        // The message is already saved, so a bot failure must not turn the send into an error.
        if(!attachment)await musicCommand(c,text).catch(error=>console.error(JSON.stringify({event:"music.failure",error:error instanceof Error?error.message:"unknown"})));
        return acknowledge(row,true,dbOps,dbMs);
      }
      const concurrent=clientId?await lookup():null;
      if(concurrent)return acknowledge(concurrent,false);
      deny(404,"Attachment unavailable.");
    }
    await throttle(path,45);
    const mid=number(body.id);
    const m=await one<{uid:string;attachment:string|null}>("SELECT uid,attachment FROM messages WHERE channel=? AND id=? AND deleted=0",c.id,mid);
    if (!m) deny(404,"Message unavailable.");
    if (action==="react") {
      await checkMessageTarget(c,null);
      const emoji=string(body.emoji,64);
      if (!unicodeEmoji.test(emoji)) deny(400,"Invalid reaction.");
      await db.batch([body.remove?sql("DELETE FROM reactions WHERE mid=? AND uid=? AND emoji=?",mid,id,emoji):
        sql("INSERT OR IGNORE INTO reactions(mid,uid,emoji) VALUES(?,?,?)",mid,id,emoji),changed(c.id,mid,"reaction.updated")]);
      return json({},200,chatChanged(c.id));
    }
    if (action==="edit" && m.uid===id) {
      await timedOut(c);
      await db.batch([sql("UPDATE messages SET body=?,edited=? WHERE id=?",string(body.text,8000),now,mid),changed(c.id,mid)]);
    } else if (action==="delete" && (m.uid===id || await moderate(c))) {
      await db.batch([sql("UPDATE messages SET deleted=1,body='',attachment=NULL,filename=NULL WHERE id=?",mid),changed(c.id,mid,"message.deleted")]);
      if (m.attachment) await env.BUCKET?.delete(m.attachment).catch(()=>console.warn("RaRRcord attachment cleanup failed"));
    } else if (action==="pin" && (m.uid===id || await moderate(c))) {
      await db.batch([sql("UPDATE messages SET pinned=1-pinned WHERE id=?",mid),changed(c.id,mid)]);
    } else if (action==="report") {
      await audit("message reported",c.id+"/"+mid+" "+string(body.reason,240)).run();
    } else deny(403,"Message action unavailable.");
    return json({},200,action==="report"?{}:chatChanged(c.id));
  }
  if (path==="read" || path==="typing") {
    const c=await chan(cid());
    if (path==="read") {
      const mid=number(body.id);
      if (await one("SELECT 1 FROM messages WHERE id=? AND channel=?",mid,c.id)) {
        await run("INSERT INTO reads(channel,uid,mid) VALUES(?,?,?) ON CONFLICT(channel,uid) DO UPDATE SET mid=MAX(mid,excluded.mid)",c.id,id,mid);
      }
    } else {
      await throttle(path,25);
      // Typing while timed out is ignored rather than refused, so the composer stays quiet.
      if (c.server && await one("SELECT 1 FROM members WHERE server=? AND uid=? AND timeout>?",c.server,id,now)) return json({});
      await run("INSERT INTO typing(channel,uid,expires) VALUES(?,?,?) ON CONFLICT(channel,uid) DO UPDATE SET expires=excluded.expires",c.id,id,now+5000);
    }
    return json({},200,path==="read"?{"x-rarrcord-read":encodeURIComponent(id)}:{});
  }
  if (path==="profile") {
    await throttle(path,12);
    const name=env.RARRCORD_AUTH==="local" ? account.username : label(body.name,40);
    if (await nameTaken(db,name,id)) deny(409,"Another member already uses that name.");
    const status=string(body.status,10);
    if (!["online","idle","dnd","offline"].includes(status)) deny(400,"Invalid status.");
    const prefs=JSON.stringify(body.prefs??{});
    if (prefs.length>5000) deny(400,"Too many preferences.");
    await run("UPDATE users SET name=?,seen=CASE WHEN status<>? THEN MAX(seen,?) ELSE seen END,status=?,prefs=? WHERE id=?",name,status,now,status,prefs,id);
    return json({});
  }
  if (path==="dm" || path==="block") {
    await throttle(path,15);
    const ids=[...new Set((Array.isArray(body.users)?body.users:[]).map(v=>string(v,200)))];
    if (!ids.length || ids.length>8 || ids.includes(id)) deny(400,"Select community members.");
    if (path==="block") {
      if (ids.length!==1) deny(400,"Select one member.");
      await (body.remove?run("DELETE FROM blocks WHERE uid=? AND blocked=?",id,ids[0]):run("INSERT OR IGNORE INTO blocks(uid,blocked) VALUES(?,?)",id,ids[0]));
      return json({});
    }
    const names=[];
    for (const uid of ids) {
      const person=await one<{name:string}>("SELECT u.name FROM users u WHERE u.id=? AND u.state='approved' AND EXISTS (SELECT 1 FROM members a JOIN members b ON a.server=b.server WHERE a.uid=? AND b.uid=u.id) AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.uid=? AND b.blocked=u.id) OR (b.uid=u.id AND b.blocked=?))",uid,id,id,id);
      if (!person) deny(403,"Member unavailable for direct messaging.");
      names.push(person.name);
    }
    // Nobody in a group may have blocked anyone else in it.
    if (ids.length>1 && await one("SELECT 1 FROM blocks WHERE uid IN (SELECT value FROM json_each(?)) AND blocked IN (SELECT value FROM json_each(?))",JSON.stringify(ids),JSON.stringify(ids))) deny(403,"Member unavailable for direct messaging.");
    const dm=await digest(JSON.stringify([id,...ids].sort()));
    await db.batch([sql("INSERT OR IGNORE INTO channels(id,name,kind,category) VALUES(?,?,'dm','Direct messages')",dm,label(body.name??names.join(", ").slice(0,80),80)),
      ...[id,...ids].map(uid=>sql("INSERT OR IGNORE INTO channel_members(channel,uid) VALUES(?,?)",dm,uid))]);
    return json({id:dm},200,{"x-rarrcord-users":encodeURIComponent(JSON.stringify([id,...ids]))});
  }
  if (path==="moderate") {
    // Disconnect from voice, kick from a server, or time out, like Discord's member actions.
    // Administrators can act on anyone but themselves and other administrators; a server's
    // moderators can act on its ordinary members.
    await throttle(path,30);
    const action=string(body.action,16), target=string(body.target,200), server=string(body.server,64);
    if (!["disconnect","kick","timeout"].includes(action)) deny(400,"Invalid moderation action.");
    if (!await one("SELECT 1 FROM servers WHERE id=?",server)) deny(404,"Server unavailable.");
    const mine=await one<{role:string}>("SELECT role FROM members WHERE server=? AND uid=?",server,id);
    if (!admin && mine?.role!=="moderator") deny(403,"Moderating members requires administrator or moderator access.");
    if (target===id) deny(409,"You cannot do that to yourself.");
    const person=await one<User>("SELECT * FROM users WHERE id=?",target);
    const membership=await one<{role:string}>("SELECT role FROM members WHERE server=? AND uid=?",server,target);
    if (!person || !membership) deny(404,"That person is not in this server.");
    if (person.role==="admin") deny(403,"Administrators cannot be kicked or timed out.");
    if (!admin && membership.role==="moderator") deny(403,"Only an administrator can moderate another moderator.");
    // Voice rooms of this server that the person is in.
    const leaveVoice=sql("DELETE FROM voice WHERE uid=? AND channel IN (SELECT id FROM channels WHERE server=? AND kind='voice')",target,server);
    const commands:D1PreparedStatement[]=[];
    let detail=target+" in "+server;
    if (action==="disconnect") {
      if (!await one("SELECT 1 FROM voice v JOIN channels c ON c.id=v.channel WHERE v.uid=? AND c.server=? AND v.expires>?",target,server,now)) deny(404,"That person is not in a voice room here.");
      commands.push(leaveVoice);
    } else if (action==="kick") {
      commands.push(leaveVoice,
        sql("DELETE FROM typing WHERE uid=? AND channel IN (SELECT id FROM channels WHERE server=?)",target,server),
        sql("DELETE FROM members WHERE server=? AND uid=?",server,target));
    } else {
      // 0 lifts a timeout; otherwise one minute to 28 days, Discord's limit.
      const duration=number(body.duration);
      if (duration!==0 && (duration<60000 || duration>28*day)) deny(400,"Choose a timeout between one minute and 28 days.");
      const until=duration?now+duration:0;
      commands.push(sql("UPDATE members SET timeout=? WHERE server=? AND uid=?",until,server,target));
      if (duration) commands.push(leaveVoice,sql("DELETE FROM typing WHERE uid=? AND channel IN (SELECT id FROM channels WHERE server=?)",target,server));
      detail+=duration?" for "+timeLeft(duration):" lifted";
    }
    commands.push(audit(action==="timeout"&&!number(body.duration)?"timeout removed":action==="disconnect"?"voice disconnect":action,detail));
    await db.batch(commands);
    return json({},200,{"x-rarrcord-server":server});
  }
  if (path==="move" && write) {
    // Moving someone between voice rooms, Discord's "Move members". Administrators can move anyone;
    // a server's moderators can move people between that server's rooms.
    await throttle("move",30);
    const target=string(body.target,200);
    const to=await chan(cid(),"voice");
    const current=await one<Voice>("SELECT * FROM voice WHERE uid=? AND expires>?",target,now);
    if (!current) deny(404,"That person is no longer in a voice room.");
    const from=await chan(current.channel,"voice");
    if (from.id===to.id) return json({moved:false});
    if (from.server!==to.server) deny(400,"Move people between rooms of the same server.");
    if (!await moderate(from)) deny(403,"Moving members requires administrator or moderator access.");
    const person=await one<User>("SELECT * FROM users WHERE id=? AND state='approved'",target);
    if (!person) deny(404,"Account unavailable.");
    // The person must be allowed into the destination themselves.
    if (!await one("SELECT 1 FROM channels c WHERE c.id=? AND "+channelAccess("c"),to.id,person.id,person.role,person.id)) deny(403,"That person cannot join "+to.name+".");
    // The row moves at once, so the sidebar shows it, but its peer is parked under a "moved:" name
    // that no call roster lists. The person's client sees the new room on its next poll and
    // rejoins there with a fresh connection, so nobody in either room talks to the old peer.
    const moved=await one("UPDATE voice SET channel=?,peer=CASE WHEN peer LIKE 'moved:%' THEN peer ELSE 'moved:'||peer END,cam=0,screen=0 WHERE uid=? AND channel=? AND expires>? AND (SELECT COUNT(*) FROM voice WHERE channel=? AND expires>? AND uid<>?)<6 RETURNING uid",
      to.id,target,from.id,now,to.id,now,target);
    if (!moved) deny(409,to.name+" already has six peers.");
    await audit("voice move",target+" "+from.id+" -> "+to.id).run();
    return json({moved:true});
  }
  if (path==="voice" || path==="signal") {
    const room=await chan(cid(),"voice");
    const peer=string(body.peer,64);
    if (!/^[a-f0-9-]{36}$/.test(peer)) deny(400,"Invalid peer ID.");
    if (path==="voice" && body.action==="join") {
      await throttle("join",15);
      await timedOut(room);
      const count=await one<{count:number}>("SELECT COUNT(*) count FROM voice WHERE channel=? AND expires>? AND uid<>?",room.id,now,id);
      if ((count?.count??0)>=6) deny(409,"This room already has six peers.");
      // joined orders the room's roster and tiles. A reconnect into the same room keeps its place;
      // a new room, a lapsed lease or a rejoin after being moved ("moved:" peer) starts at the end.
      await run("INSERT INTO voice(uid,channel,peer,expires,joined) VALUES(?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET joined=CASE WHEN voice.channel=excluded.channel AND voice.expires>excluded.joined AND voice.peer NOT LIKE 'moved:%' THEN voice.joined ELSE excluded.joined END,channel=excluded.channel,peer=excluded.peer,expires=excluded.expires,cam=0,screen=0",id,room.id,peer,now+(body.realtime===true?socketLease:lease),now);
      return json({});
    }
    const current=await one<Voice>("SELECT * FROM voice WHERE channel=? AND uid=? AND peer=? AND expires>?",room.id,id,peer,now);
    if (!current) deny(403,"Join the voice room first.");
    if (path==="voice") {
      if (body.action==="leave") await run("DELETE FROM voice WHERE uid=? AND peer=?",id,peer);
      else await run("UPDATE voice SET cam=?,screen=? WHERE uid=? AND peer=?",body.cam?1:0,body.screen?1:0,id,peer);
      return json({});
    }
    await timedOut(room);
    await throttle("signal",240);
    const target=string(body.target,64);
    const recipient=await one("SELECT v.uid FROM voice v JOIN users u ON u.id=v.uid JOIN channels c ON c.id=v.channel WHERE v.peer=? AND v.channel=? AND v.expires>? AND v.uid<>? AND u.state='approved' AND "+channelAccess("c").replace("ca.uid=?","ca.uid=v.uid").replace("?='admin'","u.role='admin'").replace("ma.uid=?","ma.uid=v.uid")+" AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.uid=? AND b.blocked=v.uid) OR (b.uid=v.uid AND b.blocked=?))",target,room.id,now,id,id,id);
    if (!recipient) deny(404,"Peer unavailable.");
    const data=body.data as Record<string,unknown>|null;
    if (!data || typeof data!=="object" || !["description","ice","candidates","subscribe","tracks","speaking"].includes(String(data.type))) deny(400,"Invalid signaling event.");
    const encoded=JSON.stringify(data);
    if (encoded.length>40000) deny(413,"Signaling event too large.");
    await db.batch([
      sql("DELETE FROM signals WHERE expires<=?",now),
      sql("INSERT INTO signals(channel,sender,recipient,data,expires) VALUES(?,?,?,?,?)",room.id,peer,target,encoded,now+30000),
    ]);
    return json({},200,{"x-rarrcord-signal":target});
  }
  if (path==="admin") {
    if (!admin) deny(403,"Administrator access required.");
    await throttle(path,40);
    const action=string(body.action,32);
    const target=body.target?string(body.target,200):"";
    const commands:D1PreparedStatement[]=[];
    const key=crypto.randomUUID();
    let invitation:string|undefined;
    let scopedServer:string|undefined;
    let privateChannel=false;
    // Files to remove from storage once the database changes are committed.
    let files:string[]=[];
    // Everything stored for the channels a query selects, so deleting a channel leaves nothing behind.
    const purge=async (channelQuery:string, value:string)=>{
      files=(await all<{attachment:string}>("SELECT attachment FROM messages WHERE attachment IS NOT NULL AND channel IN ("+channelQuery+")",value)).map(r=>r.attachment);
      const scoped=(table:string, column="channel")=>sql("DELETE FROM "+table+" WHERE "+column+" IN ("+channelQuery+")",value);
      commands.push(
        sql("DELETE FROM reactions WHERE mid IN (SELECT id FROM messages WHERE channel IN ("+channelQuery+"))",value),
        scoped("messages"),scoped("events"),scoped("reads"),scoped("typing"),scoped("channel_members"),scoped("signals"),scoped("voice"),
      );
    };
    if (action==="account") {
      const state=string(body.state,16);
      const role=string(body.role,16);
      if (!["pending","approved","suspended","banned","deleted"].includes(state) || !["admin","member"].includes(role)) deny(400,"Invalid account status.");
      const existing=await one<User>("SELECT * FROM users WHERE id=?",target);
      if (!existing) deny(404,"Account unavailable.");
      const downgrade=existing.role==="admin" && (role!=="admin" || state!=="approved");
      if (downgrade && target===id) deny(409,"Ask another administrator to change your administrator access.");
      if (downgrade && !await one("SELECT 1 FROM users WHERE id<>? AND role='admin' AND state='approved'",target)) deny(409,"Keep at least one active administrator.");
      commands.push(sql("UPDATE users SET state=?,role=?,epoch=epoch+1 WHERE id=? AND (role<>'admin' OR (?='approved' AND ?='admin') OR EXISTS (SELECT 1 FROM users WHERE id<>? AND role='admin' AND state='approved'))",state,role,target,state,role,target));
      commands.push(sql("DELETE FROM sessions WHERE uid=?",target),sql("DELETE FROM voice WHERE uid=?",target));
      if (env.RARRCORD_AUTH==="local" && ["suspended","banned","deleted"].includes(state)) commands.push(sql("DELETE FROM local_sessions WHERE username=?",target.slice(6)));
      if (state==="deleted") {
        commands.push(sql("UPDATE users SET name='Deleted user', avatar=NULL,prefs='{}' WHERE id=?",target));
        if (existing.avatar) files.push(existing.avatar);
      }
    } else if (action==="revoke") {
      if (env.RARRCORD_AUTH==="local") commands.push(sql("DELETE FROM local_sessions WHERE username=?",target.slice(6)));
      commands.push(sql("UPDATE users SET epoch=epoch+1 WHERE id=?",target),sql("DELETE FROM sessions WHERE uid=?",target),sql("DELETE FROM voice WHERE uid=?",target));
    } else if (action==="disconnect") commands.push(sql("DELETE FROM voice WHERE uid=?",target));
    else if (action==="server") {
      scopedServer=target||undefined;
      const name=label(body.name,60);
      if (target) commands.push(sql("UPDATE servers SET name=?,icon=? WHERE id=?",name,string(body.icon??"",4,0),target));
      else commands.push(sql("INSERT INTO servers(id,name,icon) VALUES(?,?,?)",key,name,string(body.icon??"",4,0)),sql("INSERT INTO members(server,uid) VALUES(?,?)",key,id));
    } else if (action==="app_logo_remove") {
      const row=await one<{value:string}>("SELECT value FROM settings WHERE key='app_logo'");
      commands.push(sql("DELETE FROM settings WHERE key='app_logo'"));
      if (row?.value) files.push(row.value);
    } else if (action==="server_picture_remove") {
      const row=await one<{picture:string|null}>("SELECT picture FROM servers WHERE id=?",target);
      if (!row) deny(404,"Server unavailable.");
      commands.push(sql("UPDATE servers SET picture=NULL WHERE id=?",target));
      if (row.picture) files.push(row.picture);
    } else if (action==="server_background") {
      // Sets the colour or gradient and the dimming; removeImage also clears an uploaded image.
      const row=await one<{background:string|null}>("SELECT background FROM servers WHERE id=?",target);
      if (!row) deny(404,"Server unavailable.");
      const fill=string(body.fill??"",24,0).toLowerCase();
      if (fill && !/^#[0-9a-f]{6}$/.test(fill) && !backgroundPresets.some(p=>fill==="preset:"+p)) deny(400,"Choose a colour or one of the gradients.");
      const dim=number(body.dim,60);
      if (dim>90) deny(400,"Dimming must be between 0 and 90.");
      const removeImage=body.removeImage===true;
      commands.push(sql("UPDATE servers SET background_fill=?,background_dim=?"+(removeImage?",background=NULL":"")+" WHERE id=?",fill,dim,target));
      if (removeImage && row.background) files.push(row.background);
    } else if (action==="server_delete") {
      scopedServer=target;
      await purge("SELECT id FROM channels WHERE server=?",target);
      const old=await one<{picture:string|null;background:string|null}>("SELECT picture,background FROM servers WHERE id=?",target);
      if (old?.picture) files.push(old.picture);
      if (old?.background) files.push(old.background);
      commands.push(sql("DELETE FROM channels WHERE server=?",target),sql("DELETE FROM members WHERE server=?",target),sql("DELETE FROM roles WHERE server=?",target),sql("DELETE FROM invites WHERE server=?",target),sql("DELETE FROM servers WHERE id=?",target));
    } else if (action==="channel") {
      const server=string(body.server,64), name=label(body.name,60), kind=string(body.kind,12);
      scopedServer=server;
      privateChannel=kind==="private";
      if (!["text","voice","private"].includes(kind) || !await one("SELECT 1 FROM servers WHERE id=?",server)) deny(400,"Invalid channel.");
      if (target && !await one("SELECT 1 FROM channels WHERE id=? AND server=? AND kind<>'dm'",target,server)) deny(404,"Channel unavailable.");
      const args:Value[]=[name,kind,string(body.category??"",40,0),string(body.description??"",200,0),string(body.permission??"",32,0),number(body.position)];
      commands.push(target?sql("UPDATE channels SET name=?,kind=?,category=?,description=?,permission=?,position=? WHERE id=?",...args,target):
        sql("INSERT INTO channels(name,kind,category,description,permission,position,id,server) VALUES(?,?,?,?,?,?,?,?)",...args,key,server));
      if (kind==="private") {
        commands.push(sql("DELETE FROM channel_members WHERE channel=?",target||key));
        const allowed=Array.isArray(body.users)?body.users.slice(0,100).map(uid=>string(uid,200)):[id];
        for (const uid of new Set(allowed)) commands.push(sql("INSERT INTO channel_members(channel,uid) SELECT ?,uid FROM members WHERE server=? AND uid=?",target||key,server,uid));
      }
    } else if (action==="order") {
      const server=string(body.server,64), destination=string(body.destination,64);
      scopedServer=server;
      const rows=await all<{id:string}>("SELECT id FROM channels WHERE server=? ORDER BY position,name,id",server);
      const from=rows.findIndex(row=>row.id===target), to=rows.findIndex(row=>row.id===destination);
      if (from<0 || to<0) deny(404,"Channel unavailable.");
      const [item]=rows.splice(from,1);
      rows.splice(to,0,item);
      commands.push(...rows.map((row,i)=>sql("UPDATE channels SET position=? WHERE id=? AND server=?",i,row.id,server)));
    } else if (action==="channel_delete") {
      const channel=await one<{server:string|null;kind:string}>("SELECT server,kind FROM channels WHERE id=?",target);
      scopedServer=channel?.server??undefined;
      privateChannel=channel?.kind==="private";
      await purge("SELECT id FROM channels WHERE id=? AND kind<>'dm'",target);
      commands.push(sql("DELETE FROM channels WHERE id=? AND kind<>'dm'",target));
    }
    else if (action==="role") {
      const server=string(body.server,64), role=string(body.role,32);
      scopedServer=server;
      if (!await one("SELECT 1 FROM servers WHERE id=?",server)) deny(404,"Server unavailable.");
      commands.push(sql("INSERT OR IGNORE INTO roles(server,name) VALUES(?,?)",server,role));
    } else if (action==="member") {
      const server=string(body.server,64), role=string(body.role,32);
      scopedServer=server;
      if (!await one("SELECT 1 FROM servers WHERE id=?",server) || !await one("SELECT 1 FROM users WHERE id=?",target) ||
          (!["member","moderator"].includes(role) && !await one("SELECT 1 FROM roles WHERE server=? AND name=?",server,role))) deny(400,"Invalid membership.");
      commands.push(body.remove?sql("DELETE FROM members WHERE server=? AND uid=?",server,target):
        sql("INSERT INTO members(server,uid,role) VALUES(?,?,?) ON CONFLICT(server,uid) DO UPDATE SET role=excluded.role",server,target,role));
    } else if (action==="invite") {
      invitation=token();
      commands.push(sql("INSERT INTO invites(token,server,expires) VALUES(?,?,?)",await digest(invitation),target||null,now+7*day));
    } else if (action==="settings") {
      const bitrate=number(body.bitrate);
      const stun=string(body.stun??"",200,0);
      if (bitrate>4294967 || (bitrate>0 && bitrate<500)) deny(400,"Set a bitrate ceiling of at least 500 Kbps or leave it blank.");
      if (stun && !/^stuns?:[a-z0-9.-]+(?::[0-9]+)?$/i.test(stun)) deny(400,"Invalid application settings.");
      for (const [k,val] of Object.entries({bitrate:String(bitrate),stun})) commands.push(sql("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",k,val));
    } else deny(400,"Invalid administration action.");
    commands.push(audit(action,target||key));
    await db.batch(commands);
    // R2 deletes at most 1000 keys per call.
    for (let i=0;i<files.length;i+=1000) await env.BUCKET?.delete(files.slice(i,i+1000)).catch(()=>console.warn("RaRRcord admin attachment cleanup failed"));
    return json({invitation,id:key},200,{
      "x-rarrcord-admin":privateChannel?"":action+(action==="member"&&body.remove?":remove":action==="channel"&&target?":edit":""),
      ...(scopedServer?{"x-rarrcord-server":scopedServer}:{}),
      ...(action==="member"?{"x-rarrcord-users":encodeURIComponent(JSON.stringify([target]))}:{}),
    });
  }
  deny(404,"Unknown operation.");
}
