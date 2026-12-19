/** @file Session-bound knowledge controls and reviewed, anonymized guidance. */
import {companionFor} from "./noonaCompanion.mjs";
import {knowledgeFor} from "./aiKnowledge.mjs";
import {hasDomainAccess} from "./auth.mjs";

/** Register admin operations with the existing AI and Discord permission checks.
 * @param {object} app Sage server.
 * @param {{config:object,vaultClient:object,requireAiRead:Function,requireAiRoot:Function,requireDiscordWrite:Function,appendEventForUser:Function}} options Authenticated route wrappers, clients and audit logger.
 */
export function registerKnowledgeRoutes(app, {config, vaultClient, serviceJson, requireAiRead, requireAiRoot, requireDiscordWrite, appendEventForUser}) {
  const knowledge = knowledgeFor(config,vaultClient);
  const companion=companionFor({config,vaultClient,serviceJson});
  const owner=req=>req.authMethod!=="api-key" && Boolean(req.user?.isOwner||req.user?.role==="owner");
  app.get("/api/moon-v3/admin/system/ai/companion",requireAiRead(async(req,res)=>{
    if(!owner(req))return res.status(403).json({error:"Owner session required."});
    res.set?.("Cache-Control","private, no-store");
    res.json(await companion.status());
  }));
  app.post("/api/moon-v3/admin/system/ai/companion",requireAiRoot(async(req,res)=>{
    if(!owner(req))return res.status(403).json({error:"Owner session required."});
    try{
      const outcome=await companion.control(req.body);
      if(req.body.action!=="preview")await appendEventForUser({domain:"ai",user:req.user,eventType:"noona-control",targetType:"setting",targetId:"ai.noona",message:"Noona "+req.body.action});
      res.json(outcome);
    }catch{res.status(409).json({error:"Refresh Noona's controls and check the settings."});}
  }));
  app.get("/api/moon-v3/admin/system/ai/knowledge",requireAiRead(async(req,res)=>{
    const result = await knowledge.status();
    const owner = req.authMethod !== "api-key" && Boolean(req.user?.isOwner || req.user?.role === "owner");
    res.set?.("Cache-Control","private, no-store");
    const reviewer = req.authMethod !== "api-key" && hasDomainAccess(req.user,"discord","write");
    res.json({...result,owner,reviewer,entries:owner ? result.entries : reviewer ? result.entries?.filter(e=>e.kind==="example") : undefined});
  }));
  app.post("/api/moon-v3/admin/system/ai/knowledge/examples",requireDiscordWrite(async(req,res)=>{
    if(req.authMethod === "api-key" || !["publish","remove"].includes(req.body?.action))
      return res.status(403).json({error:"Staff session required."});
    try {await knowledge.control({...req.body,kind:"example",onlyExample:true});}
    catch {return res.status(409).json({error:"Submit an anonymized example and confirm review."});}
    await appendEventForUser({domain:"discord",eventType:"moderation-guidance",user:req.user,
      targetType:"setting",targetId:"ai.examples",message:"Reviewed guidance " + req.body.action});
    res.json({ok:true});
  }));
  app.post("/api/moon-v3/admin/system/ai/knowledge",requireAiRoot(async(req,res)=>{
    if(req.authMethod === "api-key" || !(req.user?.isOwner || req.user?.role === "owner"))
      return res.status(403).json({error:"Owner session required."});
    try {await knowledge.control(req.body || {});}
    catch {return res.status(409).json({error:"Check worker readiness, index status and guidance before retrying."});}
    await appendEventForUser({domain:"ai",eventType:"ai-knowledge-control",user:req.user,
      targetType:"setting",targetId:"ai.knowledge",message:"Applied AI control " + req.body.action});
    res.json({ok:true});
  }));
}
