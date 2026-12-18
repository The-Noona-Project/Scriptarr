/** @file Dedicated verified-TLS ingress for the restricted Raven conversion worker. */
import express from "express";
import {createServer} from "node:https";
import {readFileSync} from "node:fs";
import {createServiceAuth} from "./serviceAuth.mjs";

/**
 * Create an optional worker-only TLS server without changing Sage's existing HTTP server.
 * @param {{app: import("express").Express, config: object}} options Application and resolved configuration.
 * @returns {import("node:https").Server|null} Unstarted server, or null when worker ingress is disabled.
 */
export const createWorkerTlsServer = ({app, config}) => {
  if (config.workerTlsPort == null || config.workerTlsPort === 0) return null;
  if (!Number.isInteger(config.workerTlsPort) || config.workerTlsPort < 1 || config.workerTlsPort > 65535
    || config.workerTlsPort === config.port || !config.workerTlsCertFile || !config.workerTlsKeyFile
    || !Object.keys(config.serviceTokens || {}).some(name => /^scriptarr-raven-worker(?:-[a-z][a-z0-9-]{0,31})?$/.test(name))) throw new Error("Worker HTTPS requires a distinct port, certificate, key, and restricted worker identity.");
  const worker = express();
  const authenticate = createServiceAuth(config);
  const authorizeWorker = authenticate(["scriptarr-raven-worker"]), authorizeSteward = authenticate(["scriptarr-warden"]);
  const authorizeTelemetry = authenticate(["scriptarr-host-metrics", "scriptarr-warden"]);
  worker.get("/health", (_req, res) => res.json({ok: true, service: "sage-worker-broker"}));
  worker.use((req, res, next) => {
    if (config.aiWorkers?.primary && req.method === "POST" && req.path === "/api/internal/ai-worker/poll") return next();
    const conversion = /^\/api\/internal\/raven-ingest\/(?:claims|workers\/(?:heartbeat|status)|jobs\/[A-Za-z0-9_.:-]{1,160}\/(?:heartbeat|fail|input|artifact|timings))$/.test(req.path);
    const stewardJobs = /^\/api\/internal\/jobs(?:\/[A-Za-z0-9_.:-]{1,160}(?:\/tasks(?:\/[A-Za-z0-9_.:-]{1,160})?)?)?$/.test(req.path);
    const telemetry = req.method === "POST" && req.path === "/api/internal/raven-ingest/telemetry";
    const stewardControls = req.path === "/api/internal/raven-ingest/pool" && req.method === "GET" || /^\/api\/internal\/raven-ingest\/control\/(?:action|evaluate)$/.test(req.path) && req.method === "POST";
    if (!conversion && !stewardJobs && !telemetry && !stewardControls) {
      res.status(404).json({error: "Worker broker route not found."}); return;
    }
    (telemetry ? authorizeTelemetry : stewardJobs || stewardControls ? authorizeSteward : authorizeWorker)(req, res, next);
  });
  worker.use(app);
  const server = createServer({key: readFileSync(config.workerTlsKeyFile), cert: readFileSync(config.workerTlsCertFile), minVersion: "TLSv1.2"}, worker);
  server.requestTimeout = 15 * 60 * 1000 + 5000;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 64;
  return server;
};
