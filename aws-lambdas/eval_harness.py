#!/usr/bin/env python3
"""Benchmark CLI para comparar 2 modelos do Amazon Bedrock em transcrições JSON anotadas.

Uso:
    python3 aws-lambdas/eval_harness.py \
        --dataset ./eval-calls \
        --model-a amazon.nova-lite-v1:0 \
        --model-b us.anthropic.claude-sonnet-4-5-20250929-v1:0 \
        --region us-east-2

Formato esperado de cada arquivo .json no diretório --dataset:
{
  "id": "call-01",
  "segments": [
    {"startSeconds": 0.0, "endSeconds": 12.0, "speaker": "Speaker 0", "text": "..."}
  ]
}
"""

from __future__ import annotations

import argparse
import json
import statistics
import time
from pathlib import Path
from typing import Any

import boto3
from lambda_ai_analysis import (
    _parse_and_validate_analysis,
    assign_segment_ids,
    build_v2_prompts,
)

# Preços aproximados USD por 1M tokens (input, output)
MODEL_PRICING_USD_PER_1M: dict[str, tuple[float, float]] = {
    "nova-lite": (0.06, 0.24),
    "nova-pro": (0.80, 3.20),
    "claude-sonnet": (3.00, 15.00),
}


def estimate_cost_usd(model_id: str, input_tokens: int, output_tokens: int) -> float:
    low = model_id.lower()
    in_rate, out_rate = (0.06, 0.24)
    for key, rates in MODEL_PRICING_USD_PER_1M.items():
        if key in low:
            in_rate, out_rate = rates
            break
    return (input_tokens / 1_000_000) * in_rate + (output_tokens / 1_000_000) * out_rate


def evaluate_model(
    client: Any,
    model_id: str,
    samples: list[dict[str, Any]],
) -> dict[str, Any]:
    latencies_ms: list[int] = []
    valid_json_count = 0
    verified_promises = 0
    discarded_promises = 0
    total_input_tokens = 0
    total_output_tokens = 0
    total_cost_usd = 0.0

    for sample in samples:
        segments = assign_segment_ids(sample.get("segments") or [])
        transcript_text = " ".join(str(s.get("text", "")) for s in segments)
        system_prompt, user_prompt, _ = build_v2_prompts(
            transcript_text, segments=segments, playbook=sample.get("playbook")
        )

        t0 = time.monotonic()
        try:
            resp = client.converse(
                modelId=model_id,
                system=[{"text": system_prompt}],
                messages=[{"role": "user", "content": [{"text": user_prompt}]}],
                inferenceConfig={"maxTokens": 4096, "temperature": 0.15},
            )
            elapsed_ms = int(round((time.monotonic() - t0) * 1000))
            latencies_ms.append(elapsed_ms)

            blocks = resp.get("output", {}).get("message", {}).get("content", [])
            raw_text = "".join(b.get("text", "") for b in blocks).strip()
            usage = resp.get("usage") or {}
            in_tok = int(usage.get("inputTokens") or 0)
            out_tok = int(usage.get("outputTokens") or 0)
            total_input_tokens += in_tok
            total_output_tokens += out_tok
            total_cost_usd += estimate_cost_usd(model_id, in_tok, out_tok)

            result, discarded = _parse_and_validate_analysis(raw_text, segments=segments)
            valid_json_count += 1
            discarded_promises += discarded
            verified_promises += len((result.get("handoffAudit") or {}).get("promises") or [])
        except Exception as exc:
            print(f"  [WARN] {model_id} falhou em {sample.get('id', '?')}: {exc}")

    total_samples = len(samples) or 1
    total_promises_attempted = verified_promises + discarded_promises
    verified_rate = (
        round((verified_promises / total_promises_attempted) * 100, 1)
        if total_promises_attempted > 0
        else 100.0
    )

    return {
        "modelId": model_id,
        "samples": len(samples),
        "validJsonRatePercent": round((valid_json_count / total_samples) * 100, 1),
        "avgLatencyMs": int(round(statistics.mean(latencies_ms))) if latencies_ms else 0,
        "inputTokens": total_input_tokens,
        "outputTokens": total_output_tokens,
        "estimatedCostUsd": round(total_cost_usd, 6),
        "verifiedPromises": verified_promises,
        "discardedUnverifiedPromises": discarded_promises,
        "promiseVerificationRatePercent": verified_rate,
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Compara 2 modelos do Amazon Bedrock em transcrições JSON anotadas."
    )
    parser.add_argument("--dataset", required=True, help="Diretório com arquivos .json")
    parser.add_argument("--model-a", default="amazon.nova-lite-v1:0")
    parser.add_argument("--model-b", default="us.anthropic.claude-sonnet-4-5-20250929-v1:0")
    parser.add_argument("--region", default="us-east-2")
    args = parser.parse_args()

    dataset_dir = Path(args.dataset)
    files = sorted(dataset_dir.glob("*.json"))
    if not files:
        raise SystemExit(f"Nenhum arquivo .json encontrado em {dataset_dir}")

    samples = [json.loads(f.read_text(encoding="utf-8")) for f in files]
    client = boto3.client("bedrock-runtime", region_name=args.region)

    report = {
        "dataset": str(dataset_dir),
        "results": [
            evaluate_model(client, args.model_a, samples),
            evaluate_model(client, args.model_b, samples),
        ],
    }
    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
