/** Durable, edit-in-place request review cards. No generative copy or private notes. */
import {createHash} from "node:crypto";

const hash = text=>createHash("sha256").update(text).digest("hex");
const quiet={parse:[]};
const button=(label,custom_id,style=2,disabled=false)=>({type:2,label,style,custom_id,disabled});
const link=(label,url)=>({type:2,label,style:5,url});
const row=(...components)=>({type:1,components});
const clean=value=>String(value||"").replace(/[\r\n<>\x00-\x1f]/g," ").replace(/https?:\/\/\S+/gi,"").slice(0,210);
const modal=(custom_id,title,fields)=>({custom_id,title,components:fields.map(([id,label,max,required=true])=>
  row({type:4,custom_id:id,label,style:max>200?2:1,max_length:max,required}))});

/** Both the visible summary and action permissions reflect a single request revision. */
export function requestMessage(r,kind,base){
  const staff=kind==="staff", ref="review:", id=r.id+":"+r.revision;
  const status=r.path?"Ready to read":r.status==="failed"?"Needs attention":r.pending?(r.exact?"Ready for review":"Check edition on site"):
    r.status==="pending"?"Checking queue":({converting:"Converting","awaiting-conversion":"Waiting for conversion",verifying:"Verifying",downloading:"Downloading"})[r.stage]||
    ({queued:"Queued",downloading:"Downloading",completed:"Preparing pages",denied:"Declined",cancelled:"Cancelled",expired:"Expired"})[r.status]||"Closed";
  const marker=(staff?"Staff review":"Library request")+" · #"+r.id;
  const embed={title:clean(r.title),color:r.path?0x32bea6:0xf3ad49,footer:{text:marker},
    description:[clean(r.type),clean(r.release),status].filter(Boolean).join(" · ")};
  if(/^https:\/\/[^\s]{1,500}$/.test(r.cover||""))embed.thumbnail={url:r.cover};
  if(staff && r.edition)embed.fields=[{name:"Selected edition",value:clean(r.edition)||"Check on site"}];
  const actions=staff?[
    button("Approve & queue",ref+"approve:"+id,3,!r.exact),button("Deny",ref+"deny:"+id,4,!r.pending),
    link("Review on site",base+"/admin/requests?request="+r.id)]
    :r.path?[link("Open title",base+r.path),...(r.chapter?[link("Start reading",base+r.path.replace("/title/","/reader/")+"/"+encodeURIComponent(r.chapter))]:[])]
    :[button("Track request",ref+"track:"+r.id,1,!["queued","downloading"].includes(r.status)),link("My Requests",base+"/myrequests")];
  return {content:"",embeds:[embed],components:[row(...actions)],allowedMentions:quiet};
}

/** Reconcile an ambiguous send before considering another. Never resend beyond the nonce window. */
export async function deliverRequest({r,kind,base,channel,client,state,call}) {
  const ref=kind+"-"+r.id,ledger=state.ledger,prior=ledger.cards[ref];
  if(prior && prior.channel!==channel.id)throw Error("Channel changed");
  const body=requestMessage(r,kind,base), signature=hash(JSON.stringify(body));
  if(prior?.signature===signature && prior.message)return;
  const save=async(message="")=>{
    const ack=await call("receipt",{id:r.id,kind,guild:state.guild,channel:channel.id,revision:ledger.revision,message,signature:message?signature:""});
    ledger.revision=ack.revision;
  };
  let msg;
  if(prior?.message)msg=await channel.messages.fetch(prior.message);
  else if(prior){
    msg=(await channel.messages.fetch({limit:100})).find(m=>m.author.id===client.user.id &&
      m.embeds?.[0]?.footer?.text===body.embeds[0].footer.text);
    if(!msg && Date.now()-prior.started>60000)throw Error("Uncertain delivery");
  } else await save();
  if(msg){
    if(msg.author.id!==client.user.id)throw Error("Wrong author");
    await msg.edit(body);
  }else msg=await channel.send({...body,nonce:hash(state.guild+ref).slice(0,24),enforceNonce:true});
  await save(msg.id);
}

/** Reuse Noona's current guild and pinned request panel. */
export function createRequestReviews({sage,getClient,publicBaseUrl,logger}){
  const base=String(publicBaseUrl||"").replace(/\/+$/,"");
  let timer,busy=false,stopped=true,state,panel;
  const call=async(action,data)=>{
    const result=await sage.requestReview(action,data);
    if(!result.ok)throw Object.assign(Error("Review unavailable"),{status:result.status});
    return result.payload;
  };
  const poll=async()=>{
    if(busy||stopped||!sage.requestReview||!/^https:\/\//.test(base))return;
    busy=true;
    try{
      const client=getClient(),snapshot=await call("sync",{});
      if(stopped||client!==getClient())return;
      state=snapshot;
      const channel=await client.channels.fetch(state.channel);
      if(channel.guildId!==state.guild)throw Error("Wrong guild");
      if(!panel){
        const pins=(await channel.messages.fetchPins()).items.map(item=>item.message);
        const current=pins.find(m=>m.author.id===client.user.id && m.components?.[0]?.components?.some(b=>b.label==="Request a title"));
        if(current){
          if(current.components[0].components[0].customId!=="review:new")
            await current.edit({content:"",allowedMentions:quiet,embeds:[{title:"Request a title",color:0xf3ad49,
              description:"Search by title and confirm the edition privately. Staff review each request. You can also use **/request**. Approved titles appear here."}],
              components:[row(button("Request a title","review:new",1),link("My Requests",base+"/myrequests"),link("Browse library",base+"/library"))]});
          panel=current.id;
        }
      }
      const staff=await client.channels.fetch(state.room);
      if(staff.guildId!==state.guild || staff.permissionsFor(staff.guild.roles.everyone)?.has("ViewChannel"))throw Error("Review room must be private");
      for(const r of state.rows){
        if(stopped||client!==getClient())return;
        for(const kind of ["staff","public"]){
          const prior=state.ledger.cards[kind+"-"+r.id];
          if(kind==="staff"?!prior&&!r.pending:!prior&&!(r.dispatch>=state.ledger.since && r.taskId && ["queued","downloading","completed","failed"].includes(r.status)))continue;
          try{await deliverRequest({r,kind,base,channel:kind==="staff"?staff:channel,client,state,call});}
          catch{logger?.warn?.("Request card delivery pending.",{id:r.id,kind});}
        }
      }
    }catch{logger?.warn?.("Request reconciliation deferred.");}
    finally{busy=false;}
  };
  const handle=async(i,command,roleManager)=>{
    if(!i.customId?.startsWith("review:"))return false;
    const [,action,id,revision]=i.customId.split(":");
    const reply=content=>i.reply({content,flags:64,allowedMentions:quiet});
    if(!state||i.guildId!==state.guild||i.user.bot){await reply("Use the current server request panel.");return true;}
    if(action==="new"||action==="submit"){
      if(!panel||i.channelId!==state.channel||i.message?.id!==panel){await reply("Use the pinned request panel.");return true;}
      if(action==="new")await i.showModal(modal("review:submit","Request a title",[["query","Series title",180],["notes","Edition notes (optional)",500,false]]));
      else{
        i.member=await i.guild.members.fetch({user:i.user.id,force:true});
        const access=roleManager.checkAccess(i,"request",command);
        if(!access.allowed)await reply(access.message);
        else await command.execute(i,{query:i.fields.getTextInputValue("query"),notes:i.fields.getTextInputValue("notes")});
      }
      return true;
    }
    if(action==="deny"){
      if(i.channelId!==state.room){await reply("Use the staff review card.");return true;}
      await i.showModal(modal("review:decline:"+id+":"+revision,"Deny request",[["reason","Reason sent to the reader",600]]));
      return true;
    }
    await i.deferReply({flags:64});
    const track=action==="track";
    try{
      if(!track){
        const m=await i.guild.members.fetch({user:i.user.id,force:true});
        if(i.channelId!==state.room || !(m.id===state.owner || m.permissions.has("Administrator") || state.mods.some(role=>m.roles.cache.has(role))))throw Error();
      }
      if(!["approve","decline","track"].includes(action))throw Error();
      await call(action==="decline"?"deny":action,{guild:i.guildId,channel:i.channelId,message:i.message?.id,actor:i.user.id,
        interaction:i.id,id,revision:Number(revision),reason:action==="decline"?i.fields.getTextInputValue("reason"):undefined});
      await i.editReply(track?"You’re tracking this request.":action==="approve"?"Approved and queued.":"Request declined.");
      void poll();
    }catch(e){
      await i.editReply(e.status===409?"This request changed or needs review. Check the latest edition on the website.":"Could not confirm this action. Check your access and the latest request before retrying.");
    }
    return true;
  };
  return {handle,start(){stopped=false;void poll();clearInterval(timer);timer=setInterval(poll,60000);timer.unref?.();},
    stop(){stopped=true;clearInterval(timer);state=null;panel=null;}};
}
