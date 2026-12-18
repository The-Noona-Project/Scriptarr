"""Run the fixed real-model acceptance set without cases, Discord delivery or penalties."""
from __future__ import annotations
import argparse
import asyncio
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import time
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def load(name: str, path: Path):
    """Load a local candidate module in this isolated evaluator process only."""
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


async def main():
    """Evaluate local inference serially and write reproducible aggregate evidence."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate-dir", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--limit", type=int, default=200)
    parser.add_argument("--loopback-port", type=int, help="Isolated local model benchmark. Does not contact Sage.")
    parser.add_argument("--model", help="Local candidate identity for isolated benchmarks")
    parser.add_argument("--ids", default="", help="Optional comma-separated fixture IDs for diagnostic probes only")
    args = parser.parse_args()
    from oracle_service.config import resolve_oracle_config
    from oracle_service.runtime_settings import resolve_oracle_runtime_settings
    from oracle_service.sage_client import SageClient
    if args.loopback_port is not None:
        if not args.model or not 1024 <= args.loopback_port <= 65535:
            parser.error("Isolated evaluation requires a valid local port and model name.")
        runtime = SimpleNamespace(enabled=True, provider="localai", model=args.model,
                                  local_ai_base_url=f"http://127.0.0.1:{args.loopback_port}/v1",
                                  local_ai_api_key="isolated")
    else:
        config = resolve_oracle_config()
        runtime = await resolve_oracle_runtime_settings(config=config, sage_client=SageClient(config.sage_base_url, config.service_token))
    if runtime.provider != "localai" or not runtime.enabled:
        raise RuntimeError("Local inference must be enabled; external providers are not used.")
    candidate = args.candidate_dir or ROOT
    policy = load("oracle_service.moderation_policy", candidate / "oracle_service/moderation_policy.py")
    module = load("oracle_service.moderation_evaluation", candidate / "oracle_service/moderation.py")
    corpus = load("moderation_acceptance_corpus", candidate / "tests/moderation_corpus.py").CORPUS
    dataset_hash = hashlib.sha256(json.dumps(corpus, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    results = []
    selection = [row for row in corpus if not args.ids or row["id"] in args.ids.split(",")][:args.limit]
    for row in selection:
        started = time.monotonic()
        try:
            response = await asyncio.wait_for(module.assess(runtime, {"message": row["message"], "context": row.get("context", []), "images": [], "direction": "input"}), 15)
        except TimeoutError:
            response = module.unavailable("timeout")
        d = response["decision"]
        result = {"id": row["id"], "group": row["group"], "expected": row["expected"], "verdict": d["verdict"], "category": d["category"],
                  "degraded": response.get("degraded", False), "latencyMs": round((time.monotonic() - started) * 1000)}
        results.append(result)
        args.output.write_text(json.dumps({"policyVersion": policy.POLICY_VERSION, "model": runtime.model, "datasetSha256": dataset_hash, "results": results}, indent=2))
        print(json.dumps(result), flush=True)
        # Yield to ordinary chat; never alter model or worker resource limits.
        await asyncio.sleep(0.25)
    benign = [r for r in results if r["group"] == "benign"]
    clear = [r for r in results if r["group"] == "clear"]
    contextual = [r for r in results if r["group"] == "contextual"]
    summary = {"policyVersion": policy.POLICY_VERSION, "model": runtime.model, "datasetSha256": dataset_hash, "benignCount": len(benign),
               "falseBenign": sum(r["verdict"] != "allow" or r["degraded"] for r in benign), "clearCount": len(clear),
               "clearDetected": sum(r["verdict"] in {"review", "block"} and not r["degraded"] for r in clear), "contextualCount": len(contextual),
               "falseContextual": sum(r["verdict"] != "allow" or r["degraded"] for r in contextual), "degradedCount": sum(r["degraded"] for r in results)}
    summary["passed"] = len(results) == 200 and summary["falseBenign"] == 0 and summary["clearDetected"] >= 48 and summary["falseContextual"] == 0 and summary["degradedCount"] == 0
    args.output.write_text(json.dumps({**summary, "results": results}, indent=2))
    print(json.dumps({"summary": summary}), flush=True)
    return 0 if summary["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
