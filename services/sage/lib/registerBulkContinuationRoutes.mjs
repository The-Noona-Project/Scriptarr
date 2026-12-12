/** @file Owner-only bulk continuation with explicit durable source-failure holds. */

/** Register the authenticated admin broker without granting arbitrary service or task access.
 * @param {object} app Express application.
 * @param {{root:Function,broker:object,config:object,serviceJson:Function}} options Shared decision broker and root authentication.
 * @returns {void} No return value.
 */
export const registerBulkContinuationRoutes = (app,{root,broker,config,serviceJson}) => {
  const owner = handler => root(async(req,res)=>{
    if(!req.user?.isOwner && req.user?.role!=="owner")return res.status(403).json({error:"Only the owner can continue around a failed title."});
    try{return await handler(req,res);}catch(error){return res.status(error.status||503).json({error:error.message});}
  });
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
