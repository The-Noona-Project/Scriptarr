/** @file Sage-only tracking routes using the existing service authentication boundary. */

/** Register bounded storage operations; authenticated Sage supplies the reader identity. */
export const registerReaderTrackingRoutes = (app,store,json) => {
  const route=(method,path,action)=>app[method](path,json,async(req,res)=>{
    try {res.json(await action(req));}catch(error){res.status(error.status||503).json({error:error.status?error.message:"Reader tracking temporarily unavailable."});}
  });
  const user=req=>{const id=req.params.user;if(!/^[\w-]{1,64}$/.test(id||""))throw Object.assign(new Error("Invalid reader identity."),{status:400});return id;};
  route("post","/api/service/reader-tracking/reconcile",()=>store.reconcileReaderLedger());
  route("get","/api/service/reader-tracking/auto-follows",req=>store.listAutoFollowRequests(req.query));
  route("get","/api/service/reader-tracking/:user/requests",req=>store.listReaderRequests(user(req),req.query));
  route("get","/api/service/reader-tracking/:user/shelf",req=>store.readerShelf(user(req),req.query));
  route("post","/api/service/reader-tracking/:user/request-tasks",req=>store.readerRequestTasks(req.body.ids));
  route("post","/api/service/reader-tracking/:user/requests/:id",req=>store.readerRequestAction(user(req),req.params.id,req.body));
  route("post","/api/service/reader-tracking/:user/seen/:id",req=>store.ensureReaderSeen(user(req),req.params.id,req.body));
  route("post","/api/service/reader-tracking/:user/updates/query",req=>store.readerUpdates(user(req),req.body.ids));
  route("post","/api/service/reader-tracking/:user/updates/seen",req=>store.markReaderUpdatesSeen(user(req),req.body.snapshots));
};
