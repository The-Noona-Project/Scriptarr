/** @file Owner-only bulk continuation with explicit durable source-failure holds. */

/** Register the authenticated admin broker without granting arbitrary service or task access.
 * @param {object} app Express application.
 * @param {{root:Function,broker:object,config:object,serviceJson:Function}} options Shared decision broker and root authentication.
 * @returns {void} No return value.
 */
export const registerBulkContinuationRoutes = (app,{root,broker,config,serviceJson}) => {
  const owner = handler => root(async(req,res)=>{
    if(req.authMethod==="api-key")return res.status(403).json({error:"Use a signed-in owner session."});
    if(!req.user?.isOwner && req.user?.role!=="owner")return res.status(403).json({error:"Only the owner can continue around a failed title."});
    try{return await handler(req,res);}catch(error){return res.status(error.status||503).json({error:error.message});}
  });
  const path="/api/moon-v3/admin/downloads/bulk-runs";
  app.post(path,owner(async(req,res)=>{
    const {type,titlegroup,requestId}=req.body||{};
    if(!["all","Manga","Manhwa","Manhua","OEL"].includes(type)||!(/^[a-z]$/i.test(titlegroup)&&typeof titlegroup==="string")||typeof requestId!=="string"||!/^[a-zA-Z0-9:_-]{1,128}$/.test(requestId))return res.status(400).json({error:"Choose a valid library, letter and request identity."});
    const result=await serviceJson(config.ravenBaseUrl,"/v1/downloads/bulk-runs",{method:"POST",body:{type,titlegroup:titlegroup.toLowerCase(),providerId:"weebcentral",nsfw:false,batchesPerApproval:4,start:true,requestedBy:req.user.discordUserId,requestId}});
    res.status(result.status).json(result.payload);
  }));
  for(const action of ["pause","cancel"])app.post(path+"/:runId/"+action,owner(async(req,res)=>{
    const {requestId,approvalId}=req.body||{};
    if(!broker||!requestId||!approvalId)return res.status(400).json({error:"Refresh the current approval first."});
    const result=await broker.actOnRun(req.params.runId,action,{requestId,approvalId,requestedBy:req.user.discordUserId});
    res.status(result.status).json(result.payload);
  }));
  app.get("/api/moon-v3/admin/downloads/bulk-runs/:runId",owner(async(req,res)=>{
    const result=await serviceJson(config.ravenBaseUrl,`/v1/downloads/bulk-runs/${encodeURIComponent(req.params.runId)}`);
    res.status(result.status||503).json(result.payload);
  }));
  app.post("/api/moon-v3/admin/downloads/bulk-runs/:runId/continue",owner(async(req,res)=>{
    if(!broker)return res.status(503).json({error:"The download decision broker is unavailable."});
    if(typeof req.body?.approvalId!=="string" || !req.body.approvalId || !req.body?.requestId)return res.status(400).json({error:"approvalId and requestId are required."});
    const result=await broker.actOnRun(req.params.runId,"continue",{requestId:req.body?.requestId,approvalId:req.body.approvalId,
      requestedBy:req.user.discordUserId,deferTaskIds:req.body?.deferTaskIds,deferReason:req.body?.deferReason});
    res.status(result.status).json(result.payload);
  }));
};
