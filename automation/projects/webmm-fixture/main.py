#!/usr/bin/python3
"""Harmless smoke fixture for the WebMM trusted automation protocol."""

import argparse
import json


parser = argparse.ArgumentParser()
parser.add_argument("--webmm-context-file", required=True)
args = parser.parse_args()

with open(args.webmm_context_file, "r", encoding="utf-8") as context_file:
    context = json.load(context_file)

if not all(isinstance(context.get(key), str) and context[key] for key in ("runId", "runTaskId", "profileId", "cdpEndpoint", "outputDir")):
    raise SystemExit("invalid WebMM context")

print("webmm fixture completed")
