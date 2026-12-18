/** @file Rule acceptance, opt-in alerts and staff-only community decisions. */
const names={overall:"Overall",summary:"Guess the Title",cover:"Guess the Cover",choice:"Multiple Choice",manga:"Manga",manhwa:"Manhwa",manhua:"Manhua",oel:"OEL"};
const games=["summary","cover","choice"],libraries=["manga","manhwa","manhua","oel"];
const quiet={parse:[]};
const option=(name,description,type=3)=>({name,description,type,required:true});
const sub=(name,description,...options)=>({name,description,type:1,options});
const target=option("member","Server member",6),id=option("id","Case or appeal ID"),reason=option("reason","Explain the decision");
const definitions=[
  {name:"strike",description:"Staff strike review",options:[
    sub("flag","Suggest a strike for staff review",target,reason,option("evidence","Discord message ID or link")),
    sub("issue","Issue a strike or propose a third",target,option("rule","Rule violated"),reason,option("evidence","Discord message ID or link")),
    sub("pending","Review pending actions"),sub("history","Show recent decisions",target),
    sub("approve","Approve another moderator’s proposed third strike and ban",id),sub("revoke","Revoke a strike without lifting a ban",id,reason)]},
  {name:"appeal",description:"Admin appeal review",options:[
    sub("pending","Show pending appeals"),sub("review","Decide the current appeal",option("user","Discord user ID"),id,option("approve","Lift the lock and reverse active strikes?",5))]}
];
const boardRows=rows=>rows.map(r=>r.rank+". <@"+r.discordUserId+"> · **"+r.xp+" XP** · "+r.wins+" wins · "+r.bestStreak+" best streak").join("\n")||"No wins yet. Play a round to get on the board.";
const describe=x=>"**"+x.id+"** · <@"+x.target+"> · "+x.rule+" · "+x.reason+"\nEvidence "+x.evidence+" · issued by <@"+x.issuer+"> · "+(x.revoked?"Revoked":x.confirmed?"Expires <t:"+Math.floor(x.expires/1000)+":R>":"Awaiting second moderator");
const format=r=>r.history?r.history.map(describe).join("\n"):r.pending?
  [...r.pending.map(describe),...(r.appeals||[]).map(([user,a])=>"Appeal "+a.id+" · "+user+"\n"+a.reason)].join("\n"):[r.status,r.id,r.count&&r.count+"/3"].filter(Boolean).join(" · ");
const membership=(m,p)=>{
  const has=id=>m.roles.cache.has(id);
  const admin=m.id===p.owner||p.admins.some(has)||m.permissions.has("Administrator");
  const mod=p.mods.some(has);
  return {username:m.user?.username,reader:has(p.reader),admin,mod,staff:admin||mod||p.helpers.some(has)};
};
/** Keep the existing bot connection and rotate the same four scoreboard messages. */
export function createCommunity({sage,getClient,logger,publicBaseUrl}){
  let policy,timer,busy=false,stopped=false;
  const renders=new Map();
  const call=async(op,data)=>{
    const r=await sage.community(op,data);
    if(!r.ok) throw Object.assign(new Error("Community action unavailable."),{notice:r.status<500?r.payload?.error:""});
    return r.payload;
  };
  const guild=()=>getClient().guilds.fetch(policy.guild);
  const restoreGrants=async(g,member,reader)=>{
    for(const grant of policy.conditionalGrants||[]){
      if(grant.user!==member.id)continue;
      const channel=await g.channels.fetch(grant.channel,{force:true});
      const overwrite=channel?.permissionOverwrites.cache.get(member.id);
      if(overwrite?.allow.has("ViewChannel")&&reader || overwrite?.deny.has("ViewChannel")&&!reader)continue;
      if(!overwrite || overwrite.allow.has("ViewChannel") || overwrite.deny.has("ViewChannel")){
        await channel.permissionOverwrites.edit(member,{ViewChannel:reader?grant.original:false},{reason:"Reader access to existing private channel"});
      }
    }
  };
  const safeRole=async(g,id,reader=false)=>{
    const role=await g.roles.fetch(id,{force:true});
    if(!role || role.managed || !role.editable || (reader?role.permissions.has("Administrator"):role.permissions.bitfield!==0n))throw Error("Role permissions changed.");
  };
  const sync=async()=>{
    const g=await guild(),members={};
    let after;
    for(;;){
      const page=await g.members.list({limit:1000,...(after?{after}:{})});
      for(const m of page.values()) if(!m.user.bot)members[m.id]=membership(m,policy);
      if(page.size<1000)break;
      after=page.last().id;
    }
    return call("sync",{members});
  };
  const staff=async i=>{
    await i.deferReply({ephemeral:true});
    try{
      if(!policy || i.guildId!==policy.guild)throw Error();
      const o=i.options,actor=i.user.id,op=o.getSubcommand();
      const who=membership(await (await guild()).members.fetch({user:actor,force:true}),policy);
      if(!who.admin&&(!who.mod||i.commandName==="appeal")&&!(who.staff&&op==="flag"))return i.editReply("Insufficient staff permissions.");
      await sync();
      const data={actor,target:o.getUser("member")?.id||o.getString("user"),rule:o.getString("rule"),reason:o.getString("reason"),
        id:o.getString("id"),evidence:o.getString("evidence"),approve:o.getBoolean("approve")};
      if(op==="issue"||op==="flag"){
        const messageId=data.evidence.split("/").pop();
        const path=data.evidence.match(/^https:\/\/(?:www\.)?discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/);
        if(path){
          if(path[1]!==policy.guild)throw Error();
          const msg=await (await getClient().channels.fetch(path[2])).messages.fetch(messageId);
          data.evidence=messageId;
          if(msg.author.id!==data.target)return i.editReply("Evidence belongs to another member.");
        }else if(!/^\d{16,20}$/.test(data.evidence))return i.editReply("Use a message ID or Discord message link.");
      }
      const result=await call(op,data);
      await i.editReply({content:(format(result)||"No matching decisions.").slice(0,1950),allowedMentions:quiet});
      void poll();
    }catch(e){await i.editReply({content:e.notice||"Could not verify this decision. Check history before retrying.",allowedMentions:quiet});}
  };
  const handle=async i=>{
    if(!i.customId?.startsWith("community:"))return false;
    await i.deferReply({ephemeral:true});
    const p=policy,actor=i.user.id,key=i.customId.split(":")[1];
    if(!p||i.guildId!==p.guild||i.channelId!==p.channels.roles||i.message.id!==p.panel||i.user.bot){
      await i.editReply("Please use the current panel in #roles.");return true;
    }
    const g=await guild(),m=await g.members.fetch({user:actor,force:true});
    if(m.pending){await i.editReply("Complete Discord screening first.");return true;}
    await sync();
    if(key==="accept"){
      await safeRole(g,p.reader,true);
      await call("accept",{actor,rules:p.rules});
      if(!m.roles.cache.has(p.reader))await m.roles.add(p.reader,"Accepted community rules "+p.rules);
      await restoreGrants(g,m,true);
      await sync();
      await i.editReply("Welcome! You have Reader access. Use the buttons above to choose your optional alerts.");return true;
    }
    const all=[...libraries,...games],has=k=>m.roles.cache.has(p.roles[k]);
    const keys=key==="clear"?all:key==="games"?games:key==="libraries"?libraries:all.includes(key)?[key]:[];
    if(keys.length){
      const remove=key==="clear"||keys.every(has);
      if(!remove&&!(await call("eligible",{actor})).eligible){await i.editReply("Accept the rules and claim Reader first.");return true;}
      for(const k of keys)if(has(k)===remove){
        await safeRole(g,p.roles[k]);
        await m.roles[remove?"remove":"add"](p.roles[k],"Member alert preference");
      }
    }
    const updated=await g.members.fetch({user:actor,force:true});
    await i.editReply("Reader "+(updated.roles.cache.has(p.reader)?"✓":"—")+" · Alerts · "+(all.filter(k=>updated.roles.cache.has(p.roles[k])).map(k=>names[k]).join(", ")||"None"));
    return true;
  };
  const deliver=async j=>{
    const g=await guild(),p=policy;
    let result="delivered";
    if(j.done||j.type==="invalidate")return;
    if(j.type==="ban"){
      const member=await g.members.fetch({user:j.target,force:true}).catch(e=>{if(e.code!==10007)throw e;});
      if(member&&membership(member,p).staff)throw Error();
      await g.members.ban(j.target,{reason:"Approved third strike "+j.strike,deleteMessageSeconds:0});
    }else if(j.type==="unban"){
      await g.members.unban(j.target,"Appeal approved").catch(e=>{if(e.code!==10026)throw e;});result="lifted";
    }else if(j.type==="expire"||j.type==="remind"){
      const m=await g.members.fetch({user:j.target,force:true}).catch(e=>{if(e.code!==10007)throw e;});
      if(!m||membership(m,p).staff||!m.roles.cache.has(p.reader)||(await call("eligible",{actor:j.target})).accepted)result="skipped";
      else if(j.type==="expire"){
        await restoreGrants(g,m,false);
        await m.roles.remove(p.reader,"Reader grace period ended");result="removed";
        if((await call("eligible",{actor:j.target})).accepted){
          await safeRole(g,p.reader,true);await m.roles.add(p.reader,"Concurrent rules acceptance");
          await restoreGrants(g,m,true);result="accepted";
        }
      }
    }
    if(result==="delivered"&&["audit","remind","warning"].includes(j.type)){
      const content=j.type==="audit"?"<@"+j.target+"> · "+j.text:j.type==="warning"?
        "**Community warning · "+j.count+"/3**\n"+j.rule+" — "+j.reason+"\nExpires <t:"+Math.floor(j.expires/1000)+":F>. A third active strike results in a ban and site lock. Appeal at "+publicBaseUrl+"/appeal":
        "Keep your Reader access by accepting the rules in <#"+p.channels.roles+"> before <t:"+Math.floor(j.deadline/1000)+":F>.";
      try{
        const channel=j.type==="audit"?await getClient().channels.fetch(p.channels.log):await (await getClient().users.fetch(j.target)).createDM();
        const marker="Receipt "+j.id;
        const prior=(await channel.messages.fetch({limit:50})).find(m=>m.author.id===getClient().user.id&&m.embeds[0]?.footer?.text===marker);
        result=(prior||await channel.send({embeds:[{description:content,footer:{text:marker}}],nonce:j.id,enforceNonce:true,allowedMentions:quiet})).id;
      }catch(e){
        if(e.code!==50007)throw e;
        result="DM blocked";
        if(j.type==="warning")await (await getClient().channels.fetch(p.channels.log)).send({content:"Private warning blocked · "+j.strike,allowedMentions:quiet,nonce:j.id,enforceNonce:true});
      }
    }
    await call("ack",{id:j.id,result});
  };
  const poll=async()=>{
    if(stopped||busy||!sage.community||!getClient()?.guilds)return;
    busy=true;
    try{
      const config=await call("config");policy=config.enabled===false?null:config.policy||undefined;
      if(!policy)return;
      const {jobs}=await sync();
      for(const job of jobs)await deliver(job).catch(()=>logger?.warn?.("Community delivery pending.",{job:job.id}));
      if(!policy.boards)return;
      const boards=await call("boards"),ch=await getClient().channels.fetch(policy.channels.leaderboards);
      for(const [key,id] of Object.entries(policy.boards)){
        const b=boards[key],embed={title:names[key]+" · Leaderboard",color:0xf4af64,fields:[
          {name:"This week",value:boardRows(b.weekly)},{name:"All time",value:boardRows(b.all)}],footer:{text:"Weekly scores reset Sunday at midnight Pacific"}};
        if(renders.get(id)===JSON.stringify(embed))continue;
        const msg=await ch.messages.fetch(id);
        if(msg.author.id!==getClient().user.id)throw Error();
        await msg.edit({content:"",embeds:[embed],allowedMentions:quiet});renders.set(id,JSON.stringify(embed));
      }
    }catch{logger?.warn?.("Community reconciliation deferred.");}finally{busy=false;}
  };
  return {handle,isRequests:channel=>Boolean(channel && policy?.channels?.requests===channel),register(map){for(const definition of definitions)map.set(definition.name,{definition,execute:staff});},
    games(settings){
      // Only an explicitly disabled community may use the legacy single-channel alert role.
      if(policy===null)return settings;
      const routes=Object.fromEntries(games.map(k=>[k,{channel:policy?.channels?.[k],role:policy?.roles?.[k]}]));
      return {...settings,trivia:{...settings.trivia,gameAlerts:routes,
        gameChannels:games.map(k=>routes[k].channel).filter(Boolean),
        leaderboardAfterRound:false,leaderboardSchedules:{daily:false,weekly:false,monthly:false}}};
    },
    async start(){stopped=false;await poll();clearInterval(timer);timer=setInterval(poll,60000);timer.unref?.();},
    stop(){stopped=true;policy=undefined;clearInterval(timer);renders.clear();}};
}
