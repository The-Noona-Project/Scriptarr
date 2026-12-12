/** @file Owner-only preview and execution of the dedicated reading activity reset. */

/** Register reading reset administration without exposing content deletion.
 * @param {object} app Express application.
 * @param {{root:Function,vaultClient:object}} options Authenticated root gate and broker.
 * @returns {void}
 */
export const registerReadingStateRoutes = (app,{root,vaultClient}) => {
  const owner = handler => root(async(req,res)=>{
    if(!req.user?.isOwner && req.user?.role!=="owner") {
      res.status(403).json({error:"Only the site owner can reset all reading activity."});return;
    }
    return handler(req,res);
  });
  app.get("/api/moon-v3/admin/reading-state/reset/preview",owner(async(_req,res)=>res.json(await vaultClient.previewReadingReset())));
  app.post("/api/moon-v3/admin/reading-state/reset",owner(async(req,res)=>{
    res.json(await vaultClient.executeReadingReset({operationId:req.body?.operationId,actorId:req.user.discordUserId}));
  }));
};
